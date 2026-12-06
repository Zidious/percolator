import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../util/fs.ts';
import { claudeHome, samePath } from '../util/paths.ts';

/**
 * One agent launch's Claude session: the id perc chose, when it launched (ISO) and the Claude home it writes its log
 * under, resolved from the driver terminal's env (Claude's) when it launched; none in a record from before perc
 * recorded it, or from a foreground drive (the user's shell's env need not be Claude's).
 */
export type SessionRecord = { id: string; at: string; claudeHome?: string };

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
    const { id, at, claudeHome } = r as { id?: unknown; at?: unknown; claudeHome?: unknown };
    if (typeof id !== 'string') return [];
    return [{ id, at: typeof at === 'string' ? at : '', ...(typeof claudeHome === 'string' ? { claudeHome } : {}) }];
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

/** A directory entry as `fs.readdir(dir, { withFileTypes: true })` gives it. */
export type DirEntry = { name: string; isFile(): boolean; isDirectory(): boolean };

/**
 * `findSessionLog` for many ids. On the first lookup of a uuid-shaped id it lists `claudeHome`'s projects dir and each
 * project dir in it once (with `list`), indexing every `<id>.jsonl` file; every lookup is then an index hit, with no
 * other filesystem work. Never throws: a dir that cannot be listed contributes nothing.
 */
export function sessionLogFinder(
  claudeHome: string,
  list: (dir: string) => Promise<DirEntry[]> = (dir) => fs.readdir(dir, { withFileTypes: true }),
): (id: string) => Promise<string | null> {
  const projects = path.join(claudeHome, 'projects');
  // a lister that throws at once is caught like one that rejects
  const entries = (dir: string): Promise<DirEntry[]> => Promise.resolve(dir).then(list).catch(() => []);
  let index: Promise<Map<string, string>> | undefined;
  const build = async (): Promise<Map<string, string>> => {
    const logs = new Map<string, string>();
    for (const p of await entries(projects)) {
      if (!p.isDirectory()) continue;
      const dir = path.join(projects, p.name);
      for (const f of await entries(dir)) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const id = f.name.slice(0, -'.jsonl'.length);
        // the first project dir listed that holds it, as a search would find it
        if (!logs.has(id)) logs.set(id, path.join(dir, f.name));
      }
    }
    return logs;
  };
  return async (id) => {
    if (!/^[0-9a-f-]{8,}$/i.test(id)) return null;
    index ??= build();
    return (await index).get(id) ?? null;
  };
}

/**
 * Finds the Claude log of session `id`, launched in a run whose worktree is `worktree` (none: unknown), under the
 * Claude home its record names (`recorded`); never throws.
 */
export type ClaudeLogs = (id: string, where: { recorded: string | undefined; worktree: string | undefined }) => Promise<string | null>;

/**
 * A `ClaudeLogs` with one `sessionLogFinder` per Claude home, so each home's projects dir is listed once. A session
 * recorded without its home (from before perc recorded it, a foreground drive's, or one known only by its terminal's
 * label) is looked for under the home `env` gives a Claude started in its run's worktree, then under
 * `<home>/.claude`, where perc looked before it honoured `CLAUDE_CONFIG_DIR`. With no worktree, a relative
 * `CLAUDE_CONFIG_DIR` names no folder and is skipped.
 */
export function claudeLogFinder(env: NodeJS.ProcessEnv, home: string): ClaudeLogs {
  const finders = new Map<string, (id: string) => Promise<string | null>>();
  const findUnder = (claude: string, id: string): Promise<string | null> => {
    let find = finders.get(claude);
    if (find === undefined) finders.set(claude, (find = sessionLogFinder(claude)));
    return find(id);
  };
  const set = env['CLAUDE_CONFIG_DIR'];
  return async (id, { recorded, worktree }) => {
    const homes: string[] = [];
    if (recorded !== undefined) homes.push(recorded);
    else {
      if (worktree !== undefined || (set !== undefined && path.isAbsolute(set))) homes.push(claudeHome(env, home, worktree ?? home));
      const before = path.join(home, '.claude');
      if (!homes.some((h) => samePath(h, before))) homes.push(before);
    }
    for (const claude of homes) {
      const log = await findUnder(claude, id);
      if (log !== null) return log;
    }
    return null;
  };
}

/** A session log finder that finds nothing and reads nothing, for callers that never show sessions. */
export const noSessionLogs: ClaudeLogs = async () => null;
