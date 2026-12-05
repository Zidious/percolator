export type Section = { title: string; body: string };

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** An h2 at line start: `##`, then a space or tab and the title, or nothing. Indented, it is body text. */
const H2 = /^##(?:[ \t]+(.*))?$/;
/** A heading's optional closing `#` sequence (`## Title ##`), which is not part of its title. */
const CLOSING = /(^|\s)#+\s*$/;
/** An ordered-list marker (`1.` or `1)`, then a space, a tab or nothing), indented up to 3 spaces; group 1 is the indent, group 2 the marker. */
const MARKER = /^( {0,3})(\d{1,9}[.)])(?:[ \t]|$)/;
/** An unordered-list marker (`-`, `*` or `+`, then a space, a tab or nothing); group 1 is the indent. */
const BULLET = /^(\s*)[-*+](?:[ \t]|$)/;
/** An ATX heading line (`#` to `######`, then a space, a tab or nothing), indented up to 3 spaces. */
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
/** A thematic break (`* * *`, `- - -`, `___`): three or more of one mark, spaces or tabs between; never a bullet. */
const BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** The column a bullet's content starts at (after the mark and its space), or undefined when the line is no bullet. */
const bulletContent = (line: string): number | undefined => {
  const b = BREAK.test(line) ? undefined : BULLET.exec(line);
  return b ? b[1]!.length + 2 : undefined;
};
const indentOf = (line: string): number => /^\s*/.exec(line)![0].length;
/** Whether a marker at `indent` sits inside the content of a bullet among `lines`. */
const inBullet = (lines: string[], indent: number): boolean =>
  lines.some((l) => (bulletContent(l) ?? Infinity) <= indent);

/**
 * Whether a first ordered marker at `indent` is the top level, given the non-code lines before it: not when it sits
 * inside an earlier bullet's content (the list is nested in that bullet), nor when the line right before it (headings
 * skipped) is text left of it (the list is indented under that text).
 */
function isTopLevel(before: string[], indent: number): boolean {
  if (inBullet(before, indent)) return false;
  const prev = before.findLast((l) => !HEADING.test(l));
  return prev === undefined || prev.trim() === '' || indentOf(prev) >= indent;
}

/**
 * The open fence after `line`, given the one open before it (undefined: outside a fenced block). `code` says whether
 * the line is part of a fenced block, its opening and closing lines included.
 */
function fenceAt(fence: string | undefined, line: string): { fence: string | undefined; code: boolean } {
  const f = FENCE.exec(line)?.[1];
  if (fence === undefined) return f === undefined ? { fence, code: false } : { fence: f, code: true };
  const closes = f !== undefined && f[0] === fence[0] && f.length >= fence.length && line.trim() === f;
  return { fence: closes ? undefined : fence, code: true };
}

/**
 * One item per `##` heading at line start; text before the first heading is ignored and bodies are trimmed.
 * A closing `#` sequence is dropped from the title; a bare heading gives an empty title (callers decide).
 * Lines inside fenced code blocks (``` or ~~~) are never headings.
 */
export function splitSections(md: string): Section[] {
  const out: { title: string; lines: string[] }[] = [];
  let fence: string | undefined;
  for (const line of md.split(/\r?\n/)) {
    const at = fenceAt(fence, line);
    fence = at.fence;
    if (!at.code) {
      const h = H2.exec(line);
      if (h) {
        out.push({ title: (h[1] ?? '').replace(CLOSING, '').trim(), lines: [] });
        continue;
      }
    }
    out.at(-1)?.lines.push(line);
  }
  return out.map((s) => ({ title: s.title, body: s.lines.join('\n').trim() }));
}

