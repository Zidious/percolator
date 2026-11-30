import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { packCheck, packProblems, pnpmCommand } from '../../scripts/pack-check.ts';
import type { Exec, ExecResult } from '../../src/util/exec.ts';

const GOOD = [
  'LICENSE',
  'README.md',
  'CHANGELOG.md',
  'package.json',
  'dist/cli.js',
  'dist/index.js',
  'schema/percolator.schema.json',
  'skills/percolator-config/SKILL.md',
  'templates/config.yaml',
  'herdr/RECIPE.md',
  'herdr/preview.png',
  'herdr/layouts/percolator.json',
  'herdr/mods/percolator/main.js',
  'herdr/mods/percolator-cup/main.js',
];

test('packProblems finds nothing wrong with a list holding every required entry and nothing forbidden', () => {
  assert.deepEqual(packProblems(GOOD), []);
});

for (const file of ['LICENSE', 'README.md', 'CHANGELOG.md', 'package.json', 'dist/cli.js']) {
  test(`packProblems reports a missing ${file}`, () => {
    assert.deepEqual(
      packProblems(GOOD.filter((f) => f !== file)),
      [`missing ${file}`],
    );
  });
}

for (const dir of ['schema/', 'skills/', 'templates/', 'herdr/layouts/', 'herdr/mods/percolator/', 'herdr/mods/percolator-cup/']) {
  test(`packProblems reports ${dir} when no file under it is packed`, () => {
    assert.deepEqual(
      packProblems(GOOD.filter((f) => !f.startsWith(dir))),
      [`missing ${dir}`],
    );
  });
}

test('packProblems reports dist/ as well as dist/cli.js when nothing under dist/ is packed', () => {
  assert.deepEqual(packProblems(GOOD.filter((f) => !f.startsWith('dist/'))), ['missing dist/cli.js', 'missing dist/']);
});

for (const file of [
  'src/cli.ts',
  'tests/cli.test.ts',
  'docs/pipelines.md',
  'herdr/fixtures/status.json',
  'herdr/mods/percolator/x.test.js',
  'scripts/pack-check.ts',
  'assets/diagram-flow-light.svg',
  '.github/workflows/ci.yml',
  'dist/x.test.js',
  'skills/x.test.ts',
]) {
  test(`packProblems reports ${file} as unexpected`, () => {
    assert.deepEqual(packProblems([...GOOD, file]), [`unexpected ${file}`]);
  });
}

test('pnpmCommand runs a native pnpm binary directly', () => {
  assert.deepEqual(pnpmCommand('C:\\x\\pnpm.exe'), { file: 'C:\\x\\pnpm.exe', args: [] });
});

test('pnpmCommand runs a JavaScript pnpm entry through node', () => {
  assert.deepEqual(pnpmCommand('/x/pnpm.cjs'), { file: process.execPath, args: ['/x/pnpm.cjs'] });
  assert.deepEqual(pnpmCommand('/x/pnpm.js'), { file: process.execPath, args: ['/x/pnpm.js'] });
  assert.deepEqual(pnpmCommand('/x/pnpm.mjs'), { file: process.execPath, args: ['/x/pnpm.mjs'] });
});

test('pnpmCommand without npm_execpath says to run it through pnpm', () => {
  assert.throws(() => pnpmCommand(undefined), { message: 'pack-check: run it with pnpm pack:check (npm_execpath is not set)' });
});

type Call = { file: string; args: string[]; cwd: string | undefined };

