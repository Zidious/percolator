import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ADAPTERS } from '../adapters/index.ts';
import { effectiveKind } from '../config/schema.ts';
import type { NodeOutcome, RunContext, Runtime } from '../engine/runtime.ts';
import type { Step } from '../graph/build.ts';
import { INPUT_PLACEHOLDER } from '../graph/guards.ts';
import { mappingsFor, resolveInGround } from '../grounds/mappings.ts';
import { runGit } from '../grounds/git.ts';
import type { ResolvedGround } from '../grounds/resolve.ts';
import { HcError } from '../herdr/hc.ts';
import type { Hc, Terminal } from '../herdr/hc.ts';
import { appendSession } from '../run/session.ts';
import type { LayerRun } from '../stack/each.ts';
import { updateStackPr } from '../stack/file.ts';
import { oneLine } from '../util/errors.ts';
import { exists, writeFileAtomic } from '../util/fs.ts';
import { buildSkillPlugins, findSkill, roundDir, stepDir } from '../workspace/run-dir.ts';
import type { MaterializedMapping } from '../workspace/run-dir.ts';
import { collectOutputs, readDone } from './outcome.ts';
import type { DoneResult } from './outcome.ts';
import { buildTask } from './task.ts';
import type { LayerTask, StackTask } from './task.ts';

export type Attention = { stepId: string; terminal: string; kind: 'blocked' | 'error' | 'idle' };
export type StepIo = { stepDir: string; outputsDir: string };
export type StepHandler = (step: Step, ctx: RunContext, io: StepIo) => Promise<NodeOutcome>;

export type HerdrRuntimeOptions = {
  hc: Hc;
  runId: string;
  /** the run's ticket, or its pipeline on a ticketless run (terminal names, {{ticket}}) */
  ticket: string;
  runDir: string;
  worktree: string;
  branch: string;
  base: string;
  mappings: MaterializedMapping[];
  grounds: Record<string, ResolvedGround>;
  space?: string;
  parentTerminal?: string;
  /** the run's pipeline, for task briefs and {{pipeline}}; default the graph's pipeline */
  pipeline?: string;
  /** run inputs, for {{input_<name>}}; default none */
  inputs?: Record<string, string>;
  /** the inputs the pipeline declares: one the run was not given renders as '' in {{input_<name>}} */
  declaredInputs?: readonly string[];
  /** a stacking pipeline's run: the stack brief, asked for at each agent step since the stack is set up mid-run */
  stack?: () => Promise<StackTask | undefined>;
  /** the stack layers a `layers: each` node runs on, asked for at each such step since the stack is set up mid-run */
  layers?: () => Promise<LayerRun | undefined>;
  /** absolute path of the perc CLI entry: a script with `stdout` runs through `perc capture`; default none */
  entry?: string;
  keepTerminals?: boolean;
  /** node terminals survive perc exiting (hc --outlive-parent), so a paused run can adopt them; default true */
  outliveParent?: boolean;
  pollMs?: number;
  /** an agent idle at turn 0 is still starting: not attention until this long after waiting starts; default 120 */
  bootGraceS?: number;
  waitTimeoutS?: number;
  transcriptLines?: number;
  builtins?: Record<string, StepHandler>;
  gate?: StepHandler;
  onAttention?: (a: Attention) => void;
  /** idle (or done) must be seen on this many polls in a row before it is attention; default 3 */
  idlePolls?: number;
  /** the terminal whose attention was raised reports working again */
  onAttentionCleared?: (a: { stepId: string; terminal: string }) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** the Claude session id of each agent launch (adapters with `sessions`); default crypto.randomUUID */
  newSessionId?: () => string;
  /** the Claude home its agents write their logs under, recorded with each session; default none recorded */
  claudeHome?: string;
  /** the worktree's HEAD, recorded when an agent attempt starts ({{reviewed_head}}); default `git rev-parse HEAD` */
  head?: (worktree: string) => Promise<string>;
};

const NAME_MAX = 32;

/** What a step's terminal launches: its argv and, for an adapter with sessions, the session id in it. */
type Launch = { argv: string[]; sessionId?: string };


const slug = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * `<ticket>_<step>_a<attempt>_<hash4>`, at most 32 chars: deterministic, so a resumed run finds the
 * terminal it started. The hash covers run id and step id. Only the step part is shortened.
 */
export function terminalName(runId: string, ticket: string, stepId: string, attempt: number): string {
  const issue = /#(\d+)$/.exec(ticket) ?? /\/issues\/(\d+)$/.exec(ticket);
  const ticketPart = issue ? `t${issue[1]!.slice(-8)}` : slug(ticket).slice(0, 8).replace(/-+$/, '') || 't';
  // the step id is hashed too: ids with the same slug (plan.0 / plan-0, Lint / lint) get distinct names
  const h4 = createHash('sha256').update(`${runId}\0${stepId}`).digest('hex').slice(0, 4);
  const tail = `_a${attempt}_${h4}`;
  const room = NAME_MAX - ticketPart.length - 1 - tail.length;
  const stepPart = slug(stepId).slice(0, Math.max(room, 0)).replace(/-+$/, '');
  return `${ticketPart}_${stepPart}${tail}`;
}

function ioFor(runDir: string, stepId: string, attempt: number): StepIo {
  const dir = stepDir(runDir, stepId, attempt);
  return { stepDir: dir, outputsDir: path.join(dir, 'outputs') };
}

const escalate = (reason: string): NodeOutcome => ({ status: 'escalate', outputs: {}, reason });

