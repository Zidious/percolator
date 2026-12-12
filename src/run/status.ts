import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { STAGES } from '../config/schema.ts';
import type { RunState, StepRecord } from '../engine/state.ts';
import { isFinished, isLive, loadState } from '../engine/state.ts';
import { latestOutputs } from '../engine/engine.ts';
import { CORE_GROOM_GATE, PICK_GATE } from '../graph/core.ts';
import { openedIssues } from '../tracker/exits/issues.ts';
import { readWaiting } from '../tracker/gate-store.ts';
import { defaultReply, followStage, gateItem, outputBefore, questionRecommendation, readItems, withoutTag } from '../tracker/gate-items.ts';
import type { GateItem, Preset } from '../tracker/gate-items.ts';
import { itemLine } from '../util/sections.ts';
import { roundDir, stepDir } from '../workspace/run-dir.ts';
import type { Waiting } from '../tracker/gate-store.ts';
import { latest, prUrl, readLatest } from './outputs.ts';
import { readRunGraph } from './graph-file.ts';
import type { RunGraphLoop, RunGraphStep } from './graph-file.ts';
import { leftByDeadTerminal, liveness, lockIsLive, pidAlive, readDriverLock } from './lock.ts';
import type { DriverLock } from './lock.ts';
import { readFanOut } from './fan-out.ts';
import type { FanOutFile } from './fan-out.ts';
import { listRuns } from './meta.ts';
import type { RunListing, RunMeta } from './meta.ts';
import type { DriverDeps } from './prepare.ts';
import { askedItems } from './answer.ts';
import { pickDetail, runAgain, suggestion, unnamed, yourTurn } from './next-steps.ts';
import type { YourTurnInput } from './next-steps.ts';
import type {
  AskedItemJson,
  AttemptJson,
  AttentionJson,
  AttentionKind,
  ChildJson,
  DecisionJson,
  ReviewItem,
  RunStatusJson,
  SessionJson,
  StatusJson,
  StepJson,
  TabJson,
  TicketJson,
  TimelineJson,
} from './status-json.ts';
import { claudeLogFinder, readSessions } from './session.ts';
import type { ClaudeLogs } from './session.ts';
import { endedSubagents, listSubagents } from './subagents.ts';
import { stackJson } from '../stack/status.ts';
import { watcherStatus } from '../watch/heartbeat.ts';
import { samePath, toPosix } from '../util/paths.ts';

/** How the driver was judged: its hc terminal, its `driver.json` lock, or neither (`hcError` when hc failed). */
export type DriverLiveness = { alive: boolean | null; lock?: DriverLock; hcError?: string };

/**
 * The driver's hc terminal is live, else its `driver.json` lock is live (a foreground drive has no terminal).
 * `alive: null` when the lock's host is another machine (its pid cannot be checked), or when hc failed and no lock exists. Never throws.
 */
export async function driverLiveness(dir: string, meta: RunMeta, deps: DriverDeps): Promise<DriverLiveness> {
  let hcError: string | undefined;
  try {
    if ((await deps.hc.get(meta.driver))?.state === 'live') return { alive: true };
  } catch (err) {
    hcError = (err as Error).message;
  }
  const lock = await readDriverLock(dir);
  // hc failed and no lock can decide: liveness is unknown, not "dead"
  if (hcError !== undefined && lock === undefined) return { alive: null, hcError };
  const out: DriverLiveness = { alive: false, ...(hcError !== undefined ? { hcError } : {}) };
  if (lock === undefined || !lockIsLive(lock, liveness(deps))) return out;
  // with hc down, a lock naming a terminal cannot be told from one its dead terminal left: trust it
  if (hcError === undefined && (await leftByDeadTerminal(lock, deps.hc).catch(() => false))) return out;
  return { ...out, alive: lock.host === os.hostname() ? true : null, lock };
}

export async function driverAlive(dir: string, meta: RunMeta, deps: DriverDeps): Promise<boolean | null> {
  return (await driverLiveness(dir, meta, deps)).alive;
}

type AttentionRecord = { stepId?: unknown; terminal?: unknown; kind?: unknown; at?: unknown };

export async function readAttention(dir: string): Promise<AttentionRecord | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, 'attention.json'), 'utf8')) as AttentionRecord;
  } catch {
    return undefined;
  }
}

type DecisionFile = { decision?: unknown; by?: unknown; agree?: unknown; notes?: unknown };

/** A gate attempt's `decision.json`, as far as status reads it; undefined when it is missing or unreadable. */
async function readDecisionFile(stepDir: string): Promise<DecisionFile | undefined> {
  try {
    const d = JSON.parse(await fs.readFile(path.join(stepDir, 'decision.json'), 'utf8')) as unknown;
    return typeof d === 'object' && d !== null ? (d as DecisionFile) : undefined;
  } catch {
    return undefined;
  }
}

async function readDecision(stepDir: string): Promise<'approve' | 'reject' | 'fix' | undefined> {
  const d = (await readDecisionFile(stepDir))?.decision;
  return d === 'approve' || d === 'reject' || d === 'fix' ? d : undefined;
}

/** How many items a fix ticks: those in `agree` and those with a note (a note ticks its item). */
function tickedCount(d: DecisionFile): number {
  const agree = Array.isArray(d.agree) ? d.agree.map(String) : [];
  const noted = typeof d.notes === 'object' && d.notes !== null ? Object.keys(d.notes) : [];
  return new Set([...agree, ...noted]).size;
}

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

async function readTicket(dir: string, meta: RunMeta): Promise<TicketJson | null> {
  if (meta.ticket === undefined) return null;
  const ticket = { ref: meta.ticket, number: meta.issue ?? 0 };
  try {
    const i = JSON.parse(await fs.readFile(path.join(dir, 'issue.json'), 'utf8')) as { title?: unknown; url?: unknown };
    return {
      ...ticket,
      ...(typeof i.title === 'string' ? { title: i.title } : {}),
      ...(typeof i.url === 'string' ? { url: i.url } : {}),
    };
  } catch {
    return ticket;
  }
}