/** A fake pnpm: `pack` reports `files`, `add` lays out what pnpm would install, node runs `--help` with `help`. */
function fakeExec(
  opts: { files?: string[]; pack?: ExecResult; add?: ExecResult; help?: ExecResult; link?: boolean; installed?: string | null } = {},
) {
  const calls: Call[] = [];
  const exec: Exec = async (file, args, o) => {
    calls.push({ file, args, cwd: o?.cwd });
    const cwd = o?.cwd ?? '';
    if (args.includes('pack')) {
      if (opts.pack) return opts.pack;
      const dest = args[args.indexOf('--pack-destination') + 1]!;
      return {
        code: 0,
        stdout: JSON.stringify({ filename: path.join(dest, 'percolator-cli-0.1.0.tgz'), files: (opts.files ?? GOOD).map((p) => ({ path: p })) }),
        stderr: '',
      };
    }
    if (args.includes('add')) {
      if (opts.add) return opts.add;
      const pkg = path.join(cwd, 'node_modules', 'percolator-cli');
      fs.mkdirSync(pkg, { recursive: true });
      if (opts.installed !== null) {
        fs.writeFileSync(path.join(pkg, 'package.json'), opts.installed ?? JSON.stringify({ bin: { perc: 'dist/cli.js' } }));
      }
      if (opts.link !== false) {
        const bin = path.join(cwd, 'node_modules', '.bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'perc.cmd' : 'perc'), '');
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    return opts.help ?? { code: 0, stdout: 'Usage: perc <command>\n', stderr: '' };
  };
  return { exec, calls };
}

async function withExecpath<T>(fn: () => Promise<T>): Promise<T> {
  const before = process.env.npm_execpath;
  process.env.npm_execpath = '/x/pnpm.cjs';
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.npm_execpath;
    else process.env.npm_execpath = before;
  }
}

test('packCheck packs the root, installs the tarball into a temp app, runs its perc --help, and removes the temp dir', async () => {
  const { exec, calls } = fakeExec();
  const problems = await withExecpath(() => packCheck('/repo', exec));
  assert.deepEqual(problems, []);
  assert.equal(calls.length, 3);
  const [pack, add, help] = calls as [Call, Call, Call];
  assert.equal(pack.file, process.execPath);
  assert.deepEqual(pack.args.slice(0, 3), ['/x/pnpm.cjs', 'pack', '--pack-destination']);
  assert.deepEqual(pack.args.slice(4), ['--json']);
  assert.equal(pack.cwd, '/repo');
  const out = pack.args[3]!;
  const tmp = path.dirname(out);
  assert.equal(path.basename(out), 'out');
  assert.ok(path.basename(tmp).startsWith('perc-pack-'));
  assert.deepEqual(add.args, ['/x/pnpm.cjs', 'add', path.join(out, 'percolator-cli-0.1.0.tgz')]);
  assert.equal(add.cwd, path.join(tmp, 'app'));
  assert.equal(help.file, process.execPath);
  assert.deepEqual(help.args, [path.join(tmp, 'app', 'node_modules', 'percolator-cli', 'dist', 'cli.js'), '--help']);
  assert.equal(fs.existsSync(tmp), false);
});

test('packCheck reports the file list problems with the rest of the check', async () => {
  const { exec } = fakeExec({ files: [...GOOD, 'src/cli.ts'] });
  assert.deepEqual(await withExecpath(() => packCheck('/repo', exec)), ['unexpected src/cli.ts']);
});

test('packCheck reports a failed pnpm pack with its first stderr line, stops there and removes the temp dir', async () => {
  const { exec, calls } = fakeExec({ pack: { code: 1, stdout: '', stderr: 'ERR_PNPM_PREPACK build failed\nmore\n' } });
  assert.deepEqual(await withExecpath(() => packCheck('/repo', exec)), ['pnpm pack exited 1: ERR_PNPM_PREPACK build failed']);
  assert.equal(calls.length, 1);
  const out = calls[0]!.args[calls[0]!.args.indexOf('--pack-destination') + 1]!;
  assert.equal(fs.existsSync(path.dirname(out)), false);
});

test('packCheck reports a failed pnpm add with its first stderr line', async () => {
  const { exec, calls } = fakeExec({ add: { code: 1, stdout: '', stderr: 'ERR_PNPM_FETCH no network\nmore\n' } });
  assert.deepEqual(await withExecpath(() => packCheck('/repo', exec)), ['pnpm add exited 1: ERR_PNPM_FETCH no network']);
  assert.equal(calls.length, 2);
});

test('packCheck reports perc not linked in node_modules/.bin', async () => {
  const { exec } = fakeExec({ link: false });
  assert.deepEqual(await withExecpath(() => packCheck('/repo', exec)), ['perc is not linked in node_modules/.bin']);
});

test('packCheck reports a failing perc --help with its first stderr line', async () => {
  const { exec } = fakeExec({ help: { code: 1, stdout: '', stderr: 'Error: Cannot find module yaml\n  at x\n' } });
  assert.deepEqual(await withExecpath(() => packCheck('/repo', exec)), ['perc --help exited 1: Error: Cannot find module yaml']);
});

test('packCheck reports a perc --help that does not name perc', async () => {
  const { exec } = fakeExec({ help: { code: 0, stdout: 'something else\n', stderr: '' } });
  assert.deepEqual(await withExecpath(() => packCheck('/repo', exec)), ['perc --help exited 0: ']);
});

for (const [what, installed] of [
  ['no package.json', null],
  ['a package.json without bin.perc', JSON.stringify({ name: 'percolator-cli' })],
] as const) {
  test(`packCheck reports the package as not installed when node_modules has ${what}`, async () => {
    const { exec, calls } = fakeExec({ installed });
    assert.deepEqual(await withExecpath(() => packCheck('/repo', exec)), ['percolator-cli is not installed in node_modules']);
    assert.equal(calls.length, 2);
  });
}