/** The worktree HEAD an agent attempt started from, in its step dir. */
const HEAD_FILE = 'head.txt';

/** In an escalated agent's step dir: the escalation being answered, moved aside from done.json until the reply is sent, then sent. */
const ESCALATED_FILE = 'escalated.json';
const ESCALATED_SENT_FILE = 'escalated.sent.json';
/**
 * In an agent's step dir, beside an escalate done.json that perc collected: that escalation (its reason and questions)
 * and the attempt the engine records for it. An escalate done.json that differs from it, or with no marker beside it,
 * is one nobody has seen yet (written after a timeout, or after the owner answered in the terminal itself).
 */
const ESCALATED_ATTEMPT_FILE = 'escalated-attempt.json';
/** In an agent's step dir: the latest attempt a resume adopted its terminal for. */
const RAN_ATTEMPT_FILE = 'ran-attempt.txt';

type Escalation = { reason?: string; questions?: string[] };
const escalationKey = (e: Escalation): string => JSON.stringify([e.reason ?? null, e.questions ?? null]);

const writeAttempt = (io: StepIo, file: string, attempt: number): Promise<void> =>
  writeFileAtomic(path.join(io.stepDir, file), `${attempt}\n`);

/** Mark `escalation`, collected as `attempt`, as shown to the owner. */
const markSeen = (io: StepIo, attempt: number, escalation: Escalation): Promise<void> =>
  writeFileAtomic(
    path.join(io.stepDir, ESCALATED_ATTEMPT_FILE),
    `${JSON.stringify({ attempt, reason: escalation.reason, questions: escalation.questions })}\n`,
  );

/**
 * The attempt `done` was collected as, when it is the escalation the marker records; undefined for any other done.json.
 * One collected as the current attempt itself was not recorded by the engine yet: callers compare with it.
 */
async function seenAs(io: StepIo, done: DoneResult): Promise<number | undefined> {
  if (done.kind !== 'ok' || done.status !== 'escalate') return undefined;
  const marker = await readMarker(io);
  return marker !== undefined && escalationKey(marker) === escalationKey(done) ? marker.attempt : undefined;
}

async function readMarker(io: StepIo): Promise<(Escalation & { attempt: number }) | undefined> {
  const text = await fs.readFile(path.join(io.stepDir, ESCALATED_ATTEMPT_FILE), 'utf8').catch(() => '');
  try {
    const m = JSON.parse(text) as { attempt?: unknown; reason?: unknown; questions?: unknown };
    if (!Number.isInteger(m.attempt)) return undefined;
    return {
      attempt: m.attempt as number,
      ...(typeof m.reason === 'string' ? { reason: m.reason } : {}),
      ...(Array.isArray(m.questions) ? { questions: m.questions.map(String) } : {}),
    };
  } catch {
    return undefined;
  }
}

async function readAttempt(io: StepIo, file: string): Promise<number | undefined> {
  const text = await fs.readFile(path.join(io.stepDir, file), 'utf8').catch(() => '');
  return /^\d+$/.test(text.trim()) ? Number(text.trim()) : undefined;
}

const gitHead = (worktree: string): Promise<string> => runGit(['rev-parse', 'HEAD'], worktree);

/** Why a runGit call failed, on one line, without its `git … failed: ` prefix. */
export const gitWhy = (err: unknown): string => oneLine((err as Error).message.replace(/^git .*? failed: /, ''));

/**
 * {{reviewed_head}}: the HEAD the step's latest attempt that finished a round started from, by the run's history
 * (pass or fail; an escalation or a contract error re-runs the same round); '' when there is none (round 1, or
 * only unfinished attempts) or it recorded none. A round finished by an adopted terminal ran in an earlier attempt's
 * dir: its outputs point there; without outputs, the nearest earlier attempt dir that recorded a HEAD is it.
 */
async function reviewedHead(runDir: string, ctx: RunContext, stepId: string, dirId = stepId): Promise<string> {
  const finished = ctx.state.history.findLast((r) => r.stepId === stepId && (r.status === 'pass' || r.status === 'fail'));
  if (finished === undefined) return '';
  const dir = await roundDir(runDir, dirId, finished.attempt, finished.outputs, (d) => exists(path.join(d, HEAD_FILE)));
  if (dir === undefined) return '';
  try {
    return (await fs.readFile(path.join(dir, HEAD_FILE), 'utf8')).trim();
  } catch {
    return '';
  }
}

/** Why terminal `n`, labelled `percolator.run=<owner>`, is left alone; undefined when it belongs to `runId`. */
export function foreignTerminal(t: Terminal, n: string, runId: string): string | undefined {
  const owner = t.labels['percolator.run'];
  if (owner === runId) return undefined;
  return `terminal ${n} is not part of run ${runId} (percolator.run=${owner ?? 'none'}); remove it with hc rm or rename it, then resume`;
}

/** A terminal not labelled with this run is never re-attached to, adopted, killed or removed. */
function notOurs(t: Terminal, n: string, runId: string): NodeOutcome | undefined {
  const reason = foreignTerminal(t, n, runId);
  return reason === undefined ? undefined : escalate(reason);
}

/**
 * Kill and remove every terminal of run `runId` (finished ones too), except those whose
 * `percolator.role` is `exceptRole`. Returns the names removed.
 */
