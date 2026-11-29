import fs from 'node:fs/promises';
import path from 'node:path';
import { answerFindings, answerQuestions, saveState } from '../engine/state.ts';
import type { Asking, RunState } from '../engine/state.ts';
import type { Graph } from '../graph/build.ts';
import { UsageError } from '../util/errors.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { plural } from '../util/plural.ts';
import { splitListItems, splitSections } from '../util/sections.ts';
import { stepDir } from '../workspace/run-dir.ts';

/** The owner's answer to what a run asks: per question its text or null (N/A); or the 1-based findings they agree with. */
export type Answer = { kind: 'questions'; answers: (string | null)[] } | { kind: 'findings'; agree: number[] };

/** Raw values of `perc answer`'s repeatable flags. */
export type AnswerFlags = { answer: string[]; na: string[]; agree: string[] };

/** An answer that does not fit what the run asks: a usage error (exit 2). */
export class AnswerError extends UsageError {}

/** Leading h1 title lines (`# Title`) and blank lines between them: the file's title, not a finding. */
const LEADING_H1 = /^(?:[ \t]*\r?\n| {0,3}#(?:[ \t][^\n]*)?(?:\r?\n|$))+/;

/**
 * One item per `## ` section of a findings file; the text before the first one is the reviewer's summary, often of
 * points they dismissed (as prose or a list), not a finding to tick or carry. Without any section, one item per
 * top-level numbered item (`splitListItems`) once a leading h1 title is dropped; none when blank.
 */
export function findingItems(raw: string): string[] {
  // a byte order mark (fs.readFile keeps it; PowerShell's Out-File writes one) would hide a leading h1 title
  const md = raw.replace(/^\uFEFF/, '');
  // a bare heading put first turns the text before the file's first heading into a section of its own
  const [preamble, ...sections] = splitSections(`##\n${md}`);
  // without sections the preamble is the whole file: split it untrimmed, so the first marker keeps its indent
  if (sections.length === 0) return splitListItems(md.replace(LEADING_H1, ''));
  const items: string[] = [];
  for (const s of sections) {
    const heading = s.title === '' ? '##' : `## ${s.title}`;
    items.push(s.body === '' ? heading : `${heading}\n\n${s.body}`);
  }
  return items;
}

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

/** Check `flags` against what run `runId` asks (`items`); throws AnswerError naming what is wrong. */
export function checkAnswer(runId: string, asking: Asking, items: readonly string[], flags: AnswerFlags): Answer {
  const refuse = (msg: string): never => {
    throw new AnswerError(msg);
  };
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
  if (flags.answer.length > 0 || flags.na.length > 0) {
    refuse(`run ${runId} is asking about findings; tick them with --agree <n>[,<n>…]`);
  }
  const agree = new Set<number>();
  for (const raw of flags.agree) {
    for (const part of raw.split(',')) {
      if (!/^\d+$/.test(part.trim())) refuse(`run ${runId}: --agree needs finding numbers like 1,3, got "${raw}"`);
      const f = Number(part.trim());
      if (items.length === 0) refuse(`run ${runId}: ${asking.stepId} wrote no findings to tick; answer without --agree to move on past it`);
      if (f < 1 || f > items.length) {
        const range = items.length === 1 ? '1' : `1–${items.length}`;
        refuse(`run ${runId}: there is no finding ${f} (it lists ${range}); tick them by the numbers perc status ${runId} lists`);
      }
      agree.add(f);
    }
  }
  return { kind: 'findings', agree: [...agree].sort((a, b) => a - b) };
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
        const mine = a.agree.filter((n) => itemSteps[n - 1] === src.stepId).map((n) => items[n - 1]);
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
