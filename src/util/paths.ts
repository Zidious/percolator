import os from 'node:os';
import path from 'node:path';

export function expandHome(p: string, home?: string): string {
  if (/^~[^/\\]/.test(p)) {
    throw new Error(`"${p}": ~user paths are not supported; use ~/ or an absolute path`);
  }
  const h = home ?? os.homedir();
  if (p === '~') return path.resolve(h);
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    const rest = p.slice(2).split(/[\\/]+/).filter(Boolean);
    return path.resolve(h, ...rest);
  }
  return path.resolve(p);
}

/**
 * Claude Code's config and data folder (`projects/`, `skills/`) for a Claude started with `env` in `cwd`:
 * `CLAUDE_CONFIG_DIR` when it is set and not empty, else `<home>/.claude`. Like Claude Code, it takes the value as
 * it is: a relative value (`~` included, never expanded) is under `cwd`. Never throws.
 */
export function claudeHome(env: NodeJS.ProcessEnv, home: string, cwd: string): string {
  const set = env['CLAUDE_CONFIG_DIR'];
  if (set === undefined || set === '') return path.join(home, '.claude');
  return path.resolve(cwd, set);
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d: string) => `${d.toLowerCase()}:`);
}

export function samePath(a: string, b: string): boolean {
  const x = toPosix(path.resolve(a));
  const y = toPosix(path.resolve(b));
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** Lower-cases on case-insensitive platforms (win32, darwin). */
export function foldCase(s: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s;
}

/** Whether `p` is `dir` or anything under it (a sibling sharing its prefix is not), compared like `samePath`. */
export function isInside(p: string, dir: string): boolean {
  const norm = (s: string) => {
    const x = toPosix(path.resolve(s)).replace(/\/$/, '');
    return process.platform === 'win32' ? x.toLowerCase() : x;
  };
  const x = norm(p);
  const d = norm(dir);
  return x === d || x.startsWith(`${d}/`);
}
