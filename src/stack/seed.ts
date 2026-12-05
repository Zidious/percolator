import fs from 'node:fs/promises';
import path from 'node:path';
import { loadState } from '../engine/state.ts';
import { latestOutputs } from '../run/fan-out.ts';
import { readRunMeta } from '../run/meta.ts';
import type { RunMeta } from '../run/meta.ts';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { collectOutputs } from '../runtime/outcome.ts';
import { escalate } from '../tracker/exits/latest.ts';
import { exists, writeFileAtomic } from '../util/fs.ts';
import { splitSections } from '../util/sections.ts';
import { runDir as runDirOf } from '../workspace/run-dir.ts';
import { readStack, stackFailure, updateStackPr } from './file.ts';
import { cliStackGit, unmerged } from './git.ts';
import type { StackGit } from './git.ts';

const conflictFindings = (k: number, base: string, files: string[]): string =>
  files.length > 0
    ? `## Cherry-pick conflict\n\nCherry-picking PR ${k}'s commits onto ${base} stopped on a conflict in ${files.join(', ')}. Resolve the conflicts in the worktree and run git cherry-pick --continue until every commit is applied (each later commit may conflict again), then go on with the PR. If you cannot resolve them, escalate.\n`
    : `## Cherry-pick conflict\n\nCherry-picking PR ${k}'s commits onto ${base} stopped before all commits were applied. Run git cherry-pick --continue until every commit is applied (each later commit may conflict again), then go on with the PR. If you cannot, escalate.\n`;

/**
 * A stacked PR's intake: copies the parent's latest outputs (but `findings`: a reject there would make
 * implement's guard hold) and its `issue.json` into this run, writes `slice.md` (this PR's `stack.md` section),
 * and cherry-picks the PR's commits from the parent's branch onto the worktree. A branch already ahead of the commit it stood on
 * before the pick (`seed-from.txt`, else the PR's `seedFrom` in the parent's stack.json) counts as seeded. A conflict, or a cherry-pick found in progress, even between commits (a re-run after a crash), is left as it
 * is and passes with output `findings`, for the child's implement to resolve.
 */
export function stackSeed(o: { runDir: string; meta: RunMeta; home: string; git?: StackGit }): StepHandler {
  const git = o.git ?? cliStackGit;
  return async (_step, _ctx, io) => {
    try {
      const part = o.meta.stack;
      if (part === undefined) {
        return escalate(`percolator.stack_seed: run ${o.meta.runId} is not a PR of a stack; start it from its parent's stack step`);
      }
      const parentDir = runDirOf(o.home, part.parent);
      const outputs = latestOutputs(await loadState(parentDir));
      await fs.mkdir(io.outputsDir, { recursive: true });
      for (const [key, rel] of Object.entries(outputs)) {
        if (key === 'findings') continue;
        await writeFileAtomic(path.join(io.outputsDir, path.basename(rel)), await fs.readFile(path.join(parentDir, rel), 'utf8'));
      }
      const issue = path.join(parentDir, 'issue.json');
      if (await exists(issue)) await writeFileAtomic(path.join(o.runDir, 'issue.json'), await fs.readFile(issue, 'utf8'));
      const stackRel = outputs.stack;
      const sections = stackRel === undefined ? [] : splitSections(await fs.readFile(path.join(parentDir, stackRel), 'utf8'));
      await writeFileAtomic(path.join(io.outputsDir, 'slice.md'), `# ${part.title}\n\n${sections[part.k - 1]?.body ?? ''}\n`);

      const worktree = o.meta.worktree;
      let conflicts: string[] | undefined;
      if ((await git.inProgress(worktree)) === 'cherry-pick') {
        conflicts = await unmerged(worktree);
      } else {
        const head = await git.revParse(worktree, 'HEAD');
        const stack = await readStack(parentDir);
        const pr = stack?.prs.find((p) => p.k === part.k);
        if (stack === undefined || pr === undefined) {
          return escalate(`percolator.stack_seed: ${path.join(parentDir, 'stack.json')} lists no PR ${part.k}; restore the file or delete the run`);
        }
        // judged against the commit the branch stood on before the pick, never the base ref, which a fetch moves;
        // kept in the parent's stack.json too, for a run deleted and started again on the branch it seeded
        const fromFile = path.join(o.runDir, 'seed-from.txt');
        const from = (await exists(fromFile)) ? (await fs.readFile(fromFile, 'utf8')).trim() : pr.seedFrom;
        const seeded = head !== undefined && from !== undefined && head !== from && (await git.isAncestor(worktree, from, 'HEAD'));
        if (!seeded) {
          const parentMeta = await readRunMeta(parentDir);
          const start = part.k === 1 ? await git.mergeBase(worktree, parentMeta.base, parentMeta.branch) : stack.prs[part.k - 2]!.end;
          if (head !== undefined) {
            await writeFileAtomic(fromFile, `${head}\n`);
            await updateStackPr(parentDir, part.k, { seedFrom: head });
          }
          const picked = await git.cherryPick(worktree, start, pr.end);
          if (picked.conflicts.length > 0) conflicts = picked.conflicts;
        }
      }
      const findings = path.join(io.outputsDir, 'findings.md');
      // an earlier run's findings must not outlive the conflict they named
      if (conflicts === undefined) await fs.rm(findings, { force: true });
      else await writeFileAtomic(findings, conflictFindings(part.k, o.meta.base, conflicts));
      const collected = await collectOutputs(io.outputsDir, o.runDir);
      if ('error' in collected) return escalate(`percolator.stack_seed: ${collected.error}; remove one of them, then perc resume ${o.meta.runId}`);
      return { status: 'pass', outputs: collected.outputs };
    } catch (err) {
      return escalate(`percolator.stack_seed: ${stackFailure(err, o.meta.runId)}`);
    }
  };
}
