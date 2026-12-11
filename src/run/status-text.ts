import type { RunState, StepRecord } from '../engine/state.ts';
import { readWaiting } from '../tracker/gate-store.ts';
import { itemLine } from '../util/sections.ts';
import type { RunMeta } from './meta.ts';
import { failedText, unnamed } from './next-steps.ts';
import { prUrl } from './outputs.ts';
import type { DriverDeps } from './prepare.ts';
import type { AttemptJson, StackJson, StackPrJson, SubagentJson, TimelineJson } from './status-json.ts';
import { driverLiveness, readAttention } from './status.ts';

export { itemLine };

/** A question in full: its first line numbered, the rest indented under it (blank lines kept blank). */
export const questionLines = (n: number, text: string): string[] => {
  const prefix = `  ${n}. `;
  const [first = '', ...rest] = text.trim().split(/\r?\n/);
  return [`${prefix}${first}`, ...rest.map((l) => (l.trim() === '' ? '' : `${' '.repeat(prefix.length)}${l}`))];
};

/** Seconds as `12s`, `4m`, `3h` or `2d`, as the panel shows a duration. */
const duration = (seconds: number): string => {
  const s = Math.max(0, seconds);
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
};

/** A sub-agent's line: done with how long it took, running or unfinished; two more spaces per depth above 1. */
const subagentLine = (s: SubagentJson): string => {
  const indent = ' '.repeat(6 + 2 * Math.max(0, s.depth - 1));
  // the id is what `perc subagent <run-id> <agent-id>` opens
  if (s.status === 'running') return `${indent}● ${s.name} (running) · ${s.id}`;
  if (s.status === 'unfinished') return `${indent}○ ${s.name} (unfinished) · ${s.id}`;
  const took = s.startedAt !== undefined && s.endedAt !== undefined ? duration((Date.parse(s.endedAt) - Date.parse(s.startedAt)) / 1000) : 'done';
  return `${indent}✓ ${s.name} (${took}) · ${s.id}`;
};

/** An attempt's session log line and, unless `withSubagents` is false, its sub-agents (a header, then a line each); none without a session log. */
const sessionLines = (session: AttemptJson['session'], withSubagents = true): string[] => {
  if (!session?.log) return [];
  if (!withSubagents) return [`    session log: ${session.log}`];
  const subs = session.subagents;
  const done = subs.filter((s) => s.status === 'done').length;
  return [
    `    session log: ${session.log}`,
    ...(subs.length > 0 ? [`    sub-agents: ${done} of ${subs.length} done`, ...subs.map(subagentLine)] : []),
  ];
};

/** The live claude attempt (the timeline's last entry, never ended) when Claude wrote its log: its line, its session log, its sub-agents. */
const liveLines = (timeline: TimelineJson[]): string[] => {
  const t = timeline.at(-1);
  if (t?.kind !== 'attempt' || t.endedAt !== undefined || !t.session?.log) return [];
  return [`  ${t.step} a${t.attempt} ${t.status}`, ...sessionLines(t.session)];
};

/**
 * One line per history record (per layer for a `layers: each` step, from `layers`: `<step>/<attempt>` → the layers
 * it ran on), a claude attempt's followed by its session log and sub-agents when Claude wrote a log
 * (from `timeline`), then the live claude attempt with its session log and sub-agents.
 */
export const historyLines = (history: StepRecord[], timeline: TimelineJson[], layers: Record<string, number[]> = {}): string[] => {
  const last = timeline.at(-1);
  // a session the live attempt adopted lists its sub-agents once, under the live attempt
  const liveId = last?.kind === 'attempt' && last.endedAt === undefined ? last.session?.id : undefined;
  return [
    ...history.flatMap((h) => {
      if (h.status === 'skipped') {
        const what = h.doneBy !== undefined ? `done by ${h.doneBy}` : 'skipped';
        return [`  ${h.stepId}  ${what}${h.skipReason !== undefined ? ` (${h.skipReason})` : ''}`];
      }
      const t = timeline.find((x) => x.kind === 'attempt' && x.step === h.stepId && x.attempt === h.attempt && x.endedAt !== undefined);
      // a `layers: each` step: the layers it ran on, bottom first; each passed but the last, which ended the attempt
      const ks = layers[`${h.stepId}/${h.attempt}`] ?? [];
      const own =
        ks.length === 0
          ? [`  ${h.stepId} a${h.attempt} ${h.status}`]
          : ks.map((k, i) => `  ${h.stepId} l${k} a${h.attempt} ${i === ks.length - 1 ? h.status : 'pass'}`);
      return [...own, ...(t?.kind === 'attempt' ? sessionLines(t.session, t.session?.id !== liveId) : [])];
    }),
    ...liveLines(timeline),
  ];
};

/** What a run is doing or waiting for, in one line; an hc failure is reported, never thrown. */
export async function runDetail(dir: string, meta: RunMeta, state: RunState, deps: DriverDeps): Promise<string> {
  const waiting = await readWaiting(dir).catch(() => undefined);
  // a gate on a ticketless run posts nothing: it is answered only from here
  const answer = waiting?.commentUrl ?? `perc approve ${meta.runId} | perc reject ${meta.runId} <feedback>`;
  const waitingText = waiting && `waiting for approval: ${answer}`;
  if (state.status === 'running') {
    // a killed driver leaves waiting.json and attention.json behind, so liveness is always reported
    const a = await readAttention(dir);
    const what = waitingText ?? (a !== undefined && a.stepId === state.currentStep ? `${a.kind}: attend terminal ${a.terminal}` : undefined);
    // the same judgement as the JSON's driver.alive: true live, false stopped, null unknown
    const d = await driverLiveness(dir, meta, deps);
    // a foreground drive has no driver terminal; its driver.json says it is alive
    const live = d.lock === undefined ? `driver ${meta.driver}` : `driver pid ${d.lock.pid}`;
    const driver =
      d.alive === true
        ? undefined
        : d.alive === false
          ? `driver not running; perc resume ${meta.runId}`
          : d.lock !== undefined
            ? `driver unknown (pid ${d.lock.pid} on ${d.lock.host})`
            : `driver unknown (hc: ${d.hcError})`;
    if (what === undefined) return driver ?? live;
    return driver === undefined ? what : `${what}; ${driver}`;
  }
  if (waitingText) return waitingText;
  if (state.status === 'paused') return unnamed(state.pausedReason ?? '', state.currentStep ?? '');
  if (state.status === 'completed') return (await prUrl(dir, state)) ?? '';
  if (state.status === 'failed') return failedText(state.currentStep ?? '-', state.failedReason);
  return '';
}

/** The stack of a run as `perc status <id>` lists it: one line per layer, its PR once opened, else its checks. */
export function stackLines(stack: StackJson): string[] {
  const out = [`stack (base ${stack.base}${stack.followed ? '' : `, no longer followed${stack.reason === null ? '' : `: ${stack.reason}`}`}):`];
  for (const p of stack.prs) {
    if (p.number === null) {
      out.push(`  ${p.k}. ${p.title}: not opened yet · checks ${checksMark(p.checks)}`);
      continue;
    }
    const marks = `${p.ready ? ' · merges next' : ''}${p.restackDue ? ' · restack due' : ''}`;
    out.push(`  ${p.k}. ${p.title}: #${p.number} ${p.state}${marks}${p.run === null ? '' : ` (run ${p.run})`}`);
  }
  return out;
}

/** A layer's checks result as status shows it, as the panel does. */
const checksMark = (c: StackPrJson['checks']): string => (c === 'pass' ? '✓' : c === 'fail' ? '✗' : 'not checked');
