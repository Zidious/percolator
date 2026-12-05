import fs from 'node:fs/promises';
import path from 'node:path';
import type { NodeOutcome } from '../engine/runtime.ts';
import type { StepHandler, StepIo } from '../runtime/herdr-runtime.ts';
import { collectOutputs } from '../runtime/outcome.ts';
import { escalate } from '../tracker/exits/latest.ts';
import type { Gh } from '../tracker/gh.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { findStackByPr, stackFailure } from './file.ts';
import type { StackFile, StackPr } from './file.ts';
import { cliStackGit } from './git.ts';
import type { StackGit } from './git.ts';

/** What both event builtins of a stack are given: the event run's dir, worktree and inputs (`pr`). */
export type StackEventOptions = {
  gh: Gh;
  git?: StackGit;
  home: string;
  runDir: string;
  worktree: string;
  repo: string;
  inputs: Record<string, string>;
  /** the event run's id (what `perc resume` takes) */
  runId: string;
  /** the event run's base, `origin/<PR branch>` */
  base: string;
};

/**
 * `<event run dir>/stack-rebase.json`: what stack.rebase decided, for a re-run of it and for stack.push.
 * `state` is set only once the rebase was planned (`planned` before the worktree is touched); the file written
 * for the foreign-commits escalation holds only `accepted`.
 */
