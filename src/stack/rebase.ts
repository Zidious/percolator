import fs from 'node:fs/promises';
import path from 'node:path';
import type { NodeOutcome } from '../engine/runtime.ts';
import type { StepHandler, StepIo } from '../runtime/herdr-runtime.ts';
import { collectOutputs } from '../runtime/outcome.ts';
import { escalate } from '../tracker/exits/latest.ts';
import type { Gh } from '../tracker/gh.ts';
import { GhStackError } from '../tracker/gh-stack.ts';
import type { GhStack } from '../tracker/gh-stack.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { findStackByPr, stackFailure } from './file.ts';
import type { StackFile, StackPr } from './file.ts';
import { cliStackGit } from './git.ts';
import type { StackGit } from './git.ts';
import type { StackEvent } from './events.ts';
import { carryForeign } from './guard.ts';

/** What both event builtins of a stack are given: the event run's dir, worktree and inputs (`pr`). */
export type StackEventOptions = {
  gh: Gh;
  ghStack: GhStack;
  git?: StackGit;
  home: string;
  runDir: string;
  worktree: string;
  repo: string;
  inputs: Record<string, string>;
  /** the event run's id (what `perc resume` takes) */
  runId: string;
  /**
   * The stack event that started the run (run.json's trigger, so a resume reads the same); none on a run started by
   * hand. `updated` (a hand push to the PR) restacks only the layers above the PR; any other restacks onto the trunk.
   */
  event?: StackEvent;
};

/**
 * `<event run dir>/stack-rebase.json`: what stack.rebase decided, for a re-run of it and for stack.push. `before` is
 * each open layer's head before the restack, `trunkBefore` the trunk's; both are recorded before
 * the worktree is touched (state `planned`).
 */
export type StackRebaseFile = {
  number: number;
  k: number;
  state?: 'planned' | 'rebased' | 'conflicts';
  skip?: true;
  /** branch → head before the restack */
  before?: Record<string, string>;
  trunkBefore?: string;
  /** branch → its head on origin that the carry took in: stack.push pushes only while origin still has it */
  origin?: Record<string, string>;
};

const REBASE_FILE = 'stack-rebase.json';

export async function readRebaseFile(runDir: string): Promise<StackRebaseFile | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(runDir, REBASE_FILE), 'utf8')) as StackRebaseFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function writeRebaseFile(runDir: string, f: StackRebaseFile): Promise<void> {
  await writeFileAtomic(path.join(runDir, REBASE_FILE), JSON.stringify(f, null, 2));
}

export const sha7 = (sha: string | undefined): string => (sha === undefined ? 'none' : sha.slice(0, 7));

/** The stack that lists the run's `pr` input, or why there is none (without a builtin's prefix). */
export async function eventPr(
  o: Pick<StackEventOptions, 'home' | 'repo' | 'inputs' | 'runId'>,
): Promise<{ runDir: string; stack: StackFile; pr: StackPr & { number: number } } | { error: string }> {
  const ref = o.inputs.pr;
  if (ref === undefined) return { error: `run ${o.runId} has no input pr; start it with --input pr=<PR url>` };
  const found = await findStackByPr(o.home, o.repo, ref);
  if (found === undefined || found.pr.number === undefined) {
    return { error: `${ref} is not a PR of any stack Percolator follows in ${o.repo}; pass a PR from the stack perc status shows` };
  }
  return found as { runDir: string; stack: StackFile; pr: StackPr & { number: number } };
}

/** The stack that lists the run's `pr` input, or the escalation that says it is none. */
export async function stackOfPr(
  builtin: string,
  o: StackEventOptions,
): Promise<{ runDir: string; stack: StackFile; pr: StackPr & { number: number } } | NodeOutcome> {
  const found = await eventPr(o);
  return 'error' in found ? escalate(`${builtin}: ${found.error}`) : found;
}

const gone = (p: StackPr): boolean => p.state === 'merged' || p.state === 'closed';

/**
 * The layers of `stack` that are not merged or closed, bottom first: gh stack rebase and push touch every one of them,
 * whichever PR an event fired on.
 */
