import fs from 'node:fs/promises';
import path from 'node:path';
import type { PipelineSpec } from '../config/pipelines.ts';
import type { StackEventKey } from '../config/schema.ts';
import { loadState } from '../engine/state.ts';
import { moveCard } from '../run/board.ts';
import type { DriverDeps } from '../run/prepare.ts';
import type { Gh } from '../tracker/gh.ts';
import { stackClosedMarker } from '../tracker/markers.ts';
import { writeFileAtomic } from '../util/fs.ts';
import type { Ledger } from '../watch/ledger.ts';
import type { Firing } from '../watch/poll.ts';
import { runDir } from '../workspace/run-dir.ts';
import { closedAskBody, parseStackCommand, stackPrBody } from './body.ts';
import { AnswerRefused, answerClosed, replanPrepared } from './closed.ts';
import { observeStack, stackActions } from './events.ts';
import type { StackAction, StackEvent, StackObservation } from './events.ts';
import { followedStacks, otherClosedAsks, readPrDescription, readStackSeen, updateStack, writeStackSeen } from './file.ts';
import type { PendingEvent, StackFile, StackPr, StackPrState, StackRepair } from './file.ts';
import type { StackGit } from './git.ts';
import { pendingCommand } from './status.ts';

export type PollStacksOptions = {
  /** where runs live (`<home>/.percolator/runs`) */
  home: string;
  repo: string;
  repoRoot: string;
  spec: PipelineSpec;
  gh: Gh;
  git: StackGit;
  now: Date;
  ledger: Ledger;
  /** the first poll since the watcher started (or of this trigger): failed checks seen now are never acted on */
  first: boolean;
  approvers: () => Promise<string[]>;
  liveRunOn: (ticket: string) => Promise<boolean>;
  blockingRunOn: (ticket: string, pr: number) => Promise<boolean>;
  runExists: (runId: string) => Promise<boolean>;
  deps: DriverDeps;
  log: (s: string) => void;
  /** what was already logged, a broken stack.json or a repair's failure (keep one per watcher process); default: log it each poll */
  logged?: Set<string>;
  /**
   * When this watcher started: a stack cut before it and never polled successfully seeds its failed checks; one
   * cut after it never does. Default: every stack counts as cut before.
   */
  watchStarted?: Date;
};

type EventAction = Extract<StackAction, { kind: 'event' }>;

/** The stack.on key whose pipeline an event starts (a promote is asked by the merged pipeline's promote stage). */
const ON_KEY: Record<StackEvent, StackEventKey> = {
  merged: 'merged', promote: 'merged', base_moved: 'base_moved', updated: 'updated', checks_failed: 'checks_failed',
};

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * What a `stack` trigger does on each poll: for every followed stack of `spec`, observe it, record what it is
 * waiting for (`stack-seen.json`), and act on the first of its actions nothing blocks: end it, fold a PR merged
 * into the one below, ask about a PR closed without merging (or carry out the answer), or return the firing that
 * starts the event's pipeline (at most one per stack per poll). A broken stack, or one whose poll fails, is logged
 * and left for the next poll.
 */
export async function pollStacks(o: PollStacksOptions): Promise<Firing[]> {
  const out: Firing[] = [];
  for (const f of await followedStacks(o.home, o.repo, o.spec.name)) {
    if (f.stack === undefined) {
      if (o.logged?.has(f.runDir) !== true) o.log(f.error ?? `${path.join(f.runDir, 'stack.json')}: unreadable`);
      o.logged?.add(f.runDir);
      continue;
    }
    // readable again: a later break is logged again
    o.logged?.delete(f.runDir);
    try {
      const firing = await pollStack(o, f.runDir, f.stack);
      if (firing !== undefined) out.push(firing);
    } catch (err) {
      o.log(`stack of run ${f.stack.parent}: ${messageOf(err)}`);
    }
  }
  return out;
}

