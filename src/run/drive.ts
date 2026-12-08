import fs from 'node:fs/promises';
import path from 'node:path';
import { runGraph } from '../engine/engine.ts';
import { grantRound, saveState } from '../engine/state.ts';
import type { RunState } from '../engine/state.ts';
import type { Runtime } from '../engine/runtime.ts';
import { HerdrRuntime, sweepTerminals } from '../runtime/herdr-runtime.ts';
import type { Attention } from '../runtime/herdr-runtime.ts';
import type { StackTask } from '../runtime/task.ts';
import { githubGate } from '../tracker/gate.ts';
import { sweepLeftovers, writeFileAtomic } from '../util/fs.ts';
import type { ValidateResult } from '../validate.ts';
import { materializeGrounds, runDir } from '../workspace/run-dir.ts';
import { ensureWorktree } from '../workspace/worktree.ts';
import { numberFindings } from './answer.ts';
import { boardMover } from './board.ts';
import { builtinHandlers } from './builtins.ts';
import { unnamed } from './next-steps.ts';
import { acquireDriverLock, liveness } from './lock.ts';
import { gatesWaitingOn, readPromoteWaiting, waitingRunsOn } from './meta.ts';
import type { RunMeta } from './meta.ts';
import type { DriverDeps } from './prepare.ts';
import { reusePriorGroom } from './reuse-groom.ts';
import { prUrl } from './outputs.ts';
import { checkResumable } from './resumable.ts';
import { skipDecidedRoute } from './route.ts';
import { claudeHome } from '../util/paths.ts';

/** What implement's brief says about a stack: a stack child's part, else the cut of a stacking pipeline. */
export function stackTask(meta: Pick<RunMeta, 'stack'>, pipeline: { stack?: unknown }): { stack?: StackTask } {
  if (meta.stack !== undefined) return { stack: { part: { k: meta.stack.k, n: meta.stack.n } } };
  return pipeline.stack !== undefined ? { stack: { cut: true } } : {};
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
    ...(deps.selfTerminal !== undefined ? { terminal: deps.selfTerminal } : {}),
    now,
  });
  try {
    return await driveHeld(runId, deps, { dir, meta, state, v, now, inDriverTerminal });
  } finally {
    await release();
  }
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
  await ensureWorktree({ repoRoot: meta.repoRoot, dir: meta.worktree, branch: meta.branch, base: meta.base });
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
  // the ticket's card on its boards: started here and at every drive (back from waiting after an answer or resume; a
  // resume at an undecided gate or stack.promote ask brings it back once that decides), waiting while the gate waits or
  // the run pauses, pr_opened from github.open_pr
  // the card is shared by every run on the ticket: started leaves it in waiting while another waiting run holds its mark
  const mover = boardMover({
    gh: deps.gh, out: deps.out, meta, board: v.pipeline.board, runDir: dir, now,
    ...(meta.ticket !== undefined ? { othersWaiting: () => waitingRunsOn(deps.home, meta.ticket!, runId, liveness(deps)) } : {}),
  });
  // the card moves to waiting at the gate's first sleep after it starts waiting, not when it starts: a gate that
  // finds its decision already made (the owner answered while no driver ran) never sleeps, so the card stays put;
  // the gate sleeps only after onWaiting, so a flag left set by such a gate is set again before it is read
  let gateWaiting = false;
  const gateSleep = async (ms: number): Promise<void> => {
    if (gateWaiting) {
      gateWaiting = false;
      await mover.waiting();
    }
    await (sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);
  };
  // one gate for the run: gate steps, and stack.promote asking before it readies a PR
  const gate = mover.gate(githubGate({
    gh: deps.gh,
    runDir: dir,
    runId,
    ...(v.tracker?.approvers !== undefined ? { approvers: v.tracker.approvers } : {}),
    sleep: gateSleep,
    now: nowMs,
    ...(meta.ticket !== undefined ? { otherGatesWaiting: async () => (await gatesWaitingOn(deps.home, meta.ticket!, runId)).length > 0 } : {}),
    onWaiting: (stepId, url) => {
      deps.out(`${stepId}: waiting for approval: ${url ?? `perc approve ${runId} | perc reject ${runId} <feedback>`}`);
      gateWaiting = true;
    },
  }));
  const runtime = new HerdrRuntime({
    hc: deps.hc,
    runId,
    // a ticketless run names its terminals after its pipeline
    ticket: meta.ticket ?? meta.pipeline,
    pipeline: meta.pipeline,
    inputs: meta.inputs,
    declaredInputs: Object.keys(v.pipeline.inputs),
    ...stackTask(meta, v.pipeline),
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
    builtins: builtinHandlers({ deps, meta, v, dir, runId, now, gate, board: mover }),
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
  // one line per step start and end, so the driver's terminal shows where the run is
  // each wrapper answers only its own steps (groom; the router's choose agent and pick gate) and passes the rest on
  const reusing = reusePriorGroom(skipDecidedRoute(runtime, dir, v.pipeline), dir);
  const logged: Runtime = {
    executeStep: async (step, ctx) => {
      // a card held for the gate the drive resumed at comes back when another step runs first (that gate was skipped)
      await mover.stepStarts(step.id);
      deps.out(`${step.id}: started`);
      const outcome = await reusing.executeStep(step, ctx);
      deps.out(`${step.id}: ${outcome.status}${outcome.reason !== undefined ? `: ${outcome.reason}` : ''}`);
      return outcome;
    },
  };
  // a drive that resumes at a gate (it escalated, or the driver died while it waited) is still to decide: the card stays
  // in waiting, and comes back when the gate decides; a granted round jumps back to its loop instead. The step at the
  // cursor, not currentStep: an answer that moves the run past its loop moves only the cursor. stack.promote asks through
  // the same gate, with its step id, and its stack-promote.json names the step while the ask is undecided
  const resumeAt = state.grantedRound === undefined ? v.graph.steps[state.cursor] : undefined;
  const asking = resumeAt !== undefined && (resumeAt.def.kind === 'gate' || (await readPromoteWaiting(dir))?.stepId === resumeAt.id);
  await mover.start(asking ? { gate: resumeAt.id } : {});
  const end = await runGraph(v.graph, state, {
    runtime: logged,
    save,
    now: () => now().toISOString(),
    inputs: meta.inputs,
    readOutput: (rel) => fs.readFile(path.join(dir, rel), 'utf8'),
  });

  if (end.status === 'paused') {
    // every pause waits on the owner: questions, an escalation, the round cap
    await mover.event('waiting');
    // the findings file is split once, here, so perc status and perc answer number the same items
    if (await numberFindings(dir, end)) await saveState(dir, end);
    deps.out(`run ${runId} paused at ${end.currentStep}: ${unnamed(end.pausedReason ?? '', end.currentStep ?? '')}`);
    deps.out(
      end.asking !== undefined
        ? `answer with: perc answer ${runId} (perc status ${runId} lists them)`
        : `resume with: perc resume ${runId}`,
    );
    return end;
  }
  // the run ended without reaching the gate it resumed at
  await mover.release();
  await sweepTerminals(deps.hc, runId, { exceptRole: 'driver' });
  if (end.status === 'completed') {
    const url = await prUrl(dir, end);
    deps.out(`run ${runId} completed${url === undefined ? '' : `: ${url}`}`);
  } else {
    deps.out(`run ${runId} failed at ${end.currentStep}`);
  }
  return end;
}
