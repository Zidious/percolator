import fs from 'node:fs/promises';
import path from 'node:path';
import { answerFindings, answerQuestions, saveState } from '../engine/state.ts';
import type { Asking, RunState } from '../engine/state.ts';
import type { Graph } from '../graph/build.ts';
import { presetReply, replyPosts, withNote } from '../tracker/gate-items.ts';
import type { GateItem, Preset } from '../tracker/gate-items.ts';
import { UsageError } from '../util/errors.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { plural } from '../util/plural.ts';
import { findingItems } from '../util/sections.ts';
import { stepDir } from '../workspace/run-dir.ts';

/**
 * The owner's answer to what a run asks: per question its text or null (N/A); or the 1-based findings they agree with,
 * with their notes (item number -> note; a noted item is ticked).
 */
export type Answer =
  | { kind: 'questions'; answers: (string | null)[] }
  | { kind: 'findings'; agree: number[]; notes: Record<string, string> };

/** Raw values of `perc answer`'s repeatable flags. */
export type AnswerFlags = { answer: string[]; na: string[]; agree: string[]; reply: string[]; noReply: string[] };

/** The owner's answer to a gate with findings: ticks, notes (a noted item is ticked), and the replies they edited or turned off. */
export type GateAnswer = { agree: number[]; notes: Record<string, string>; replies: Record<string, { text: string; post: boolean }> };

/** An answer that does not fit what the run asks: a usage error (exit 2). */
export class AnswerError extends UsageError {}

type FindingsAsking = Extract<Asking, { kind: 'findings' }>;

/**
 * The findings of every step that failed in run `runId`'s deciding round (the others first), split into items, with
 * each item's step. A findings file that can't be read is an error, never "no findings": that would move the run on.
 */
export async function splitFindings(
  dir: string,
  runId: string,
  asking: FindingsAsking,
): Promise<{ items: string[]; itemSteps: string[] }> {
  const sources = [...(asking.also ?? []), { stepId: asking.stepId, findings: asking.findings }];
  const items: string[] = [];
  const itemSteps: string[] = [];
  for (const src of sources) {
    if (src.findings === undefined) continue;
    const file = path.join(dir, src.findings);
    const text = await fs.readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      throw new Error(`run ${runId}: cannot read ${src.stepId}'s findings ${file} (${err.code ?? err.message}); restore the file, then run perc status ${runId} again`);
    });
    for (const item of findingItems(text)) {
      items.push(item);
      itemSteps.push(src.stepId);
    }
  }
  return { items, itemSteps };
}

/**
 * Split a findings asking's files once and keep the items in `state` (and each item's step when several steps failed),
 * so perc status and perc answer number the same items. Returns whether it changed `state`.
 */
export async function numberFindings(dir: string, state: RunState): Promise<boolean> {
  const asking = state.asking;
  if (asking?.kind !== 'findings' || asking.items !== undefined) return false;
  const { items, itemSteps } = await splitFindings(dir, state.runId, asking);
  asking.items = items;
  if (asking.also !== undefined) asking.itemSteps = itemSteps;
  return true;
}

/** What the run asks, item by item: its questions, or the findings files split into items. Empty when not asking. */
export async function askedItems(dir: string, state: RunState): Promise<string[]> {
  const asking = state.asking;
  if (asking === undefined) return [];
  if (asking.items !== undefined) return asking.items;
  if (asking.kind !== 'findings') return [];
  return (await splitFindings(dir, state.runId, asking)).items;
}

const refuse = (msg: string): never => {
  throw new AnswerError(msg);
};