export function openLayers(stack: StackFile): StackPr[] {
  return stack.prs.filter((p) => !gone(p)).sort((a, b) => a.k - b.k);
}

/**
 * The head the layer below `layer` had before this restack: its head in `before`, else the head stack.json records
 * for it (a merged layer's too); undefined for the bottom layer.
 */
export function headBelow(stack: StackFile, layer: StackPr, before: Record<string, string> = {}): string | undefined {
  const below = stack.prs.find((p) => p.k === layer.k - 1);
  return below === undefined ? undefined : (before[below.branch] ?? below.head);
}

/** Writes each output as `<key>.md` and passes with them. */
export async function passWith(io: StepIo, runDir: string, runId: string, values: Record<string, string>): Promise<NodeOutcome> {
  await fs.mkdir(io.outputsDir, { recursive: true });
  for (const [key, value] of Object.entries(values)) await writeFileAtomic(path.join(io.outputsDir, `${key}.md`), `${value}\n`);
  const collected = await collectOutputs(io.outputsDir, runDir);
  if ('error' in collected) return escalate(`${collected.error}; remove one of them, then perc resume ${runId}`);
  return { status: 'pass', outputs: collected.outputs };
}

const conflictOutputs = (files: string[], newBase: string | undefined): Record<string, string> => ({
  conflicts: files.length > 0 ? files.join('\n') : 'none',
  patch_changed: 'true',
  range_diff: `conflicts in ${files.length} files`,
  new_base: newBase ?? 'none',
});

/** A rebase file whose plan was recorded: the heads before the restack. */
type Planned = StackRebaseFile & { before: Record<string, string>; trunkBefore: string };

/** What every phase of one stack.rebase works on (the carry phase, stack.push's too). */
export type RestackCtx = { git: StackGit; wt: string; runDir: string; runId: string; stack: StackFile; pr: StackPr & { number: number } };

const rebaseInProgress = (c: RestackCtx): NodeOutcome =>
  escalate(
    `stack.rebase: a gh stack rebase is already in progress in ${c.wt}; finish it (gh stack rebase --continue) or abort it (gh stack rebase --abort), then perc resume ${c.runId}`,
  );

const noTrunk = (c: RestackCtx): NodeOutcome =>
  escalate(`stack.rebase: origin has no branch ${c.stack.base} to restack PR #${c.pr.number} onto; restore it, then perc resume ${c.runId}`);

/**
 * A carry that conflicts goes to the owner, not to resolve (which only finishes gh stack rebase). No state is written
 * for it, so a resume carries again, picking only what is still missing.
 */
const carryConflict = (c: RestackCtx, layer: StackPr, files: string[], builtin: string): NodeOutcome =>
  escalate(
    `${builtin}: carrying the commits pushed by hand to ${layer.branch} (PR #${layer.number}) conflicts in ${files.join(', ')}; resolve the cherry-pick in ${c.wt} (git cherry-pick --continue), then perc resume ${c.runId}`,
  );

/**
 * The carry phase (of `builtin`, which names it in an escalation): what someone else pushed onto each of `layers` is
 * picked onto its local branch, then the worktree goes back to the PR's branch (carrying checks out each layer it
 * carries onto; the restack and the stages after it run on the PR's branch). When it went through: each layer's head
 * on origin that it took in (`origin`, what stack.push expects there when it pushes), else the escalation.
 */
export async function carryPhase(
  c: RestackCtx,
  layers: StackPr[],
  builtin: string,
): Promise<{ stop: NodeOutcome } | { origin: Record<string, string> }> {
  const origin: Record<string, string> = {};
  for (const layer of layers) {
    const below = headBelow(c.stack, layer);
    const carried = await carryForeign(c.git, c.wt, layer, { trunk: c.stack.base, ...(below !== undefined ? { below } : {}) });
    if ('rewritten' in carried) {
      return {
        stop: escalate(
          `${builtin}: ${layer.branch} (PR #${layer.number}) was force-pushed on GitHub without ${carried.lost.join(', ')}; restore them there, then perc resume ${c.runId}`,
        ),
      };
    }
    if ('conflicts' in carried) return { stop: carryConflict(c, layer, carried.conflicts, builtin) };
    // what the carry's fetch saw
    const seen = await c.git.revParse(c.wt, `origin/${layer.branch}`);
    if (seen !== undefined) origin[layer.branch] = seen;
  }
  await c.git.checkout(c.wt, c.pr.branch);
  return { origin };
}

