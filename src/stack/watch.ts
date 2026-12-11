import fs from 'node:fs/promises';
import path from 'node:path';
import type { PipelineSpec } from '../config/pipelines.ts';
import type { StackEventKey } from '../config/schema.ts';
import { runEnded, runLive } from '../run/meta.ts';
import type { DriverDeps } from '../run/prepare.ts';
import type { Gh } from '../tracker/gh.ts';
import { stackClosedMarker } from '../tracker/markers.ts';
import { writeFileAtomic } from '../util/fs.ts';
import type { Ledger } from '../watch/ledger.ts';
import type { Firing } from '../watch/poll.ts';
import { closedAskBody, parseStackCommand } from './body.ts';
import { answerClosed, replanPrepared } from './closed.ts';
import { handledMerges, observeStack, stackActions } from './events.ts';
import type { StackAction, StackEvent, StackObservation } from './events.ts';
import { followedStacks, otherClosedAsks, readStackSeen, updateStack, updateStackPr, writeStackSeen } from './file.ts';
import type { PendingEvent, StackFile, StackPr, StackPrState } from './file.ts';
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
  /** the broken stack.json files already logged (keep one per watcher process); default: log each on every poll */
  logged?: Set<string>;
  /**
   * When this watcher started: a stack opened before it and never polled successfully seeds its failed checks; one
   * opened after it never does. Default: every stack counts as opened before.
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
 * What a `stack` trigger does on each poll: for every followed stack of `spec` whose PRs are opened, observe it,
 * record what it is waiting for (`stack-seen.json`), and act on the first of its actions nothing blocks: end it, ask
 * about a PR closed without merging (or carry out the answer), mark the top PR closed, or return the firing that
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
    // set up but not opened yet (stack.open has not run): no PR to watch
    if (f.stack.prs.every((p) => p.state === 'local')) continue;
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
  const keyPrefix = `stack:${o.repo}:${o.spec.name}:${stack.parent}`;
  const handled = await handledMerges(o.ledger.fired, keyPrefix, (id) => runEnded(o.home, id, o.runExists));
  const actions = stackActions({ stack, obs, keyPrefix, handled, ...(on.closed !== undefined ? { closed: on.closed } : {}) });
  const pipelineOf = (e: StackEvent): string | undefined => on[ON_KEY[e]];
  const prOf = (k: number): StackPr => stack.prs.find((p) => p.k === k)!;
  const at = o.now.toISOString();
  // a stack the watcher found already opened, and never polled successfully, seeds its failed checks whatever the
  // repo's poll is; one opened while the watcher runs acts on every failure it finds
  const first = o.first || ((await readStackSeen(dir))?.seeded !== true && openedBefore(stack, o.watchStarted));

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
  // one event run per stack: a live run on any of its PRs (one waiting at a promote gate too) holds back every event
  let stackBlocked = false;
  for (const p of stack.prs) if (!stackBlocked && p.number !== undefined) stackBlocked = await blocks(p.number);
  for (const a of actions) {
    if (a.kind === 'event') {
      // held back, but what the stack does without a run (below) still goes on
      if (stackBlocked) continue;
      const p = prOf(a.k);
      const { key } = keys.get(a)!;
      const pipeline = pipelineOf(a.event);
      if (key === undefined || pipeline === undefined) continue;
      return {
        key,
        pipeline,
        ticket: stack.ticket,
        inputs: { pr: p.url ?? obs.prs[p.number!]!.url },
        trigger: { kind: 'stack', detail: a.detail, event: a.event },
      };
    }
    if (a.kind === 'record-head') {
      // seen, never head: head stays perc's last push, which the next carry and loss check start from; a run on
      // the stack pushes and records every layer itself, so the head is left to it
      if (!stackBlocked) await updateStackPr(dir, a.k, { seen: a.head });
      continue;
    }
    // a replan's run prepared but not launched blocks the ticket itself, so its answer is still read (and only a
    // replan answer is carried out)
    const replanning = a.kind === 'wait-closed' && (await replanPrepared(o.home, stack));
    if (ticketBlocked && !replanning) return undefined;
    await act(o, dir, stack, obs, a, live, ticketBlocked);
    return undefined;
  }
  return undefined;
}

/**
 * Writes into stack.json each PR state GitHub shows merged or closed that the file does not say yet, and a PR
 * recorded closed that GitHub shows open again (draft or ready as it shows; a merged PR never reopens), in one write
 * and only when something changed, so `perc status`, `perc delete` and `perc stack` read them without a watcher. A
 * closed PR with no open PR above it (the top) is left to its mark-closed action, even on a poll that stops before
 * that action runs (an answer awaited).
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

async function act(
  o: PollStacksOptions, dir: string, stack: StackFile, obs: StackObservation, a: Exclude<StackAction, EventAction>, live: boolean,
  blocked: boolean,
): Promise<void> {
  const who = `stack of run ${stack.parent}`;
  switch (a.kind) {
    case 'end':
      await updateStack(dir, (s) => ({ ...s, followed: false, reason: a.reason }));
      o.log(`${who} ended: ${a.reason}`);
      return;
    case 'mark-closed':
      await updateStack(dir, (s) => ({ ...s, prs: s.prs.map((p) => (p.k === a.k ? { ...p, state: 'closed' as const } : p)) }));
      return;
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
        const body = closedAskBody({ parent: stack.parent, k: a.k, n: stack.prs.length, closed: closed.number!, above, issue: stack.issue, round });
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
        .filter((c) => Date.parse(c.createdAt) > since && approvers.has(c.author.toLowerCase()))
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
      const said = await answerClosed({ deps: o.deps, runDir: dir, stack, answer });
      o.log(`${who}: ${answer}: ${said}`);
      return;
    }
  }
}

/** Whether the stack's PRs were opened before the watcher started (no start time, or no `openedAt`: yes). */
function openedBefore(stack: StackFile, started: Date | undefined): boolean {
  if (started === undefined || stack.openedAt === undefined) return true;
  const at = Date.parse(stack.openedAt);
  return Number.isNaN(at) || at < started.getTime();
}

async function bodyFile(dir: string, name: string, text: string): Promise<string> {
  const file = path.join(dir, 'stack-watch', name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, text);
  return file;
}
