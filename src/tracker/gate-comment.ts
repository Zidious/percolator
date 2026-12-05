import { GATE_MARKER, gateMarker } from './markers.ts';
import type { Decision } from './gate-store.ts';
import type { ItemTag } from './gate-items.ts';

export type RejectedRound = { round: number; by: string; feedback?: string };
export type ChecklistItem = { n: number; label: string; tag?: ItemTag };
export type GateComment = {
  runId: string;
  stepId: string;
  round: number;
  outputs: string;
  rejected: RejectedRound[];
  approvedBy?: string;
  /** what a fix that went on approved, after the approver: `<N> of <M> items go on.` */
  approved?: string;
  /**
   * A findings gate's checklist, put before the outputs: its items; `none` (with `key`, the findings output)
   * when it has none; `{ count, see }` when the list is too long for the comment.
   */
  items?: ChecklistItem[] | 'none' | { count: number; see: string };
  /** the findings output, named when `items` is `none` */
  key?: string;
  /** what a fix does: send the ticked items back (default) or go on with only them */
  ticked?: 'back' | 'forward';
  /** the stage a fix sends items back to (set with ticked: back) */
  backTo?: string;
};

// no closing backtick: older comments read `/percolator approve`, newer ones name the run after it
const REPLY_PREFIX = 'Reply `/percolator approve';
const DETAILS_OPEN = '<details><summary>Rejected rounds</summary>';
const DETAILS_CLOSE = '</details>';
const MARKER_RE = new RegExp(`^${GATE_MARKER} run=(\\S+) step=(\\S+) -->$`);
const HEADER_RE = /^\*\*Percolator\*\* needs approval to continue run `(\S+)` \(step `(\S+)`, round (\d+)\)\.$/;
const ENTRY_RE = /^- Round (\d+) rejected by @(\S+?)(?:\.|: (.*))$/;
const APPROVED_RE = /^Approved by @(\S+?)(?:: (.+))?$/;
const ITEMS_HEADING = '### Items';
const ITEM_RE = /^(\d+)\. (.*?)(?: `\[(agree|disagree|owner)\]`)?$/;
const NONE_RE = /^_([a-z][a-z0-9_]*) has no items to tick\._$/;
const MANY_RE = /^_(\d+) items: see (.+); answer by number\._$/;
const fixMid = (runId: string) => `, \`/percolator fix ${runId} 1,3\` to `;
const fixPrefix = (runId: string) => `${REPLY_PREFIX} ${runId}\` to continue${fixMid(runId)}`;
// on a forward gate approve declines every item, so the line must not say it continues
const fixPrefixForward = (runId: string) => `${REPLY_PREFIX} ${runId}\` to go on with none of them (every item declined)${fixMid(runId)}`;
const fixTail = (runId: string) =>
  ` (a note per item: \`3="…"\`; general feedback on the lines below), or \`/percolator reject ${runId} <what to change>\` to send it back with free text.`;
const FIX_BACK_RE = /^send those items back to (.+)$/;
const FIX_FORWARD = 'go on with only those items';
/** A checklist label longer than this is cut, so the checklist always fits. */
export const LABEL_MAX = 200;

/** `text` cut to `max` characters, the last one an ellipsis. */
export const cutLabel = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The checklist block of a findings gate. */
function checklist(items: NonNullable<GateComment['items']>, key: string | undefined): string {
  if (items === 'none') return `_${key ?? 'findings'} has no items to tick._`;
  if (!Array.isArray(items)) return `_${items.count} items: see ${items.see}; answer by number._`;
  const lines = items.map((it) => `${it.n}. ${cutLabel(it.label, LABEL_MAX)}${it.tag ? ` \`[${it.tag}]\`` : ''}`);
  return `${ITEMS_HEADING}\n\n${lines.join('\n')}`;
}

/** How a gate comment records a fix: the ticked numbers, each note (quotes escaped), then the general feedback. */
export function fixFeedback(d: Pick<Decision, 'agree' | 'notes' | 'feedback'>): string {
  const notes = Object.entries(d.notes ?? {})
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([n, note]) => `${n}="${note.replace(/"/g, '\\"')}"`);
  const head = [`fix ${(d.agree ?? []).join(', ')}`, ...notes].join('\n');
  return d.feedback ? `${head}\n\n${d.feedback}` : head;
}

export function renderGateComment(c: GateComment): string {
  const lines = [
    gateMarker(c.runId, c.stepId),
    `**Percolator** needs approval to continue run \`${c.runId}\` (step \`${c.stepId}\`, round ${c.round}).`,
    '',
  ];
  if (c.items !== undefined) lines.push(checklist(c.items, c.key), '');
  if (c.outputs !== '') lines.push(c.outputs, '');
  if (c.items !== undefined && c.items !== 'none') {
    const what = c.ticked === 'forward' ? FIX_FORWARD : `send those items back to ${c.backTo ?? ''}`;
    lines.push(
      `${c.ticked === 'forward' ? fixPrefixForward(c.runId) : fixPrefix(c.runId)}${what}${fixTail(c.runId)}`,
      `Locally: \`perc answer ${c.runId} --agree 1,3 [--answer 3="<note>"]\`, \`perc approve ${c.runId}\` or \`perc reject ${c.runId} "<what to change>"\`.`,
    );
  } else {
    lines.push(
      `${REPLY_PREFIX} ${c.runId}\` to continue, or \`/percolator reject ${c.runId} <what to change>\` to send it back.`,
      `Locally: \`perc approve ${c.runId}\` or \`perc reject ${c.runId} "<what to change>"\`.`,
    );
  }
  if (c.rejected.length > 0) {
    lines.push('', DETAILS_OPEN, '');
    for (const r of c.rejected) {
      if (r.feedback) {
        const [first, ...rest] = r.feedback.split('\n');
        lines.push(`- Round ${r.round} rejected by @${r.by}: ${first}`, ...rest.map((l) => `  ${l}`));
      } else {
        lines.push(`- Round ${r.round} rejected by @${r.by}.`);
      }
    }
    lines.push('', DETAILS_CLOSE);
  }
  if (c.approvedBy !== undefined) lines.push('', `Approved by @${c.approvedBy}${c.approved === undefined ? '' : `: ${c.approved}`}`);
  return `${lines.join('\n')}\n`;
}

