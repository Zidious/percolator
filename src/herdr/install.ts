import fs from 'node:fs/promises';
import path from 'node:path';
import type { HerdrApp } from './app.ts';
import { replaceMod } from './mods.ts';
import { exists, sweepLeftovers, writeFileAtomic } from '../util/fs.ts';

const LAYOUT = 'percolator';
const PICK = 'ctrl-shift-l';

/** Herdr's app home: `HERDR_APP_HOME`, else `<home>/.config/herdr-app` (on every OS). */
export function herdrAppHome(env: NodeJS.ProcessEnv, home: string): string {
  const set = env['HERDR_APP_HOME'];
  return set !== undefined && set !== '' ? set : path.join(home, '.config', 'herdr-app');
}

/**
 * The `herdr/` folder perc runs from: tsconfig maps `src/` to `dist/` at the same depth, so both
 * `src/herdr/install.ts` (a checkout) and `dist/herdr/install.js` (the package) find it two levels up.
 */
export function herdrSource(): string {
  return path.resolve(import.meta.dirname, '..', '..', 'herdr');
}

function installed(name: string, dir: string, removed: string[]): string {
  return `installed ${name} -> ${dir}${removed.length > 0 ? ` (removed ${removed.join(', ')})` : ''}`;
}

async function switchLine(app: HerdrApp): Promise<string> {
  try {
    const r = await app.switchLayout(LAYOUT);
    if (r === 'switched') return `switched Herdr to the ${LAYOUT} layout`;
    if (r === 'not-running') return `Herdr is not running: open it and pick the ${LAYOUT} layout with ${PICK}`;
    return `Herdr did not switch layouts: pick the ${LAYOUT} layout with ${PICK}`;
  } catch (err) {
    return `could not switch Herdr to the ${LAYOUT} layout: ${(err as Error).message}; pick it with ${PICK}`;
  }
}

/**
 * `perc herdr install`: replace the panel and cup mods and the layout in Herdr's app home with the
 * ones in `source`, write the panel's `perc.json` (how to run perc), then ask Herdr to show the
 * layout. Returns the lines to print.
 */
export async function installHerdr(o: {
  appHome: string;
  source: string;
  node: string;
  cli: string;
  app: HerdrApp;
}): Promise<string[]> {
  const appHome = path.resolve(o.appHome);
  if (!(await exists(appHome))) throw new Error(`perc herdr install: no Herdr config at ${appHome}; install Herdr first`);
  const panel = path.join(o.source, 'mods', 'percolator');
  const cup = path.join(o.source, 'mods', 'percolator-cup');
  const layoutFrom = path.join(o.source, 'layouts', `${LAYOUT}.json`);
  for (const p of [panel, cup, layoutFrom]) {
    if (!(await exists(p))) throw new Error(`perc herdr install: ${p} not found; reinstall perc`);
  }
  await sweepLeftovers(appHome);
  const lines: string[] = [];
  const percJson = `${JSON.stringify({ node: o.node, cli: o.cli }, null, 2)}\n`;
  const p = await replaceMod({ from: panel, appHome, name: 'percolator', files: { 'perc.json': percJson } });
  lines.push(installed('percolator', p.dir, p.removed));
  const c = await replaceMod({ from: cup, appHome, name: 'percolator-cup' });
  lines.push(installed('percolator-cup', c.dir, c.removed));
  const layouts = path.join(appHome, 'layouts');
  await fs.mkdir(layouts, { recursive: true });
  const layout = path.join(layouts, `${LAYOUT}.json`);
  await writeFileAtomic(layout, await fs.readFile(layoutFrom, 'utf8'));
  lines.push(`installed layout -> ${layout}`, `wrote ${path.join(p.dir, 'perc.json')}`);
  lines.push(await switchLine(o.app));
  return lines;
}
