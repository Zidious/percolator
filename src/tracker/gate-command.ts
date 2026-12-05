/** `runId`: the run the command names first, if it names one. */
export type GateCommand = (
  | { decision: 'approve' | 'reject'; feedback: string }
  | { decision: 'fix'; agree: number[]; notes: Record<string, string>; feedback: string }
  | { decision: 'invalid'; why: string }
) & { runId?: string };

type Fix = { agree: number[]; notes: Record<string, string> } | { why: string };

const COMMAND = /^\/percolator\s+(approve|reject|fix)\b[ \t]*(.*)$/;
/** What newRunId makes, with the `-s<i>` or `-p<k>` of a slice or a stack part. */
const RUN_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]*-\d{8}-\d{6}-[0-9a-f]{4}(?:-[ps]\d+)*$/;

/**
 * The gate command a comment makes, if its first line is one. A first word that is `self` or shaped like a run id
 * names the run it answers (`/percolator approve <run-id>`). `/percolator fix [<run-id>] <n>[,<n>…] [<n>="<note>"]…`
 * ticks items (a note ticks its item too); every line after the command line is general feedback (as for approve and reject).
 */
export function parseGateCommand(body: string, itemCount: number, self?: string): GateCommand | undefined {
  const lines = body.split(/\r?\n/);
  const m = COMMAND.exec(lines[0] ?? '');
  if (!m) return undefined;
  let args = m[2]!.trim();
  const first = args.split(/\s+/, 1)[0]!;
  let run = {};
  if (first !== '' && (first === self || RUN_ID_SHAPE.test(first))) {
    run = { runId: first };
    args = args.slice(first.length).trim();
  }
  const rest = lines.slice(1);
  if (m[1] !== 'fix') return { decision: m[1] as 'approve' | 'reject', feedback: [args, ...rest].join('\n').trim(), ...run };
  const fix = parseFix(args, itemCount);
  if ('why' in fix) return { decision: 'invalid', why: fix.why, ...run };
  return { decision: 'fix', ...fix, feedback: rest.join('\n').trim(), ...run };
}

/** The items a fix's arguments tick, with their notes, or why they cannot be read. */
function parseFix(args: string, itemCount: number): Fix {
  if (itemCount < 1) {
    return { why: 'this gate has no items to tick; reply /percolator approve or /percolator reject <what to change>' };
  }
  const agree = new Set<number>();
  const notes: Record<string, string> = {};
  let i = 0;
  while (i < args.length) {
    if (/[\s,]/.test(args[i]!)) {
      i++;
      continue;
    }
    const num = /^\d+/.exec(args.slice(i));
    if (!num) return { why: `cannot read "${args.slice(i).trim()}"` };
    i += num[0].length;
    const n = Number(num[0]);
    if (n < 1 || n > itemCount) {
      const lists = itemCount === 1 ? '1' : `1–${itemCount}`;
      return { why: `there is no item ${num[0]} (the gate lists ${lists})` };
    }
    agree.add(n);
    if (args[i] !== '=') continue;
    i++;
    if (args[i] !== '"') return { why: `cannot read the note after ${n}=` };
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
    if (!closed) return { why: `cannot read the note after ${n}=` };
    notes[String(n)] = note;
  }
  if (agree.size === 0) return { why: 'it names no items' };
  return { agree: [...agree].sort((a, b) => a - b), notes };
}