/** Check `flags` against what run `runId` asks (`items`); throws AnswerError naming what is wrong. */
export function checkAnswer(runId: string, asking: Asking, items: readonly string[], flags: AnswerFlags): Answer {
  if (flags.reply.length > 0 || flags.noReply.length > 0) {
    const next = asking.kind === 'questions' ? 'answer the questions with --answer <n>=<text> or --na <n>' : 'tick findings with --agree <n> (a note: --answer <n>=<note>)';
    refuse(`run ${runId}: ${flags.reply.length > 0 ? '--reply' : '--no-reply'} only answers a gate with replies; ${next}`);
  }
  if (asking.kind === 'questions') {
    if (flags.agree.length > 0) refuse(`run ${runId} is asking questions; answer them with --answer <n>=<text> or --na <n>`);
    const n = items.length;
    const inRange = (q: number) => {
      if (q < 1 || q > n) refuse(`run ${runId}: there is no question ${q} (it asks ${n === 1 ? '1' : `1–${n}`}); number them as perc status ${runId} lists them`);
    };
    const answers: (string | null | undefined)[] = items.map(() => undefined);
    const give = (q: number, value: string | null) => {
      inRange(q);
      if (answers[q - 1] !== undefined) refuse(`run ${runId}: question ${q} is answered twice; give each question once, with --answer or --na`);
      answers[q - 1] = value;
    };
    for (const raw of flags.answer) {
      const m = /^(\d+)=([\s\S]*)$/.exec(raw);
      if (!m) return refuse(`run ${runId}: --answer needs <n>=<text>, got "${raw}"`);
      const q = Number(m[1]);
      inRange(q);
      if (m[2]!.trim() === '') refuse(`run ${runId}: answer ${q} is empty; give text or use --na ${q}`);
      give(q, m[2]!);
    }
    for (const raw of flags.na) {
      if (!/^\d+$/.test(raw)) refuse(`run ${runId}: --na needs a question number, got "${raw}"`);
      give(Number(raw), null);
    }
    const missing = answers.flatMap((a, i) => (a === undefined ? [i + 1] : []));
    if (missing.length > 0) {
      refuse(`run ${runId}: answer every question or mark it N/A; unanswered: ${missing.join(', ')} (--answer <n>=<text>, --na <n>)`);
    }
    return { kind: 'questions', answers: answers as (string | null)[] };
  }
  if (flags.na.length > 0) refuse(`run ${runId} is asking about findings; tick them with --agree <n>[,<n>…] (a note: --answer <n>=<note>)`);
  return { kind: 'findings', ...checkTicks(runId, asking.stepId, items.length, flags) };
}

/** Refuses finding number `f` unless `who` wrote that many findings. */
function checkFinding(runId: string, who: string, count: number, f: number): void {
  if (count === 0) refuse(`run ${runId}: ${who} wrote no findings to tick; answer without --agree to move on past it`);
  if (f < 1 || f > count) {
    refuse(`run ${runId}: there is no finding ${f} (it lists ${count === 1 ? '1' : `1–${count}`}); tick them by the numbers perc status ${runId} lists`);
  }
}

/** The findings `--agree` ticks and the notes `--answer <n>=<note>` gives (each ticks its item), checked against `count` items of `who`. */
function checkTicks(runId: string, who: string, count: number, flags: AnswerFlags): { agree: number[]; notes: Record<string, string> } {
  const inRange = (f: number) => checkFinding(runId, who, count, f);
  const agree = new Set<number>();
  for (const raw of flags.agree) {
    for (const part of raw.split(',')) {
      if (!/^\d+$/.test(part.trim())) refuse(`run ${runId}: --agree needs finding numbers like 1,3, got "${raw}"`);
      const f = Number(part.trim());
      inRange(f);
      agree.add(f);
    }
  }
  const notes: Record<string, string> = {};
  for (const raw of flags.answer) {
    const m = /^(\d+)=([\s\S]*)$/.exec(raw);
    if (!m) return refuse(`run ${runId}: --answer needs <n>=<note>, got "${raw}"`);
    const f = Number(m[1]);
    inRange(f);
    if (m[2]!.trim() === '') refuse(`run ${runId}: note ${f} is empty; give text or tick it with --agree ${f}`);
    if (notes[String(f)] !== undefined) refuse(`run ${runId}: item ${f} has two notes; give each note once`);
    notes[String(f)] = m[2]!;
    agree.add(f);
  }
  return { agree: [...agree].sort((a, b) => a - b), notes };
}

/**
 * Check `flags` against the findings gate `gate` of run `runId` waits on (`items`, from its items.json). Replies hold
 * only what the owner changed: an edited reply (`--reply <n>=<text>`) or one not to post (`--no-reply <n>`); the gate
 * fills the rest from the drafts, or from the earlier answer's replies (`preset`) at a gate asked again.
 */
export function checkGateAnswer(runId: string, gate: string, items: readonly GateItem[], flags: AnswerFlags, preset?: Preset): GateAnswer {
  if (flags.na.length > 0) refuse(`run ${runId} is waiting at gate ${gate}; tick its findings with --agree <n>[,<n>…] (a note: --answer <n>=<note>)`);
  const { agree, notes } = checkTicks(runId, gate, items.length, flags);
  const item = (n: number, flag: string): GateItem => {
    checkFinding(runId, gate, items.length, n);
    const it = items[n - 1]!;
    if (it.reply === undefined) refuse(`run ${runId}: item ${n} has no drafted reply; leave out ${flag} ${n}`);
    return it;
  };
  const ticked = (n: number) => agree.includes(n);
  const replies: GateAnswer['replies'] = {};
  for (const raw of flags.reply) {
    const m = /^(\d+)=([\s\S]*)$/.exec(raw);
    if (!m) return refuse(`run ${runId}: --reply needs <n>=<text>, got "${raw}"`);
    const n = Number(m[1]);
    const it = item(n, '--reply');
    if (m[2]!.trim() === '') refuse(`run ${runId}: reply ${n} is empty; give text or use --no-reply ${n}`);
    replies[String(n)] = { text: m[2]!, post: replyPosts(it) };
  }
  for (const raw of flags.noReply) {
    if (!/^\d+$/.test(raw)) refuse(`run ${runId}: --no-reply needs an item number, got "${raw}"`);
    const n = Number(raw);
    const text = replies[String(n)]?.text ?? presetReply(item(n, '--no-reply'), preset?.[String(n)], ticked(n))?.text;
    if (text === undefined) {
      refuse(`run ${runId}: item ${n} has no drafted reply ${ticked(n) ? 'if fixed' : 'if declined'}; leave out --no-reply ${n}`);
    }
    replies[String(n)] = { text: text!, post: false };
  }
  return { agree, notes, replies };
}

