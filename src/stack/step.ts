import fs from 'node:fs/promises';
import path from 'node:path';
import type { PipelineSpec } from '../config/pipelines.ts';
import { loadState } from '../engine/state.ts';
import type { RunState } from '../engine/state.ts';
import { startLinkedRun } from '../run/child.ts';
import type { RunMeta } from '../run/meta.ts';
import type { DriverDeps } from '../run/prepare.ts';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { collectOutputs } from '../runtime/outcome.ts';
import { escalate, latestOutput } from '../tracker/exits/latest.ts';
import { exists, writeFileAtomic } from '../util/fs.ts';
import { runDir as runDirOf } from '../workspace/run-dir.ts';
import { stackPrBody } from './body.ts';
import { checkCuts, parseStackMd } from './cut.ts';
import { readPrDescription, readStack, stackFailure, writeStack } from './file.ts';
import type { StackFile, StackPr } from './file.ts';
import { cliStackGit } from './git.ts';
import type { StackGit } from './git.ts';

const SKIP_REST = 'stack: each PR opened by its own run';

/**
 * The stack step: cuts implement's commits into PRs per its `stack.md` (once: `stack.json`; a resume reuses it),
 * runs each PR as a linked run `<runId>-p<k>` strictly bottom first (PR k starts once PR k−1's run completed,
 * on PR k−1's branch), then re-renders every PR body with the whole stack and completes the run, skipping the
 * rest of its graph. No `stack.md`, or one PR in it, passes with no outputs: the run goes on as one PR.
 */
export function percolatorStack(o: {
  deps: DriverDeps;
  meta: RunMeta;
  spec: PipelineSpec;
  git?: StackGit;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): StepHandler {
  const runId = o.meta.runId;
  const runDir = runDirOf(o.deps.home, runId);
  const sleep = o.sleep ?? o.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async (step, ctx, io) => {
    try {
      if (o.spec.stack === undefined) {
        return escalate(`percolator.stack: pipeline "${o.spec.name}" has no stack; set stack or bind ${step.stage} to another node`);
      }
      let stack = await readStack(runDir);
      if (stack === undefined) {
        const text = await latestOutput(ctx, runDir, 'stack');
        if (text === undefined) return { status: 'pass', outputs: {} };
        const parsed = parseStackMd(text);
        if ('error' in parsed) return escalate(`percolator.stack: ${parsed.error}`);
        if (parsed.cuts.length <= 1) return { status: 'pass', outputs: {} };
        if (o.meta.ticket === undefined || o.meta.issue === undefined) {
          return escalate(
            `percolator.stack: run ${runId} has no ticket, but each PR of a stack refers to its ticket; start it with a ticket or set ticket: required on pipeline "${o.spec.name}"`,
          );
        }
        const checked = await checkCuts(o.git ?? cliStackGit, {
          worktree: o.meta.worktree,
          branch: o.meta.branch,
          base: o.meta.base,
          cuts: parsed.cuts,
        });
        if ('error' in checked) return escalate(`percolator.stack: ${checked.error}`);
        const base = o.meta.base.replace(/^origin\//, '');
        const prs: StackPr[] = parsed.cuts.map((cut, i) => {
          const k = i + 1;
          return {
            k,
            title: cut.title,
            runId: `${runId}-p${k}`,
            branch: `percolator/${runId}-p${k}`,
            base: k === 1 ? base : `percolator/${runId}-p${k - 1}`,
            end: checked.ends[i]!,
            state: 'pending',
          };
        });
        stack = {
          version: 1,
          parent: runId,
          pipeline: o.meta.pipeline,
          ticket: o.meta.ticket,
          issue: o.meta.issue,
          repo: o.meta.repo,
          base,
          prs,
          followed: true,
          cutAt: (o.deps.now ?? (() => new Date()))().toISOString(),
        };
        // the first write: no other run of this stack exists yet, so no lock
        await writeStack(runDir, stack);
      }
      const n = stack.prs.length;
      // started (or relaunched) by this drive: a PR run is launched at most once per drive
      const launched = new Set<string>();
      const start = (pr: StackPr) =>
        startLinkedRun(
          {
            parent: o.meta,
            pipeline: o.meta.pipeline,
            ...(o.meta.ticket !== undefined ? { ticket: o.meta.ticket } : {}),
            inputs: o.meta.inputs,
            runId: pr.runId,
            stack: { parent: runId, k: pr.k, n, title: pr.title },
            base: pr.k === 1 ? o.meta.base : `percolator/${runId}-p${pr.k - 1}`,
          },
          o.deps,
        );
      for (;;) {
        // children record their PR in stack.json: a run deleted after it opened its PR loses nothing
        const current = (await readStack(runDir)) ?? stack;
        let waiting = false;
        for (const pr of current.prs) {
          const dir = runDirOf(o.deps.home, pr.runId);
          const status: RunState['status'] | undefined = (await exists(path.join(dir, 'run.json'))) ? (await loadState(dir)).status : undefined;
          if (status === 'completed' || (status === undefined && pr.state !== 'pending')) continue;
          if (status === 'paused') {
            return escalate(`percolator.stack: PR run ${pr.runId} paused; answer it (perc status ${pr.runId}), then perc resume ${runId}`);
          }
          if (status === 'failed') {
            return escalate(
              `percolator.stack: PR run ${pr.runId} failed; perc delete ${pr.runId} (its branch stays), then perc resume ${runId} to run it again`,
            );
          }
          if (status === undefined && launched.has(pr.runId)) {
            return escalate(`percolator.stack: PR run ${pr.runId} deleted while running; perc resume ${runId} to start it again`);
          }
          // not started yet, or running from an earlier drive (relaunched when its driver is gone)
          if (!launched.has(pr.runId)) {
            await start(pr);
            launched.add(pr.runId);
          }
          waiting = true;
          break;
        }
        if (!waiting) break;
        await sleep(o.pollMs ?? 5000);
      }
      const done = (await readStack(runDir)) ?? stack;
      await renderBodies(o.deps, runDir, done, io.stepDir);
      await fs.mkdir(io.outputsDir, { recursive: true });
      const lines = done.prs.map((p) => `${p.k}. ${p.title} → ${p.url ?? p.state}`);
      await writeFileAtomic(path.join(io.outputsDir, 'stack_prs.md'), `${lines.join('\n')}\n`);
      const collected = await collectOutputs(io.outputsDir, runDir);
      if ('error' in collected) return escalate(`percolator.stack: ${collected.error}; remove one of them, then perc resume ${runId}`);
      return { status: 'pass', outputs: collected.outputs, skipRest: SKIP_REST };
    } catch (err) {
      return escalate(`percolator.stack: ${stackFailure(err, runId)}`);
    }
  };
}

/** Every opened PR's body with the whole stack, its links and the description its run saved in the parent. */
async function renderBodies(deps: DriverDeps, runDir: string, stack: StackFile, stepDir: string): Promise<void> {
  const n = stack.prs.length;
  await fs.mkdir(stepDir, { recursive: true });
  for (const pr of stack.prs) {
    if (pr.number === undefined) continue;
    const body = stackPrBody({
      issue: stack.issue,
      k: pr.k,
      n,
      parent: stack.parent,
      prs: stack.prs.map((p) => ({ title: p.title, ...(p.url !== undefined ? { url: p.url } : {}) })),
      rest: await readPrDescription(runDir, pr.number),
    });
    const file = path.join(stepDir, `pr-body-${pr.k}.md`);
    await writeFileAtomic(file, body);
    await deps.gh.editPr(stack.repo, pr.number, file);
  }
}