async function pollStack(o: PollStacksOptions, dir: string, stack: StackFile): Promise<Firing | undefined> {
  const obs = await observeStack({ gh: o.gh, git: o.git, repoRoot: o.repoRoot, stack, now: o.now, runExists: o.runExists });
  const on = o.spec.stack?.on ?? {};
  stack = await recordObserved(dir, stack, obs);
  const actions = stackActions({
    stack, obs, keyPrefix: `stack:${o.repo}:${o.spec.name}:${stack.parent}`, ...(on.closed !== undefined ? { closed: on.closed } : {}),
  });
  const pipelineOf = (e: StackEvent): string | undefined => on[ON_KEY[e]];
  const prOf = (k: number): StackPr => stack.prs.find((p) => p.k === k)!;
  const at = o.now.toISOString();
  // a stack the watcher found already cut, and never polled successfully, seeds its failed checks whatever the
  // repo's poll is; one cut while the watcher runs acts on every failure it finds
  const first = o.first || ((await readStackSeen(dir))?.seeded !== true && (await cutBefore(dir, stack, o.watchStarted)));

  const keys = new Map<EventAction, { key?: string; run?: string }>();
  for (const a of actions) if (a.kind === 'event') keys.set(a, await resolveKey(o, a));
  if (first) {
    // failures already there when the watcher started are seen, never acted on (whatever blocks them now)
    for (const [a, r] of keys) {
      if (a.event !== 'checks_failed' || r.key === undefined) continue;
      o.ledger.fired[r.key] = { runId: '', at };
      keys.set(a, { run: '' });
    }
  }

  const pending: PendingEvent[] = [];
  for (const [a, r] of keys) {
    // a failed check already in the ledger (seeded, or its run started) is handled: only a state event whose run is
    // live is left out, since a state event still holding after its run ended fires again
    if (r.run !== undefined && (a.event === 'checks_failed' || (await runLive(o.home, r.run)))) continue;
    const p = prOf(a.k);
    const pipeline = pipelineOf(a.event);
    pending.push({
      event: a.event,
      number: p.number!,
      ...(pipeline !== undefined ? { pipeline } : {}),
      command: pipeline !== undefined
        ? pendingCommand(stack.ticket, pipeline, p)
        : `set pipelines.${o.spec.name}.stack.on.${ON_KEY[a.event]} to start a run for it`,
    });
  }
  await writeStackSeen(dir, { version: 1, at: obs.at, prs: Object.fromEntries(Object.entries(obs.prs)), issueState: obs.issueState, pending, seeded: true });

  // with no live run on the ticket nothing is blocked
  const live = await o.liveRunOn(stack.ticket);
  const blocks = async (pr: number): Promise<boolean> => live && (await o.blockingRunOn(stack.ticket, pr));
  const ticketBlocked = await blocks(0);
  if (stack.repair !== undefined && !ticketBlocked) {
    // owed since an earlier poll changed stack.json and then failed on GitHub; retargets wait for no live run, as a
    // fold does. A failure is logged (once per message) and the stack's actions still go on
    try {
      await repair(o, dir, stack, obs, { retarget: !live });
    } catch (err) {
      const said = `stack of run ${stack.parent}: repair failed: ${messageOf(err)}`;
      const seen = `repair:${dir}:${said}`;
      if (o.logged?.has(seen) !== true) o.log(said);
      o.logged?.add(seen);
    }
  }
  for (const a of actions) {
    if (a.kind === 'event') {
      const p = prOf(a.k);
      if (await blocks(p.number!)) {
        // only runs waiting at a promote gate are live, one of them this PR's: the stack's other PRs go on
        if (ticketBlocked) return undefined;
        continue;
      }
      const { key } = keys.get(a)!;
      const pipeline = pipelineOf(a.event);
      if (key === undefined || pipeline === undefined) continue;
      return {
        key,
        pipeline,
        ticket: stack.ticket,
        inputs: { pr: p.url ?? obs.prs[p.number!]!.url },
        trigger: { kind: 'stack', detail: `${a.event} #${p.number}` },
      };
    }
    // a fold renumbers the PRs under every run of the stack; a replan's run prepared but not launched blocks the
    // ticket itself, so its answer is still read (and only a replan answer is carried out)
    const replanning = a.kind === 'wait-closed' && (await replanPrepared(o.home, stack));
    if (a.kind === 'fold' ? live : ticketBlocked && !replanning) return undefined;
    await act(o, dir, stack, obs, a, live, ticketBlocked);
    return undefined;
  }
  return undefined;
}

/**
 * Writes into stack.json each PR state GitHub shows merged or closed that the file does not say yet, and a PR
 * recorded closed that GitHub shows open again (draft or ready as it shows; a merged PR never reopens), in one write
 * and only when something changed, so `perc status`, `perc delete` and `perc stack` read them without a watcher. A
 * closed PR with no open PR above it (the top) is left to its mark-closed action, which also re-renders the bodies,
 * even on a poll that stops before that action runs (an answer awaited, a fold).
 */