const isStage = (id: string): boolean => (STAGES as readonly string[]).includes(id);

/**
 * Without `graph.json`: one step per distinct history step id, in order; kinds and stages guessed.
 * A live run's current step (running, waiting or paused) with no history record yet is appended, so it has a marker.
 */
async function historySteps(dir: string, state: RunState, waiting: Waiting | undefined): Promise<RunGraphStep[]> {
  const out: RunGraphStep[] = [];
  const add = async (id: string, gate: boolean) => {
    const role = isStage(id) ? 'core' : 'node';
    const stage = (isStage(id) ? id : (out.at(-1)?.stage ?? 'before-all')) as RunGraphStep['stage'];
    out.push({ id, stage, role, kind: gate || (await isGateStep(dir, id, state)) ? 'gate' : 'agent' });
  };
  for (const h of state.history) {
    if (!out.some((s) => s.id === h.stepId)) await add(h.stepId, false);
  }
  const cur = state.currentStep;
  const live = isLive(state.status);
  if (live && cur !== undefined && !out.some((s) => s.id === cur)) await add(cur, waiting?.stepId === cur);
  return out;
}

async function isGateStep(dir: string, stepId: string, state: RunState): Promise<boolean> {
  if (stepId === CORE_GROOM_GATE.name) return true;
  for (const h of state.history) {
    if (h.stepId !== stepId) continue;
    const at = path.join(dir, 'steps', stepId, String(h.attempt));
    if ((await exists(path.join(at, 'decision.json'))) || (await exists(path.join(at, 'gate.json')))) return true;
  }
  return false;
}

const absOutputs = (dir: string, outputs: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(outputs).map(([k, rel]) => [k, path.join(dir, rel)]));

function review(dir: string, step: string, outputs: Record<string, string> | undefined): ReviewItem[] {
  return Object.keys(outputs ?? {})
    .sort()
    .map((key) => ({ step, key, path: path.join(dir, outputs![key]!) }));
}

/** The nearest earlier step that has outputs, with them: what the gate renders (`previousStepOutputs`). */
function gateOutputs(gateId: string, steps: RunGraphStep[], state: RunState): { step: string; outputs: Record<string, string> } | undefined {
  const at = steps.findIndex((s) => s.id === gateId);
  for (let i = (at < 0 ? steps.length : at) - 1; i >= 0; i--) {
    const id = steps[i]!.id;
    const out = latest(state, id)?.outputs;
    if (out && Object.keys(out).length > 0) return { step: id, outputs: out };
  }
  return undefined;
}

function gateReview(dir: string, gateId: string, steps: RunGraphStep[], state: RunState): ReviewItem[] {
  const g = gateOutputs(gateId, steps, state);
  return g === undefined ? [] : review(dir, g.step, g.outputs);
}

/**
 * Tabs for outputs (`rel` run-relative; none: the key was never written), deduped by path. Each is labelled by its
 * file name, or `<step> · <file>` when another tab has the same file name.
 */
function tabsOf(dir: string, outs: { step?: string; key: string; rel?: string }[]): TabJson[] {
  const seen = new Set<string>();
  const kept = outs.filter((o) => {
    const p = o.rel === undefined ? `${o.key}.md` : toPosix(o.rel);
    if (seen.has(p)) return false;
    seen.add(p);
    return true;
  });
  const name = (o: (typeof kept)[number]) => (o.rel === undefined ? `${o.key}.md` : path.posix.basename(toPosix(o.rel)));
  const count = new Map<string, number>();
  for (const o of kept) count.set(name(o), (count.get(name(o)) ?? 0) + 1);
  return kept.map((o) => {
    const label = (count.get(name(o)) ?? 0) > 1 && o.step !== undefined ? `${o.step} · ${name(o)}` : name(o);
    if (o.rel === undefined) return { label, path: name(o), missing: true as const };
    return { label, path: toPosix(o.rel), file: path.join(dir, o.rel) };
  });
}

/** A step's outputs as tab entries, keys sorted. */
const outputEntries = (step: string, outputs: Record<string, string> | undefined) =>
  Object.keys(outputs ?? {})
    .sort()
    .map((key) => ({ step, key, rel: outputs![key]! }));

/** A gate's tabs: its `show` keys, each the latest output before it (R5), else the outputs it renders. */
function gateTabs(dir: string, gateId: string, steps: RunGraphStep[], state: RunState): TabJson[] {
  const show = steps.find((s) => s.id === gateId)?.show;
  if (show === undefined) {
    const g = gateOutputs(gateId, steps, state);
    return tabsOf(dir, g === undefined ? [] : outputEntries(g.step, g.outputs));
  }
  const outputs = latestOutputs(state);
  return tabsOf(
    dir,
    show.map((key) => {
      const o = outputBefore(steps, gateId, outputs, key);
      return o === undefined ? { key } : { step: o.step, key, rel: o.rel };
    }),
  );
}

/** What a paused step asks beside its items: the outputs of the asking steps, then those of the steps before them (its inputs), in graph order. */
function askedTabs(dir: string, asking: string[], steps: RunGraphStep[], state: RunState): TabJson[] {
  const outputs = latestOutputs(state);
  const first = Math.min(...asking.map((id) => steps.findIndex((s) => s.id === id)).map((i) => (i < 0 ? steps.length : i)));
  const before = steps.slice(0, first).filter((s) => !asking.includes(s.id));
  return tabsOf(dir, [...asking, ...before.map((s) => s.id)].flatMap((id) => outputEntries(id, outputs[id])));
}

