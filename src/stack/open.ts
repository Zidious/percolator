import fs from 'node:fs/promises';
import path from 'node:path';
import type { PipelineSpec } from '../config/pipelines.ts';
import { gitWhy, runGit } from '../grounds/git.ts';
import type { RunMeta } from '../run/meta.ts';
import type { DriverDeps } from '../run/prepare.ts';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { collectOutputs } from '../runtime/outcome.ts';
import { escalate, latestOutput } from '../tracker/exits/latest.ts';
import { noticedNotes } from '../tracker/exits/notes.ts';
import { GhStackError } from '../tracker/gh-stack.ts';
import type { StackView } from '../tracker/gh-stack.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { runDir as runDirOf } from '../workspace/run-dir.ts';
import { splitBodies, stackPrBody } from './body.ts';
import { readStack, stackFailure, updateStack } from './file.ts';
import type { StackFile } from './file.ts';
import { cliStackGit } from './git.ts';

/**
 * The stack-open step: opens every layer of `stack.json` as a draft PR with `gh stack submit` (once: a resume whose
 * gh stack view lists a PR for every layer skips it), records the PRs and the heads submit pushed, sets each one's title and body, readies PR 1 unless `first_pr: draft`,
 * detaches HEAD so no layer branch stays checked out in the worktree, and skips the rest of the run. No `stack.json`
 * passes with no outputs: the pipeline's exit opens the one PR.
 */
export function stackOpen(o: { deps: DriverDeps; meta: RunMeta; spec: PipelineSpec }): StepHandler {
  const { meta, spec } = o;
  const runId = meta.runId;
  const runDir = runDirOf(o.deps.home, runId);
  const wt = meta.worktree;
  return async (_step, ctx, io) => {
    try {
      let stack = await readStack(runDir);
      if (stack === undefined) return { status: 'pass', outputs: {} };
      const busy = await cliStackGit.inProgress(wt);
      if (busy !== undefined) {
        const how = busy === 'rebase' ? 'gh stack rebase --continue' : 'git cherry-pick --continue';
        return escalate(`stack.open: a ${busy} is still in progress in ${wt}; finish it (${how}) or abort it, then perc resume ${runId}`);
      }
      // gh stack view only works from a branch of the stack: a resume may find HEAD already detached
      const top = stack.prs.at(-1)!.branch;
      try {
        await runGit(['checkout', '--quiet', top, '--'], wt);
      } catch (err) {
        return escalate(
          `stack.open: git checkout ${top} in ${wt} failed for run ${runId}: ${gitWhy(err)}; commit or discard the changes there, then perc resume ${runId}`,
        );
      }
      // GitHub, not stack.json, says what is open: a crash after submit but before stack.json recorded the PRs
      const prOf = (view: StackView, branch: string) => view.branches.find((x) => x.name === branch)?.pr;
      let view = await o.deps.ghStack.view(wt);
      if (stack.prs.some((p) => prOf(view, p.branch) === undefined)) {
        // GitHub opens no PR for a branch with no commits over its base, and submit --auto still exits 0
        for (const [i, p] of stack.prs.entries()) {
          const below = i === 0 ? `origin/${stack.base}` : stack.prs[i - 1]!.branch;
          if ((await runGit(['rev-list', '--count', `${below}..${p.branch}`, '--'], wt)).trim() === '0') {
            return escalate(
              `stack.open: layer ${p.k} (${p.branch}) has no commits of its own; GitHub won't open a PR for it. Move its change in, or merge it into a neighbour in layers.md, then perc resume ${runId}`,
            );
          }
        }
        await o.deps.ghStack.submit(wt);
        view = await o.deps.ghStack.view(wt);
      }
      const opened: Record<string, { number: number; url?: string; head: string }> = {};
      for (const p of stack.prs) {
        const pr = prOf(view, p.branch);
        if (pr === undefined) {
          return escalate(`stack.open: gh stack view lists no pull request for ${p.branch}; check the stack with gh stack view, then perc resume ${runId}`);
        }
        // what submit pushed is the local branch
        opened[p.branch] = { number: pr.number, ...(pr.url !== undefined ? { url: pr.url } : {}), head: await runGit(['rev-parse', '--verify', `refs/heads/${p.branch}`], wt) };
      }
      const at = new Date().toISOString();
      stack = await updateStack(runDir, (s) => ({
        ...s,
        openedAt: s.openedAt ?? at,
        prs: s.prs.map((p) => ({ ...p, ...opened[p.branch]!, state: p.state === 'local' ? 'draft' : p.state })),
      }));

      const n = stack.prs.length;
      const rests = splitBodies((await latestOutput(ctx, runDir, 'pr_body')) ?? '', stack.prs.map((p) => p.title));
      // what review noticed and did not fix is about the whole change: the top PR, which holds it, carries it
      rests[n - 1] = [rests[n - 1], await noticedNotes(ctx, runDir)].filter(Boolean).join('\n\n');
      await fs.mkdir(io.stepDir, { recursive: true });
      for (const [i, p] of stack.prs.entries()) {
        const body = stackPrBody({ issue: stack.issue, k: p.k, n, parent: runId, criteria: p.criteria, rest: rests[i]! });
        const file = path.join(io.stepDir, `pr-body-${p.k}.md`);
        await writeFileAtomic(file, body);
        await o.deps.gh.editPr(stack.repo, p.number!, file, p.title);
      }
      const first = stack.prs[0]!;
      if ((spec.stack?.first_pr ?? 'ready') !== 'draft' && first.state !== 'ready') {
        // a crash after readyPr but before the write below: GitHub already has it ready
        if ((await o.deps.gh.prView(stack.repo, first.number!)).isDraft) await o.deps.gh.readyPr(stack.repo, first.number!);
        stack = await updateStack(runDir, (s) => ({ ...s, prs: s.prs.map((p) => (p.k === first.k ? { ...p, state: 'ready' } : p)) }));
      }
      await runGit(['checkout', '--detach'], wt);

      await fs.mkdir(io.outputsDir, { recursive: true });
      await writeFileAtomic(path.join(io.outputsDir, 'stack_prs.md'), prList(stack));
      const collected = await collectOutputs(io.outputsDir, runDir);
      if ('error' in collected) return escalate(`stack.open: ${collected.error}; remove one of them, then perc resume ${runId}`);
      // the deliver steps after it are its work: done by stack-open, not skipped
      return { status: 'pass', outputs: collected.outputs, skipRest: `${n} stacked PRs`, skipRestDone: true };
    } catch (err) {
      if (err instanceof GhStackError && err.kind === 'disabled') {
        return escalate(`stack.open: stacked pull requests are off for ${meta.repo}; turn them on in the repository's settings, then perc resume ${runId}`);
      }
      return escalate(`stack.open: ${stackFailure(err, runId)}`);
    }
  };
}

const prList = (stack: StackFile): string => stack.prs.map((p) => `${p.k}. ${p.title} → ${p.url}\n`).join('');
