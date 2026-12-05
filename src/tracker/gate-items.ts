import fs from 'node:fs/promises';
import path from 'node:path';
import { readJson, writeFileAtomic } from '../util/fs.ts';
import { findingItems, itemLine } from '../util/sections.ts';
import type { Decision } from './gate-store.ts';

export type ItemTag = 'agree' | 'disagree' | 'owner';
export type GateItem = {
  text: string;
  label: string;
  id: string;
  tag?: ItemTag;
  author?: string;
  bot?: boolean;
  link?: string;
  location?: string;
  reply?: { fixed?: string; declined?: string };
};
/** Per item number (1-based, as a string): what the owner's earlier answer pre-sets (its notes asked for the redo that
 *  came before this ask, so they are not pre-set). */
export type Preset = Record<string, { ticked: boolean; reply?: { text: string; post: boolean } }>;
export type ItemsFile = { source?: string; items: GateItem[]; preset?: Preset };

const TAG = /\s*\[(agree|disagree|owner)\]\s*$/i;

/** The text under a `### <title>` subsection of an item, up to the next `###` or the end. */
function subsection(text: string, title: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^###\\s+${title}\\s*$`, 'i').test(l));
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^###(\s|$)/.test(l));
  const body = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
  return body === '' ? undefined : body;
}

