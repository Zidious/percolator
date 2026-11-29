import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DriverDeps } from '../run/prepare.ts';
import type { WatchedRepoJson, WatcherJson } from '../run/status-json.ts';
import { writeFileAtomic } from '../util/fs.ts';
import type { PollResult, WatchOptions } from './watch.ts';

/** `<home>/.percolator/watch/watch.json`: who is watching, and its last heartbeat. */
export type WatchFile = {
  pid: number;
  host: string;
  terminal?: string;
  startedAt: string;
  heartbeatAt: string;
  repos: string[];
  intervalS: number;
  /** resolved repo dir → the pipelines watched in it; a repo watching all is absent */
  pick?: Record<string, string[]>;
  /** resolved repo dir → its last poll */
  polls?: Record<string, PollResult>;
};

export const percDir = (home: string): string => path.join(home, '.percolator');
export const watchFile = (home: string): string => path.join(percDir(home), 'watch', 'watch.json');

export async function writeHeartbeat(
  deps: DriverDeps,
  o: WatchOptions,
  startedAt: string,
  at: Date,
  polls: Record<string, PollResult> = {},
): Promise<void> {
  const w: WatchFile = {
    pid: deps.pid ?? process.pid,
    host: os.hostname(),
    ...(deps.selfTerminal !== undefined ? { terminal: deps.selfTerminal } : {}),
    startedAt,
    heartbeatAt: at.toISOString(),
    repos: o.repos,
    intervalS: o.intervalS,
    pick: o.pick ?? {},
    polls,
  };
  const file = watchFile(deps.home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(w, null, 2)}\n`);
}

/** `watch.json`, and whether it is a live watcher: written on this host by a live pid, with a heartbeat no older than three intervals. */
export async function readWatch(home: string, now: Date, isPidAlive: (pid: number) => boolean): Promise<{ w: Partial<WatchFile>; alive: boolean } | undefined> {
  let w: Partial<WatchFile>;
  try {
    w = JSON.parse(await fs.readFile(watchFile(home), 'utf8')) as Partial<WatchFile>;
  } catch {
    return undefined;
  }
  const beat = typeof w.heartbeatAt === 'string' ? Date.parse(w.heartbeatAt) : NaN;
  const alive =
    w.host === os.hostname() &&
    typeof w.pid === 'number' &&
    typeof w.intervalS === 'number' &&
    now.getTime() - beat <= 3 * w.intervalS * 1000 &&
    isPidAlive(w.pid);
  return { w, alive };
}

/** Whether a watcher is running, as `watch.json` tells. */
export async function watcherStatus(
  home: string,
  now: Date,
  isPidAlive: (pid: number) => boolean,
): Promise<WatcherJson> {
  const r = await readWatch(home, now, isPidAlive);
  if (r === undefined) return { alive: false, repos: [] };
  const { w, alive } = r;
  const record = (x: unknown): Record<string, unknown> => (x !== null && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {});
  const pick = record(w.pick);
  const polls = record(w.polls);
  const dirs = Array.isArray(w.repos) ? w.repos.filter((x): x is string => typeof x === 'string') : [];
  const repos = dirs.map((dir): WatchedRepoJson => {
    const picked = pick[dir];
    const poll = record(polls[dir]);
    return {
      dir,
      pipelines: Array.isArray(picked) ? picked.filter((x): x is string => typeof x === 'string') : null,
      ...(typeof poll.at === 'string' ? { polledAt: poll.at } : {}),
      ...(typeof poll.at === 'string' && typeof poll.error === 'string' ? { error: poll.error } : {}),
    };
  });
  return alive && typeof w.startedAt === 'string' && typeof w.intervalS === 'number'
    ? { alive, since: w.startedAt, intervalS: w.intervalS, repos }
    : { alive: false, repos };
}

/**
 * The watcher in `watch.json` if it was written on this host by a live pid other than `selfPid`, however old its
 * heartbeat (`fresh` tells): a watcher in a long poll beats late but can still be asked to stop.
 */
export async function stoppableWatcher(
  home: string,
  now: Date,
  isPidAlive: (pid: number) => boolean,
  selfPid: number,
): Promise<{ pid: number; fresh: boolean; terminal?: string } | undefined> {
  const r = await readWatch(home, now, isPidAlive);
  const w = r?.w;
  if (w?.host !== os.hostname() || typeof w.pid !== 'number' || w.pid === selfPid || !isPidAlive(w.pid)) return undefined;
  return { pid: w.pid, fresh: r?.alive === true, ...(typeof w.terminal === 'string' ? { terminal: w.terminal } : {}) };
}

/** The pid of a live watcher in `watch.json` other than `selfPid` (a pid reused by this process is not another). */
export async function otherWatcher(home: string, now: Date, isPidAlive: (pid: number) => boolean, selfPid: number): Promise<number | undefined> {
  const r = await readWatch(home, now, isPidAlive);
  return r?.alive === true && r.w.pid !== selfPid ? r.w.pid : undefined;
}
