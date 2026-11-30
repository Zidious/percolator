// `pnpm pack:check`: packs the package into a temp dir, checks the packed file list, installs the tarball into a
// temp project with `pnpm add` and runs the installed `perc --help`. Needs a network (the install fetches yaml and
// zod), so it runs in CI after `pnpm build`, never in `pnpm test`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeExec } from '../src/util/exec.ts';
import type { Exec, ExecResult } from '../src/util/exec.ts';

const REQUIRED_FILES = ['LICENSE', 'README.md', 'CHANGELOG.md', 'package.json', 'dist/cli.js'];
const REQUIRED_DIRS = ['dist/', 'schema/', 'skills/', 'templates/', 'herdr/layouts/', 'herdr/mods/percolator/', 'herdr/mods/percolator-cup/'];
const FORBIDDEN_DIRS = ['src/', 'tests/', 'docs/', 'herdr/fixtures/', 'scripts/', 'assets/', '.github/'];
const TEST_FILE = /\.test\.[jt]s$/;

/** One line per problem with the packed file list (tarball paths, as `pnpm pack --json` gives them); `[]` when fine. */
export function packProblems(files: string[]): string[] {
  const problems: string[] = [];
  for (const f of REQUIRED_FILES) if (!files.includes(f)) problems.push(`missing ${f}`);
  for (const d of REQUIRED_DIRS) if (!files.some((f) => f.startsWith(d))) problems.push(`missing ${d}`);
  for (const f of files) {
    if (FORBIDDEN_DIRS.some((d) => f.startsWith(d)) || TEST_FILE.test(f)) problems.push(`unexpected ${f}`);
  }
  return problems;
}

/** How to start pnpm from `npm_execpath`: a JavaScript entry through node, anything else directly. */
export function pnpmCommand(execpath: string | undefined): { file: string; args: string[] } {
  if (execpath === undefined) throw new Error('pack-check: run it with pnpm pack:check (npm_execpath is not set)');
  if (/\.[cm]?js$/.test(execpath)) return { file: process.execPath, args: [execpath] };
  return { file: execpath, args: [] };
}

const firstLine = (text: string): string => text.split(/\r?\n/)[0] ?? '';
const failed = (what: string, r: ExecResult): string => `${what} exited ${r.code}: ${firstLine(r.stderr)}`;

/** The whole check of the package at `root`; returns one line per problem, `[]` when fine. */
export async function packCheck(root: string, exec: Exec): Promise<string[]> {
  const pnpm = pnpmCommand(process.env.npm_execpath);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'perc-pack-'));
  try {
    const out = path.join(tmp, 'out');
    const pack = await exec(pnpm.file, [...pnpm.args, 'pack', '--pack-destination', out, '--json'], { cwd: root });
    if (pack.code !== 0) return [failed('pnpm pack', pack)];
    const packed = JSON.parse(pack.stdout) as { filename: string; files: { path: string }[] };
    const problems = packProblems(packed.files.map((f) => f.path));

    const app = path.join(tmp, 'app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'pack-check-app', private: true }));
    const add = await exec(pnpm.file, [...pnpm.args, 'add', path.join(out, path.basename(packed.filename))], { cwd: app });
    if (add.code !== 0) return [...problems, failed('pnpm add', add)];

    const modules = path.join(app, 'node_modules');
    if (!fs.existsSync(path.join(modules, '.bin', process.platform === 'win32' ? 'perc.cmd' : 'perc'))) {
      problems.push('perc is not linked in node_modules/.bin');
    }
    const installed = path.join(modules, 'percolator-cli');
    const pkgPath = path.join(installed, 'package.json');
    const pkg = fs.existsSync(pkgPath) ? (JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { bin?: { perc?: string } }) : {};
    if (typeof pkg.bin?.perc !== 'string') return [...problems, 'percolator-cli is not installed in node_modules'];
    const help = await exec(process.execPath, [path.join(installed, pkg.bin.perc), '--help']);
    if (help.code !== 0 || !help.stdout.includes('perc')) problems.push(failed('perc --help', help));
    return problems;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '..');
  let problems: string[];
  let files = 0;
  try {
    problems = await packCheck(root, async (file, args, opts) => {
      const r = await nodeExec(file, args, opts);
      if (args.includes('pack') && r.code === 0) files = (JSON.parse(r.stdout) as { files: unknown[] }).files.length;
      return r;
    });
  } catch (err) {
    problems = [(err as Error).message.replace(/^pack-check: /, '')];
  }
  if (problems.length === 0) {
    console.log(`pack-check: ok (${files} files)`);
  } else {
    for (const p of problems) console.error(`pack-check: ${p}`);
    process.exitCode = 1;
  }
}