function parseRejected(block: string[]): RejectedRound[] | undefined {
  const out: RejectedRound[] = [];
  for (const line of block) {
    const m = ENTRY_RE.exec(line);
    if (m) {
      const entry: RejectedRound = { round: Number(m[1]), by: m[2]! };
      if (m[3] !== undefined) entry.feedback = m[3];
      out.push(entry);
    } else if (line.startsWith('  ') && out.length > 0) {
      const last = out[out.length - 1]!;
      last.feedback = `${last.feedback ?? ''}\n${line.slice(2)}`;
    } else if (line !== '') {
      return undefined;
    }
  }
  return out;
}

type ChecklistFields = Pick<GateComment, 'items' | 'key' | 'ticked' | 'backTo' | 'outputs'>;

/** The checklist fields the reply line and the start of the outputs area carry; the outputs left after them. */
function parseChecklist(runId: string, replyLine: string, area: string): ChecklistFields | undefined {
  const [first = '', ...rest] = area.split('\n');
  const after = (lines: string[]) => lines.join('\n').trim();
  const [toBack, toForward, tail] = [fixPrefix(runId), fixPrefixForward(runId), fixTail(runId)];
  const prefix = [toBack, toForward].find((p) => replyLine.startsWith(p));
  if (prefix === undefined || !replyLine.endsWith(tail)) {
    const none = NONE_RE.exec(first);
    return none ? { items: 'none', key: none[1]!, outputs: after(rest) } : { outputs: area };
  }
  const fields: ChecklistFields = { outputs: area };
  const what = replyLine.slice(prefix.length, replyLine.length - tail.length);
  const back = FIX_BACK_RE.exec(what);
  if (what === FIX_FORWARD && prefix === toForward) fields.ticked = 'forward';
  else if (back && prefix === toBack) {
    fields.ticked = 'back';
    fields.backTo = back[1]!;
  } else return undefined;
  const many = MANY_RE.exec(first);
  if (many) return { ...fields, items: { count: Number(many[1]), see: many[2]! }, outputs: after(rest) };
  if (first !== ITEMS_HEADING || rest[0] !== '') return fields;
  const items: ChecklistItem[] = [];
  let at = 1;
  for (; at < rest.length && rest[at] !== ''; at++) {
    const m = ITEM_RE.exec(rest[at]!);
    if (!m) return undefined;
    const it: ChecklistItem = { n: Number(m[1]), label: m[2]! };
    if (m[3] !== undefined) it.tag = m[3] as ItemTag;
    items.push(it);
  }
  return { ...fields, items, outputs: after(rest.slice(at)) };
}

export function parseGateComment(body: string): GateComment | undefined {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const marker = MARKER_RE.exec(lines[0] ?? '');
  const header = HEADER_RE.exec(lines[1] ?? '');
  if (!marker || !header) return undefined;
  const [, runId, stepId] = marker as unknown as [string, string, string];
  if (header[1] !== runId || header[2] !== stepId || lines[2] !== '') return undefined;

  let reply = -1;
  for (let i = lines.length - 1; i >= 3; i--) {
    if (lines[i]!.startsWith(REPLY_PREFIX)) { reply = i; break; }
  }
  if (reply < 0 || (reply > 3 && lines[reply - 1] !== '')) return undefined;
  if (!(lines[reply + 1] ?? '').startsWith('Locally:')) return undefined;
  const area = lines.slice(3, Math.max(3, reply - 1)).join('\n').trim();
  const gate = parseChecklist(runId, lines[reply]!, area);
  if (!gate) return undefined;
  const { outputs, ...fields } = gate;

  let i = reply + 2;
  let rejected: RejectedRound[] = [];
  if (lines[i] === '' && lines[i + 1] === DETAILS_OPEN) {
    const close = lines.indexOf(DETAILS_CLOSE, i + 2);
    if (close < 0) return undefined;
    const parsed = parseRejected(lines.slice(i + 2, close));
    if (!parsed) return undefined;
    rejected = parsed;
    i = close + 1;
  }
  const comment: GateComment = { runId, stepId, round: Number(header[3]), outputs, rejected, ...fields };
  if (lines[i] === '' && lines[i + 1] !== undefined) {
    const m = APPROVED_RE.exec(lines[i + 1]!);
    if (m) {
      comment.approvedBy = m[1]!;
      if (m[2] !== undefined) comment.approved = m[2];
    }
  }
  return comment;
}

export function withRejection(c: GateComment, r: RejectedRound): GateComment {
  const rejected = [...c.rejected.filter((x) => x.round !== r.round), r].sort((a, b) => a.round - b.round);
  return { ...c, rejected };
}
