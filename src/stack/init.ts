import fs from 'node:fs/promises';
import path from 'node:path';
import type { PipelineSpec } from '../config/pipelines.ts';
import { DEFAULT_MAX_PRS } from '../config/schema.ts';
import { runGit } from '../grounds/git.ts';
import type { RunMeta } from '../run/meta.ts';
import type { DriverDeps } from '../run/prepare.ts';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { collectOutputs } from '../runtime/outcome.ts';
import { escalate, latestOutput } from '../tracker/exits/latest.ts';
import { GhStackError } from '../tracker/gh-stack.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { runDir as runDirOf } from '../workspace/run-dir.ts';
import { readStack, stackFailure, writeStack } from './file.ts';
import { layerBranch, parseLayersMd } from './layers.ts';

const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The stack-init step: creates one branch per layer of the latest `layers.md` with `gh stack init`, records them in
 * `stack.json` (once: a resume reuses it), and leaves the worktree on layer 1's branch. No `layers.md`, or one layer
 * in it, passes with no outputs: the run goes on as one PR.
 */
export function stackInit(o: { deps: DriverDeps; meta: RunMeta; spec: PipelineSpec }): StepHandler {
  const { meta, spec } = o;
  const runId = meta.runId;
  const runDir = runDirOf(o.deps.home, runId);
  return async (_step, ctx, io) => {
    try {
      const text = await latestOutput(ctx, runDir, 'layers');
      if (text === undefined) return { status: 'pass', outputs: {} };
      const parsed = parseLayersMd(text);
      if ('error' in parsed) return escalate(`stack.init: ${parsed.error}`);
      const n = parsed.layers.length;
      const branches = parsed.layers.map((_, i) => layerBranch(runId, i + 1));
      let stack = await readStack(runDir);
      // a loop back to the layers stage ran it again: the stack set up before must still fit
      if (stack !== undefined) {
        const prs = stack.prs;
        const criteria = (c: number[]): string => [...c].sort((a, b) => a - b).join(',');
        let what: string | undefined;
        if (!sameList(prs.map((p) => p.branch), branches)) what = 'count';
        else if (!sameList(prs.map((p) => p.title), parsed.layers.map((l) => l.title))) what = 'titles';
        else if (!sameList(prs.map((p) => criteria(p.criteria)), parsed.layers.map((l) => criteria(l.criteria)))) what = 'criteria';
        if (what !== undefined) {
          return escalate(
            `stack.init: layers.md now differs from the stack set up in stack.json (${what}); finish or delete this run's stack by hand, then perc resume ${runId}`,
          );
        }
      }
      if (n <= 1) return { status: 'pass', outputs: {} };
      const max = spec.stack?.max_prs ?? DEFAULT_MAX_PRS;
      if (n > max) {
        return escalate(
          `stack.init: layers.md lists ${n} layers, more than stack.max_prs (${max}) on pipeline "${spec.name}"; replan within ${max} layers or split the ticket, then perc resume ${runId}`,
        );
      }
      if (meta.ticket === undefined || meta.issue === undefined) {
        return escalate(
          `stack.init: run ${runId} has no ticket, but each PR of a stack refers to its ticket; start it with a ticket or set ticket: required on pipeline "${spec.name}"`,
        );
      }
      if (stack === undefined) {
        const base = meta.base.replace(/^origin\//, '');
        // gh stack init starts a new branch at the LOCAL base, which may be stale; it adopts one that exists, unmoved
        for (const b of branches) {
          const exists = (await runGit(['branch', '--list', '--', b], meta.worktree)) !== '';
          if (!exists) await runGit(['branch', '--no-track', '--', b, `origin/${base}`], meta.worktree);
        }
        try {
          await o.deps.ghStack.init(meta.worktree, base, branches);
        } catch (err) {
          if (!(err instanceof GhStackError) || err.kind !== 'invalid-args') throw err;
          // an earlier init got this far before a crash: fine as long as it is this stack
          const listed = (await o.deps.ghStack.view(meta.worktree)).branches.map((b) => b.name);
          if (!sameList(listed, branches)) {
            return escalate(
              `stack.init: ${meta.worktree} is already in a gh stack of ${listed.join(', ')}, not ${branches.join(', ')}; finish or delete that stack by hand, then perc resume ${runId}`,
            );
          }
        }
        // written once the branches exist, so a failed init runs again on resume; no other writer exists yet, so no lock
        stack = {
          version: 2,
          parent: runId,
          pipeline: meta.pipeline,
          ticket: meta.ticket,
          issue: meta.issue,
          repo: meta.repo,
          base,
          prs: parsed.layers.map((l, i) => ({ k: i + 1, title: l.title, branch: branches[i]!, criteria: l.criteria, state: 'local' })),
          followed: true,
        };
        await writeStack(runDir, stack);
      }
      await runGit(['checkout', branches[0]!, '--'], meta.worktree);
      await fs.mkdir(io.outputsDir, { recursive: true });
      await writeFileAtomic(path.join(io.outputsDir, 'layers_count.md'), `${n}\n`);
      const collected = await collectOutputs(io.outputsDir, runDir);
      if ('error' in collected) return escalate(`stack.init: ${collected.error}; remove one of them, then perc resume ${runId}`);
      return { status: 'pass', outputs: collected.outputs };
    } catch (err) {
      return escalate(`stack.init: ${stackFailure(err, runId)}`);
    }
  };
}
