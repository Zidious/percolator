import fs from 'node:fs/promises';
import path from 'node:path';
import type { NodeOutcome } from '../engine/runtime.ts';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { escalate } from '../tracker/exits/latest.ts';
import { GhStackError } from '../tracker/gh-stack.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { stackFailure, updateStackPr } from './file.ts';
import type { StackPr } from './file.ts';
import { cliStackGit } from './git.ts';
import type { StackGit } from './git.ts';
import { lostCommits } from './guard.ts';
import { carryPhase, headBelow, openLayers, passWith, readRebaseFile, sha7, stackOfPr } from './rebase.ts';
import type { StackEventOptions } from './rebase.ts';

/** `<event run dir>/stack-push.json`: each open layer's head on origin just before gh stack push (`before`). */
const PUSH_FILE = 'stack-push.json';

async function readPushMarker(runDir: string): Promise<{ before: Record<string, string> } | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(runDir, PUSH_FILE), 'utf8')) as { before: Record<string, string> };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Whether the gh stack push the marker was written for reached origin: some layer's head there moved off `before`
 * onto the local branch. A push that failed before pushing leaves origin as it was, or as someone else pushed it.
 */
async function pushLanded(git: StackGit, wt: string, layers: StackPr[], before: Record<string, string>): Promise<boolean> {
  await git.fetch(wt);
  for (const layer of layers) {
    const remote = await git.remoteHead(wt, layer.branch);
    if (remote !== undefined && remote !== before[layer.branch] && remote === (await git.revParse(wt, layer.branch))) return true;
  }
  return false;
}

/**
 * Restacks, from the lowest open layer whose layer above does not contain its head, every layer above it, onto the
 * local heads and never onto the trunk (moving onto the trunk is stack-restack's job): a carry, or a fix committed
 * on a lower layer, or such a restack aborted by the owner, leaves the layers above on its old head. Undefined when
 * nothing needed it or it went through, else the escalation.
 */
async function restackOffBelow(o: StackEventOptions, git: StackGit, layers: StackPr[]): Promise<NodeOutcome | undefined> {
  const wt = o.worktree;
  for (let i = 1; i < layers.length; i++) {
    const below = layers[i - 1]!;
    const lower = await git.revParse(wt, below.branch);
    const upper = await git.revParse(wt, layers[i]!.branch);
    if (lower === undefined || upper === undefined || (await git.isAncestor(wt, lower, upper))) continue;
    try {
      await o.ghStack.rebase(wt, { upstack: true, branch: below.branch, noTrunk: true });
    } catch (err) {
      if (!(err instanceof GhStackError) || err.kind !== 'conflict') throw err;
      return escalate(
        `stack.push: restacking the layers above ${below.branch} onto it conflicts in ${wt}; finish it with GIT_EDITOR=true gh stack rebase --continue or abort it (gh stack rebase --abort), then perc resume ${o.runId}`,
      );
    }
    return undefined;
  }
  return undefined;
}

/**
 * `stack.push`: pushes the stack of the run's PR (input `pr`) with one `gh stack push` (carrying first what someone
 * else pushed, as stack.rebase does, and restacking the layers above any layer they are off, when the run has no
 * stack.rebase), then checks that no open layer (every one, lower ones too) lost a commit origin had before, and
 * records each layer's head in stack.json so the event that started the run stops firing. A resume after its gh stack
 * push reached origin carries only what arrived on top of that push, and checks against what origin had before it
 * (stack-push.json). Never pushes a rebase or cherry-pick still in progress, nor a restack stack.rebase skipped.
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
      const marker = await readPushMarker(o.runDir);
      // a resume after gh stack push pushed: origin has perc's own push, which a carry would take for a force-push
      const landed = marker !== undefined && (await pushLanded(git, wt, layers, marker.before));
      // each layer's local head before any carry, for a resume after a push that landed
      const localBefore: Record<string, string | undefined> = {};
      for (const layer of layers) localBefore[layer.branch] = await git.revParse(wt, layer.branch);
      if (file === undefined) {
        // no stack.rebase in this run (stack-checks): nothing carried what someone pushed meanwhile, so carry it here.
        // After our push landed, origin has our own push on a layer it reached: carry only what arrived on top of it.
        const from = (layer: StackPr, remote: string | undefined): string | undefined =>
          landed && remote !== marker.before[layer.branch] ? localBefore[layer.branch] : layer.head;
        await git.fetch(wt);
        const carryFrom: StackPr[] = [];
        for (const layer of layers) {
          const head = from(layer, await git.remoteHead(wt, layer.branch));
          const { head: _recorded, ...rest } = layer;
          carryFrom.push(head === undefined ? rest : { ...rest, head });
        }
        const stopped = await carryPhase({ git, wt, runDir: o.runDir, runId: o.runId, stack, pr }, carryFrom, 'stack.push');
        if (stopped !== undefined) return stopped;
        const restacked = await restackOffBelow(o, git, layers);
        if (restacked !== undefined) return restacked;
      }
      await git.fetch(wt);
      const before: Record<string, string> = {};
      for (const layer of layers) {
        const remote = await git.remoteHead(wt, layer.branch);
        if (remote === undefined) continue;
        // a push that landed on this layer with nothing on top: what origin had before it
        const ours = landed && remote === localBefore[layer.branch] ? marker.before[layer.branch] : undefined;
        before[layer.branch] = ours ?? remote;
      }
      // written before the push, so a resume after it knows what origin had
      await writeFileAtomic(path.join(o.runDir, PUSH_FILE), JSON.stringify({ before }, null, 2));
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
