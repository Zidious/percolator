import { createHash } from 'node:crypto';
import type { BackEdge, Graph, Step } from '../graph/build.ts';
import { describeGuard, evaluateGuard, guardOf } from './guard.ts';
import type { GuardFacts } from './guard.ts';
import type { LoopRound, NodeOutcome, RunContext, Runtime, VerifyRound } from './runtime.ts';
import type { FindingSource, RunState, StepRecord } from './state.ts';
import { plural } from '../util/plural.ts';

export type RunDeps = {
  runtime: Runtime;
  save: (s: RunState) => Promise<void>;
  now?: () => string;
  /** reads a run-dir-relative output file; rejects when it is gone. Without it, every output reads as '' */
  readOutput?: (rel: string) => Promise<string>;
  /** the run's inputs, for `when` guards on inputs */
  inputs?: Record<string, string>;
};

/**
 * Walk `graph` from `state.cursor` until the run completes, fails or pauses.
 * Mutates and returns `state`; saves after every recorded step. Never mutates `graph`.
 *
 * The caller owns `RunState`. A run paused at an escalating cap stays at the cap: to grant
 * another round, the caller calls `grantRound(state)` (lowers `rounds[pausedCap]`), sets
 * `status = 'running'` and calls `runGraph` again.
 */
export async function runGraph(graph: Graph, state: RunState, deps: RunDeps): Promise<RunState> {
  const now = deps.now ?? (() => new Date().toISOString());
  const { steps } = graph;
  // a resume against another graph would map cursor/rounds onto the wrong steps (and could skip a gate)
  const fingerprint = graphFingerprint(graph);
  if (state.graphFingerprint !== undefined && state.graphFingerprint !== fingerprint) {
    throw new Error('run state was recorded against a different graph (its config or the Percolator version changed since this run started); start a new run');
  }
  if (state.pendingJump && !graph.backEdges[state.pendingJump.edgeId]) {
    throw new Error(`run state has a pending jump on back-edge "${state.pendingJump.edgeId}", which is not in this graph`);
  }
  if (state.grantedRound !== undefined && !graph.backEdges[state.grantedRound]) {
    throw new Error(`run state has a granted round on back-edge "${state.grantedRound}", which is not in this graph`);
  }
  state.graphFingerprint = fingerprint;
  const indexOf = (stepId: string) => steps.findIndex((s) => s.id === stepId);
  // per visit, not persisted: still bounded, since each fresh budget needs an owner resume
  let contractRetried = false;
  const persist = async (): Promise<void> => {
    const current = steps[state.cursor];
    if (current) state.currentStep = current.id;
    else if (state.status !== 'failed') delete state.currentStep; // a run that failed past its end keeps the step it names
    await deps.save(state);
  };
  if (state.status === 'running') {
    delete state.pausedReason;
    delete state.pausedCap;
    if (state.grantedRound !== undefined) {
      // the granted round starts at the loop start; the cap step is not re-run and rounds are already lowered
      jumpBack(graph.backEdges[state.grantedRound]!);
      delete state.grantedRound;
      voidOvertakenJump();
      // saved now, so status shows the loop start while it runs, not the cap step
      await persist();
    }
  }

  while (state.status === 'running' && state.cursor < steps.length) {
    const i = state.cursor;
    const step = steps[i]!;

    // a once hook is done only after it has passed; a fail or escalate must run it again
    if (step.role === 'hook' && step.def.once === true && state.history.some((h) => h.stepId === step.id && h.status === 'pass')) {
      state.cursor = i + 1;
      settle(i);
      // saved because the skipped hook can be the jump point, which changes cursor and rounds
      await persist();
      continue;
    }

    // the exit tail is first match: once an exit ran, the ones after it are skipped
    const ran = exitThatRan();
    if (ran !== undefined && graph.exitSteps.indexOf(step.id) > graph.exitSteps.indexOf(ran)) {
      await skip(i, `exit ${ran} ran`);
      continue;
    }

    const guard = guardOf(step.def);
    // a step that started running this visit (it escalated, or broke its contract) is past its guard: never decided again
    const last = state.history.at(-1);
    const started = last?.stepId === step.id && (last.status === 'escalate' || last.status === 'contract_error');
    if (guard !== undefined && !started) {
      const result = await evaluateGuard(guard, guardFacts(), step.id);
      if ('error' in result) {
        // cursor stays on the step: resume evaluates the guard again
        state.status = 'paused';
        state.pausedReason = result.error;
        await persist();
        continue;
      }
      if (!result.holds) {
        await skip(i, result.reason);
        continue;
      }
    }

    const verify = verifyRoundOf(graph, state, step);
    const previousOutputs = latestOutputs(state);
    // the round after an owner's fix at a verify_only gate (its task says so too); an attempt of it that escalated or
    // broke its contract left no findings to find it by, so its re-run carries the round on
    const gateVerify = verify ? undefined : (resumedGateVerify(graph, started ? last : undefined) ?? gateVerifyOf(step, { graph, previousOutputs }));
    const ctx: RunContext = {
      state,
      graph,
      ...roundAt(i),
      ...(verify ? { verify } : {}),
      ...(gateVerify ? { gateVerify } : {}),
      previousOutputs,
    };
    const startedAt = now();
    const outcome = await deps.runtime.executeStep(step, ctx);
    const endedAt = now();
    const attempt = (state.executed[step.id] ?? 0) + 1;
    state.executed[step.id] = attempt;
    const missing = missingOutputs(step, outcome, graph);
    // the owner's answers to this step are spent once it passes or fails: a contract error or an escalate (a timeout,
    // a crash, new questions, whose answers are added to these) re-runs it, and the re-run still needs them
    const unfinished = missing.length > 0 || outcome.status === 'escalate';
    if (!unfinished && state.answered?.[step.id] !== undefined) {
      delete state.answered[step.id];
      if (Object.keys(state.answered).length === 0) delete state.answered;
    }
    state.history.push({
      stepId: step.id,
      attempt,
      startedAt,
      endedAt,
      status: missing.length > 0 ? 'contract_error' : outcome.status,
      outputs: outcome.outputs,
      ...(verify ? { verifyRound: verify.round } : {}),
      ...(gateVerify ? { gateVerify: gateVerify.gate } : {}),
    });

    if (missing.length > 0) {
      // never a back-edge: retry the same step once, then pause for the owner
      if (contractRetried) {
        state.status = 'paused';
        state.pausedReason = `contract: ${step.stage} missing ${missing.join(', ')}`;
      } else {
        contractRetried = true;
      }
      await persist();
      continue;
    }
    contractRetried = false;

    if (outcome.status === 'escalate') {
      // cursor stays on the step: resume re-runs it
      state.status = 'paused';
      if (outcome.questions !== undefined) {
        const reason = outcome.reason === undefined ? '' : `; ${outcome.reason}`;
        state.pausedReason = `questions: ${step.id} asks ${outcome.questions.length}${reason}`;
        state.asking = { kind: 'questions', stepId: step.id, attempt, items: outcome.questions };
      } else {
        state.pausedReason = outcome.reason ?? `escalate: ${step.id}`;
      }
    } else if (outcome.status === 'fail') {
      const route = graph.failRoutes[step.id];
      const edge = route === undefined ? undefined : graph.backEdges[route];
      if (!edge) {
        state.status = 'failed';
        if (outcome.reason !== undefined) state.failedReason = outcome.reason;
      } else if (edge.jumpAfterIndex === i) {
        // this fail decides the round; an earlier trigger on the same edge is folded into it
        if (state.pendingJump?.edgeId === edge.id) delete state.pendingJump;
        state.cursor = i + 1;
        decide(edge, i, outcome.outputs['findings'], step.id);
      } else {
        // triggered now, decided once the step at jumpAfterIndex has run (hooks run every round);
        // a later trigger on the same edge overwrites, so the latest findings win
        state.pendingJump = { edgeId: edge.id, stepId: step.id, findings: outcome.outputs['findings'] };
        state.cursor = i + 1;
      }
    } else {
      if (step.slotLast && graph.loopStages.includes(step.stage)) delete state.unresolvedFindings;
      state.cursor = i + 1;
      // a pending jump is decided as usual: skipRest never swallows a round
      if (outcome.skipRest !== undefined && state.pendingJump === undefined) {
        for (let j = i + 1; j < steps.length; j++) recordSkipped(j, outcome.skipRest, outcome.skipRestDone ? step.id : undefined);
        state.cursor = steps.length;
        state.status = 'completed';
        await persist();
        continue;
      }
    }
    settle(i);
    await persist();
  }
  // an answer that moves past a loop at the end of the graph leaves nothing to run
  if (state.status === 'running' && state.cursor >= steps.length) {
    finish();
    await persist();
  }
  return state;

  /** Records step `i` skipped and moves past it: a resume never decides it again; a skipped step's contract is waived. */
  async function skip(i: number, reason: string): Promise<void> {
    recordSkipped(i, reason);
    state.cursor = i + 1;
    settle(i);
    await persist();
  }

  function recordSkipped(i: number, reason: string, doneBy?: string): void {
    const step = steps[i]!;
    const at = now();
    const attempt = (state.executed[step.id] ?? 0) + 1;
    state.executed[step.id] = attempt;
    state.history.push({
      stepId: step.id, attempt, startedAt: at, endedAt: at, status: 'skipped', outputs: {}, skipReason: reason, ...(doneBy !== undefined ? { doneBy } : {}),
    });
  }

  /** The exit of the tail that passed, if one did. */
  function exitThatRan(): string | undefined {
    return graph.exitSteps.find((id) => state.history.some((h) => h.stepId === id && h.status === 'pass'));
  }

  /** The end of the graph: completed, or failed when the pipeline has an exit tail and none of its exits ran. */
  function finish(): void {
    if (graph.exitSteps.length > 0 && exitThatRan() === undefined) {
      state.status = 'failed';
      state.currentStep = graph.exitSteps.at(-1);
      const tried = graph.exitSteps.map((id) => {
        const guard = guardOf(steps.find((s) => s.id === id)!.def);
        return guard === undefined ? id : `${id} (${describeGuard(guard)})`;
      });
      state.failedReason =
        tried.length === 1
          ? `no exit ran: ${tried[0]} was false; fix the guard or remove it`
          : `no exit ran: ${tried.join(', ')} were all false; fix the guards or add an unguarded exit last`;
      return;
    }
    state.status = 'completed';
  }

  /** What a `when` guard reads: the latest output of a key across the steps that ran, and the run's inputs. */
  function guardFacts(): GuardFacts {
    return {
      output: async (key) => {
        const rel = latestOutputPath(state, key);
        if (rel === undefined) return undefined;
        if (deps.readOutput === undefined) return '';
        return deps.readOutput(rel).catch(() => '');
      },
      outputFile: (key) => latestOutputPath(state, key),
      input: (name) => deps.inputs?.[name],
    };
  }

  /**
   * Round and cap of the smallest back-edge span containing step `i`; 1 of 1 outside any loop.
   * The round is clamped: a resume at the cap re-runs the step in the last round, not past it.
   * `loops` lists every loop containing `i`, outermost first, counting rounds granted past a cap.
   */
  function roundAt(i: number): { round: number; maxRounds: number; loops: LoopRound[] } {
    const span = (e: BackEdge) => e.jumpAfterIndex - e.toStepIndex;
    const containing = Object.values(graph.backEdges).filter((e) => e.toStepIndex <= i && i <= e.jumpAfterIndex);
    const around = [...containing].sort((a, b) => span(b) - span(a) || a.toStepIndex - b.toStepIndex || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const clamped = (e: BackEdge) => Math.min(1 + (state.rounds[e.id] ?? 0), e.maxRounds);
    const loops = around.map((e) => {
      const granted = state.granted?.[e.id] ?? 0;
      return { from: e.fromStepId, round: clamped(e) + granted, maxRounds: e.maxRounds, granted };
    });
    let inner: BackEdge | undefined;
    for (const e of containing) if (!inner || span(e) < span(inner)) inner = e;
    if (!inner) return { round: 1, maxRounds: 1, loops };
    return { round: clamped(inner), maxRounds: inner.maxRounds, loops };
  }

  /** After the step at `i`: resolve a pending jump that is due or overtaken, and detect completion. */
  function settle(i: number): void {
    if (state.status === 'running') {
      voidOvertakenJump();
      const pending = state.pendingJump;
      if (pending) {
        const edge = graph.backEdges[pending.edgeId]!;
        if (edge.jumpAfterIndex === i) {
          delete state.pendingJump;
          // older states have no stepId: their trigger was the edge's own step
          decide(edge, i, pending.findings, pending.stepId ?? edge.fromStepId);
        }
      }
    }
    if (state.status === 'running' && state.cursor >= steps.length) finish();
  }

  /** A jump back to or before a pending jump's trigger step voids the pending round. */
  function voidOvertakenJump(): void {
    const pending = state.pendingJump;
    if (!pending) return;
    // older states have no stepId: their trigger was the edge's own step
    const trigger = pending.stepId ?? graph.backEdges[pending.edgeId]!.fromStepId;
    if (state.cursor <= indexOf(trigger)) delete state.pendingJump;
  }

  /** Move the cursor to the start of `edge`'s loop; loops nested inside the re-run span start fresh. */
  function jumpBack(edge: BackEdge): void {
    state.cursor = edge.toStepIndex;
    const from = indexOf(edge.fromStepId);
    for (const other of Object.values(graph.backEdges)) {
      const t = indexOf(other.fromStepId);
      if (other.id !== edge.id && t >= edge.toStepIndex && t < from) {
        delete state.rounds[other.id];
        if (state.granted?.[other.id] !== undefined) delete state.granted[other.id];
      }
    }
  }

  /** Steps up to `i` in `edge`'s loop that route their fail to it and failed with findings in this round, in step order. */
  function failedInRound(edge: BackEdge, i: number): FindingSource[] {
    const out: FindingSource[] = [];
    // each step of the span ran this round before the cursor reached `i`, so its latest record is this round's
    for (const s of steps.slice(edge.toStepIndex, i + 1)) {
      if (graph.failRoutes[s.id] !== edge.id) continue;
      const last = state.history.findLast((h) => h.stepId === s.id && h.status !== 'contract_error');
      const f = last?.outputs['findings'];
      if (last?.status === 'fail' && typeof f === 'string') out.push({ stepId: s.id, attempt: last.attempt, findings: f });
    }
    return out;
  }

  /** Count a round on `edge` after the step at `i` (`fromStep` failed with `findings`): jump back, or apply the cap. */
  function decide(edge: BackEdge, i: number, findings: string | undefined, fromStep: string): void {
    // clamped: failing again after resuming at a cap does not count past it
    const n = Math.min((state.rounds[edge.id] ?? 0) + 1, edge.maxRounds);
    state.rounds[edge.id] = n;
    if (n < edge.maxRounds) {
      jumpBack(edge);
    } else if (edge.onCap === 'continue') {
      // a stage loop at its cap asks the owner which findings to fix; the cursor stays on the step that decided
      state.cursor = i;
      state.status = 'paused';
      state.pausedReason = `findings: ${edge.id} reached ${plural(edge.maxRounds, 'round')}`;
      const also = failedInRound(edge, i).filter((f) => f.stepId !== fromStep);
      state.asking = {
        kind: 'findings',
        stepId: fromStep,
        attempt: state.executed[fromStep] ?? 0,
        edgeId: edge.id,
        ...(findings === undefined ? {} : { findings }),
        ...(also.length === 0 ? {} : { also }),
      };
    } else {
      // cursor stays on the step: resume re-runs it
      state.cursor = i;
      state.status = 'paused';
      state.pausedReason = `cap: ${edge.id} reached ${plural(edge.maxRounds, 'round')}`;
      state.pausedCap = edge.id;
    }
  }
}

/**
 * The round a slot step runs in when the owner granted it at the cap of the findings loop (`onCap: 'continue'`) its
 * fail routes to; undefined before the cap, outside such a loop, and for rounds granted on an escalating edge.
 */
export function verifyRoundOf(graph: Graph, state: RunState, step: Step): VerifyRound | undefined {
  if (step.role !== 'slot') return undefined;
  const route = graph.failRoutes[step.id];
  const edge = route === undefined ? undefined : graph.backEdges[route];
  if (!edge || edge.onCap !== 'continue') return undefined;
  const granted = state.granted?.[edge.id] ?? 0;
  if (granted <= 0) return undefined;
  return { edgeId: edge.id, round: edge.maxRounds + granted, maxRounds: edge.maxRounds };
}

/**
 * The verify_only gate whose latest record is a fix (it wrote `ticked`) and whose findings `step` wrote: the nearest
 * step before the gate whose latest outputs hold the gate's findings key. That step's next round verifies the ticked
 * items only (its task says so) and its record is marked (`gateVerify`), so its notes reach the deliverables.
 */
export function gateVerifyOf(step: Step, ctx: Pick<RunContext, 'graph' | 'previousOutputs'>): { gate: string; key: string } | undefined {
  const steps = ctx.graph.steps;
  for (const [i, g] of steps.entries()) {
    const key = g.def?.findings;
    const latest = ctx.previousOutputs[g.id];
    if (g.def?.kind !== 'gate' || g.def.verify_only !== true || key === undefined) continue;
    if (latest?.ticked === undefined || latest.findings === undefined) continue;
    const from = steps.slice(0, i).findLast((s) => ctx.previousOutputs[s.id]?.[key] !== undefined);
    if (from?.id === step.id) return { gate: g.id, key };
  }
  return undefined;
}

/** The verify round an unfinished attempt (escalated, or a contract error) of the step ran in, if it ran in one. */
function resumedGateVerify(graph: Graph, last: StepRecord | undefined): { gate: string; key: string } | undefined {
  if (last?.gateVerify === undefined) return undefined;
  const key = graph.steps.find((s) => s.id === last.gateVerify)?.def?.findings;
  return key === undefined ? undefined : { gate: last.gateVerify, key };
}

export function graphFingerprint(graph: Graph): string {
  const { steps, backEdges } = graph;
  return createHash('sha256')
    .update(JSON.stringify({ steps: steps.map((s) => [s.id, s.def]), backEdges }))
    .digest('hex');
}

/** Required outputs absent from a stage's last slot node (on pass; loop stages also on fail; escalate is exempt). */
function missingOutputs(step: Step, outcome: NodeOutcome, graph: Graph): string[] {
  if (!step.slotLast || step.stage === 'before-all' || step.stage === 'after-all') return [];
  if (outcome.status === 'escalate') return [];
  if (outcome.status === 'fail' && !graph.loopStages.includes(step.stage)) return [];
  return (graph.contracts[step.stage] ?? []).filter((k) => typeof outcome.outputs[k] !== 'string');
}

/** A record whose outputs count: a contract error's are not valid, and a skipped step wrote nothing. */
const recordsOutputs = (h: StepRecord) => h.status !== 'contract_error' && h.status !== 'skipped';

/** Copies of each step's latest valid (non-contract_error, non-skipped) outputs: a runtime cannot alter history. */
export function latestOutputs(state: RunState): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const h of state.history) if (recordsOutputs(h)) out[h.stepId] = h.outputs;
  // the owner's answers override the outputs of the step they answer
  for (const [stepId, answers] of Object.entries(state.answered ?? {})) out[stepId] = { ...out[stepId], ...answers };
  return structuredClone(out);
}

/** The run-dir-relative path of `key` in the latest outputs (`latestOutputs`) of the step that last recorded any. */
function latestOutputPath(state: RunState, key: string): string | undefined {
  const outputs = latestOutputs(state);
  const lastAt = (stepId: string) => state.history.findLastIndex((h) => h.stepId === stepId && recordsOutputs(h));
  const byRecency = Object.keys(outputs).sort((a, b) => lastAt(b) - lastAt(a));
  for (const stepId of byRecency) {
    const rel = outputs[stepId]![key];
    if (rel !== undefined) return rel;
  }
  return undefined;
}