export async function sweepTerminals(hc: Hc, runId: string, o: { exceptRole?: string } = {}): Promise<string[]> {
  const removed: string[] = [];
  for (const t of await hc.list({ labels: { 'percolator.run': runId }, all: true })) {
    const n = t.name ?? t.address;
    // hc ls returns no labels: get them, and re-check ownership rather than trusting the server-side filter
    const labels = Object.keys(t.labels).length > 0 ? t.labels : (await hc.get(n))?.labels;
    if (labels?.['percolator.run'] !== runId) continue;
    if (o.exceptRole !== undefined && labels['percolator.role'] === o.exceptRole) continue;
    await hc.kill(n);
    await hc.rm(n);
    removed.push(n);
  }
  return removed;
}

export class HerdrRuntime implements Runtime {
  readonly #o: HerdrRuntimeOptions;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;

  constructor(o: HerdrRuntimeOptions) {
    this.#o = o;
    this.#sleep = o.sleep ?? ((ms) => delay(ms));
    this.#now = o.now ?? Date.now;
  }

  async executeStep(step: Step, ctx: RunContext): Promise<NodeOutcome> {
    const kind = effectiveKind(step.def);
    if ((kind === 'agent' || kind === 'script') && step.def.layers === 'each') {
      const run = await this.#o.layers?.();
      if (run !== undefined && run.layers.length >= 2) return this.#eachLayer(step, ctx, run);
    }
    return this.#executeOne(step, ctx, step.id);
  }

