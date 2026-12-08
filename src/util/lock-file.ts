import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const BUSY = new Set(['EEXIST', 'EPERM', 'EACCES']);

export type LockOptions = {
  waitMs?: number;
  staleMs?: number;
  /** test hooks */
  open?: (file: string, flags: string) => Promise<fs.FileHandle>;
  rm?: (file: string, o: { force: boolean }) => Promise<void>;
  beforeTakeover?: () => Promise<void>;
};

/**
 * Runs `fn` holding `<file>.lock`, taking over a lock older than `staleMs`. A lock held past `waitMs` throws `held(text)`,
 * whose text names the lock and says to delete it if no perc process is using `user`.
 */
export async function withFileLock<T>(
  file: string, fn: () => Promise<T>, o: LockOptions & { user: string; held?: (text: string) => Error },
): Promise<T> {
  const waitMs = o.waitMs ?? 10_000;
  const staleMs = o.staleMs ?? 60_000;
  const open = o.open ?? ((f: string, flags: string) => fs.open(f, flags));
  const rm = o.rm ?? ((f: string, opts: { force: boolean }) => fs.rm(f, opts));
  const held = o.held ?? ((text: string) => new Error(text));
  const lock = `${file}.lock`;
  const mine = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
  // a removal can fail briefly on Windows while a scanner holds the file
  const remove = async (f: string): Promise<void> => {
    for (let i = 0; ; i++) {
      try {
        await rm(f, { force: true });
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (i >= 5 || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
        await sleep(20);
      }
    }
  };
  const started = Date.now();
  for (;;) {
    try {
      const h = await open(lock, 'wx');
      try {
        await h.writeFile(mine);
      } catch (err) {
        await h.close().catch(() => {});
        await remove(lock).catch(() => {});
        throw err;
      }
      await h.close();
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // EPERM/EACCES: the previous lock's delete is still pending (Windows)
      if (code === undefined || !BUSY.has(code)) throw err;
    }
    const text = await fs.readFile(lock, 'utf8').catch(() => '');
    let holder: { pid?: unknown; at?: unknown } = {};
    try {
      holder = JSON.parse(text) as typeof holder;
    } catch {
      // being written, or gone: judged by its mtime below
    }
    let since = typeof holder.at === 'string' ? Date.parse(holder.at) : NaN;
    if (Number.isNaN(since)) since = await fs.stat(lock).then((s) => s.mtimeMs, () => Date.now());
    if (Date.now() - since > staleMs) {
      await o.beforeTakeover?.();
      // only one rename of the stale file wins; a loser finds nothing and retries
      const aside = `${lock}.${process.pid}.${randomBytes(4).toString('hex')}`;
      try {
        await fs.rename(lock, aside);
      } catch {
        continue;
      }
      if ((await fs.readFile(aside, 'utf8').catch(() => '')) !== text) {
        // it was a fresh lock taken in between: give it back
        await fs.link(aside, lock).catch(() => {});
      }
      await remove(aside).catch(() => {});
      continue;
    }
    if (Date.now() - started >= waitMs) {
      throw held(
        `${lock} is held by process ${String(holder.pid ?? 'unknown')} since ${typeof holder.at === 'string' ? holder.at : new Date(since).toISOString()}; if no perc process is using ${o.user}, delete the file and try again`,
      );
    }
    await sleep(50);
  }
  try {
    return await fn();
  } finally {
    // only our own lock: one taken over meanwhile belongs to someone else
    if ((await fs.readFile(lock, 'utf8').catch(() => mine)) === mine) await remove(lock);
  }
}