/**
 * One trimmed item per top-level ordered-list item (`1.` or `1)`, any number), with its continuation lines; the
 * non-blank text before the first marker is an item of its own. After the first marker, a marker (indented 0-3 spaces)
 * left of the current item's content column (its indent + marker width + 1) is the top level, so a right-aligned list
 * splits and a list nested at the content column stays in its item; nor is a marker inside a bullet of the current
 * item. A first marker nested in a bullet or indented under the text right before it (headings skipped) is not a top
 * level: the whole text is one item; after the list started, the first marker under a group heading is the top level
 * unless it sits in a bullet of the group's lines, where it stays in the group's item. A heading line left of the current
 * item's content column ends the item before it (indented further, it is the item's content); once the list has
 * started, a heading with intro text folds into the next item, and an item of headings only is dropped. Lines inside
 * fenced code blocks are never markers or headings. No marker: the whole text as one item; blank: none. Lines are
 * joined with `\n`.
 */
export function splitListItems(md: string): string[] {
  const lines = md.split(/\r?\n/);
  const whole = lines.join('\n').trim();
  const items: string[][] = [[]];
  const before: string[] = [];
  let started = false;
  // the current item's content column; a heading item's is past any marker or heading
  let content = Infinity;
  // the current item is a heading opened after the list started, with no marker yet
  let group = false;
  // the current item's lines outside fenced code
  let cur: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const at = fenceAt(fence, line);
    fence = at.fence;
    const marker = at.code ? undefined : MARKER.exec(line);
    if (!started && marker && !isTopLevel(before, marker[1]!.length)) return whole === '' ? [] : [whole];
    if (!started && !at.code) before.push(line);
    const heading = !at.code && HEADING.test(line) && (!started || indentOf(line) < content);
    const indent = marker?.[1]!.length ?? 0;
    // a group heading's content column is past any marker, so its first marker outside a bullet is the top level
    const top = marker !== null && marker !== undefined && (!started || (indent < content && !inBullet(cur, indent)));
    if (heading) {
      items.push([]);
      cur = [];
      content = Infinity;
      group = started;
    } else if (top) {
      // a group heading's intro text stays with the first finding under it
      if (!(group && !onlyHeadings(items.at(-1)!))) items.push([]);
      cur = [];
      content = marker[1]!.length + marker[2]!.length + 1;
      group = false;
      started = true;
    }
    items.at(-1)!.push(line);
    if (!at.code) cur.push(line);
  }
  if (!started) return whole === '' ? [] : [whole];
  return items.filter((item) => !onlyHeadings(item)).map((item) => item.join('\n').trim());
}

const onlyHeadings = (item: string[]) => item.every((l) => l.trim() === '' || HEADING.test(l));

/**
 * The first line of `text` (a group heading's item) outside fenced code that `splitListItems` would take as the group's
 * top-level ordered marker: not nested in a bullet before it; undefined when there is none.
 */
export function firstTopMarker(text: string): string | undefined {
  const before: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const at = fenceAt(fence, line);
    fence = at.fence;
    if (at.code) continue;
    const marker = MARKER.exec(line);
    if (marker && !inBullet(before, marker[1]!.length)) return line;
    before.push(line);
  }
  return undefined;
}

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

/**
 * The line that names an asked item, without a leading heading or list marker, `**`, `__` or backticks: its first
 * non-empty line, or, when that is a group heading (any heading but an h2 section's), its first top-level numbered
 * line outside code (`firstTopMarker`), if any.
 */
export const itemLine = (text: string): string => {
  const spans: string[] = [];
  const lines = text.split(/\r?\n/);
  const first = lines.find((l) => l.trim() !== '') ?? '';
  const group = /^ {0,3}#{1,6}(?:[ \t]|$)/.test(first) && !/^##(?:[ \t]|$)/.test(first);
  return ((group ? firstTopMarker(text) : undefined) ?? first)
    .replace(/^\s*#+\s*/, '')
    .replace(/^ {0,3}\d{1,9}[.)](?:[ \t]+|$)/, '')
    // code spans first, as CommonMark does: a ** or __ inside one is literal
    .replace(/`([^`]*)`/g, (_, code: string) => `${spans.push(code) - 1}`)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1')
    .replace(/(^|[\s(])__(?=\S)(.+?)(?<=\S)__(?=$|[\s,;:!?)]|\.(?:$|\s))/g, '$1$2')
    .replace(/(\d+)/g, (_, i: string) => spans[Number(i)]!)
    .trim();
};