async function recordObserved(dir: string, stack: StackFile, obs: StackObservation): Promise<StackFile> {
  const openAbove = (k: number): boolean => stack.prs.some((x) => x.k > k && x.number !== undefined && obs.prs[x.number]?.state === 'OPEN');
  const seen = new Map<number, StackPrState>();
  for (const p of stack.prs) {
    const view = p.number === undefined ? undefined : obs.prs[p.number];
    const state = view?.state;
    if (state === 'MERGED' && p.state !== 'merged') seen.set(p.number!, 'merged');
    else if (state === 'OPEN' && p.state === 'closed') seen.set(p.number!, view!.isDraft ? 'draft' : 'ready');
    else if (state === 'CLOSED' && p.state !== 'closed' && p.state !== 'merged' && openAbove(p.k)) seen.set(p.number!, 'closed');
  }
  // the PR the question is about is open again: nothing to answer, and the next close asks anew
  const reopened = stack.closedAsk !== undefined && obs.prs[stack.closedAsk.number]?.state === 'OPEN';
  if (seen.size === 0 && !reopened) return stack;
  return updateStack(dir, (s) => {
    const { closedAsk, ...rest } = s;
    const n = closedAsk?.number;
    const drop = reopened && n !== undefined && n === stack.closedAsk!.number;
    return {
      ...rest,
      ...(closedAsk !== undefined && !drop ? { closedAsk } : {}),
      ...(drop ? { closedRounds: { ...s.closedRounds, [n]: (s.closedRounds?.[n] ?? 0) + 1 } } : {}),
      prs: s.prs.map((p) => {
        const state = p.number === undefined ? undefined : seen.get(p.number);
        return state === undefined ? p : { ...p, state };
      }),
    };
  });
}

/**
 * The key an event fires under, or the run it already fired as. A state event (not a failed check) whose run
 * does not exist while it still holds fires again under the same key, its ledger entry dropped so the firing
 * replaces it: the run was deleted, or its start failed before the run existed (the watch loop logs each
 * failure, so a start that keeps failing is retried and logged on every poll, with one ledger entry).
 */
async function resolveKey(o: PollStacksOptions, a: EventAction): Promise<{ key?: string; run?: string }> {
  const f = o.ledger.fired[a.key];
  if (f === undefined) return { key: a.key };
  const gone = a.event !== 'checks_failed' && f.runId !== '' && !(await o.runExists(f.runId));
  if (!gone) return { run: f.runId };
  delete o.ledger.fired[a.key];
  return { key: a.key };
}

async function runLive(home: string, runId: string): Promise<boolean> {
  if (runId === '') return false;
  try {
    const { status } = await loadState(runDir(home, runId));
    return status === 'running' || status === 'paused';
  } catch {
    return false;
  }
}