  /**
   * A `layers: each` node: once per layer, bottom up, each with its layer branch checked out and under its own sub-id
   * `<step>.l<k>` (terminal name, step dir). A layer that passed in this attempt, or in one of the attempts that
   * escalated in a row just before it (a resume), is not run again; after a fail every layer runs again. The first layer
   * that fails or escalates ends it, as the step's outcome. The worktree goes back to `run.restore` whatever happens;
   * a restore that fails escalates, after the outcome's own reason.
   */
  async #eachLayer(step: Step, ctx: RunContext, run: LayerRun): Promise<NodeOutcome> {
    const o = this.#o;
    let outcome: NodeOutcome;
    try {
      outcome = await this.#layerLoop(step, ctx, run);
    } catch (err) {
      // the error is what went wrong: a restore that fails as well does not hide it
      await this.#checkout(run.restore).catch(() => {});
      throw err;
    }
    try {
      await this.#checkout(run.restore);
    } catch (err) {
      // left on a layer branch, a later step (an on_fail loop) would commit there: the owner restores it first
      if (outcome.status === 'pass') {
        return escalate(`git checkout ${run.restore} in ${o.worktree} failed for run ${o.runId}: ${gitWhy(err)}; check out ${run.restore} there, then perc resume ${o.runId}`);
      }
      const reason = `${outcome.reason}; then restoring ${run.restore} failed: ${gitWhy(err)}; check out ${run.restore} in ${o.worktree}, then perc resume ${o.runId}`;
      return { status: 'escalate', outputs: outcome.outputs, reason };
    }
    return outcome;
  }

  async #layerLoop(step: Step, ctx: RunContext, run: LayerRun): Promise<NodeOutcome> {
    const o = this.#o;
    const attempt = (ctx.state.executed[step.id] ?? 0) + 1;
    const n = run.layers.at(-1)!.k;
    // a resume after an escalation (the engine recorded it and bumped the attempt): the attempts that escalated in a
    // row up to now, whose passed layers are not run again; after a fail (on_fail) every layer runs again
    const escalated: number[] = [];
    for (const r of ctx.state.history.filter((h) => h.stepId === step.id).reverse()) {
      if (r.status !== 'escalate') break;
      escalated.push(r.attempt);
    }
    let outcome: NodeOutcome = { status: 'pass', outputs: {} };
    for (const l of run.layers) {
      const subId = `${step.id}.l${l.k}`;
      const io = ioFor(o.runDir, subId, attempt);
      const passedIn = await this.#passedLayer(subId, [attempt, ...escalated]);
      if (passedIn !== undefined) {
        outcome = await this.#collect({ status: 'pass' }, passedIn);
        // recorded in this attempt too, so a later resume finds it here; no outputs dir is needed, since the escalated
        // layer above it always runs again, so a skipped layer is never the last one whose outputs are the step's
        if (passedIn.stepDir !== io.stepDir) {
          await fs.mkdir(io.stepDir, { recursive: true });
          await writeFileAtomic(path.join(io.stepDir, 'done.json'), '{"status":"pass"}\n');
        }
      } else {
        try {
          await this.#checkout(l.branch);
        } catch (err) {
          return escalate(
            `layer ${l.k} (${l.branch}): git checkout ${l.branch} in ${o.worktree} failed for run ${o.runId}: ${gitWhy(err)}; commit or discard the changes there, then perc resume ${o.runId}`,
          );
        }
        outcome = await this.#executeOne(step, ctx, subId, { k: l.k, n, title: l.title, branch: l.branch });
        // a script leaves no done.json: its pass is recorded, so a resume skips the layer
        const doneFile = path.join(io.stepDir, 'done.json');
        if (outcome.status === 'pass' && !(await exists(doneFile))) await writeFileAtomic(doneFile, '{"status":"pass"}\n');
      }
      if (outcome.status !== 'escalate') await updateStackPr(run.stackDir, l.k, { checks: outcome.status === 'pass' ? 'pass' : 'fail' });
      if (outcome.status !== 'pass') {
        return { ...outcome, reason: `layer ${l.k} (${l.branch}): ${outcome.reason ?? outcome.status}` };
      }
    }
    // every layer passed: the step's outputs are the top layer's
    return outcome;
  }

  /** The step dir, of the first of `attempts`, where layer run `subId` passed; undefined when it passed in none. */
  async #passedLayer(subId: string, attempts: number[]): Promise<StepIo | undefined> {
    for (const a of attempts) {
      const io = ioFor(this.#o.runDir, subId, a);
      const done = await readDone(path.join(io.stepDir, 'done.json'));
      if (done.kind === 'ok' && done.status === 'pass') return io;
    }
    return undefined;
  }

  #checkout(branch: string): Promise<string> {
    return runGit(['checkout', '--quiet', branch, '--'], this.#o.worktree);
  }

  /** The step, run once as `id` (the step's own id, or a layer's sub-id): its terminal name and step dir. */
  async #executeOne(step: Step, ctx: RunContext, id: string, layer?: LayerTask): Promise<NodeOutcome> {
    const o = this.#o;
    const attempt = (ctx.state.executed[step.id] ?? 0) + 1;
    const kind = effectiveKind(step.def);
    const isTerminal = kind === 'agent' || kind === 'script';

    // an escalation (timeout_s, invalid done.json, an agent's own) left an earlier attempt's terminal running: resume
    // adopts the newest one (each escalation bumps the attempt, so the newest live one may be several attempts back).
    // The agent whose escalation paused the run gets the owner's reply (#resumeEscalated), or has already finished
    // in its terminal. One that already wrote a valid done.json is adopted too (collected, then cleaned up, so no
    // second agent starts), unless terminals are kept: a kept terminal is expected to stay live after its step.
    if (isTerminal) {
      const last = ctx.state.history.findLast((r) => r.stepId === step.id);
      const escalation = kind === 'agent' && last?.status === 'escalate' ? last.attempt : undefined;
      for (let prev = attempt - 1; prev >= 1; prev--) {
        const prevIo = ioFor(o.runDir, id, prev);
        const prevName = terminalName(o.runId, o.ticket, id, prev);
        const t = await o.hc.get(prevName);
        // attempt `escalation` ran in this terminal: launched by it, or adopted by it then or since
        const ranEscalation = escalation !== undefined && (prev === escalation || ((await readAttempt(prevIo, RAN_ATTEMPT_FILE)) ?? 0) >= escalation);
        if (t?.state !== 'live') {
          if (!ranEscalation) continue;
          // its agent may have finished the step in its terminal before exiting: collect that rather than start over
          if (t !== undefined) {
            const foreign = notOurs(t, prevName, o.runId);
            if (foreign) return foreign;
          }
          const finished = await this.#collectExited(prevIo, prevName, t, attempt);
          if (finished !== undefined) return finished;
          continue;
        }
        if (ranEscalation) {
          const foreign = notOurs(t, prevName, o.runId);
          if (foreign) return foreign;
          const resumed = await this.#resumeEscalated(step, ctx, prevIo, prevName, attempt);
          if (resumed !== undefined) return resumed;
          // its terminal closed before the reply reached it, with nothing to collect, and is removed: a fresh attempt
          // starts with the answers
          break;
        }
        const done = await readDone(path.join(prevIo.stepDir, 'done.json'));
        // recorded by the engine: collected by an earlier attempt (one collected as `attempt` itself was not recorded)
        const marked = await seenAs(prevIo, done);
        const seenEscalation = marked !== undefined && marked < attempt;
        if (seenEscalation) {
          // its agent waits for a reply to an escalation this resume does not answer: end it, so none runs beside it
          const foreign = notOurs(t, prevName, o.runId);
          if (foreign) return foreign;
          await o.hc.kill(prevName);
          await o.hc.rm(prevName);
          continue;
        }
        // a kept terminal's pass or fail is an earlier round's; an escalation nobody has seen yet is collected
        if (o.keepTerminals && done.kind === 'ok' && done.status !== 'escalate') continue;
        const foreign = notOurs(t, prevName, o.runId);
        if (foreign) return foreign;
        // from here the terminal runs `attempt`: should it escalate, the next resume finds it by this
        if (kind === 'agent') await writeAttempt(prevIo, RAN_ATTEMPT_FILE, attempt);
        return this.#await(step, kind === 'agent', prevIo, prevName, attempt, id);
      }
    }

    const io = ioFor(o.runDir, id, attempt);
    await fs.mkdir(io.outputsDir, { recursive: true });
    if (kind === 'builtin') {
      const handler = o.builtins?.[step.def.builtin!];
      return handler ? handler(step, ctx, io) : escalate(`no builtin "${step.def.builtin}" is installed`);
    }
    if (kind === 'gate') return o.gate ? o.gate(step, ctx, io) : escalate(`gate ${step.id} needs approval`);

    let launch: Launch;
    try {
      const prepared = kind === 'agent' ? await this.#prepareAgent(step, ctx, io, id, layer) : this.#scriptArgv(step, io, await this.#layerOf(step, layer));
      if ('fail' in prepared) return { status: 'fail', outputs: {}, reason: prepared.fail };
      launch = Array.isArray(prepared) ? { argv: prepared } : prepared;
    } catch (err) {
      return escalate((err as Error).message);
    }
    return this.#runTerminal(step, kind === 'agent', launch, io, terminalName(o.runId, o.ticket, id, attempt), attempt, id);
  }

  /**
   * Resume, in its own terminal, the live agent that ran the escalated attempt the run paused on. The escalation the
   * owner was shown goes aside first, so it is never read as the outcome again; then the owner's answers (or word that
   * the owner resumed it) go to the agent. Any other done.json the agent wrote since (a pass, a fail, an escalation
   * nobody has seen) is collected as is. Undefined when the terminal closed before the reply reached it.
   */
  async #resumeEscalated(step: Step, ctx: RunContext, io: StepIo, n: string, attempt: number): Promise<NodeOutcome | undefined> {
    // from here the terminal runs `attempt`: a later resume finds it by this
    await writeAttempt(io, RAN_ATTEMPT_FILE, attempt);
    const doneFile = path.join(io.stepDir, 'done.json');
    const pending = path.join(io.stepDir, ESCALATED_FILE);
    const marker = path.join(io.stepDir, ESCALATED_ATTEMPT_FILE);
    // collected by an earlier attempt, so the engine recorded it; one collected as `attempt` itself was not recorded
    const seen = await seenAs(io, await readDone(doneFile));
    if (seen !== undefined && seen < attempt) await fs.rename(doneFile, pending);
    // pending and nothing newer: not sent yet (a resume that stopped after moving it aside sends it now)
    if (!(await exists(doneFile)) && (await exists(pending))) {
      const asked = await readDone(pending);
      if ((await readMarker(io)) !== undefined && (await seenAs(io, asked)) === undefined) {
        // the agent wrote this (a pass, a fail, new questions) just before it was moved aside: it goes back, unless the
        // agent has written a newer one since, and is collected as is; the escalation the owner saw is not its own now
        await fs.copyFile(pending, doneFile, fs.constants.COPYFILE_EXCL).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'EEXIST') throw err;
        });
        await fs.rm(pending);
        await fs.rm(marker, { force: true });
        return this.#await(step, true, io, n, attempt);
      }
      // no marker may outlive the reply: the agent's next escalation is one nobody has seen
      await fs.rm(marker, { force: true });
      // the answers on record may be an earlier round's: they are this escalation's only when it asked questions
      const answers = asked.kind === 'ok' && asked.questions !== undefined ? ctx.state.answered?.[step.id]?.answers : undefined;
      const task = path.join(io.stepDir, 'task.md');
      const text =
        answers === undefined
          ? `The owner resumed this step after your escalation. Carry on with your task in ${task}, and write ${doneFile} again when you finish.`
          : `The owner answered your questions in ${path.join(this.#o.runDir, answers)}. Read the answers, carry on with your task in ${task}, and write ${doneFile} again when you finish.`;
      try {
        await this.#o.hc.send(n, text);
      } catch (err) {
        if (!(err instanceof HcError)) throw err;
        // gone or exited, whatever kind hc reports for that: collect what its agent finished, or (undefined) the
        // caller starts a fresh agent; when hc cannot say, the owner checks the terminal
        let t: Terminal | undefined | 'unknown';
        try {
          t = await this.#o.hc.get(n);
        } catch (getErr) {
          if (!(getErr instanceof HcError)) throw getErr;
          t = 'unknown';
        }
        if (t !== 'unknown' && t?.state !== 'live') return this.#collectExited(io, n, t, attempt);
        const what = answers === undefined ? 'word that the owner resumed it' : "the owner's answers";
        return escalate(`could not send ${what} to ${n} (${err.message}); check that terminal, then resume`);
      }
      await fs.rename(pending, path.join(io.stepDir, ESCALATED_SENT_FILE));
    }
    return this.#await(step, true, io, n, attempt);
  }

  /**
   * The terminal that ran the escalated attempt has finished or is gone (`t` undefined). Collect the done.json its
   * agent wrote after the escalation the owner saw (a pass, a fail, or an escalation nobody has seen), and remove a
   * finished terminal unless terminals are kept. Undefined when there is nothing new to collect: the escalation the
   * owner saw, or no valid done.json.
   */
  async #collectExited(io: StepIo, n: string, t: Terminal | undefined, attempt: number): Promise<NodeOutcome | undefined> {
    const done = await readDone(path.join(io.stepDir, 'done.json'));
    // collected by an earlier attempt, so the engine recorded it; one collected as `attempt` itself was not recorded
    const marked = await seenAs(io, done);
    const seen = marked !== undefined && marked < attempt;
    let outcome: NodeOutcome | undefined;
    if (done.kind === 'ok' && !seen) {
      if (t !== undefined) await this.#saveTranscript(n, io);
      outcome = await this.#collectAgent(true, done, io, attempt);
    }
    if (t !== undefined && !this.#o.keepTerminals) {
      await this.#o.hc.kill(n);
      await this.#o.hc.rm(n);
    }
    return outcome;
  }

  async #prepareAgent(step: Step, ctx: RunContext, io: StepIo, id: string, layer: LayerTask | undefined): Promise<Launch> {
    const o = this.#o;
    const def = step.def;
    const adapter = ADAPTERS[def.agent as keyof typeof ADAPTERS];
    if (!adapter) throw new Error(`unknown agent "${def.agent}"`);
    const mappings = mappingsFor(step, o.mappings);
    const taskFile = path.join(io.stepDir, 'task.md');

    const artifactsDir = path.join(io.stepDir, 'artifacts');
    await fs.mkdir(artifactsDir, { recursive: true });

    // the HEAD this attempt starts from, for the next round's {{reviewed_head}}; a resume keeps the first one
    const headFile = path.join(io.stepDir, HEAD_FILE);
    if (!(await exists(headFile))) {
      let head: string;
      try {
        head = (await (o.head ?? gitHead)(o.worktree)).trim();
      } catch (err) {
        const why = (err as Error).message.replace(/^git rev-parse HEAD failed: /, '').replace(/\s*\n\s*/g, ' ');
        throw new Error(`git rev-parse HEAD in ${o.worktree} failed: ${why}; check the worktree and resume the run`);
      }
      if (!/^[0-9a-f]{7,64}$/i.test(head)) {
        throw new Error(`git rev-parse HEAD in ${o.worktree} printed "${head}", not a commit; check the worktree and resume the run`);
      }
      await writeFileAtomic(headFile, `${head}\n`);
    }

    if (!(await exists(taskFile))) {
      const refs = [...(def.skill !== undefined ? [def.skill] : []), ...(def.skills ?? [])];
      let skills: { native: string[] } | { files: string[] };
      if (adapter.nativeSkills) {
        skills = { native: refs };
      } else {
        const files: string[] = [];
        for (const ref of refs) {
          const file = await findSkill(ref, mappings);
          if (file === undefined) throw new Error(`${step.id}: skill "${ref}" not found in the skills or plugins mapped to it`);
          files.push(file);
        }
        skills = { files };
      }
      const stack = await o.stack?.();
      const text = buildTask({
        step,
        ctx,
        runId: o.runId,
        ticket: o.ticket,
        worktree: o.worktree,
        branch: o.branch,
        base: o.base,
        runDir: o.runDir,
        outputsDir: io.outputsDir,
        artifactsDir,
        doneFile: path.join(io.stepDir, 'done.json'),
        ...(await this.#prompt(step)),
        mappings,
        skills,
        ...(o.parentTerminal !== undefined ? { parentTerminal: o.parentTerminal } : {}),
        pipeline: o.pipeline ?? ctx.graph.pipeline,
        inputs: o.inputs ?? {},
        ...(o.declaredInputs !== undefined ? { declaredInputs: o.declaredInputs } : {}),
        ...(stack !== undefined ? { stack } : {}),
        ...(layer !== undefined ? { layer } : {}),
        reviewedHead: await reviewedHead(o.runDir, ctx, step.id, id),
      });
      await writeFileAtomic(taskFile, text);
    }

    const sessionId = adapter.sessions ? (o.newSessionId ?? randomUUID)() : undefined;
    const argv = adapter.argv({
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(def.model !== undefined ? { model: def.model } : {}),
      ...(def.effort !== undefined ? { effort: def.effort } : {}),
      pluginDirs: adapter.plugins ? await buildSkillPlugins(io.stepDir, mappings, o.grounds) : [],
      addDirs: [o.runDir],
      ...(def.command !== undefined ? { command: def.command } : {}),
      message: `Your task is in ${taskFile}. Read it and follow it exactly.`,
    });
    return sessionId !== undefined ? { argv, sessionId } : { argv };
  }

  async #prompt(step: Step): Promise<{ prompt?: string }> {
    const p = step.def.prompt;
    if (p === undefined) return {};
    if (typeof p === 'string') return { prompt: p };
    const ground = this.#o.grounds[p.from];
    if (!ground) throw new Error(`ground "${p.from}": unknown ground`);
    const r = await resolveInGround(ground, p.file, 'file');
    if ('problem' in r) throw new Error(r.problem);
    return { prompt: await fs.readFile(r.absPath, 'utf8') };
  }

  /** {layer} of a script: its layer's branch in a `layers: each` loop, else the branch checked out in the worktree. */
  async #layerOf(step: Step, layer: LayerTask | undefined): Promise<string | undefined> {
    if (layer !== undefined) return layer.branch;
    if (!step.def.command?.some((a) => a.includes('{layer}'))) return undefined;
    try {
      return await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], this.#o.worktree);
    } catch (err) {
      throw new Error(`${step.id}: git rev-parse --abbrev-ref HEAD in ${this.#o.worktree} failed: ${gitWhy(err)}; check the worktree and resume the run`);
    }
  }

  /**
   * The script's argv with its placeholders filled; `fail` when a run input would make an element start with `-`.
   * A script with `stdout` is wrapped in `perc capture`, which saves its standard output as that output key.
   */
  #scriptArgv(step: Step, io: StepIo, layer: string | undefined): string[] | { fail: string } {
    const o = this.#o;
    if (layer?.startsWith('-')) return { fail: `${step.id}: the branch for {layer}, "${layer}", starts with "-"; check out a branch that does not and resume` };
    const inputs: Record<string, string> = {
      ...Object.fromEntries((o.declaredInputs ?? []).map((k) => [k, ''])),
      ...o.inputs,
    };
    const argv: string[] = [];
    for (const a of step.def.command!) {
      const filled = a
        .replaceAll('{run_dir}', o.runDir)
        .replaceAll('{outputs_dir}', io.outputsDir)
        .replaceAll('{worktree}', o.worktree)
        .replaceAll('{layer}', layer ?? '{layer}')
        .replace(INPUT_PLACEHOLDER, (whole, name: string) => inputs[name] ?? whole);
      if (filled.startsWith('-') && !a.startsWith('-')) {
        // the input that put the `-` there: the first one in the element with a value (those before it are empty)
        const culprit = [...a.matchAll(INPUT_PLACEHOLDER)].map((m) => m[1]!).find((n) => (inputs[n] ?? '') !== '');
        return { fail: `${step.id}: input "${culprit}" starts with "-"; pass a value that does not start with -` };
      }
      argv.push(filled);
    }
    const key = step.def.stdout;
    if (key === undefined) return argv;
    if (o.entry === undefined) throw new Error(`${step.id}: stdout needs the perc entry; run it through perc drive`);
    return [process.execPath, o.entry, 'capture', path.join(io.outputsDir, `${key}.md`), '--', ...argv];
  }

  async #runTerminal(
    step: Step,
    isAgent: boolean,
    { argv, sessionId }: Launch,
    io: StepIo,
    n: string,
    attempt: number,
    id: string,
  ): Promise<NodeOutcome> {
    const o = this.#o;
    const hc = o.hc;
    const doneFile = path.join(io.stepDir, 'done.json');

    // live: re-attach; finished with a done.json, or a finished script (its exit code): collect it in #await
    const existing = await hc.get(n);
    if (existing === undefined) {
      // the step completed but perc stopped before the engine saved it: collect, don't relaunch
      const done = await readDone(doneFile);
      if (done.kind === 'ok') return this.#collectAgent(isAgent, done, io, attempt);
    } else {
      const foreign = notOurs(existing, n, o.runId);
      if (foreign) return foreign;
    }
    let launch = existing === undefined;
    if (isAgent && existing?.state === 'finished' && (await readDone(doneFile)).kind === 'absent') {
      await hc.rm(n);
      launch = true;
    }
    if (launch) {
      const labels: Record<string, string> = {
        'percolator.run': o.runId,
        'percolator.step': step.id,
        'percolator.worktree': o.worktree,
        ...(o.space !== undefined ? { 'herdr.space': o.space } : {}),
        ...(sessionId !== undefined ? { 'percolator.session': sessionId } : {}),
      };
      if (sessionId !== undefined) {
        const at = new Date(this.#now()).toISOString();
        await appendSession(io.stepDir, { id: sessionId, at, ...(o.claudeHome !== undefined ? { claudeHome: o.claudeHome } : {}) });
      }
      const launched = await hc.run({ name: n, cwd: o.worktree, argv, labels, outliveParent: o.outliveParent ?? true });
      if (launched.firstMessageSent === false) {
        const transcript = await this.#saveTranscript(n, io);
        await hc.kill(n);
        await hc.rm(n);
        return escalate(`task was not delivered to ${n}; check its screen in ${transcript}, then resume`);
      }
    }

    return this.#await(step, isAgent, io, n, attempt, id);
  }

  /**
   * Wait for terminal `n` to complete the step, then collect its outcome and clean up. An agent that escalates, whose
   * outputs collect and whose terminal is still live keeps that terminal for the owner's reply, its escalation marked
   * as collected for `attempt`, the attempt the engine records for it. `id` names the run in a failed script's findings.
   */
  async #await(step: Step, isAgent: boolean, io: StepIo, n: string, attempt: number, id = step.id): Promise<NodeOutcome> {
    const o = this.#o;
    const hc = o.hc;
    const doneFile = path.join(io.stepDir, 'done.json');
    const started = this.#now();
    const seen = new Set<string>();
    // the attention keys raised since working was last seen, and how many polls in a row have shown the current idle key
    const raised = new Set<string>();
    let idle = { key: '', polls: 0 };
    const timeoutS = step.def.timeout_s;
    let result: { status: NodeOutcome['status']; reason?: string; questions?: string[] };
    let t: Terminal | undefined;
    for (;;) {
      t = await hc.get(n);
      const done = await readDone(doneFile);
      if (done.kind === 'ok') {
        result = done;
        break;
      }
      if (!t || t.state === 'finished') {
        if (isAgent) return escalate(await this.#exitedReason(step, io, n, t?.exitCode ?? null));
        result = t?.exitCode === 0 ? { status: 'pass' } : { status: 'fail', reason: `exit code ${t?.exitCode ?? null}` };
        break;
      }
      if (t.status !== 'idle' && t.status !== 'done') idle = { key: '', polls: 0 };
      if (t.status === 'working' && raised.size > 0) {
        for (const key of raised) seen.delete(key);
        raised.clear();
        o.onAttentionCleared?.({ stepId: step.id, terminal: n });
      }
      if (t.status === 'working' || t.status === null) {
        const waitS = o.waitTimeoutS ?? 60;
        const leftS = timeoutS === undefined ? waitS : Math.ceil((timeoutS * 1000 - (this.#now() - started)) / 1000);
        try {
          const w = await hc.wait(n, { timeoutS: Math.max(1, Math.min(waitS, leftS)) });
          // plain programs report no status, so wait can return at once: don't spin
          if (w.status === null) await this.#sleep(o.pollMs ?? 2000);
        } catch (err) {
          // blocked, finished, timeout…: hc exits non-zero; the next get re-classifies the terminal
          if (!(err instanceof HcError)) throw err;
          await this.#sleep(o.pollMs ?? 2000);
        }
      } else {
        if (done.kind === 'invalid') return escalate(`${doneFile} is invalid: ${done.error}`);
        const kind = t.status === 'done' ? 'idle' : t.status;
        const key = `${kind}:${t.turn}`;
        // an agent that is still starting up looks idle at turn 0: not attention during the boot grace
        const booting = kind === 'idle' && t.turn === 0 && this.#now() - started < (o.bootGraceS ?? 120) * 1000;
        // an agent between tool calls can look idle for a poll: idle is attention only once it stays idle
        if (kind === 'idle') idle = idle.key === key ? { key, polls: idle.polls + 1 } : { key, polls: 1 };
        const settled = kind !== 'idle' || idle.polls >= (o.idlePolls ?? 3);
        if (!booting && settled && !seen.has(key)) {
          seen.add(key);
          raised.add(key);
          o.onAttention?.({ stepId: step.id, terminal: n, kind });
        }
        await this.#sleep(o.pollMs ?? 2000);
      }
      if (timeoutS !== undefined && this.#now() - started >= timeoutS * 1000) {
        return escalate(`${step.id} timed out after ${timeoutS}s; its terminal ${n} is still running: perc resume re-attaches to it (end the terminal first to start the step over)`);
      }
    }

    const transcript = await this.#saveTranscript(n, io);
    if (!isAgent && result.status === 'fail') await failureFindings(id, result.reason, transcript, io.outputsDir);
    const collected = await collectOutputs(io.outputsDir, o.runDir);
    const outcome = this.#outcomeOf(result, collected);
    // the agent's own escalation is shown to the owner: marked, so no later resume shows it again, and its terminal is
    // kept for the reply. An escalation for outputs perc could not collect is not the agent's to answer (its questions
    // were not shown), and a terminal that has finished (by now, not only at the last poll) cannot take a reply.
    if (isAgent && result.status === 'escalate' && !('error' in collected)) {
      await markSeen(io, attempt, result);
      if ((await hc.get(n))?.state === 'live') return outcome;
    }
    if (!o.keepTerminals) {
      await hc.kill(n);
      await hc.rm(n);
    }
    return outcome;
  }

  async #collect(
    result: { status: NodeOutcome['status']; reason?: string; questions?: string[] },
    io: StepIo,
  ): Promise<NodeOutcome> {
    return this.#outcomeOf(result, await collectOutputs(io.outputsDir, this.#o.runDir));
  }

  /** #collect, marking an agent's escalation that is shown to the owner (as `attempt`), as #await does. */
  async #collectAgent(
    isAgent: boolean,
    result: { status: NodeOutcome['status']; reason?: string; questions?: string[] },
    io: StepIo,
    attempt: number,
  ): Promise<NodeOutcome> {
    const collected = await collectOutputs(io.outputsDir, this.#o.runDir);
    if (isAgent && result.status === 'escalate' && !('error' in collected)) await markSeen(io, attempt, result);
    return this.#outcomeOf(result, collected);
  }

  #outcomeOf(
    result: { status: NodeOutcome['status']; reason?: string; questions?: string[] },
    collected: Awaited<ReturnType<typeof collectOutputs>>,
  ): NodeOutcome {
    if ('error' in collected) return escalate(collected.error);
    const outcome: NodeOutcome = { status: result.status, outputs: collected.outputs };
    if (result.status !== 'pass' && result.reason !== undefined) outcome.reason = result.reason;
    if (result.status === 'escalate' && result.questions !== undefined) outcome.questions = result.questions;
    return outcome;
  }

  /** One line saying why an agent stopped without completing: exit code, its last screen lines, the saved screen. */
  async #exitedReason(step: Step, io: StepIo, n: string, exitCode: number | null): Promise<string> {
    const transcript = await this.#saveTranscript(n, io);
    const text = await fs.readFile(transcript, 'utf8').catch(() => '');
    const last = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '')
      .slice(-3)
      .join(' | ');
    const code = exitCode === null ? '' : ` with code ${exitCode}`;
    const lines = last === '' ? '' : `; last lines: "${last}"`;
    return `${step.id}: agent exited${code} without a valid done.json${lines}; full screen in ${transcript}`;
  }

  /** Best-effort: a terminal that has vanished leaves no transcript. */
  async #saveTranscript(n: string, io: StepIo): Promise<string> {
    const file = path.join(io.stepDir, 'transcript.txt');
    let text: string;
    try {
      text = await this.#o.hc.read(n, this.#o.transcriptLines ?? 10000);
    } catch (err) {
      if (!(err instanceof HcError)) throw err;
      return file;
    }
    await writeFileAtomic(file, text);
    return file;
  }
}