/** The plan phase: records each layer's head and the trunk's before the restack, written as `planned` before anything is rebased. */
async function planPhase(c: RestackCtx, layers: StackPr[], origin: Record<string, string>): Promise<Planned | NodeOutcome> {
  const before: Record<string, string> = {};
  for (const layer of layers) {
    const head = await c.git.revParse(c.wt, layer.branch);
    if (head !== undefined) before[layer.branch] = head;
  }
  const trunkBefore = await c.git.revParse(c.wt, `origin/${c.stack.base}`);
  if (trunkBefore === undefined) return noTrunk(c);
  const planned: Planned = { number: c.pr.number, k: c.pr.k, before, trunkBefore, origin };
  // written before the stack is rebased, so a re-run can tell what ran
  await writeRebaseFile(c.runDir, { ...planned, state: 'planned' });
  return planned;
}

/**
 * Where `layer`'s own commits started under `tip` (its head before the restack): the head the layer below had then
 * (in `before`, else recorded in stack.json) when `tip` sits on it, else `trunk`. A layer that already sits on the
 * trunk (an earlier restack moved it off a merged layer, or GitHub did) no longer contains the lower layer's head.
 */
async function baseBelow(c: RestackCtx, layer: StackPr, tip: string, before: Record<string, string>, trunk: string): Promise<string> {
  const below = c.stack.prs.find((p) => p.k === layer.k - 1);
  if (below === undefined) return trunk;
  for (const head of [before[below.branch], below.head]) {
    if (head !== undefined && (await c.git.isAncestor(c.wt, head, tip))) return head;
  }
  return trunk;
}

/** The outputs of a finished restack: one range-diff section per layer of `f.before` whose own patch changed. */
async function rangeValues(c: RestackCtx, f: Planned): Promise<{ values: Record<string, string> } | { stop: NodeOutcome }> {
  const { git, wt, stack } = c;
  const newBase = await git.revParse(wt, `origin/${stack.base}`);
  if (newBase === undefined) return { stop: noTrunk(c) };
  const sections: string[] = [];
  for (const layer of stack.prs.filter((p) => f.before[p.branch] !== undefined).sort((a, b) => a.k - b.k)) {
    const below = stack.prs.find((p) => p.k === layer.k - 1);
    const oldBelow = await baseBelow(c, layer, f.before[layer.branch]!, f.before, f.trunkBefore);
    const newBelow = below === undefined || gone(below) ? newBase : await git.revParse(wt, below.branch);
    const after = await git.revParse(wt, layer.branch);
    if (newBelow === undefined || after === undefined) {
      return {
        stop: escalate(`stack.rebase: ${wt} has no branch ${after === undefined ? layer.branch : below!.branch}; check the stack with gh stack view, then perc resume ${c.runId}`),
      };
    }
    const diff = await git.rangeDiff(wt, `${oldBelow}..${f.before[layer.branch]}`, `${newBelow}..${after}`);
    if (diff.changed) sections.push(`## PR #${layer.number}\n\n${diff.text}`);
  }
  return {
    values: {
      conflicts: 'none',
      patch_changed: sections.length > 0 ? 'true' : 'false',
      range_diff: sections.length > 0 ? sections.join('\n\n') : "No change to the PR's own patch.",
      new_base: newBase,
    },
  };
}

/**
 * `stack.rebase`: restacks the stack of the run's PR (input `pr`) with one full `gh stack rebase`, after carrying the
 * commits someone else pushed onto each open layer; a run of an `updated` event (a hand push to the PR) instead
 * restacks only the layers above the PR onto it (`gh stack rebase --upstack --no-trunk -- <PR branch>`), never onto
 * the trunk. Rebase conflicts are outputs for a resolve stage, never
 * an escalation. Run again, it never rebases twice: a rebase in progress is reported as it is, a rebase that already
 * ran only has its outputs recomputed.
 */