async function act(
  o: PollStacksOptions, dir: string, stack: StackFile, obs: StackObservation, a: Exclude<StackAction, EventAction>, live: boolean,
  blocked: boolean,
): Promise<void> {
  const who = `stack of run ${stack.parent}`;
  switch (a.kind) {
    case 'end':
      if (a.reason === 'merged' && o.spec.board !== undefined) {
        // a crash before the update below repeats the end next poll, and the move is then a no-op
        const { warnings } = await moveCard({
          gh: o.gh, runDir: dir, repo: stack.repo, issue: stack.issue, ticket: stack.ticket, pipeline: o.spec.name,
          board: o.spec.board, event: 'merged', now: () => o.now,
        });
        for (const w of warnings) o.log(`${who}: board: ${w}`);
      }
      await updateStack(dir, (s) => ({ ...s, followed: false, reason: a.reason }));
      o.log(`${who} ended: ${a.reason}`);
      return;
    case 'mark-closed': {
      const next = await updateStack(dir, (s) => ({
        ...s, prs: s.prs.map((p) => (p.k === a.k ? { ...p, state: 'closed' as const } : p)), repair: { ...s.repair, render: true },
      }));
      // retargets owed from before wait for no live run
      await repair(o, dir, next, obs, { retarget: !live });
      return;
    }
    case 'fold': {
      const merged = stack.prs.find((p) => p.k === a.merged)!.number;
      const into = stack.prs.find((p) => p.k === a.into)!;
      const keptHead = obs.prs[into.number!]!.headRefOid;
      const next = await updateStack(dir, (s) => {
        const gone = s.prs.find((p) => p.number === merged);
        // folded already (by an earlier poll that failed after writing)
        if (gone === undefined) return s;
        const retarget: { number: number; base: string }[] = [];
        const prs = s.prs
          .filter((p) => p !== gone)
          .map((p) => {
            if (p.number === into.number) return { ...p, head: keptHead };
            if (p.k < gone.k) return p;
            const moved = { ...p, k: p.k - 1 };
            if (p.k !== gone.k + 1) return moved;
            if (p.number !== undefined) retarget.push({ number: p.number, base: into.branch });
            return { ...moved, base: into.branch };
          });
        // what GitHub is owed is recorded with the change, so a failure below is repaired on the next poll
        const owed: StackRepair = { ...s.repair, render: true, ...(retarget.length > 0 ? { retarget: [...(s.repair?.retarget ?? []), ...retarget] } : {}) };
        // a question about a closed PR above the merged one follows its PR to the new position
        const ask = s.closedAsk;
        const closedAsk = ask !== undefined && ask.k > gone.k ? { closedAsk: { ...ask, k: ask.k - 1 } } : {};
        return { ...s, prs, repair: owed, ...closedAsk };
      });
      // gh only once the lock is released (a fold runs only with no live run)
      await repair(o, dir, next, obs, { retarget: true });
      o.log(`${who}: PR #${merged} was merged into PR #${into.number}; the stack has ${next.prs.length} PRs now`);
      return;
    }
    case 'ask-closed': {
      const closed = stack.prs.find((p) => p.k === a.k)!;
      const above = [...stack.prs]
        .sort((x, y) => x.k - y.k)
        .filter((p) => p.k > a.k && p.number !== undefined && obs.prs[p.number]?.state === 'OPEN')
        .map((p) => p.number!);
      const round = stack.closedRounds?.[closed.number!] ?? 0;
      const found = await o.gh.findComment(stack.repo, stack.issue, stackClosedMarker(stack.parent, closed.number!, round));
      let ask: { commentUrl: string; at: string };
      if (found !== undefined) ask = { commentUrl: found.url, at: found.createdAt };
      else {
        const body = closedAskBody({ parent: stack.parent, k: a.k, n: stack.prs.length, closed: closed.number!, above, base: stack.base, issue: stack.issue, round });
        const file = await bodyFile(dir, `closed-${closed.number}.md`, body);
        const url = await o.gh.comment(stack.repo, stack.issue, file);
        // GitHub's time, which answers are compared with
        const posted = await o.gh.findComment(stack.repo, stack.issue, stackClosedMarker(stack.parent, closed.number!, round));
        ask = posted !== undefined ? { commentUrl: posted.url, at: posted.createdAt } : { commentUrl: url, at: o.now.toISOString() };
      }
      await updateStack(dir, (s) => ({ ...s, closedAsk: { k: a.k, number: closed.number!, ...ask } }));
      o.log(`${who}: PR #${closed.number} was closed without merging; asked on #${stack.issue}`);
      return;
    }
    case 'wait-closed': {
      const ask = stack.closedAsk!;
      const approvers = new Set((await o.approvers()).map((x) => x.toLowerCase()));
      const since = Date.parse(ask.at);
      const skipped = new Set(ask.skipped ?? []);
      const commands = (await o.gh.issue(stack.repo, stack.issue)).comments
        .filter((c) => Date.parse(c.createdAt) > since && (ask.consumed === undefined || c.id > ask.consumed) && approvers.has(c.author.toLowerCase()))
        .map((c) => ({ id: c.id, cmd: parseStackCommand(c.body) }))
        .filter((x) => x.cmd !== undefined && (x.cmd.runId === undefined ? !skipped.has(x.id) : x.cmd.runId === stack.parent));
      // an answer naming no run while another stack on the ticket asks too could be meant for either: skipped for
      // good (that stack may stop asking later, and the answer still was not meant for this one for sure)
      let taken = commands;
      const bare = commands.filter((x) => x.cmd!.runId === undefined);
      if (bare.length > 0 && (await otherClosedAsks(o.home, o.repo, stack.issue, stack.parent)).length > 0) {
        taken = commands.filter((x) => x.cmd!.runId !== undefined);
        const ids = bare.map((x) => x.id);
        await updateStack(dir, (s) =>
          s.closedAsk === undefined ? s : { ...s, closedAsk: { ...s.closedAsk, skipped: [...(s.closedAsk.skipped ?? []), ...ids] } },
        );
        for (const x of bare) {
          const a = x.cmd!.answer;
          o.log(`${who}: /percolator stack ${a} on #${stack.issue} names no run, and another stack waits for an answer there too; answer with /percolator stack ${stack.parent} ${a}`);
        }
      }
      // the latest answer decides: a newer one supersedes an older one that keeps failing
      const answered = taken.at(-1);
      if (answered === undefined) return;
      const answer = answered.cmd!.answer;
      // replan starts a run of the pipeline without a `pr` input, which prepareRun refuses beside any live run on
      // the ticket (a promote gate waiting too): it waits for none, instead of failing on every poll; a run it
      // prepared before (its launch failed) is live itself, and is launched rather than waited for
      if (answer === 'replan' && live && !(await replanPrepared(o.home, stack))) return;
      if (blocked && answer !== 'replan') return;
      try {
        const said = await answerClosed({ deps: o.deps, runDir: dir, stack, answer });
        o.log(`${who}: ${answer}: ${said}`);
      } catch (err) {
        if (!(err instanceof AnswerRefused)) throw err;
        // a retry cannot fix it: the answer is consumed, so a corrected one after it is read
        await updateStack(dir, (s) => (s.closedAsk === undefined ? s : { ...s, closedAsk: { ...s.closedAsk, consumed: answered.id } }));
        o.log(`${who}: ${answer}: ${err.message}; answer again with another command on #${stack.issue}`);
      }
      return;
    }
  }
}