/** The attempt of a waiting gate: its step dir's name, else the attempt after its last recorded one. */
const waitingAttempt = (state: RunState, w: Waiting): number => {
  const n = Number(path.basename(w.stepDir));
  return Number.isInteger(n) && n > 0 ? n : (state.executed[w.stepId] ?? 0) + 1;
};

/** A gate item as `perc status` gives it: whether it starts ticked (its pre-set, else its `[agree]` tag) and the reply its tick state gives. */
function gateItemJson(it: GateItem, p: Preset[string] | undefined): AskedItemJson {
  const ticked = p?.ticked ?? it.tag === 'agree';
  const out: AskedItemJson = { text: it.text, label: it.label, ...(it.tag !== undefined ? { tag: it.tag } : {}), ticked };
  if (it.author !== undefined) out.author = it.author;
  if (it.link !== undefined) out.link = it.link;
  if (it.location !== undefined) out.location = it.location;
  if (it.reply !== undefined) out.reply = { ...it.reply, ...(p?.reply ?? defaultReply(it, ticked) ?? { post: false }) };
  return out;
}

/** A finding at a cap: its label without its tag, and ticked when it is tagged `[agree]`. */
function findingJson(text: string): AskedItemJson {
  const tag = gateItem(text).tag;
  return { text, label: withoutTag(itemLine(text)), ...(tag !== undefined ? { tag } : {}), ticked: tag === 'agree' };
}

function questionJson(text: string): AskedItemJson {
  const recommendation = questionRecommendation(text);
  return { text, label: itemLine(text), ...(recommendation !== undefined ? { recommendation } : {}) };
}

