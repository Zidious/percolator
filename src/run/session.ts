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
