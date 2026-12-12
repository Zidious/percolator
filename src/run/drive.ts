import fs from 'node:fs/promises';
import path from 'node:path';
import { runGraph } from '../engine/engine.ts';
import { grantRound, saveState } from '../engine/state.ts';
import type { RunState } from '../engine/state.ts';
import type { Runtime } from '../engine/runtime.ts';
import { HerdrRuntime, sweepTerminals } from '../runtime/herdr-runtime.ts';
import type { Attention } from '../runtime/herdr-runtime.ts';
import type { StackTask } from '../runtime/task.ts';
import { DEFAULT_MAX_PRS } from '../config/schema.ts';
import type { Graph } from '../graph/build.ts';
import { layersFor } from '../stack/each.ts';
import { readStack } from '../stack/file.ts';
import { layerBranch } from '../stack/layers.ts';
import { runGit } from '../grounds/git.ts';
import type { StackFile } from '../stack/file.ts';
import { githubGate } from '../tracker/gate.ts';
import { sweepLeftovers, writeFileAtomic } from '../util/fs.ts';
import type { ValidateResult } from '../validate.ts';
import { materializeGrounds, runDir } from '../workspace/run-dir.ts';
import { ensureWorktree } from '../workspace/worktree.ts';
import { numberFindings } from './answer.ts';
import { builtinHandlers } from './builtins.ts';
import { pausedSlices, resumeFanOutParent, slicesResumed } from './fan-out.ts';
import { unnamed } from './next-steps.ts';
import { acquireDriverLock, liveness } from './lock.ts';
import { gatesWaitingOn } from './meta.ts';
import type { RunMeta } from './meta.ts';
import type { DriverDeps } from './prepare.ts';
import { reusePriorGroom } from './reuse-groom.ts';
import { prUrl } from './outputs.ts';
import { checkResumable } from './resumable.ts';
import { skipDecidedRoute } from './route.ts';
import { claudeHome } from '../util/paths.ts';

/**
 * What a stacking run's briefs say: the layers stage and the cap, and once stack.json exists the build stage and the
 * layers; undefined for a graph without a stack.
 */
export function stackTask(
  spec: { stack?: { max_prs?: number } },
  graph: Pick<Graph, 'stack'>,
  stackFile: StackFile | undefined,
): StackTask | undefined {
  if (graph.stack === undefined) return undefined;
  const task: StackTask = { layersStage: graph.stack.layersStage, maxPrs: spec.stack?.max_prs ?? DEFAULT_MAX_PRS };
  if (stackFile === undefined) return task;
  return { ...task, build: { buildStage: graph.stack.buildStage, layers: stackFile.prs.map((p) => ({ k: p.k, title: p.title, branch: p.branch })) } };
}

/**
 * Drive run `runId` from its saved state until it completes, fails or pauses, after `checkResumable`.
 * `inDriverTerminal`: this is `perc drive` in the driver terminal, whose env is the one Herdr gives the agents, so
 * their sessions record the Claude home it gives; a foreground drive runs in the user's shell and records none.
 */
export async function drive(runId: string, deps: DriverDeps, { inDriverTerminal = false }: { inDriverTerminal?: boolean } = {}): Promise<RunState> {
  const { dir, meta, state, v } = await checkResumable(runId, deps);
  const now = deps.now ?? (() => new Date());
  const release = await acquireDriverLock(dir, runId, {
    ...liveness(deps),
    hc: deps.hc,
    ...(deps.selfTerminal !== undefined ? { terminal: deps.selfTerminal } : {}),
    now,
  });
  try {
    return await driveHeld(runId, deps, { dir, meta, state, v, now, inDriverTerminal });
  } finally {
    await release();
  }
}

/**
 * The local layer branches of a stacking run with no stack.json yet (`percolator/<run>-l<k>`): gh stack init made them
 * and left the worktree on the top one before stack-init could record them.
 */
async function ownLayerBranches(meta: RunMeta): Promise<string[]> {
  const prefix = layerBranch(meta.runId, 0).slice(0, -1);
  const out = await runGit(['for-each-ref', '--format=%(refname:short)', `refs/heads/${prefix}*`], meta.repoRoot);
  return out.split('\n').map((b) => b.trim()).filter((b) => b.startsWith(prefix) && /^\d+$/.test(b.slice(prefix.length)));
}