export function stackRebase(o: StackEventOptions): StepHandler {
  const git = o.git ?? cliStackGit;
  const wt = o.worktree;
  return async (_step, _ctx, io) => {
    try {
      const found = await stackOfPr('stack.rebase', o);
      if ('status' in found) return found;
      const { stack, pr } = found;
      const c: RestackCtx = { git, wt, runDir: o.runDir, runId: o.runId, stack, pr };
      const file = await readRebaseFile(o.runDir);
      const pass = (values: Record<string, string>) => passWith(io, o.runDir, o.runId, values);
      const conflicted = async (files: string[], f: StackRebaseFile): Promise<NodeOutcome> => {
        await writeRebaseFile(o.runDir, { ...f, state: 'conflicts' });
        return pass(conflictOutputs(files, await git.revParse(wt, `origin/${stack.base}`)));
      };
      const rangeOutputs = async (f: Planned): Promise<NodeOutcome> => {
        const r = await rangeValues(c, f);
        return 'stop' in r ? r.stop : pass(r.values);
      };

      const busy = await git.inProgress(wt);
      // a rebase this run did not start: carrying or checking out would hide it
      if (busy === 'rebase' && file?.state === undefined) return rebaseInProgress(c);
      if ((file?.state === 'conflicts' || file?.state === 'planned') && busy !== undefined) {
        return conflicted(await git.unmerged(wt), file);
      }
      if (busy === 'cherry-pick') {
        // the carry the owner has not finished yet: it runs on the layer branch HEAD is on
        const head = await git.revParse(wt, 'HEAD');
        let carrying = pr as StackPr;
        for (const layer of openLayers(stack)) if ((await git.revParse(wt, layer.branch)) === head) carrying = layer;
        return carryConflict(c, carrying, await git.unmerged(wt), 'stack.rebase');
      }
      const recorded = file?.before !== undefined && file.trunkBefore !== undefined ? { ...file, before: file.before, trunkBefore: file.trunkBefore } : undefined;
      if ((file?.state === 'rebased' || file?.state === 'conflicts') && recorded !== undefined) return rangeOutputs(recorded);

      let planned = file?.state === 'planned' ? recorded : undefined;
      if (planned === undefined) {
        const view = await o.gh.prView(stack.repo, pr.number);
        if (view.state !== 'OPEN') {
          await writeRebaseFile(o.runDir, { number: pr.number, k: pr.k, skip: true });
          return pass({
            conflicts: 'none',
            patch_changed: 'false',
            range_diff: `PR #${pr.number} is ${view.state.toLowerCase()}; nothing to restack`,
            new_base: 'none',
          });
        }
        const layers = openLayers(stack);
        const carried = await carryPhase(c, layers, 'stack.rebase');
        if ('stop' in carried) return carried.stop;
        const plan = await planPhase(c, layers, carried.origin);
        if ('status' in plan) return plan as NodeOutcome;
        planned = plan;
      }

      // a hand push restacks the layers above it onto it, and nothing onto the trunk (only a merge or a moved base does)
      const upward = o.event === 'updated';
      try {
        await o.ghStack.rebase(wt, upward ? { upstack: true, noTrunk: true, branch: pr.branch } : undefined);
        if (upward) await git.checkout(wt, pr.branch);
      } catch (err) {
        if (!(err instanceof GhStackError)) throw err;
        if (err.kind === 'rebase-in-progress' && file?.state === undefined) return rebaseInProgress(c);
        if (err.kind !== 'conflict' && err.kind !== 'rebase-in-progress') throw err;
        return conflicted(await git.unmerged(wt), planned);
      }
      await writeRebaseFile(o.runDir, { ...planned, state: 'rebased' });
      return rangeOutputs(planned);
    } catch (err) {
      return escalate(`stack.rebase: ${stackFailure(err, o.runId)}`);
    }
  };
}
