import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { exists, renameRetry } from '../util/fs.ts';

/** Kept from the installed folder: written by `perc herdr install` or by hand, never in the source. */
const KEEP = 'perc.json';

/** What `old` holds and `now` does not, `/`-joined under `rel`; a folder gone whole is listed once. */
async function missing(old: string, now: string, rel: string, out: string[]): Promise<void> {
  for (const e of await fs.readdir(old, { withFileTypes: true })) {
    const name = rel ? `${rel}/${e.name}` : e.name;
    const there = await fs.stat(path.join(now, e.name)).catch(() => undefined);
    if (there && there.isDirectory() === e.isDirectory()) {
      if (e.isDirectory()) await missing(path.join(old, e.name), path.join(now, e.name), name, out);
      continue;
    }
    out.push(name);
  }
}

/**
 * Replace `<appHome>/mods/<name>` with a copy of `from` plus `files` (name → text), keeping the old
 * folder's `perc.json` unless `files` gives one. The new folder is built whole in a tmp sibling
 * outside `mods/` (so Herdr never loads it half-built), then swapped in by rename; a failure before
 * the swap leaves the installed folder as it was. Returns the folder and what the old one had that
 * the new one lacks, sorted.
 */
export async function replaceMod(o: {
  from: string;
  appHome: string;
  name: string;
  files?: Record<string, string>;
}): Promise<{ dir: string; removed: string[] }> {
  const mods = path.join(o.appHome, 'mods');
  const dir = path.join(mods, o.name);
  const tag = randomBytes(4).toString('hex');
  const tmp = path.join(o.appHome, `${o.name}.tmp-${tag}`);
  const old = path.join(o.appHome, `${o.name}.old-${tag}`);
  const had = await exists(dir);
  const removed: string[] = [];
  try {
    await fs.cp(o.from, tmp, { recursive: true, errorOnExist: false });
    if (had && !(o.files && KEEP in o.files) && (await exists(path.join(dir, KEEP)))) {
      await fs.copyFile(path.join(dir, KEEP), path.join(tmp, KEEP));
    }
    for (const [file, text] of Object.entries(o.files ?? {})) await fs.writeFile(path.join(tmp, file), text);
    if (had) await missing(dir, tmp, '', removed);
    await fs.mkdir(mods, { recursive: true });
    if (had) await renameRetry(dir, old);
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    throw err;
  }
  try {
    await renameRetry(tmp, dir);
  } catch (err) {
    if (had) await renameRetry(old, dir).catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    throw err;
  }
  if (had) await fs.rm(old, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  return { dir, removed: removed.sort() };
}