export type StackRebaseFile = {
  number: number;
  k: number;
  from?: string;
  onto?: string;
  newBase?: string;
  /** the branch newBase is the head of: what stack.push retargets the PR to and records as its base */
  baseBranch?: string;
  state?: 'planned' | 'rebased' | 'conflicts';
  skip?: true;
  /** an origin head Percolator did not push that the owner accepted by resuming */
  accepted?: string;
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

/** The open PR right below `pr` (dropped PRs skipped), or undefined when it sits on the stack base. */
export async function openPrBelow(gh: Gh, stack: StackFile, pr: StackPr): Promise<StackPr | undefined> {
  const below = stack.prs.filter((p) => p.k < pr.k && p.dropped !== true && p.number !== undefined).sort((a, b) => b.k - a.k);
  for (const p of below) if ((await gh.prView(stack.repo, p.number!)).state === 'OPEN') return p;
  return undefined;
}

/** Writes each output as `<key>.md` and passes with them. */
export async function passWith(io: StepIo, runDir: string, runId: string, values: Record<string, string>): Promise<NodeOutcome> {
  await fs.mkdir(io.outputsDir, { recursive: true });
  for (const [key, value] of Object.entries(values)) await writeFileAtomic(path.join(io.outputsDir, `${key}.md`), `${value}\n`);
  const collected = await collectOutputs(io.outputsDir, runDir);
  if ('error' in collected) return escalate(`${collected.error}; remove one of them, then perc resume ${runId}`);
  return { status: 'pass', outputs: collected.outputs };
}

const conflictOutputs = (files: string[], rangeDiff: string, newBase: string): Record<string, string> => ({
  conflicts: files.length > 0 ? files.join('\n') : 'none',
  patch_changed: 'true',
  range_diff: rangeDiff,
  new_base: newBase,
});

/**
 * `stack.rebase`: restacks the run's PR (input `pr`) onto its new base, `origin/<stack base>` when no open PR is
 * below it, else the head of the PR below, cutting off the commits up to the base it was last built on (`onto`).
 * Conflicts are outputs for a resolve stage, never an escalation. Run again, it never resets work: a rebase in
 * progress is reported as it is, a rebase that already ran only has its outputs recomputed.
 */
export function stackRebase(o: StackEventOptions): StepHandler {
  const git = o.git ?? cliStackGit;
  const wt = o.worktree;
  return async (_step, _ctx, io) => {
    try {
      const found = await stackOfPr('stack.rebase', o);
      if ('status' in found) return found;
      const { stack, pr } = found;
      const n = pr.number;
      const file = await readRebaseFile(o.runDir);

      if ((await git.inProgress(wt)) === 'rebase') {
        const files = await git.unmerged(wt);
        // a crash during `rebase --onto` left the file at planned: the rebase did start, so push must lease on `from`
        if (file?.state === 'planned') await writeRebaseFile(o.runDir, { ...file, state: 'conflicts' });
        return passWith(io, o.runDir, o.runId, conflictOutputs(files, `a rebase is in progress; conflicts in ${files.length} files`, file?.newBase ?? 'none'));
      }
      const rangeOutputs = async (from: string, onto: string, newBase: string): Promise<NodeOutcome> => {
        const diff = await git.rangeDiff(wt, `${onto}..${from}`, `${newBase}..HEAD`);
        return passWith(io, o.runDir, o.runId, {
          conflicts: 'none',
          patch_changed: diff.changed ? 'true' : 'false',
          range_diff: diff.changed ? diff.text : "No change to the PR's own patch.",
          new_base: newBase,
        });
      };
      if (
        (file?.state === 'rebased' || file?.state === 'conflicts') &&
        file.from !== undefined && file.onto !== undefined && file.newBase !== undefined
      ) {
        return rangeOutputs(file.from, file.onto, file.newBase);
      }

      const view = await o.gh.prView(stack.repo, n);
      if (view.state !== 'OPEN') {
        await writeRebaseFile(o.runDir, { number: n, k: pr.k, skip: true });
        return passWith(io, o.runDir, o.runId, {
          conflicts: 'none',
          patch_changed: 'false',
          range_diff: `PR #${n} is ${view.state.toLowerCase()}; nothing to restack`,
          new_base: 'none',
        });
      }

      await git.fetch(wt);
      const from = await git.revParse(wt, `origin/${pr.branch}`);
      if (from === undefined) return escalate(`stack.rebase: origin has no branch ${pr.branch} (PR #${n}); restore it or close the PR`);
      const accepted = file?.accepted;
      if (from !== pr.head && from !== accepted && view.isDraft) {
        await writeRebaseFile(o.runDir, { number: n, k: pr.k, accepted: from });
        return escalate(
          `stack.rebase: ${pr.branch} of PR #${n} has commits Percolator did not push (at ${sha7(from)}, expected ${sha7(pr.head)}); check them, then perc resume ${o.runId} to restack on top of them`,
        );
      }
      if (pr.onto === undefined) {
        return escalate(`stack.rebase: ${path.join(found.runDir, 'stack.json')} records no base commit (onto) for PR #${n}; restore the file or delete the run`);
      }
      const onto = pr.onto;
      const baseBranch = (await openPrBelow(o.gh, stack, pr))?.branch ?? stack.base;
      const newBase = await git.revParse(wt, `origin/${baseBranch}`);
      if (newBase === undefined) return escalate(`stack.rebase: origin has no branch ${baseBranch} to restack PR #${n} onto; restore it, then perc resume ${o.runId}`);

      const planned: StackRebaseFile = { number: n, k: pr.k, from, onto, newBase, baseBranch, ...(accepted !== undefined ? { accepted } : {}) };
      // written before the worktree is touched, so a re-run can tell what ran
      await writeRebaseFile(o.runDir, { ...planned, state: 'planned' });
      await git.resetHard(wt, from);
      const { conflicts } = await git.rebaseOnto(wt, newBase, onto);
      await writeRebaseFile(o.runDir, { ...planned, state: conflicts.length > 0 ? 'conflicts' : 'rebased' });
      if (conflicts.length > 0) return passWith(io, o.runDir, o.runId, conflictOutputs(conflicts, `conflicts in ${conflicts.length} files`, newBase));
      return rangeOutputs(from, onto, newBase);
    } catch (err) {
      return escalate(`stack.rebase: ${stackFailure(err, o.runId)}`);
    }
  };
}
