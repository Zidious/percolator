// `pnpm herdr:sync`: mirrors herdr/mods/* into the Herdr app's mods folder (HERDR_APP_HOME, else ~/.config/herdr-app),
// so the running app reloads them. Each mod folder is replaced whole (`replaceMod`, as `perc herdr install` does):
// files an older version left there are removed; each mod's perc.json (written by `perc herdr install` or by hand) is kept.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { replaceMod } from '../src/herdr/mods.ts';

/** Replaces every mod folder under `src` in `<home>/mods/`; returns one line per mod saying what it did. */
export async function syncMods(src: string, home: string): Promise<string[]> {
  const mods = (await fs.readdir(src, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const lines: string[] = [];
  for (const name of mods) {
    const { dir, removed } = await replaceMod({ from: path.join(src, name), appHome: home, name });
    lines.push(`synced ${name} -> ${dir}${removed.length > 0 ? ` (removed ${removed.join(', ')})` : ''}`);
  }
  return lines;
}

if (import.meta.main) {
  const home = process.env.HERDR_APP_HOME || path.join(os.homedir(), '.config', 'herdr-app');
  for (const line of await syncMods(path.resolve(import.meta.dirname, '..', 'herdr', 'mods'), home)) console.log(line);
}