/** The step a gate's items came from: the step before it that wrote its findings key, else the step dir in items.json's source. */
function findingsStepOf(gate: string, steps: RunGraphStep[], state: RunState, source: string | undefined): string | undefined {
  const key = steps.find((s) => s.id === gate)?.findings;
  const before = key === undefined ? undefined : outputBefore(steps, gate, latestOutputs(state), key)?.step;
  // a `layers: each` step wrote its items under a layer's sub-id `<step>.l<k>`: they are that step's
  return before ?? (source === undefined ? undefined : /^steps\/([^/]+?)(?:\.l[1-9]\d*)?\/\d+\//.exec(toPosix(source))?.[1]);
}

/** The run's live terminals by step (`driver` for the driver), and by step the `percolator.session` label of each. */
type LiveTerminals = { names: Record<string, string>; sessions: Record<string, string>; driverSpace?: string };

async function liveTerminals(meta: RunMeta, deps: DriverDeps): Promise<LiveTerminals> {
  try {
    const out: Record<string, string> = {};
    const sessions: Record<string, string> = {};
    let driverSpace: string | undefined;
    for (const t of await deps.hc.list({ labels: { 'percolator.run': meta.runId } })) {
      const n = t.name ?? t.address;
      // hc ls returns no labels: get them, and re-check ownership rather than trusting the server-side filter
      const labels = Object.keys(t.labels).length > 0 ? t.labels : (await deps.hc.get(n))?.labels;
      if (labels?.['percolator.run'] !== meta.runId) continue;
      const step = labels['percolator.step'];
      if (labels['percolator.role'] === 'driver') {
        out['driver'] = n;
        driverSpace = labels['herdr.space'];
      } else if (step !== undefined) {
        out[step] = n;
        // as with `names`, the last listed live terminal of a step wins its session (its own dir's comes first: `sessionOf`)
        const session = labels['percolator.session'];
        if (session !== undefined) sessions[step] = session;
      }
    }
    return { names: out, sessions, driverSpace };
  } catch {
    return { names: {}, sessions: {} };
  }
}

/**
 * Where a reject of `gate` sends the run: the stage of the loop from the gate, else (a gate in a loop stage)
 * of the stage loop from a step of its stage. None: an older graph whose gate has no loop; a reject ends the run.
 */
function gateBackTo(
  gate: string,
  steps: RunGraphStep[],
  loops: RunGraphLoop[],
  rounds: Record<string, number>,
): Pick<YourTurnInput, 'backTo' | 'capRounds' | 'capAsksFindings'> {
  const stageOf = (id: string | undefined) => steps.find((s) => s.id === id)?.stage;
  const own = loops.find((l) => l.from === gate);
  const stage = stageOf(gate);
  const loop = own ?? loops.find((l) => l.atCap === 'continue' && stage !== undefined && stageOf(l.from) === stage);
  const backTo = stageOf(loop?.to);
  if (loop === undefined || backTo === undefined) return {};
  // the engine's cap: a fail that brings the loop's rounds to its max pauses instead of going back
  if ((rounds[loop.id] ?? 0) + 1 < loop.max) return { backTo };
  return { backTo, capRounds: loop.max, ...(loop.atCap === 'continue' ? { capAsksFindings: true } : {}) };
}

type AttentionInput = {
  dir: string;
  meta: RunMeta;
  state: RunState;
  waiting: Waiting | undefined;
  alive: boolean | null;
  steps: RunGraphStep[];
  loops: RunGraphLoop[];
  /** graph.json was read: without it the loops are unknown, so a gate does not say where a reject goes */
  graphKnown: boolean;
  /** the run's config file, null when it is the default */
  config: string | null;
  /** the step the run is at (its first step before any has run) */
  current: string | undefined;
};

/** What every attention check reads: the run, and what they all derive from it. */
type AttentionContext = AttentionInput & {
  lastEnd: string;
  again: Pick<YourTurnInput, 'ticket' | 'pipeline' | 'inputs' | 'repoRoot' | 'profile' | 'config'>;
  turn: (kind: AttentionKind, step: string | undefined, x?: Partial<YourTurnInput>) => { message: string; detail?: string };
  failing: (step: string | undefined) => ReviewItem[];
};

/** One check of `attentionOf`: its attention when it applies, else undefined (the next check is asked). */
type AttentionCheck = (c: AttentionContext) => Promise<AttentionJson | undefined>;

/** A waiting gate decided while the driver was dead: resume carries the decision out. */
const decidedGate: AttentionCheck = async ({ waiting, alive, turn }) => {
  if (waiting === undefined || alive !== false || !(await exists(path.join(waiting.stepDir, 'decision.json')))) return undefined;
  const d = await readDecision(waiting.stepDir);
  return { kind: 'stalled', since: waiting.since, ...turn('stalled', waiting.stepId, d !== undefined ? { decision: d } : {}), actions: ['resume'] };
};

/** A waiting pick-pipeline gate. */
const pickGate: AttentionCheck = async (o) => {
  const { dir, state, waiting } = o;
  if (waiting === undefined) return undefined;
  const choices = o.steps.find((s) => s.id === waiting.stepId && s.id === PICK_GATE)?.choices;
  if (choices === undefined) return undefined;
  const suggests = await suggestion(dir, state, choices);
  return {
    kind: 'gate',
    since: waiting.since,
    message: suggests === undefined ? 'pick the pipeline for this ticket' : `pick the pipeline for this ticket (the agent suggests ${suggests})`,
    ...pickDetail(gateBackTo(waiting.stepId, o.steps, o.loops, state.rounds)),
    ...(waiting.commentUrl !== undefined ? { commentUrl: waiting.commentUrl } : {}),
    review: gateReview(dir, waiting.stepId, o.steps, state),
    actions: ['pick', 'reject'],
    choices,
  };
};

/** A waiting gate that wrote its items (items.json): tick them. */
const gateFindings: AttentionCheck = async (o) => {
  const { dir, state, waiting, turn } = o;
  if (waiting === undefined) return undefined;
  // an unreadable items.json shows as a plain gate; perc answer names the file
  const f = await readItems(waiting.stepDir).catch(() => undefined);
  if (f === undefined) return undefined;
  const gate = o.steps.find((s) => s.id === waiting.stepId);
  const ticked = gate?.ticked ?? 'back';
  // a ticked: forward gate sends its whole answer back when a note asks for a redo (noted: back, the default)
  const noted = ticked === 'forward' ? (gate?.noted ?? 'back') : undefined;
  const back = gateBackTo(waiting.stepId, o.steps, o.loops, state.rounds);
  const backTo = back.backTo ?? followStage(o.steps, waiting.stepId);
  const findingsStep = findingsStepOf(waiting.stepId, o.steps, state, f.source) ?? waiting.stepId;
  const goesBack = ticked === 'back' || noted === 'back';
  const x: Partial<YourTurnInput> = {
    findingsStep,
    ticked,
    ...(noted !== undefined ? { noted } : {}),
    ...(goesBack ? { ...back, ...(backTo !== undefined ? { backTo } : {}) } : {}),
  };
  return {
    kind: 'gate-findings',
    since: waiting.since,
    ...turn('gate-findings', waiting.stepId, x),
    ...(waiting.commentUrl !== undefined ? { commentUrl: waiting.commentUrl } : {}),
    review: gateReview(dir, waiting.stepId, o.steps, state),
    actions: ['answer', 'reject'],
    asked: {
      step: waiting.stepId,
      attempt: waitingAttempt(state, waiting),
      items: f.items.map((it, i) => gateItemJson(it, f.preset?.[String(i + 1)])),
      tabs: gateTabs(dir, waiting.stepId, o.steps, state),
      ticked,
      ...(noted !== undefined ? { noted } : {}),
      ...(goesBack && backTo !== undefined ? { backTo } : {}),
    },
  };
};

/** Any other waiting gate; one with `show` carries its tabs (no items). */
const gate: AttentionCheck = async (o) => {
  const { dir, state, waiting, turn } = o;
  if (waiting === undefined) return undefined;
  const { detail, ...gateTurn } = turn('gate', waiting.stepId, gateBackTo(waiting.stepId, o.steps, o.loops, state.rounds));
  const shows = o.steps.find((s) => s.id === waiting.stepId)?.show !== undefined;
  return {
    kind: 'gate',
    since: waiting.since,
    ...gateTurn,
    ...(o.graphKnown && detail !== undefined ? { detail } : {}),
    ...(waiting.commentUrl !== undefined ? { commentUrl: waiting.commentUrl } : {}),
    review: gateReview(dir, waiting.stepId, o.steps, state),
    actions: ['approve', 'reject'],
    ...(shows ? { asked: { step: waiting.stepId, attempt: waitingAttempt(state, waiting), items: [], tabs: gateTabs(dir, waiting.stepId, o.steps, state) } } : {}),
  };
};

/** A run paused on questions, or on findings at a cap. */
const asked: AttentionCheck = async (o) => {
  const { dir, state, lastEnd, turn, failing } = o;
  if (state.status !== 'paused') return undefined;
  const asking = state.asking;
  if (asking === undefined) return undefined;
  const texts = await askedItems(dir, state);
  const items = texts.map(asking.kind === 'findings' ? findingJson : questionJson);
  const findings: Partial<YourTurnInput> = {};
  if (asking.kind === 'findings') {
    const to = o.loops.find((l) => l.id === asking.edgeId)?.to;
    const backTo = o.steps.find((s) => s.id === to)?.stage;
    if (backTo !== undefined) findings.backTo = backTo;
    if (items.length === 0) findings.nothingToTick = true;
  }
  const askingSteps = [...new Set([...(asking.kind === 'findings' ? (asking.also ?? []).map((s) => s.stepId) : []), asking.stepId])];
  // findings from more than one slot: name their stage, not only the slot that decided (slot ids are `<stage>.<i>`)
  const stage =
    asking.kind === 'findings' && (asking.also ?? []).length > 0
      ? (o.steps.find((s) => s.id === asking.stepId)?.stage ?? asking.stepId.replace(/\.\d+$/, ''))
      : undefined;
  return {
    kind: asking.kind,
    since: lastEnd,
    ...turn(asking.kind, stage ?? asking.stepId, findings),
    // every step whose findings are numbered, the others first as the items are
    review: askingSteps.flatMap(failing),
    actions: ['answer'],
    asked: { step: asking.stepId, ...(stage !== undefined ? { stage } : {}), attempt: asking.attempt, items, tabs: askedTabs(dir, askingSteps, o.steps, state) },
  };
};

/** A run paused at a loop's cap. */
const cap: AttentionCheck = async (o) => {
  const { state, current, lastEnd, turn, failing } = o;
  if (state.status !== 'paused' || state.pausedCap === undefined) return undefined;
  const loop = o.loops.find((l) => l.id === state.pausedCap);
  const from = loop?.from ?? current;
  // the message names the step: drop the edge id the engine's reason starts with
  const reason = unnamed(state.pausedReason ?? '', current ?? '').replace(/^cap: /, '');
  const backTo = o.steps.find((s) => s.id === loop?.to)?.stage;
  const wroteFindings = from !== undefined && latest(state, from)?.outputs?.['findings'] !== undefined;
  const x: Partial<YourTurnInput> = { reason, ...(backTo !== undefined ? { backTo } : {}), ...(wroteFindings ? {} : { nothingToTick: true }) };
  return { kind: 'cap', since: lastEnd, ...turn('cap', current, x), review: failing(from), actions: ['grant'] };
};

/** Any other paused run. */
const paused: AttentionCheck = async ({ dir, state, current, lastEnd, turn, failing }) => {
  if (state.status !== 'paused') return undefined;
  const reason = state.pausedReason ?? '';
  const named = current === undefined ? undefined : transcriptIn(reason, dir, current);
  // the runtime saves the screen best-effort: link it only when it was saved
  const transcript = named !== undefined && (await fs.stat(named).then((s) => s.isFile(), () => false)) ? named : undefined;
  return {
    kind: 'paused',
    since: lastEnd,
    ...turn('paused', current, { reason }),
    ...(transcript !== undefined ? { transcript } : {}),
    review: failing(current),
    actions: ['resume'],
  };
};

/** A failed run that still has its worktree. */
const failed: AttentionCheck = async ({ meta, state, current, lastEnd, again, turn, failing }) => {
  if (state.status !== 'failed') return undefined;
  // after `perc clean` (no worktree) there is nothing left to do for a failed run
  if (!(await exists(meta.worktree))) return undefined;
  // a slice is started again by its parent, not by a new run
  const sliceOf = meta.fanOut?.parent;
  return {
    kind: 'failed',
    since: lastEnd,
    ...turn('failed', current, {
      ...(sliceOf !== undefined ? { sliceOf } : {}),
      ...(state.failedReason !== undefined ? { reason: state.failedReason } : {}),
    }),
    review: failing(current),
    actions: sliceOf === undefined ? ['run-again', 'clean'] : ['clean'],
    ...(sliceOf === undefined ? { commands: [runAgain(again)] } : {}),
  };
};

/** A running run whose driver is dead. */
const stalled: AttentionCheck = async ({ state, alive, current, lastEnd, turn }) => {
  if (state.status !== 'running' || alive !== false) return undefined;
  return { kind: 'stalled', since: lastEnd, ...turn('stalled', current), actions: ['resume'] };
};

/** A running run whose current step's agent wants attention in its terminal. */
const agent: AttentionCheck = async ({ dir, state, alive, current, lastEnd, turn }) => {
  if (state.status !== 'running' || alive !== true) return undefined;
  const a = await readAttention(dir);
  if (a === undefined || a.stepId !== current || typeof a.terminal !== 'string') return undefined;
  return {
    kind: 'agent',
    since: typeof a.at === 'string' ? a.at : lastEnd,
    ...turn('agent', current, { terminal: a.terminal, agentState: typeof a.kind === 'string' ? a.kind : 'waiting' }),
    terminal: a.terminal,
    ...(typeof a.kind === 'string' ? { agentState: a.kind } : {}),
    actions: ['open-pane'],
  };
};

/** The checks of `attentionOf`, in order: the first that applies wins. */
const ATTENTION_CHECKS: AttentionCheck[] = [decidedGate, pickGate, gateFindings, gate, asked, cap, paused, failed, stalled, agent];

async function attentionOf(o: AttentionInput): Promise<AttentionJson | undefined> {
  const { dir, meta, state } = o;
  const lastEnd = state.history.at(-1)?.endedAt || meta.createdAt;
  const again = {
    ticket: meta.ticket,
    pipeline: meta.pipeline,
    inputs: meta.inputs,
    repoRoot: meta.repoRoot,
    profile: meta.profile,
    ...(o.config !== null ? { config: o.config } : {}),
  };
  const turn = (kind: AttentionKind, step: string | undefined, x: Partial<YourTurnInput> = {}) => {
    const t = yourTurn({ kind, runId: meta.runId, step: step ?? STAGES[0], ...again, ...x });
    return { message: t.message, ...(t.detail !== undefined ? { detail: t.detail } : {}) };
  };
  const failing = (step: string | undefined) => (step === undefined ? [] : review(dir, step, latest(state, step)?.outputs));
  const c: AttentionContext = { ...o, lastEnd, again, turn, failing };
  for (const check of ATTENTION_CHECKS) {
    const hit = await check(c);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Who decided a gate attempt: `decision.json` (`d`), else the `@login` in its approval or findings output. Any failure only means no one. */
async function deciderOf(dir: string, h: StepRecord, decision: 'approve' | 'reject', d: DecisionFile | undefined): Promise<string | undefined> {
  if (typeof d?.by === 'string' && d.by !== '') return d.by;
  const rel = h.outputs[decision === 'approve' ? 'approval' : 'findings'];
  if (rel === undefined) return undefined;
  try {
    return /\bby @([A-Za-z0-9-]+)/.exec(await fs.readFile(path.join(dir, rel), 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}

type SessionLogFinder = ClaudeLogs;

/** A session log finder over the Claude home each session recorded, else the ones `claudeLogFinder` falls back to. */
const claudeLogs = (deps: DriverDeps): SessionLogFinder => claudeLogFinder(deps.env, deps.home);

/** The Claude home recorded by the latest launch of session `id` in any attempt dir under `stepRoot`; none if none did. */
async function launchedHome(stepRoot: string, id: string): Promise<string | undefined> {
  const attempts = await fs.readdir(stepRoot).catch(() => [] as string[]);
  let found: string | undefined;
  for (const a of attempts.filter((n) => /^\d+$/.test(n)).sort((x, y) => Number(x) - Number(y))) {
    for (const r of await readSessions(path.join(stepRoot, a))) if (r.id === id && r.claudeHome !== undefined) found = r.claudeHome;
  }
  return found;
}

/**
 * The Claude session of the attempt that ran in step dir `ran` (none: it has no dir): the latest in its
 * `sessions.json`, else `live` (the label of the step's live terminal: an attempt that adopted an earlier attempt's
 * terminal never launches in its own dir, so its Claude home is in the record of the launch that started the
 * terminal, in a sibling attempt dir); none when neither names one. Its sub-agents are as Claude recorded them:
 * `timelineOf` says which attempts have ended.
 */
async function sessionOf(findLog: SessionLogFinder, worktree: string, ran: string | undefined, live?: string): Promise<SessionJson | undefined> {
  const records = ran !== undefined ? await readSessions(ran) : [];
  const ids = records.map((r) => r.id);
  const own = records.at(-1);
  const id = own?.id ?? live;
  if (id === undefined) return undefined;
  const recorded = own !== undefined ? own.claudeHome : ran !== undefined ? await launchedHome(path.dirname(ran), id) : undefined;
  const log = await findLog(id, { recorded, worktree });
  return { id, log, earlier: ids.slice(0, -1), subagents: log !== null ? await listSubagents(log) : [] };
}

/** The layer of `name` when it is a `layers: each` sub-id of `stepId` (`<step>.l<k>`), else undefined. */
function layerOf(name: string, stepId: string): number | undefined {
  if (!name.startsWith(`${stepId}.l`)) return undefined;
  const k = name.slice(stepId.length + 2);
  return /^[1-9]\d*$/.test(k) ? Number(k) : undefined;
}

/** The dirs a `layers: each` step's layers ran in for `attempt` (`steps/<step>.l<k>/<attempt>`), bottom layer first. */
async function layerDirs(dir: string, stepId: string, attempt: number): Promise<string[]> {
  const names = await fs.readdir(path.join(dir, 'steps')).catch(() => [] as string[]);
  const layers = names.flatMap((n) => {
    const k = layerOf(n, stepId);
    return k === undefined ? [] : [{ k, d: stepDir(dir, n, attempt) }];
  });
  const out: string[] = [];
  for (const l of layers.sort((a, b) => a.k - b.k)) if (await exists(l.d)) out.push(l.d);
  return out;
}

/** By `<step>/<attempt>` of each record in `history`, the layers a `layers: each` step ran on, bottom first. */
export async function layersRan(dir: string, history: StepRecord[]): Promise<Record<string, number[]>> {
  const names = await fs.readdir(path.join(dir, 'steps')).catch(() => [] as string[]);
  const out: Record<string, number[]> = {};
  for (const h of history) {
    const ks = names.flatMap((n) => layerOf(n, h.stepId) ?? []).sort((a, b) => a - b);
    const ran: number[] = [];
    for (const k of ks) if (await exists(stepDir(dir, `${h.stepId}.l${k}`, h.attempt))) ran.push(k);
    if (ran.length > 0) out[`${h.stepId}/${h.attempt}`] = ran;
  }
  return out;
}

/**
 * The step dir a history record's round ran in (`roundDir`); for a `layers: each` step, the dir of the layer its
 * outputs point into, else of its last layer that ran in the attempt.
 */
async function attemptDir(dir: string, stepId: string, attempt: number, outputs: Record<string, string>): Promise<string | undefined> {
  const own = await roundDir(dir, stepId, attempt, outputs, exists);
  if (own !== undefined) return own;
  for (const p of Object.values(outputs)) {
    const m = /^steps\/([^/]+)\/([1-9]\d*)\//.exec(toPosix(path.relative(dir, path.resolve(dir, p))));
    if (m !== null && layerOf(m[1]!, stepId) !== undefined) return stepDir(dir, m[1]!, Number(m[2]));
  }
  return (await layerDirs(dir, stepId, attempt)).at(-1);
}

/** One entry per history record (plus a cap entry after the attempt that hit a loop's cap), then the live attempt: the waiting gate, else the running current step. */
async function timelineOf(o: {
  dir: string;
  meta: RunMeta;
  state: RunState;
  waiting: Waiting | undefined;
  steps: RunGraphStep[];
  loops: RunGraphLoop[];
  /** the step the run is at (its first step before any has run) */
  current: string | undefined;
  findLog: SessionLogFinder;
  /** by step, the session label of its live terminal */
  liveSessions: Record<string, string>;
}): Promise<TimelineJson[]> {
  const { dir, meta, state, waiting } = o;
  const gates = new Set(o.steps.filter((s) => s.kind === 'gate').map((s) => s.id));
  // only an agent step launches a claude session
  const agents = new Set(o.steps.filter((s) => s.kind === 'agent').map((s) => s.id));
  const out: TimelineJson[] = [];
  for (const h of state.history) {
    const entry: AttemptJson = {
      kind: 'attempt',
      step: h.stepId,
      attempt: h.attempt,
      status: h.status,
      startedAt: h.startedAt,
      endedAt: h.endedAt,
      outputs: absOutputs(dir, h.outputs),
    };
    if (gates.has(h.stepId) && (h.status === 'pass' || h.status === 'fail')) {
      const d = await readDecisionFile(path.join(dir, 'steps', h.stepId, String(h.attempt)));
      const decision = h.status === 'pass' ? 'approve' : 'reject';
      const by = await deciderOf(dir, h, decision, d);
      const made: DecisionJson = d?.decision === 'fix' ? { decision: 'fix', ticked: tickedCount(d) } : { decision };
      entry.decision = { ...made, ...(by !== undefined ? { by } : {}) };
    }
    // a round finished by an adopted terminal ran in an earlier attempt's dir
    const session = agents.has(h.stepId) && h.status !== 'skipped' ? await sessionOf(o.findLog, meta.worktree, await attemptDir(dir, h.stepId, h.attempt, h.outputs)) : undefined;
    if (session !== undefined) entry.session = session;
    out.push(entry);
  }
  for (const lp of o.loops) {
    if ((state.rounds[lp.id] ?? 0) < lp.max) continue;
    const at = out.findLastIndex((x) => x.kind === 'attempt' && x.step === lp.from);
    const last = out[at];
    if (last?.kind !== 'attempt' || last.endedAt === undefined) continue;
    out.splice(at + 1, 0, { kind: 'cap', loop: lp.id, from: lp.from, to: lp.to, max: lp.max, at: last.endedAt });
  }
  const live = waiting !== undefined ? { step: waiting.stepId, status: 'waiting' as const, startedAt: waiting.since } : undefined;
  const step = o.current;
  const running =
    live === undefined && state.status === 'running' && step !== undefined
      ? { step, status: 'running' as const, startedAt: state.history.at(-1)?.endedAt || meta.createdAt }
      : undefined;
  const cur = live ?? running;
  if (cur !== undefined) {
    const attempt = (state.executed[cur.step] ?? 0) + 1;
    const own = stepDir(dir, cur.step, attempt);
    // a `layers: each` step runs in the dir of its current layer, the highest one started
    const ran = (await exists(own)) ? own : ((await layerDirs(dir, cur.step, attempt)).at(-1) ?? own);
    const session = agents.has(cur.step) ? await sessionOf(o.findLog, meta.worktree, ran, o.liveSessions[cur.step]) : undefined;
    out.push({ kind: 'attempt', ...cur, attempt, outputs: {}, ...(session !== undefined ? { session } : {}) });
  }
  // a recorded attempt has ended, unless the live attempt adopted its terminal and so runs on in its session
  const liveSession = cur !== undefined ? out.at(-1) : undefined;
  const liveId = liveSession?.kind === 'attempt' ? liveSession.session?.id : undefined;
  for (const x of out) {
    if (x === liveSession || x.kind !== 'attempt' || x.session === undefined) continue;
    x.session.subagents = endedSubagents(x.session.subagents, x.session.id !== liveId);
  }
  return out;
}

/** A listed run's status as its status JSON gives it, read cheaply (no hc, no graph); `unreadable` on any error. */
async function listedStatus(l: RunListing): Promise<RunStatusJson['status']> {
  if (l.error !== undefined || l.meta === undefined) return 'unreadable';
  // run.json written, state.json not yet: the run is being started
  if (l.state === undefined) return 'running';
  const s = l.state.status;
  try {
    return (s === 'running' || s === 'paused') && (await readWaiting(l.dir)) !== undefined ? 'waiting' : s;
  } catch {
    return 'unreadable';
  }
}

/** A fan-out's slices from `fanout.json`, by index; none when there is none or it can't be read (status never throws on it). */
async function slicesOf(dir: string): Promise<FanOutFile['children']> {
  try {
    const f = await readFanOut(dir);
    return Array.isArray(f?.children) ? [...f.children].sort((a, b) => a.index - b.index) : [];
  } catch {
    return [];
  }
}

/**
 * The runs this one started: its fan-out slices first, by index (a slice not started yet is `pending`, on this run's
 * pipeline), then the other listed runs whose `run.json` names it as their parent, in listing order.
 */
async function childrenOf(dir: string, meta: RunMeta, listed: RunListing[]): Promise<ChildJson[]> {
  const linked = listed.filter((l) => l.meta?.parent === meta.runId);
  const statusOf = async (l: RunListing) => ({ id: l.meta!.runId, pipeline: l.meta!.pipeline, status: await listedStatus(l) });
  const slices = await slicesOf(dir);
  const out: ChildJson[] = [];
  for (const s of slices) {
    const l = linked.find((x) => x.meta!.runId === s.id);
    const base = l ? await statusOf(l) : { id: s.id, pipeline: meta.pipeline, status: 'pending' as const };
    out.push({ ...base, slice: { index: s.index, title: s.title } });
  }
  for (const l of linked) {
    if (out.some((c) => c.id === l.meta!.runId)) continue;
    out.push(await statusOf(l));
  }
  return out;
}

/** The issues parsed from the latest history record with an `issue_urls` output; none when there is none. */
async function openedOf(dir: string, state: RunState): Promise<{ ref: string; url: string }[]> {
  const text = await readLatest(dir, state, 'issue_urls');
  return text === undefined ? [] : openedIssues(text);
}

/** The URL in the latest history record's `comment_url` output; null when there is none, or its file is gone or blank. */
async function commentOf(dir: string, state: RunState): Promise<{ url: string } | null> {
  const url = await readLatest(dir, state, 'comment_url');
  return url === undefined ? null : { url };
}

async function readRun(l: RunListing & { meta: RunMeta }, deps: DriverDeps, listed: RunListing[], findLog: SessionLogFinder): Promise<RunStatusJson> {
  const { dir, meta } = l;
  const state = l.state ?? (await loadState(dir));
  const graph = await readRunGraph(dir);
  const loopDefs = graph?.loops ?? [];
  const live = isLive(state.status);
  const waiting = live ? await readWaiting(dir) : undefined;
  const stepDefs = graph?.steps ?? (await historySteps(dir, state, waiting));
  // a finished run has no driver or terminals worth asking hc about
  const finished = isFinished(state.status);
  const alive = finished ? false : await driverAlive(dir, meta, deps);
  const liveT: LiveTerminals = finished ? { names: {}, sessions: {} } : await liveTerminals(meta, deps);
  // before any step has run the engine has no current step yet: the run is at its first step (a slice's fanned stage)
  const current = state.currentStep ?? (state.history.length === 0 ? (stepDefs[0]?.id ?? STAGES[0]) : undefined);
  const steps: StepJson[] = stepDefs.map((s) => {
    const h = latest(state, s.id);
    const status: StepJson['status'] =
      waiting?.stepId === s.id
        ? 'waiting'
        : state.status === 'running' && current === s.id
          ? 'running'
          : (h?.status ?? 'pending');
    return {
      ...s,
      status,
      attempts: h?.attempt ?? 0,
      ...(status === 'skipped' && h?.skipReason !== undefined ? { skipReason: h.skipReason } : {}),
      ...(status === 'skipped' && h?.doneBy !== undefined ? { doneBy: h.doneBy } : {}),
      ...(h !== undefined ? { startedAt: h.startedAt, endedAt: h.endedAt } : {}),
      outputs: absOutputs(dir, h?.outputs ?? {}),
    };
  });
  const config = samePath(meta.configFile, path.join(deps.home, '.percolator', 'config.yaml')) ? null : meta.configFile;
  const attention = await attentionOf({ dir, meta, state, waiting, alive, steps: stepDefs, loops: loopDefs, graphKnown: graph !== undefined, config, current });
  const url = await prUrl(dir, state);
  return {
    id: meta.runId,
    pipeline: meta.pipeline,
    inputs: meta.inputs,
    profile: meta.profile,
    config,
    ticket: await readTicket(dir, meta),
    parent: meta.parent ?? null,
    children: await childrenOf(dir, meta, listed),
    opened: await openedOf(dir, state),
    repo: meta.repoRoot,
    branch: meta.branch,
    worktree: meta.worktree,
    createdAt: meta.createdAt,
    status: waiting !== undefined ? 'waiting' : state.status,
    ...(current !== undefined && state.status !== 'completed' ? { currentStep: current } : {}),
    driver: {
      alive,
      terminal: meta.driver,
      ...(meta.space !== undefined ? { space: meta.space } : {}),
      shown: meta.space !== undefined && liveT.driverSpace === meta.space,
    },
    ...(attention !== undefined ? { attention } : {}),
    steps,
    loops: loopDefs.map((lp) => ({ ...lp, round: state.rounds[lp.id] ?? 0 })),
    timeline: await timelineOf({
      dir,
      meta,
      state,
      waiting,
      steps: stepDefs,
      loops: loopDefs,
      current,
      findLog,
      liveSessions: liveT.sessions,
    }),
    terminals: liveT.names,
    pr: url === undefined ? null : { url },
    graph: graph === undefined ? 'history' : 'full',
    trigger: meta.trigger ?? null,
    comment: await commentOf(dir, state),
    stack: await stackJson(dir, { steps: stepDefs, listed }),
  };
}

/**
 * One run as the `perc status --json` contract describes it; a run that can't be read is `unreadable`, never thrown.
 * `listed` (default: every run under `deps.home`) is where its children are looked for; `findLog` (default: one for
 * this call) finds its sessions' Claude logs.
 */
export async function runStatusJson(
  l: RunListing,
  deps: DriverDeps,
  listed?: RunListing[],
  findLog: SessionLogFinder = claudeLogs(deps),
): Promise<RunStatusJson> {
  const id = l.meta?.runId ?? path.basename(l.dir);
  if (l.error !== undefined || l.meta === undefined) return { id, status: 'unreadable', error: l.error ?? 'run.json missing' };
  try {
    return await readRun({ ...l, meta: l.meta }, deps, listed ?? (await listRuns(deps.home)), findLog);
  } catch (err) {
    return { id, status: 'unreadable', error: (err as Error).message.split('\n')[0]! };
  }
}

const READ_AT_ONCE = 4;

/**
 * Every run under `deps.home`, in `listRuns` order, read a few at a time. Reads run dirs only, never the config.
 * `findLog` (default: one for this call, so Claude's projects dir is listed once) finds the sessions' Claude logs.
 */
export async function statusJson(deps: DriverDeps, findLog: SessionLogFinder = claudeLogs(deps)): Promise<StatusJson> {
  const listed = await listRuns(deps.home);
  const runs: RunStatusJson[] = new Array(listed.length);
  let next = 0;
  const worker = async () => {
    while (next < listed.length) {
      const i = next++;
      runs[i] = await runStatusJson(listed[i]!, deps, listed, findLog);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, listed.length) }, worker));
  const now = (deps.now ?? (() => new Date()))();
  return { schema: 4, runs, watcher: await watcherStatus(deps.home, now, deps.pidAlive ?? pidAlive) };
}

/** The step's saved agent screen (`<runDir>/steps/<step>/<n>/transcript.txt`) when a pause reason names it. Matched as
 *  the path is built, so a path with spaces is found whole. */
export function transcriptIn(reason: string, runDir: string, step: string): string | undefined {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sep = esc(path.sep);
  // a `layers: each` step saves it in its layer's dir, `<step>.l<k>`
  return reason.match(new RegExp(`${esc(path.join(runDir, 'steps', step))}(?:\\.l[1-9]\\d*)?${sep}\\d+${sep}transcript\\.txt`))?.[0];
}
