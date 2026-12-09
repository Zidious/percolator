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

/**
 * `<event run dir>/stack-push.json`, written just before gh stack push and removed once stack.json has the pushed
 * heads: each open layer's head on origin before the first push of this step (`before`, kept across resumes) and in
 * stack.json then (`heads`).
 */
type PushMarker = { before: Record<string, string>; heads: Record<string, string> };

const PUSH_FILE = 'stack-push.json';

async function readPushMarker(runDir: string): Promise<PushMarker | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(runDir, PUSH_FILE), 'utf8')) as PushMarker;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Restacks, from the lowest open layer whose layer above does not contain its head, every layer above it, onto the
 * local heads and never onto the trunk (moving onto the trunk is stack-restack's job): a carry, or a fix committed
 * on a lower layer, or such a restack aborted by the owner, leaves the layers above on its old head. The worktree then
 * goes back to `prBranch`. Undefined when nothing needed it or it went through, else the escalation.
 */
async function restackOffBelow(o: StackEventOptions, git: StackGit, layers: StackPr[], prBranch: string): Promise<NodeOutcome | undefined> {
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
    await git.checkout(wt, prBranch);
    return undefined;
  }
  return undefined;
}

/**
 * `stack.push`: pushes the stack of the run's PR (input `pr`) with one `gh stack push` (carrying first what someone
 * else pushed, as stack.rebase does, and restacking the layers above any layer they are off, when the run has no
 * stack.rebase), then checks that no open layer (every one, lower ones too) lost a commit origin had before, and
 * records each layer's head in stack.json so the event that started the run stops firing. A resume after its gh stack
 * push reached a layer carries onto it only what arrived on top of that push, and checks against what origin had
 * before that push too (stack-push.json, cleared once stack.json has the heads). Never pushes a rebase or cherry-pick still in progress, nor a restack stack.rebase skipped.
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
      // a resume after an earlier gh stack push of this step: stack.json may hold some of the heads it pushed already
      const marker = await readPushMarker(o.runDir);
      const recorded = (layer: StackPr): string | undefined => (marker === undefined ? layer.head : marker.heads[layer.branch]);
      // the layers that push reached: origin moved off what it had onto the local branch (with commits on top, maybe)
      await git.fetch(wt);
      const landedOn = new Map<string, string>();
      for (const layer of layers) {
        if (marker === undefined) break;
        const local = await git.revParse(wt, layer.branch);
        const remote = await git.remoteHead(wt, layer.branch);
        if (local === undefined || remote === undefined || remote === marker.before[layer.branch]) continue;
        if (await git.isAncestor(wt, local, remote)) landedOn.set(layer.branch, local);
      }
      if (file === undefined) {
        // no stack.rebase in this run (stack-checks): nothing carried what someone pushed meanwhile, so carry it here;
        // onto a layer our earlier push reached, only what arrived on top of that push
        const carryFrom: StackPr[] = [];
        for (const layer of layers) {
          const head = landedOn.get(layer.branch) ?? recorded(layer);
          const { head: _recorded, ...rest } = layer;
          carryFrom.push(head === undefined ? rest : { ...rest, head });
        }
        const stopped = await carryPhase({ git, wt, runDir: o.runDir, runId: o.runId, stack, pr }, carryFrom, 'stack.push');
        if (stopped !== undefined) return stopped;
        const restacked = await restackOffBelow(o, git, layers, pr.branch);
        if (restacked !== undefined) return restacked;
      }
      await git.fetch(wt);
      const before: Record<string, string> = {};
      const heads: Record<string, string> = {};
      // what each push must keep: what origin has now and, where our earlier push landed, what origin had before it
      const keep: Record<string, string[]> = {};
      for (const layer of layers) {
        const head = recorded(layer);
        if (head !== undefined) heads[layer.branch] = head;
        const remote = await git.remoteHead(wt, layer.branch);
        if (remote === undefined) continue;
        before[layer.branch] = remote;
        const earlier = landedOn.has(layer.branch) ? marker?.before[layer.branch] : undefined;
        keep[layer.branch] = earlier !== undefined && earlier !== remote ? [earlier, remote] : [remote];
      }
      // written before the push, so a resume after it knows what origin and stack.json had; on a resume, origin's heads
      // from before the first push are kept, so a later resume still checks what that push may have dropped
      const marked: PushMarker = { before: { ...before, ...marker?.before }, heads };
      await writeFileAtomic(path.join(o.runDir, PUSH_FILE), JSON.stringify(marked, null, 2));
      await o.ghStack.push(wt);
      await git.fetch(wt);
      for (const layer of layers) {
        const since = headBelow(stack, layer, file?.before ?? marker?.heads);
        const head = recorded(layer);
        const lost = new Set<string>();
        for (const b of keep[layer.branch] ?? []) {
          const dropped = await lostCommits(git, wt, {
            branch: layer.branch,
            before: b,
            trunk: stack.base,
            // stack.json's head is what perc last pushed: carrying and restacking never change it, only a push does
            ...(head !== undefined ? { head } : {}),
            ...(since !== undefined ? { since } : {}),
          });
          for (const c of dropped) lost.add(c);
        }
        if (lost.size > 0) {
          return escalate(
            `stack.push: the push to ${layer.branch} (PR #${layer.number}) dropped ${[...lost].map(sha7).join(', ')} that were on GitHub; restore them, then perc resume ${o.runId}`,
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
      // stack.json has every pushed head: a later push of this run starts from it
      await fs.rm(path.join(o.runDir, PUSH_FILE), { force: true });
      return passWith(io, o.runDir, o.runId, { pushed: pushed.join('\n') });
    } catch (err) {
      return escalate(`stack.push: ${stackFailure(err, o.runId)}`);
    }
  };
}