/**
 * Does the GitHub work stack.json says is owed (retargets unless `can.retarget` is false, then every open body) and
 * records what is left. A retarget whose PR is no longer open, or no longer recorded on that base, is dropped
 * first. Each gh call is idempotent, so a failure leaves the rest owed for the next poll.
 */
async function repair(o: PollStacksOptions, dir: string, stack: StackFile, obs: StackObservation, can: { retarget: boolean }): Promise<void> {
  const owed = stack.repair;
  if (owed === undefined) return;
  const wanted = (r: { number: number; base: string }): boolean =>
    obs.prs[r.number]?.state === 'OPEN' && stack.prs.some((p) => p.number === r.number && p.base === r.base);
  const retarget = (owed.retarget ?? []).filter(wanted);
  const left = (render: boolean, rest: { number: number; base: string }[]): StackRepair | undefined =>
    render || rest.length > 0 ? { ...(rest.length > 0 ? { retarget: rest } : {}), ...(render ? { render: true as const } : {}) } : undefined;
  const save = (r: StackRepair | undefined) =>
    updateStack(dir, (s) => {
      const { repair: _old, ...rest } = s;
      return r === undefined ? rest : { ...rest, repair: r };
    });
  if (retarget.length !== (owed.retarget ?? []).length) await save(left(owed.render === true, retarget));
  if (can.retarget) for (const r of retarget) await o.gh.retargetPr(stack.repo, r.number, r.base);
  if (owed.render === true) await renderBodies(o, dir, stack, obs);
  await save(left(false, can.retarget ? [] : retarget));
}

/**
 * Whether the stack was cut before the watcher started (no start time: yes): its `cutAt`, which no later write
 * changes; for a file written before `cutAt` existed, stack.json's birthtime (its mtime where the filesystem keeps none),
 * only an approximation since every atomic write makes a new file.
 */
async function cutBefore(dir: string, stack: StackFile, started: Date | undefined): Promise<boolean> {
  if (started === undefined) return true;
  const cut = stack.cutAt !== undefined ? Date.parse(stack.cutAt) : NaN;
  const at = Number.isNaN(cut)
    ? await fs.stat(path.join(dir, 'stack.json')).then((st) => (st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs), () => 0)
    : cut;
  return at < started.getTime();
}

/** Every open PR's body with the stack as it is now and the description its run saved in the parent. */
async function renderBodies(o: PollStacksOptions, dir: string, stack: StackFile, obs: StackObservation): Promise<void> {
  const prs = [...stack.prs].sort((x, y) => x.k - y.k);
  for (const pr of prs) {
    if (pr.number === undefined || obs.prs[pr.number]?.state !== 'OPEN') continue;
    const body = stackPrBody({
      issue: stack.issue,
      k: pr.k,
      n: prs.length,
      parent: stack.parent,
      prs: prs.map((p) => ({ title: p.title, ...(p.url !== undefined ? { url: p.url } : {}) })),
      rest: await readPrDescription(dir, pr.number),
    });
    await o.gh.editPr(stack.repo, pr.number, await bodyFile(dir, `pr-body-${pr.number}.md`, body));
  }
}

async function bodyFile(dir: string, name: string, text: string): Promise<string> {
  const file = path.join(dir, 'stack-watch', name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, text);
  return file;
}
