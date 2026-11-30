import fs from 'node:fs/promises';
import path from 'node:path';
import type { SubagentJson } from './status-json.ts';

type Meta = { agentType?: unknown; description?: unknown; name?: unknown; spawnDepth?: unknown; finished?: unknown; stoppedByUser?: unknown };

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

async function readMeta(file: string): Promise<Meta> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Meta) : {};
  } catch {
    return {};
  }
}

/** The sub-agents of an attempt as they stand once it has `ended` or not: in an ended attempt one its session never marked finished (a killed session's) is `unfinished`. */
export const endedSubagents = (subs: SubagentJson[], ended: boolean): SubagentJson[] =>
  ended ? subs.map((s) => (s.status === 'running' ? { ...s, status: 'unfinished' } : s)) : subs;

/** The sub-agents Claude recorded for a session: `<session log without .jsonl>/subagents/agent-<id>.jsonl` with its `.meta.json`. Reads meta files and stats only; never throws. */
export async function listSubagents(sessionLog: string): Promise<SubagentJson[]> {
  const dir = path.join(path.dirname(sessionLog), path.basename(sessionLog, '.jsonl'), 'subagents');
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const ids = names.flatMap((n) => {
    const m = /^agent-(.+)\.jsonl$/.exec(n);
    return m ? [m[1]] : [];
  });
  const found = await Promise.all(
    ids.map(async (id): Promise<(SubagentJson & { at: number }) | null> => {
      const log = path.join(dir, `agent-${id}.jsonl`);
      try {
        const st = await fs.stat(log);
        const meta = await readMeta(path.join(dir, `agent-${id}.meta.json`));
        // a sub-agent the user stopped never gets `finished`
        const done = meta.finished === true || meta.stoppedByUser === true;
        const entry: SubagentJson & { at: number } = {
          id,
          name: str(meta.description) ?? str(meta.name) ?? id,
          type: str(meta.agentType) ?? '',
          // a teammate has spawn depth 0; it is drawn as a sub-agent of the step's session
          depth: Number.isInteger(meta.spawnDepth) ? Math.max(1, meta.spawnDepth as number) : 1,
          status: done ? 'done' : 'running',
          log,
          at: st.birthtimeMs > 0 ? st.birthtimeMs : Number.POSITIVE_INFINITY,
        };
        if (st.birthtimeMs > 0) entry.startedAt = st.birthtime.toISOString();
        if (done) entry.endedAt = st.mtime.toISOString();
        return entry;
      } catch {
        return null;
      }
    }),
  );
  return found
    .filter((e): e is SubagentJson & { at: number } => e !== null)
    .sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? -1 : 1))
    .map(({ at: _at, ...s }) => s);
}

type Block = { type?: unknown; text?: unknown; name?: unknown; input?: unknown };
type Line = { type?: unknown; message?: { id?: unknown; content?: unknown } };

/** The lines of a sub-agent log that parse as objects; a line that does not (a cut-off last line) is skipped. */
function parseLines(text: string): Line[] {
  return text.split('\n').flatMap((l) => {
    try {
      const v: unknown = JSON.parse(l);
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? [v as Line] : [];
    } catch {
      return [];
    }
  });
}

const blocksOf = (line: Line): Block[] => {
  const c = line.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c.filter((b): b is Block => typeof b === 'object' && b !== null) : [];
};

const textsOf = (blocks: Block[]): string[] => blocks.flatMap((b) => (b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '' ? [b.text.trim()] : []));

/** The keys whose value a tool call is shown with, the first present one. */
const ARG_KEYS = ['command', 'file_path', 'path', 'pattern', 'url', 'description'];

/** One line, at most 120 characters (cut to 119 and `…`). */
const oneLine = (s: string): string => {
  const chars = [...s.replace(/\s+/g, ' ').trim()];
  return chars.length > 120 ? `${chars.slice(0, 119).join('')}…` : chars.join('');
};

const toolLine = (b: Block): string => {
  const name = typeof b.name === 'string' && b.name !== '' ? b.name : 'tool';
  const input = typeof b.input === 'object' && b.input !== null ? (b.input as Record<string, unknown>) : {};
  const arg = ARG_KEYS.map((k) => input[k]).find((v): v is string => typeof v === 'string' && v.trim() !== '');
  return arg === undefined ? `- ${name}` : `- ${name}: ${oneLine(arg)}`;
};

/** The lines of the last assistant message: Claude writes one message as consecutive lines sharing its `message.id`; a line without an id is a message of its own. */
const lastMessage = (assistant: Line[]): Line[] => {
  const id = assistant.at(-1)?.message?.id;
  if (typeof id !== 'string') return assistant.slice(-1);
  let i = assistant.length - 1;
  while (i > 0 && assistant[i - 1]!.message?.id === id) i -= 1;
  return assistant.slice(i);
};

const took = (from: string, to: string): string => {
  const s = Math.max(0, Math.floor((Date.parse(to) - Date.parse(from)) / 1000));
  return `${Math.floor(s / 60)}m ${s % 60}s`;
};

/**
 * A short Markdown view of a sub-agent from its log: its task (the first user message's text), each tool call with
 * its main argument, its answer once done (the last assistant message's text, when that message calls no tool) and the raw
 * log's path. Lines that do not parse are skipped; an unreadable log renders empty sections. Never throws.
 */
export async function renderSubagent(log: string, info: SubagentJson): Promise<string> {
  let text = '';
  try {
    text = await fs.readFile(log, 'utf8');
  } catch {
    // an unreadable log renders empty sections
  }
  const lines = parseLines(text);
  const task = textsOf(blocksOf(lines.find((l) => l.type === 'user') ?? {}));
  const assistant = lines.filter((l) => l.type === 'assistant');
  const calls = assistant.flatMap((l) => blocksOf(l).filter((b) => b.type === 'tool_use').map(toolLine));
  const last = lastMessage(assistant).flatMap(blocksOf);
  const answer = last.some((b) => b.type === 'tool_use') ? [] : textsOf(last);
  const head = [
    ...(info.type !== '' ? [info.type] : []),
    info.status,
    ...(info.startedAt !== undefined ? [`started ${info.startedAt}`] : []),
    ...(info.status === 'done' && info.startedAt !== undefined && info.endedAt !== undefined ? [`took ${took(info.startedAt, info.endedAt)}`] : []),
  ];
  return [
    `# ${info.name}`,
    '',
    head.join(' · '),
    '',
    '## Task',
    '',
    ...task.flatMap((t) => [t, '']),
    '## Tool calls',
    '',
    ...(calls.length > 0 ? calls : ['None.']),
    '',
    '## Answer',
    '',
    info.status === 'running' ? 'Still running.' : answer.length > 0 ? answer.join('\n\n') : 'None.',
    '',
    `Raw log: ${log}`,
    '',
  ].join('\n');
}
