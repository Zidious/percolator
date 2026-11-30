import fs from 'node:fs/promises';
import path from 'node:path';
import type { SubagentJson } from './status-json.ts';

type Meta = { agentType?: unknown; description?: unknown; name?: unknown; spawnDepth?: unknown; finished?: unknown };

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

async function readMeta(file: string): Promise<Meta> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Meta) : {};
  } catch {
    return {};
  }
}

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
        const done = meta.finished === true;
        const entry: SubagentJson & { at: number } = {
          id,
          name: str(meta.description) ?? str(meta.name) ?? id,
          type: str(meta.agentType) ?? '',
          depth: typeof meta.spawnDepth === 'number' ? meta.spawnDepth : 1,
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
