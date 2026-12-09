import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { escalate } from '../tracker/exits/latest.ts';
import { GhStackError } from '../tracker/gh-stack.ts';
import { stackFailure, updateStackPr } from './file.ts';
import { cliStackGit } from './git.ts';
import { lostCommits } from './guard.ts';
import { carryPhase, headBelow, openLayers, passWith, readRebaseFile, sha7, stackOfPr } from './rebase.ts';
import type { StackEventOptions } from './rebase.ts';

/**
 * `stack.push`: pushes the stack of the run's PR (input `pr`) with one `gh stack push` (carrying first what someone
 * else pushed, as stack.rebase does, when the run has no stack.rebase), then checks that no open layer
 * (every one, lower ones too) lost a commit origin had before, and records each layer's head in stack.json so the event that started
 * the run stops firing. Never pushes a rebase or cherry-pick still in progress, nor a restack stack.rebase skipped.
 */
export function stackPush(o: StackEventOptions): StepHandler {
  const git = o.git ?? cliStackGit;
  const wt = o.worktree;
  return async (_step, _ctx, io) => {
    try {
      const found = await stackOfPr('stack.push', o);
      if ('status' in found) return found;
      const { stack, pr } = found;
      const busy = await git.inProgress(wt);
      if (busy !== undefined) {
        const how = busy === 'rebase' ? 'gh stack rebase --continue' : 'git cherry-pick --continue';
        return escalate(`stack.push: a ${busy} is still in progress in ${wt} (PR #${pr.number}); finish it (${how}) or abort it, then perc resume ${o.runId}`);
      }
      const file = await readRebaseFile(o.runDir);
      if (file?.skip === true) return passWith(io, o.runDir, o.runId, { pushed: 'nothing to push' });

      const layers = openLayers(stack);
      if (file === undefined) {
        // no stack.rebase in this run (stack-checks): nothing carried what someone pushed meanwhile, so carry it here
        const carry = await carryPhase({ git, wt, runDir: o.runDir, runId: o.runId, stack, pr }, layers, 'stack.push');
        if ('status' in carry) return carry;
        const lowest = carry.carriedOnto[0];
        if (lowest !== undefined) {
          // the layers above a layer that took carried commits are still on its old head: restack them onto it
          try {
            await o.ghStack.rebase(wt, { upstack: true, branch: lowest.branch });
          } catch (err) {
            if (!(err instanceof GhStackError) || err.kind !== 'conflict') throw err;
            return escalate(
              `stack.push: restacking the layers above ${lowest.branch} onto the commits carried to it conflicts in ${wt}; finish it with GIT_EDITOR=true gh stack rebase --continue or abort it (gh stack rebase --abort), then perc resume ${o.runId}`,
            );
          }
        }
      }
      await git.fetch(wt);
      const before: Record<string, string> = {};
      for (const layer of layers) {
        const head = await git.remoteHead(wt, layer.branch);
        if (head !== undefined) before[layer.branch] = head;
      }
      await o.ghStack.push(wt);
      await git.fetch(wt);
      for (const layer of layers) {
        if (before[layer.branch] === undefined) continue;
        const since = headBelow(stack, layer, file?.before);
        const lost = await lostCommits(git, wt, {
          branch: layer.branch,
          before: before[layer.branch]!,
          trunk: stack.base,
          // stack.json's head is what perc last pushed: carrying and restacking never change it, only this push does
          ...(layer.head !== undefined ? { head: layer.head } : {}),
          ...(since !== undefined ? { since } : {}),
        });
        if (lost.length > 0) {
          return escalate(
            `stack.push: the push to ${layer.branch} (PR #${layer.number}) dropped ${lost.map(sha7).join(', ')} that were on GitHub; restore them, then perc resume ${o.runId}`,
          );
        }
      }
      const pushed: string[] = [];
      for (const layer of layers) {
        const head = await git.revParse(wt, layer.branch);
        if (head === undefined) return escalate(`stack.push: ${wt} has no branch ${layer.branch}; check the stack with gh stack view, then perc resume ${o.runId}`);
        await updateStackPr(found.runDir, layer.k, { head });
        pushed.push(`${layer.branch} at ${sha7(head)}`);
      }
      return passWith(io, o.runDir, o.runId, { pushed: pushed.join('\n') });
    } catch (err) {
      return escalate(`stack.push: ${stackFailure(err, o.runId)}`);
    }
  };
}