/** A `Name: value` line of the item's own text, before its first `###` subsection (a reply body is not a field). */
const field = (text: string, name: string): string | undefined => {
  const head = text.split(/^###(?:\s|$)/m)[0] ?? text;
  const m = new RegExp(`^${name}:[ \\t]*(\\S.*?)[ \\t]*$`, 'im').exec(head);
  return m?.[1];
};

/** `label` without the `[agree]`, `[disagree]` or `[owner]` tag it may end with. */
export const withoutTag = (label: string): string => label.replace(TAG, '');

/**
 * The latest output `key` of the steps before gate `gateId` in `steps` (nearest first), with the step that wrote it:
 * never the gate's own or a later step's. `outputs` are each step's latest outputs (the engine's `previousOutputs`).
 */
export function outputBefore(
  steps: readonly { id: string }[],
  gateId: string,
  outputs: Record<string, Record<string, string>>,
  key: string,
): { step: string; rel: string } | undefined {
  const at = steps.findIndex((s) => s.id === gateId);
  for (let i = (at < 0 ? steps.length : at) - 1; i >= 0; i--) {
    const step = steps[i]!.id;
    const rel = outputs[step]?.[key];
    if (rel !== undefined) return { step, rel };
  }
  return undefined;
}

/**
 * The stage a gate's fail goes back to when no back-edge names one: the stage of the last stage step before gate
 * `gateId` in `steps` (role `slot` in a graph, `core` in a run's graph.json), else the gate's own stage; undefined only
 * when neither is known (the gate is not in `steps` and no stage step is).
 */
export function followStage(steps: readonly { id: string; role: string; stage: string }[], gateId: string): string | undefined {
  const at = steps.findIndex((s) => s.id === gateId);
  return steps.slice(0, at < 0 ? steps.length : at).findLast((s) => s.role === 'slot' || s.role === 'core')?.stage ?? steps[at]?.stage;
}

/** The id of a heading: its first word, without the emphasis (`**`, `__`, backticks) or the trailing punctuation around it. */
const idOf = (heading: string): string =>
  (heading.split(/\s+/)[0] ?? '').replace(/\*\*|__|`/g, '').replace(/[:.),]+$/, '');

/** One finding as the gate shows it: its tag, label and id, and the PR fields it carries. */
export function gateItem(text: string): GateItem {
  const heading = (text.split(/\r?\n/)[0] ?? '').replace(/^#{1,6}[ \t]*/, '').trim();
  const tagged = TAG.exec(heading);
  const label = withoutTag(itemLine(text)).trim();
  const item: GateItem = { text, label, id: idOf(tagged ? heading.slice(0, tagged.index).trim() : heading) };
  if (tagged) item.tag = tagged[1]!.toLowerCase() as ItemTag;
  const author = field(text, 'Author')?.replace(/^@/, '');
  if (author) {
    item.author = author;
    // bot logins end [bot]; read it whatever the case, as the panel does
    if (/\[bot\]$/i.test(author)) item.bot = true;
  }
  const link = field(text, 'Comment');
  if (link) item.link = link;
  const location = field(text, 'Location');
  if (location) item.location = location;
  const fixed = subsection(text, 'Reply if fixed');
  const declined = subsection(text, 'Reply if declined');
  if (fixed !== undefined || declined !== undefined) {
    item.reply = {};
    if (fixed !== undefined) item.reply.fixed = fixed;
    if (declined !== undefined) item.reply.declined = declined;
  }
  return item;
}

/** The findings as gate items; a file that is only "No findings." (a verify round with nothing left) has none. */
export const gateItems = (markdown: string): GateItem[] =>
  /^no findings\.?$/i.test(markdown.trim()) ? [] : findingItems(markdown).map(gateItem);

/** The text after a question's last `Recommended:`, which Agree fills the answer with. */
export function questionRecommendation(text: string): string | undefined {
  const all = [...text.matchAll(/recommended:/gi)];
  const last = all[all.length - 1];
  if (!last) return undefined;
  const rec = text.slice(last.index + last[0].length).trim();
  return rec === '' ? undefined : rec;
}

/** What an earlier fix answer pre-sets on the current items, matched by label (case-insensitive): ticks (a noted item
 *  was ticked) and replies; not the notes, which the redo since then answered. A reply the owner left as the earlier
 *  item's draft is pre-set as the current item's draft for the same tick, so it still reads as unedited when the redo
 *  rewrote the drafts. */
export function presetFrom(items: GateItem[], earlier: { items: GateItem[]; decision: Decision }): Preset {
  const key = (s: string) => s.trim().toLowerCase();
  const byLabel = new Map<string, number>();
  earlier.items.forEach((it, i) => {
    if (!byLabel.has(key(it.label))) byLabel.set(key(it.label), i + 1);
  });
  const { agree = [], notes = {}, replies = {} } = earlier.decision;
  const preset: Preset = {};
  items.forEach((it, i) => {
    const n = byLabel.get(key(it.label));
    if (n === undefined) return;
    const p: Preset[string] = { ticked: agree.includes(n) || notes[String(n)] !== undefined };
    const reply = replies[String(n)];
    if (reply !== undefined) {
      const draft = (item: GateItem | undefined) => (p.ticked ? item?.reply?.fixed : item?.reply?.declined) ?? '';
      p.reply = reply.text === draft(earlier.items[n - 1]) ? { text: draft(it), post: reply.post } : reply;
    }
    preset[String(i + 1)] = p;
  });
  return preset;
}

/** The reply an item's drafts give for its tick state; it posts unless a bot wrote the comment or there is no comment url. */
export function defaultReply(item: GateItem, ticked: boolean): { text: string; post: boolean } | undefined {
  const text = ticked ? item.reply?.fixed : item.reply?.declined;
  if (text === undefined) return undefined;
  return { text, post: replyPosts(item) };
}

/**
 * The reply perc fills for an item the answer gives none for, once it is `ticked` or not: the earlier answer's reply
 * `p` when the owner edited it away from the draft for its tick then, else the draft for `ticked` with the earlier post
 * setting (the panel's rule); with no earlier reply, the draft.
 */
export function presetReply(item: GateItem, p: Preset[string] | undefined, ticked: boolean): { text: string; post: boolean } | undefined {
  if (p?.reply === undefined) return defaultReply(item, ticked);
  const then = p.ticked ? item.reply?.fixed : item.reply?.declined;
  if (p.reply.text !== (then ?? '')) return p.reply;
  const text = ticked ? item.reply?.fixed : item.reply?.declined;
  return text === undefined ? undefined : { text, post: p.reply.post };
}

/** Whether an item's reply posts by default: not when a bot wrote the comment, or there is no comment url to reply on. */
export const replyPosts = (item: GateItem): boolean => !item.bot && item.link !== undefined;

/** An item's text with the owner's note on it, when there is one. */
export const withNote = (text: string, note: string | undefined): string =>
  note === undefined ? text : `${text.trim()}\n\n**Owner's note:** ${note}`;

export const itemsFile = (stepDir: string) => path.join(stepDir, 'items.json');

export async function readItems(stepDir: string): Promise<ItemsFile | undefined> {
  const file = itemsFile(stepDir);
  const invalid = (why: string) => new Error(`Items file ${file} is invalid: ${why}; delete it and resume the run`);
  let raw: unknown;
  try {
    raw = await readJson(file);
  } catch (err) {
    if (err instanceof SyntaxError) throw invalid(err.message);
    throw err;
  }
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as ItemsFile).items)) throw invalid('items: expected a list');
  return raw as ItemsFile;
}

export async function writeItems(stepDir: string, f: ItemsFile): Promise<void> {
  await fs.mkdir(stepDir, { recursive: true });
  await writeFileAtomic(itemsFile(stepDir), `${JSON.stringify(f, null, 2)}\n`);
}
