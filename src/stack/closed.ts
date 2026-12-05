import fs from 'node:fs/promises';
import path from 'node:path';
import { isFinished, loadState } from '../engine/state.ts';
import { newRunId, readRunMeta } from '../run/meta.ts';
import type { RunMeta } from '../run/meta.ts';
import { launchDriver, prepareRun } from '../run/prepare.ts';
import type { DriverDeps } from '../run/prepare.ts';
import { validate } from '../validate.ts';
import { runDir as runDirOf } from '../workspace/run-dir.ts';
import { readStack, readStackSeen, seenGone, updateStack } from './file.ts';
import type { StackFile, StackPr, StackSeen } from './file.ts';

/** An answer that cannot be carried out however often it is tried (the state it needs is gone); the watcher reads it once. */
export class AnswerRefused extends Error {}

export type ClosedAnswer = 'onto-base' | 'drop' | 'replan';

/** Whether a PR is still open: it has a number, is neither merged, closed nor dropped, and the watcher did not see it merged or closed. */
const isOpen = (p: StackPr, seen: StackSeen | undefined): boolean =>
  p.number !== undefined && p.state !== 'merged' && p.state !== 'closed' && p.dropped !== true && !seenGone(seen, p.number);

/** The PRs above PR `k` that are still open. */
const openAbove = (s: StackFile, k: number, seen: StackSeen | undefined) => s.prs.filter((p) => p.k > k && isOpen(p, seen));

/** Whether the run a replan answer starts (recorded in `closedAsk.replan`) was prepared: its run.json exists. */
export async function replanPrepared(home: string, stack: StackFile): Promise<boolean> {
  const id = stack.closedAsk?.replan;
  if (id === undefined) return false;
  return fs.access(path.join(runDirOf(home, id), 'run.json')).then(() => true, () => false);
}

/**
 * Applies the owner's answer to a stack whose PR was closed without merging. Every step is resume-safe: a PR
 * already closed is not closed again, and `closedAsk` stays until the answer is carried out, so answering again
 * after a failure (a live run on the ticket, a crash) only redoes what is left.
 */
export async function answerClosed(o: { deps: DriverDeps; runDir: string; stack: StackFile; answer: ClosedAnswer }): Promise<string> {
  const { deps, runDir } = o;
  const stack = (await readStack(runDir)) ?? o.stack;
  const ask = stack.closedAsk;
  if (ask === undefined) {
    throw new Error(
      `the stack of run ${stack.parent} is not waiting for an answer about a closed PR; perc status ${stack.parent} shows it`,
    );
  }
  const seen = await readStackSeen(runDir);
  const above = openAbove(stack, ask.k, seen);

  if (o.answer === 'onto-base') {
    const first = above[0];
    if (first === undefined) {
      throw new AnswerRefused(
        `the stack of run ${stack.parent} has no open PR above #${ask.number} to move; perc status ${stack.parent} shows it`,
      );
    }
    // everything that can throw comes before the change, so a failure leaves the ask for another try
    const meta = await readRunMeta(runDir);
    const v = await validate({ configFile: meta.configFile, cwd: meta.repoRoot, home: deps.home, profile: meta.profile, pipeline: stack.pipeline });
    const merged = v.pipeline.stack?.on?.merged;
    const below = stack.prs.filter((p) => p.k < ask.k && isOpen(p, seen)).at(-1);
    await updateStack(runDir, (s) => {
      const { closedAsk: _gone, ...rest } = s;
      return { ...rest, prs: s.prs.map((p) => (p.k === ask.k ? { ...p, dropped: true as const } : p)) };
    });
    const goes = `PR #${first.number} goes onto ${below?.branch ?? stack.base} on perc watch's next poll`;
    return merged === undefined ? goes : `${goes} (or: perc run ${stack.ticket} --pipeline ${merged} --input pr=${first.url})`;
  }

  const reason = o.answer === 'drop' ? 'dropped' : 'replanned';
  const comment = `Closed by Percolator: PR #${ask.number} below it was closed without merging (${o.answer} chosen on #${stack.issue}).`;
  const closed: number[] = [];
  for (const p of above) {
    await deps.gh.closePr(stack.repo, p.number!, comment);
    closed.push(p.number!);
    await updateStack(runDir, (s) => ({ ...s, prs: s.prs.map((x) => (x.k === p.k ? { ...x, state: 'closed' as const } : x)) }));
  }
  if (o.answer === 'drop') {
    await updateStack(runDir, (s) => {
      const { closedAsk: _gone, ...rest } = s;
      return { ...rest, followed: false, reason };
    });
    return `closed ${closed.map((n) => `#${n}`).join(', ') || 'no PR'}; the stack of run ${stack.parent} is no longer followed`;
  }
  // replan: the stack stays followed and asking until the new run is launched, so a refusal (a live run) or a
  // failed launch loses nothing and answering again only redoes what is left. The new run's id is recorded before
  // it is prepared, so answering again prepares or launches that run instead of starting a second one.
  let id = ask.replan;
  if (id === undefined) {
    const replan = newRunId({ issue: stack.issue, pipeline: stack.pipeline }, (deps.now ?? (() => new Date()))());
    await updateStack(runDir, (s) => (s.closedAsk === undefined ? s : { ...s, closedAsk: { ...s.closedAsk, replan } }));
    id = replan;
  }
  let started: RunMeta;
  if (await replanPrepared(deps.home, { ...stack, closedAsk: { ...ask, replan: id } })) {
    started = await readRunMeta(runDirOf(deps.home, id));
  } else {
    const meta = await readRunMeta(runDir);
    started = await prepareRun(
      { ticket: stack.ticket, pipeline: stack.pipeline, repoDir: meta.repoRoot, configFile: meta.configFile, profile: meta.profile, runId: id },
      deps,
    );
  }
  // launched already (perc stopped before the ask was cleared), or already done: nothing to launch
  const driving = (await deps.hc.get(started.driver))?.state === 'live';
  const done = isFinished((await loadState(runDirOf(deps.home, id))).status);
  if (!driving && !done) await launchDriver(started, deps);
  await updateStack(runDir, (s) => {
    const { closedAsk: _gone, ...rest } = s;
    return { ...rest, followed: false, reason };
  });
  return `started run ${started.runId}`;
}