/**
 * Apply the owner's answer to the run in `dir`: write the answer file in the asking attempt's step dir (deterministic,
 * so a retry after a crash rewrites the same file), record it in `state` and save it. Returns a one-line summary.
 */
export async function applyAnswer(dir: string, state: RunState, graph: Graph, a: Answer, items: readonly string[]): Promise<string> {
  const asking = state.asking;
  if (asking === undefined) throw new Error(`run ${state.runId} is not waiting for answers`);
  const attemptDir = stepDir(dir, asking.stepId, asking.attempt);
  const rel = (file: string) => path.relative(dir, file).split(path.sep).join('/');
  let summary: string;
  if (asking.kind === 'questions' && a.kind === 'questions') {
    // a step that asks again keeps the answers to its earlier questions, which come first
    const earlierRel = state.answered?.[asking.stepId]?.answers;
    // (kept as written, below their file's title line, so an answer holding a heading stays whole)
    const earlier =
      earlierRel === undefined ? '' : (await fs.readFile(path.join(dir, earlierRel), 'utf8')).replace(/^# .*\r?\n/, '').trim();
    const asked = [...earlier.matchAll(/^## Question (\d+)$/gm)].reduce((n, m) => Math.max(n, Number(m[1])), 0);
    const body = [
      ...(earlier === '' ? [] : [earlier]),
      ...items.map((q, i) => `## Question ${asked + i + 1}\n\n${q}\n\n**Answer:** ${a.answers[i] ?? 'N/A'}`),
    ].join('\n\n');
    const file = path.join(attemptDir, 'answers.md');
    await fs.mkdir(attemptDir, { recursive: true });
    await writeFileAtomic(file, `# Answers to ${asking.stepId}'s questions\n\n${body}\n`);
    answerQuestions(state, rel(file));
    summary = `answered ${plural(items.length, 'question')} of ${asking.stepId}`;
  } else if (asking.kind === 'findings' && a.kind === 'findings') {
    const edge = graph.backEdges[asking.edgeId];
    if (!edge) throw new Error(`run ${state.runId} asks about back-edge "${asking.edgeId}", which is not in this graph (config changed since this run started); start a new run`);
    const sources = [...(asking.also ?? []), asking];
    const of = `of ${plural(items.length, 'finding')} of ${sources.map((x) => x.stepId).join(', ')}`;
    if (a.agree.length > 0) {
      // the items' steps as numbered when the run paused; split again for a state that did not keep them
      const itemSteps =
        asking.itemSteps ?? (asking.also === undefined ? items.map(() => asking.stepId) : (await splitFindings(dir, state.runId, asking)).itemSteps);
      const agreed: Record<string, string> = {};
      // a failing step none of whose findings is ticked gets an empty file, so the loop start does not see them
      for (const src of sources) {
        const mine = a.agree.filter((n) => itemSteps[n - 1] === src.stepId).map((n) => withNote(items[n - 1]!, a.notes[String(n)]));
        const srcDir = stepDir(dir, src.stepId, src.attempt);
        const file = path.join(srcDir, 'agreed-findings.md');
        await fs.mkdir(srcDir, { recursive: true });
        await writeFileAtomic(file, mine.length === 0 ? '' : `${mine.join('\n\n')}\n`);
        agreed[src.stepId] = rel(file);
      }
      answerFindings(state, graph, agreed);
      summary = `agreed with ${a.agree.length} ${of}; the run goes back to ${graph.steps[edge.toStepIndex]!.stage}`;
    } else {
      answerFindings(state, graph, undefined);
      summary = `agreed with none ${of}; the run moves on to ${graph.steps[edge.jumpAfterIndex + 1]?.stage ?? 'the end'}`;
    }
  } else {
    throw new Error(`run ${state.runId} is asking ${asking.kind === 'questions' ? 'questions' : 'about findings'}, not ${a.kind}`);
  }
  await saveState(dir, state);
  return summary;
}
