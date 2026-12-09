import fs from 'node:fs/promises';
import path from 'node:path';
import type { NodeOutcome } from '../engine/runtime.ts';
import { promoteFile } from '../run/meta.ts';
import type { PromoteWaiting } from '../run/meta.ts';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { defineExit } from '../tracker/exits/define.ts';
import type { Gh } from '../tracker/gh.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { updateStackPr } from './file.ts';
import { eventPr, readRebaseFile } from './rebase.ts';

export type StackPromoteOptions = {
  gh: Gh;
  /** the run's gate (githubGate): asks on the ticket, answered by an approver's comment or perc approve */
  gate: StepHandler;
  home: string;
  runDir: string;
  repo: string;
  inputs: Record<string, string>;
  /** the event run's id, recorded as the PR's promoteRun while it asks */
  runId: string;
  /** `stack.promote` of the stack's parent pipeline (named in stack.json), default ask */
  promote: (stackPipeline: string) => 'ask' | 'auto';
};

const textOf = async (file: string): Promise<string> => (await fs.readFile(file, 'utf8')).trim();

/**
 * `stack.promote`: readies the draft PR of the run's `pr` input once it is the bottom of its stack (it targets the
 * stack base). With promote `ask` it asks first through the run's gate on the ticket; a reject keeps the draft and
 * still passes (the stack records `declined`, so the watcher does not ask again). A PR that is merged, closed,
 * already ready, not at the bottom, or declined on an earlier ask is left as it is.
 */
export function stackPromote(o: StackPromoteOptions): StepHandler {
  return async (step, ctx, io) => {
    // what the gate returns or throws when it did not decide goes back unchanged: an escalation (the run waits on
    // resume) or a stopped driver
    let undecided: NodeOutcome | undefined;
    let thrown: { err: unknown } | undefined;
    const exit = defineExit('stack.promote', o.runDir, async () => {
      const found = await eventPr(o);
      if ('error' in found) return { escalate: found.error };
      const { stack, pr } = found;
      const n = pr.number;
      // nothing left to ask: an ask an earlier attempt recorded would make the watcher wait on it, or ask again
      const stays = async (why: string) => {
        await fs.rm(promoteFile(o.runDir), { force: true });
        if (pr.promote === 'asked') await updateStackPr(found.runDir, pr.k, { promote: undefined, promoteRun: undefined });
        return { write: { promoted: `PR #${n} stays as it is: ${why}` } };
      };

      const view = await o.gh.prView(stack.repo, n);
      if (view.state !== 'OPEN') return stays(view.state === 'MERGED' ? 'it is merged' : 'it is closed');
      // open now, though the rebase step saw it merged or closed (reopened since)
      if ((await readRebaseFile(o.runDir))?.skip === true) return stays('the rebase step skipped it');
      if (!view.isDraft) return stays('it is already ready');
      if (view.baseRefName !== stack.base) return stays('it is not at the bottom of the stack');
      // owner answer 7: a reject is final; only the owner readies it, on GitHub
      if (pr.promote === 'declined') return stays('the owner declined it on an earlier ask; mark it ready on GitHub to open it for review');

      if (o.promote(stack.pipeline) === 'auto') {
        await o.gh.readyPr(stack.repo, n);
        await updateStackPr(found.runDir, pr.k, { state: 'ready', promote: 'approved' });
        return { write: { promoted: `PR #${n} is ready for review` } };
      }

      await updateStackPr(found.runDir, pr.k, { promote: 'asked', promoteRun: o.runId });
      const waiting: PromoteWaiting = { number: n, stepId: step.id };
      await writeFileAtomic(promoteFile(o.runDir), `${JSON.stringify(waiting, null, 2)}\n`);
      // the gate's approval.md / findings.md go to its own dir, never into the exit's outputs
      const gateDir = path.join(io.stepDir, 'gate');
      let decided: NodeOutcome;
      try {
        decided = await o.gate(step, ctx, { ...io, outputsDir: gateDir, ask: `Approving marks PR #${n} ready for review.` });
      } catch (err) {
        thrown = { err };
        return { write: {} };
      }
      if (decided.status !== 'pass' && decided.status !== 'fail') {
        undecided = decided;
        return { write: {} };
      }
      await fs.rm(promoteFile(o.runDir), { force: true });
      if (decided.status === 'fail') {
        await updateStackPr(found.runDir, pr.k, { promote: 'declined' });
        return { write: { promoted: `PR #${n} stays a draft: ${await textOf(path.join(gateDir, 'findings.md'))}` } };
      }
      await o.gh.readyPr(stack.repo, n);
      await updateStackPr(found.runDir, pr.k, { state: 'ready', promote: 'approved' });
      return { write: { promoted: `PR #${n} is ready for review (${await textOf(path.join(gateDir, 'approval.md'))})` } };
    });
    const outcome = await exit(step, ctx, io);
    if (thrown !== undefined) throw thrown.err;
    return undecided ?? outcome;
  };
}