async function driveHeld(
  runId: string,
  deps: DriverDeps,
  {
    dir,
    meta,
    state,
    v,
    now,
    inDriverTerminal,
  }: { dir: string; meta: RunMeta; state: RunState; v: ValidateResult; now: () => Date; inDriverTerminal: boolean },
): Promise<RunState> {
  await sweepLeftovers(dir, { recursive: true });
  // a stacked run stops on a layer branch, or detached, and resumes there
  const layers = (await layersFor({ home: deps.home, meta }))?.layers.map((l) => l.branch) ??
    (v.graph.stack !== undefined ? await ownLayerBranches(meta) : undefined);
  await ensureWorktree({ repoRoot: meta.repoRoot, dir: meta.worktree, branch: meta.branch, base: meta.base, ...(layers !== undefined ? { layers } : {}) });
  const mappings = await materializeGrounds(dir, v.mappings, v.grounds);

  const nowMs = () => now().getTime();
  const sleep = deps.sleep;
  const attentionFile = path.join(dir, 'attention.json');
  // best-effort: perc status reads it, and a failed write must not stop the run; save awaits it before deleting
  let attentionWrite: Promise<void> = Promise.resolve();
  const onAttention = (a: Attention): void => {
    deps.out(`${a.stepId}: ${a.kind} — attend terminal ${a.terminal}`);
    const body = `${JSON.stringify({ ...a, at: now().toISOString() }, null, 2)}\n`;
    attentionWrite = attentionWrite.then(() => writeFileAtomic(attentionFile, body)).catch(() => {});
  };
  const onAttentionCleared = (a: { stepId: string }): void => {
    deps.out(`${a.stepId}: working again`);
    attentionWrite = attentionWrite.then(() => fs.rm(attentionFile, { force: true })).catch(() => {});
  };
  // one gate for the run: gate steps, and stack.promote asking before it readies a PR
  const gate = githubGate({
    gh: deps.gh,
    runDir: dir,
    runId,
    ...(v.tracker?.approvers !== undefined ? { approvers: v.tracker.approvers } : {}),
    ...(sleep !== undefined ? { sleep } : {}),
    now: nowMs,
    ...(meta.ticket !== undefined ? { otherGatesWaiting: async () => (await gatesWaitingOn(deps.home, meta.ticket!, runId)).length > 0 } : {}),
    onWaiting: (stepId, url) =>
      deps.out(`${stepId}: waiting for approval: ${url ?? `perc approve ${runId} | perc reject ${runId} <feedback>`}`),
  });
  const runtime = new HerdrRuntime({
    hc: deps.hc,
    runId,
    // a ticketless run names its terminals after its pipeline
    ticket: meta.ticket ?? meta.pipeline,
    pipeline: meta.pipeline,
    inputs: meta.inputs,
    declaredInputs: Object.keys(v.pipeline.inputs),
    ...(v.graph.stack !== undefined ? { stack: async () => stackTask(v.pipeline, v.graph, await readStack(dir)) } : {}),
    layers: () => layersFor({ home: deps.home, meta }),
    entry: deps.entry,
    runDir: dir,
    worktree: meta.worktree,
    branch: meta.branch,
    base: meta.base,
    mappings,
    grounds: v.grounds,
    ...(meta.space !== undefined ? { space: meta.space } : {}),
    keepTerminals: meta.keepTerminals,
    outliveParent: true,
    // agents start in the worktree with the env Herdr gives the driver terminal: Claude's home as they will resolve it;
    // a foreground drive's env is the user's shell's, so its sessions record none and status falls back
    ...(inDriverTerminal ? { claudeHome: claudeHome(deps.env, deps.home, meta.worktree) } : {}),
    builtins: builtinHandlers({ deps, meta, v, dir, runId, now, gate }),
    gate,
    onAttention,
    onAttentionCleared,
    ...(sleep !== undefined ? { sleep } : {}),
    now: nowMs,
  });

  const granted = grantRound(state);
  if (granted !== undefined) deps.out(`granted one more round on ${granted}`);
  state.status = 'running';
  const save = async (s: RunState): Promise<void> => {
    await saveState(dir, s);
    await attentionWrite;
    await fs.rm(attentionFile, { force: true });
  };
  await save(state);
  // saved running first, so a fan-out parent resumed here waits on this slice instead of pausing on it again
  const woke = await resumeFanOutParent(meta, deps);
  if (woke !== undefined) deps.out(woke);
  // one line per step start and end, so the driver's terminal shows where the run is
  // each wrapper answers only its own steps (groom; the router's choose agent and pick gate) and passes the rest on
  const reusing = reusePriorGroom(skipDecidedRoute(runtime, dir, v.pipeline), dir, v.graph);
  const logged: Runtime = {
    executeStep: async (step, ctx) => {
      deps.out(`${step.id}: started`);
      const outcome = await reusing.executeStep(step, ctx);
      deps.out(`${step.id}: ${outcome.status}${outcome.reason !== undefined ? `: ${outcome.reason}` : ''}`);
      return outcome;
    },
  };
  const walk = (s: RunState) =>
    runGraph(v.graph, s, {
      runtime: logged,
      save,
      now: () => now().toISOString(),
      inputs: meta.inputs,
      readOutput: (rel) => fs.readFile(path.join(dir, rel), 'utf8'),
    });
  let end = await walk(state);
  // a slice resumed while this run was pausing on it found it not yet paused and left it: wait on the slices again
  while (await slicesResumed(runId, dir, deps.home, end, deps.out)) {
    deps.out(`${end.currentStep}: no slice is paused any more; waiting on them again`);
    // saved running before it waits again, so perc status and the panel stop showing it paused
    end.status = 'running';
    delete end.pausedReason;
    delete end.pausedCap;
    await save(end);
    end = await walk(end);
  }

  if (end.status === 'paused') {
    // the findings file is split once, here, so perc status and perc answer number the same items
    if (await numberFindings(dir, end)) await saveState(dir, end);
    deps.out(`run ${runId} paused at ${end.currentStep}: ${unnamed(end.pausedReason ?? '', end.currentStep ?? '')}`);
    if (end.asking !== undefined) deps.out(`answer with: perc answer ${runId} (perc status ${runId} lists them)`);
    // paused on its slices, it resumes by itself once they are (its reason says so)
    else if (pausedSlices(end.pausedReason) === undefined) deps.out(`resume with: perc resume ${runId}`);
    return end;
  }
  await sweepTerminals(deps.hc, runId, { exceptRole: 'driver' });
  if (end.status === 'completed') {
    const url = await prUrl(dir, end);
    deps.out(`run ${runId} completed${url === undefined ? '' : `: ${url}`}`);
  } else {
    deps.out(`run ${runId} failed at ${end.currentStep}`);
  }
  return end;
}
