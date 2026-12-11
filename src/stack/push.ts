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
 * `<event run dir>/stack-push.json`, written just before each push and removed once stack.json has the pushed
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
 * Restacks from the lowest open layer whose layer above does not contain its head, onto the local heads and never onto
 * the trunk (moving onto the trunk is stack-restack's job): a carry, or a fix committed on a lower layer, or such a
 * restack aborted by the owner, leaves the layers above on its old head. `gh stack rebase --upstack --no-trunk --
 * <that layer>` rebases that layer onto its own parent first (skipped when the parent is the trunk), then every layer
 * above it. The worktree then goes back to `prBranch`. Undefined when nothing needed it or it went through, else the
 * escalation.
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
 * `stack.push`: pushes every open layer of the stack of the run's PR (input `pr`) in one atomic `git push`, each with
 * a lease on the origin head the last carry took in (stack.rebase's, or its own when the run has no stack.rebase:
 * carrying what someone else pushed and restacking the layers above any layer they are off). Not `gh stack push`: its
 * lease is its own fetch just before it pushes, so a commit pushed after perc's carry would be overwritten. A push
 * refused because origin moved carries once more and pushes again; refused twice, it escalates. Then it checks that no
 * open layer (every one, lower ones too) lost a commit origin had before, and records each layer's head in stack.json
 * so the event that started the run stops firing. A resume after its push landed carries only what arrived on top of
 * it, and checks against what origin had before that push too (stack-push.json, cleared once stack.json has the
 * heads). Never pushes a rebase or cherry-pick still in progress, nor a restack stack.rebase skipped.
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
      // a resume after an earlier push of this step: stack.json may hold some of the heads it pushed already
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
      // carries what someone else pushed (onto a layer our earlier push reached, only what arrived on top of that push),
      // restacks the layers above any layer it moved, and gives the origin heads it took in, or the escalation
      const carry = async (): Promise<{ stop: NodeOutcome } | { origin: Record<string, string> }> => {
        const carryFrom: StackPr[] = [];
        for (const layer of layers) {
          const head = landedOn.get(layer.branch) ?? recorded(layer);
          const { head: _recorded, ...rest } = layer;
          carryFrom.push(head === undefined ? rest : { ...rest, head });
        }
        const carried = await carryPhase({ git, wt, runDir: o.runDir, runId: o.runId, stack, pr }, carryFrom, 'stack.push');
        if ('stop' in carried) return carried;
        const restacked = await restackOffBelow(o, git, layers, pr.branch);
        return restacked !== undefined ? { stop: restacked } : carried;
      };
      // what origin had when what it had was last taken in: the push goes through only while origin still has it
      let origin = file?.origin;
      if (file === undefined) {
        // no stack.rebase in this run (stack-checks): nothing carried what someone pushed meanwhile, so carry it here
        const carried = await carry();
        if ('stop' in carried) return carried.stop;
        origin = carried.origin;
      }
      if (origin === undefined) {
        // a stack.rebase from before it recorded what it took in
        await git.fetch(wt);
        origin = {};
        for (const layer of layers) {
          const seen = await git.revParse(wt, `origin/${layer.branch}`);
          if (seen !== undefined) origin[layer.branch] = seen;
        }
      }
      const heads: Record<string, string> = {};
      for (const layer of layers) {
        const head = recorded(layer);
        if (head !== undefined) heads[layer.branch] = head;
      }
      for (let attempt = 1; ; attempt++) {
        // written before the push, so a resume after it knows what origin and stack.json had; on a resume, origin's
        // heads from before the first push are kept, so a later resume still checks what that push may have dropped
        const marked: PushMarker = { before: { ...origin, ...marker?.before }, heads };
        await writeFileAtomic(path.join(o.runDir, PUSH_FILE), JSON.stringify(marked, null, 2));
        const expected = origin;
        const leased = layers.map((l) => (expected[l.branch] === undefined ? { branch: l.branch } : { branch: l.branch, expected: expected[l.branch]! }));
        if ((await git.pushLeased(wt, leased)) === 'pushed') break;
        // someone pushed after the carry: carry that too, once
        await git.fetch(wt);
        if (attempt === 2) {
          const moved: string[] = [];
          for (const l of layers) if ((await git.revParse(wt, `origin/${l.branch}`)) !== expected[l.branch]) moved.push(l.branch);
          return escalate(
            `stack.push: GitHub moved ${moved.join(', ') || 'a layer'} again while perc pushed the stack of PR #${pr.number}; check the layers with gh stack view, then perc resume ${o.runId}`,
          );
        }
        const carried = await carry();
        if ('stop' in carried) return carried.stop;
        origin = carried.origin;
      }
      // what each push had to keep: what origin had and, where our earlier push landed, what origin had before it
      const keep: Record<string, string[]> = {};
      for (const layer of layers) {
        const seen = origin[layer.branch];
        if (seen === undefined) continue;
        const earlier = landedOn.has(layer.branch) ? marker?.before[layer.branch] : undefined;
        keep[layer.branch] = earlier !== undefined && earlier !== seen ? [earlier, seen] : [seen];
      }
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
