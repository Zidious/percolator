import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..', '..');
const fx = (p: string) => path.join(root, 'tests', 'fixtures', p);

test('perc validate exits 1 and prints unbound stages on stderr', async () => {
  await assert.rejects(
    execFileP(process.execPath, ['src/cli.ts', 'validate', '--config', fx('e2e/unbound.yaml'), '--profile', 'work'], { cwd: root }),
    (err: { code?: number; stderr?: string }) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr ?? '', /unbound/i);
      return true;
    },
  );
});

test('perc validate succeeds on the e2e fixture', async () => {
  const { stdout } = await execFileP(
    process.execPath,
    ['src/cli.ts', 'validate', '--config', fx('e2e/config.yaml'), '--profile', 'work'],
    { cwd: root },
  );
  assert.match(stdout, /^profile: work$/m);
});

function runClosedStdout(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/cli.ts', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.destroy();
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

test('perc --help exits 0 quietly when stdout is closed', async () => {
  const { code, stderr } = await runClosedStdout(['--help']);
  assert.equal(stderr, '');
  assert.equal(code, 0);
});

test('perc validate keeps its exit code when stdout is closed', async () => {
  const { code, stderr } = await runClosedStdout(['validate', '--config', fx('e2e/unbound.yaml'), '--profile', 'work']);
  assert.equal(code, 1);
  assert.match(stderr, /unbound/i);
  assert.doesNotMatch(stderr, /EPIPE/);
});

test('perc skill prints the skill and the schema path from a checkout', async () => {
  // an empty home, so stubs installed in the real one are not reported
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-skill-home-'));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env['CLAUDE_CONFIG_DIR'];
  const { stdout } = await execFileP(process.execPath, ['src/cli.ts', 'skill'], { cwd: root, env }).finally(() =>
    fs.rm(home, { recursive: true, force: true }),
  );
  const skill = await fs.readFile(path.join(root, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  const schema = path.join(root, 'schema', 'percolator.schema.json');
  assert.equal(stdout, `${skill}\nThe config schema, with a description of every key: ${schema}\n`);
});

test('perc --version prints the version and exits 0', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { version: string };
  const { stdout } = await execFileP(process.execPath, ['src/cli.ts', '--version'], { cwd: root });
  assert.equal(stdout, `${pkg.version}\n`);
});
