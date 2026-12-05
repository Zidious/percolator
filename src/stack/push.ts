import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { escalate } from '../tracker/exits/latest.ts';
import { stackFailure, updateStackPr } from './file.ts';
import { cliStackGit } from './git.ts';
import { passWith, readRebaseFile, sha7, stackOfPr, writeRebaseFile } from './rebase.ts';
import type { StackEventOptions } from './rebase.ts';

/**
 * `stack.push`: pushes the run's PR branch (input `pr`) with a lease on the head it was built from and records `head`
 * and `onto` in stack.json so the event that started the run stops firing. After a restack it also retargets the PR to
 * the branch it was restacked onto (when GitHub did not) and records it as `base`; any other push keeps the recorded
 * base, so a PR below merged meanwhile still fires its `merged` restack. Never pushes a rebase or cherry-pick still in progress; pushes nothing when origin already has HEAD.
 */
export function stackPush(o: StackEventOptions): StepHandler {
  const git = o.git ?? cliStackGit;
  const wt = o.worktree;
  return async (_step, _ctx, io) => {
    try {
      const found = await stackOfPr('stack.push', o);
      if ('status' in found) return found;
      const { stack, pr } = found;
      const n = pr.number;
      const busy = await git.inProgress(wt);
      if (busy !== undefined) {
        return escalate(`stack.push: a ${busy} is still in progress in ${wt} (PR #${n}); finish it (git ${busy} --continue) or abort it, then perc resume ${o.runId}`);
      }
      const file = await readRebaseFile(o.runDir);
      if (file?.skip === true) return passWith(io, o.runDir, o.runId, { pushed: 'nothing to push' });

      const view = await o.gh.prView(stack.repo, n);
      const restacked = (file?.state === 'rebased' || file?.state === 'conflicts') && file.from !== undefined && file.newBase !== undefined;
      const onto = restacked ? file.newBase : pr.onto;
      const head = await git.revParse(wt, 'HEAD');
      if (head === undefined) return escalate(`stack.push: ${wt} has no HEAD commit (PR #${n}); check the worktree, then perc resume ${o.runId}`);
      // a resume after the push went through: origin already has HEAD; a lease (or the foreign-commits check) would read it as someone else's push
      if ((await git.remoteHead(wt, pr.branch)) !== head) {
        let lease: string;
        if (restacked) {
          lease = file.from!;
        } else {
          // no restack in this run: the lease is the PR's head as the run started from it (the run's base)
          const start = await git.mergeBase(wt, 'HEAD', o.base);
          if (start !== pr.head && start !== file?.accepted && view.isDraft) {
            await writeRebaseFile(o.runDir, { number: n, k: pr.k, accepted: start });
            return escalate(
              `stack.push: ${pr.branch} of PR #${n} has commits Percolator did not push (at ${sha7(start)}, expected ${sha7(pr.head)}); check them, then perc resume ${o.runId} to push on top of them`,
            );
          }
          lease = start;
        }
        const pushed = await git.pushLease(wt, pr.branch, lease);
        if (typeof pushed === 'object') {
          // origin refused it for its own reasons: a new run would be refused the same way
          return escalate(
            `stack.push: origin refused the push to ${pr.branch} (PR #${n}): ${pushed.refused}; let Percolator push to that branch (branch protection or a hook), then perc resume ${o.runId}`,
          );
        }
        if (pushed === 'lease-failed') {
          // a resume would take the same lease again: only a new run, started from origin's head, keeps their commits
          return escalate(
            `stack.push: someone pushed to ${pr.branch} (PR #${n}) since Percolator read it, so a resume would fail again; perc delete ${o.runId}, and the next run on PR #${n} builds on their commits (perc watch starts it again for any event but a failed check)`,
          );
        }
      }
      const base = restacked ? (file.baseBranch ?? pr.base) : pr.base;
      if (restacked && view.baseRefName !== base) await o.gh.retargetPr(stack.repo, n, base);
      await updateStackPr(found.runDir, pr.k, { head, base, ...(onto !== undefined ? { onto } : {}) });
      return passWith(io, o.runDir, o.runId, { pushed: `${pr.branch} at ${sha7(head)}` });
    } catch (err) {
      return escalate(`stack.push: ${stackFailure(err, o.runId)}`);
    }
  };
}
