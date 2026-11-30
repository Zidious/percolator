import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../util/fs.ts';

/** One agent launch's Claude session: the id perc chose and when it launched (ISO). */
export type SessionRecord = { id: string; at: string };

/** In an attempt dir: every session launched there, oldest first. */
export const SESSIONS_FILE = 'sessions.json';

/** The sessions launched in `stepDir`; `[]` when the file is absent or unreadable. */
export async function readSessions(stepDir: string): Promise<SessionRecord[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(stepDir, SESSIONS_FILE), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((r: unknown) => {
    if (typeof r !== 'object' || r === null) return [];
    const { id, at } = r as { id?: unknown; at?: unknown };
    return typeof id === 'string' ? [{ id, at: typeof at === 'string' ? at : '' }] : [];
  });
}

/** Add `rec` to the sessions of `stepDir`. */
export async function appendSession(stepDir: string, rec: SessionRecord): Promise<void> {
  const all = [...(await readSessions(stepDir)), rec];
  await writeFileAtomic(path.join(stepDir, SESSIONS_FILE), `${JSON.stringify(all, null, 2)}\n`);
}

/** The path of the Claude log of session `id` under `claudeHome`, or `null`; never throws. */
export async function findSessionLog(claudeHome: string, id: string): Promise<string | null> {
  return sessionLogFinder(claudeHome)(id);
}

/**
 * `findSessionLog` for many ids: lists `claudeHome`'s projects dir once, on the first lookup that needs it (with
 * `list`), and every lookup reuses that listing; never throws.
 */
export function sessionLogFinder(
  claudeHome: string,
  list: (dir: string) => Promise<string[]> = (dir) => fs.readdir(dir),
): (id: string) => Promise<string | null> {
  const projects = path.join(claudeHome, 'projects');
  let dirs: Promise<string[]> | undefined;
  return async (id) => {
    if (!/^[0-9a-f-]{8,}$/i.test(id)) return null;
    dirs ??= list(projects).catch(() => []);
    for (const dir of await dirs) {
      const file = path.join(projects, dir, `${id}.jsonl`);
      try {
        if ((await fs.stat(file)).isFile()) return file;
      } catch {
        // not in this project dir
      }
    }
    return null;
  };
}