/** Lines of a failed command's output its findings quote. */
const FAILURE_TAIL_LINES = 50;

/**
 * A command step that fails without writing findings gets its failure as findings: the reason and the last lines
 * of its output (from its saved transcript, when there is one), so the stage a loop goes back to learns what failed.
 */
async function failureFindings(stepId: string, reason: string | undefined, transcript: string, outputsDir: string): Promise<void> {
  const file = path.join(outputsDir, 'findings.md');
  // Any non-empty findings.<ext> is the step's own: collectOutputs keys files by name without extension.
  const names = await fs.readdir(outputsDir).catch(() => [] as string[]);
  for (const name of names.filter((n) => path.parse(n).name === 'findings')) {
    const own = await fs.lstat(path.join(outputsDir, name)).then((st) => st.isFile() && st.size > 0, () => false);
    if (own) return;
  }
  const lines = (await fs.readFile(transcript, 'utf8').catch(() => '')).split(/\r?\n/).map((l) => l.trimEnd());
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  const tail = lines.slice(-FAILURE_TAIL_LINES);
  const head = `## ${stepId} failed: ${reason ?? 'it failed'}\n`;
  const quote = tail.length === 0 ? '' : `\nThe last ${tail.length} lines of its output:\n\n${'```'}\n${tail.join('\n')}\n${'```'}\n`;
  await fs.mkdir(outputsDir, { recursive: true });
  await writeFileAtomic(file, head + quote);
}
