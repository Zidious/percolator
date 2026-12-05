export type GateCommand =
  | { decision: 'approve' | 'reject'; feedback: string }
  | { decision: 'fix'; agree: number[]; notes: Record<string, string>; feedback: string }
  | { decision: 'invalid'; why: string };

const COMMAND = /^\/percolator\s+(approve|reject|fix)\b[ \t]*(.*)$/;

/** Everything after the command word: the rest of the first line and the following lines, trimmed. */
export function commandText(body: string): string {
  const lines = body.split(/\r?\n/);
  return [COMMAND.exec(lines[0] ?? '')?.[2]?.trim() ?? '', ...lines.slice(1)].join('\n').trim();
}

/**
 * The gate command a comment makes, if its first line is one. `/percolator fix <n>[,<n>…] [<n>="<note>"]…`
 * ticks items (a note ticks its item too); what follows the first blank line is general feedback.
 */
export function parseGateCommand(body: string, itemCount: number): GateCommand | undefined {
  const lines = body.split(/\r?\n/);
  const m = COMMAND.exec(lines[0] ?? '');
  if (!m) return undefined;
  const rest = lines.slice(1);
  if (m[1] !== 'fix') return { decision: m[1] as 'approve' | 'reject', feedback: commandText(body) };
  if (itemCount < 1) {
    return { decision: 'invalid', why: 'this gate has no items to tick; reply /percolator approve or /percolator reject <what to change>' };
  }
  const agree = new Set<number>();
  const notes: Record<string, string> = {};
  const args = m[2]!;
  let i = 0;
  while (i < args.length) {
    if (/[\s,]/.test(args[i]!)) {
      i++;
      continue;
    }
    const num = /^\d+/.exec(args.slice(i));
    if (!num) return { decision: 'invalid', why: `cannot read "${args.slice(i).trim()}"` };
    i += num[0].length;
    const n = Number(num[0]);
    if (n < 1 || n > itemCount) {
      const lists = itemCount === 1 ? '1' : `1–${itemCount}`;
      return { decision: 'invalid', why: `there is no item ${num[0]} (the gate lists ${lists})` };
    }
    agree.add(n);
    if (args[i] !== '=') continue;
    i++;
    if (args[i] !== '"') return { decision: 'invalid', why: `cannot read the note after ${n}=` };
    i++;
    let note = '';
    let closed = false;
    while (i < args.length) {
      const ch = args[i]!;
      if (ch === '\\' && args[i + 1] === '"') {
        note += '"';
        i += 2;
      } else if (ch === '"') {
        closed = true;
        i++;
        break;
      } else {
        note += ch;
        i++;
      }
    }
    if (!closed) return { decision: 'invalid', why: `cannot read the note after ${n}=` };
    notes[String(n)] = note;
  }
  if (agree.size === 0) return { decision: 'invalid', why: 'it names no items' };
  const blank = rest.findIndex((l) => l.trim() === '');
  const feedback = blank < 0 ? '' : rest.slice(blank + 1).join('\n').trim();
  return { decision: 'fix', agree: [...agree].sort((a, b) => a - b), notes, feedback };
}
