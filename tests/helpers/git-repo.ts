import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const G = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'advice.detachedHead=false'];

export async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await run('git', [...G, ...args], { cwd })).stdout.trim();
}

/**
 * Builds a dir once per test process (`build` fills it) and gives each caller a copy of it in a fresh temp dir, with
 * every absolute path to the template in `files` (relative to the dir) rewritten to the copy's: as written, with
 * forward slashes, and with backslashes escaped the way git config writes them. A copy costs a few file writes
 * where building costs a dozen git processes. The template is removed when the process exits.
 */
export function templateDir(prefix: string, build: (dir: string) => Promise<void>, files: string[]): () => Promise<string> {
  let template: Promise<string> | undefined;
  const make = async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}tpl-`)));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    await build(dir);
    return dir;
  };
  return async () => {
    template ??= make();
    const from = await template;
    const to = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
    await fs.cp(from, to, { recursive: true });
    const forms = (p: string) => [p.replaceAll('\\', '\\\\'), p.replaceAll('\\', '/'), p];
    for (const f of files) {
      const file = path.join(to, f);
      let text = await fs.readFile(file, 'utf8');
      const target = forms(to);
      forms(from).forEach((form, i) => (text = text.replaceAll(form, target[i]!)));
      await fs.writeFile(file, text);
    }
    return to;
  };
}

const repoTemplate = templateDir(
  'perc-repo-',
  async (base) => {
    const root = path.join(base, 'repo');
    const origin = path.join(base, 'origin.git');
    await fs.mkdir(root);
    await git(base, 'init', '--quiet', '--bare', '-b', 'main', origin);
    await git(root, 'init', '--quiet', '-b', 'main');
    // Code under test commits (cherry-pick, rebase) without `-c`: CI runners have no global identity.
    await git(root, 'config', 'user.name', 't');
    await git(root, 'config', 'user.email', 't@t');
    await fs.writeFile(path.join(root, 'a.txt'), 'a');
    await git(root, 'add', '.');
    await git(root, 'commit', '--quiet', '-m', 'init');
    await git(root, 'remote', 'add', 'origin', origin);
    await git(root, 'push', '--quiet', '-u', 'origin', 'main');
    await git(root, 'remote', 'set-head', 'origin', 'main');
  },
  [path.join('repo', '.git', 'config')],
);

/** A repo with one commit on `main`, and a bare `origin` with `origin/HEAD` set (a copy of one built per process). */
export async function makeRepo(): Promise<{ root: string; origin: string; cleanup(): Promise<void> }> {
  const base = await repoTemplate();
  return {
    root: path.join(base, 'repo'),
    origin: path.join(base, 'origin.git'),
    cleanup: () => fs.rm(base, { recursive: true, force: true, maxRetries: 5 }),
  };
}
