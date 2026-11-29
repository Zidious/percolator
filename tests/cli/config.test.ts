import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { main, USAGE } from '../../src/cli.ts';
import { makeRepo } from '../helpers/git-repo.ts';

let tmp: string;
let repoDir: string;
before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-config-cli-'));
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-config-repo-'));
});
after(async () => {
  for (const d of [tmp, repoDir]) await fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
});

async function run(argv: string[]) {
  let out = '';
  let err = '';
  const code = await main(argv, { stdout: (s) => (out += s), stderr: (s) => (err += s) }, { home: tmp });
  return { code, out, err };
}

const BINDINGS = [
  '    bindings:',
  '      intake: { builtin: github.intake }',
  '      groom: { agent: claude }',
  '      plan: { agent: claude }',
  '      implement: { agent: claude }',
  '      review: { agent: claude, max_rounds: 2 }',
  '      deliver: { builtin: github.open_pr }',
];

async function config(name: string, lines = BINDINGS): Promise<string> {
  const cfg = path.join(tmp, `${name}.yaml`);
  await fs.writeFile(cfg, ['version: 1', 'profiles:', '  work:', ...lines, ''].join('\n'));
  return cfg;
}

const show = (cfg: string, ...more: string[]) => run(['config', 'show', ...more, '--repo', repoDir, '--config', cfg, '--profile', 'work']);

test("config show --json prints configShow's JSON", async () => {
  const r = await show(await config('json'), '--json');
  assert.equal(r.err, '');
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out);
  assert.equal(j.schema, 1);
  assert.equal(j.profile, 'work');
  assert.equal(j.repo, repoDir);
  assert.deepEqual(j.pipelines, ['feature']);
});

test('config show prints the text', async () => {
  const cfg = await config('text');
  const r = await show(cfg);
  assert.equal(r.code, 0);
  assert.ok(r.out.startsWith(`profile work  ${cfg}\nlayers: core, profile:work\n\npipeline feature (default)\n`), r.out);
});

test('config show <key> narrows to that key', async () => {
  const cfg = await config('key');
  const r = await show(cfg, 'bindings.review.max_rounds');
  assert.equal(r.code, 0);
  assert.ok(r.out.includes(`\n    bindings.review.max_rounds = 2\n      profile:work  ${cfg}:9\n`), r.out);
  const unset = await show(cfg, 'runtime.base');
  assert.equal(unset.out, 'runtime.base: not set\n');
  assert.equal(unset.code, 0);
});

test('config show bogus exits 2 naming the key', async () => {
  const r = await show(await config('bogus'), 'bogus');
  assert.equal(r.code, 2);
  assert.equal(
    r.err,
    `unknown config key "bogus"; keys are paths in a profile, such as bindings.review.max_rounds, pipelines.<name>.stages or tracker.approvers\n\n${USAGE}`,
  );
});

test('config show -- -x exits 2', async () => {
  const r = await run(['config', 'show', '--config', await config('dash'), '--', '-x']);
  assert.equal(r.code, 2);
  assert.ok(r.err.startsWith('config key "-x" must not start with "-"\n'), r.err);
});

test('config show a b exits 2', async () => {
  const r = await show(await config('two'), 'a', 'b');
  assert.equal(r.code, 2);
  assert.ok(r.err.startsWith('config show takes at most one <key>\n'), r.err);
});

test('config with no subcommand exits 2', async () => {
  const r = await run(['config']);
  assert.equal(r.code, 2);
  assert.ok(r.err.startsWith('config needs a subcommand: show or path\n'), r.err);
});

test('config frob exits 2', async () => {
  const r = await run(['config', 'frob']);
  assert.equal(r.code, 2);
  assert.ok(r.err.startsWith('unknown config subcommand "frob"; use show or path\n'), r.err);
});

test("config show on a broken config exits 1 with validate's message", async () => {
  const cfg = await config('broken', BINDINGS.filter((l) => !l.includes('plan:')));
  const v = await run(['validate', '--config', cfg, '--profile', 'work']);
  assert.equal(v.code, 1);
  const r = await show(cfg);
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.equal(r.err, v.err);
  assert.match(r.err, /leaves stages unbound: plan/);
});

test('config path prints the absolute config file', async () => {
  const cfg = await config('path');
  const r = await run(['config', 'path', '--config', path.relative(process.cwd(), cfg)]);
  assert.equal(r.code, 0);
  assert.equal(r.out, `${cfg}\n`);
});

test('config path --layer repo prints the repo file at the git toplevel', async () => {
  const repo = await makeRepo();
  try {
    const sub = path.join(repo.root, 'src');
    await fs.mkdir(sub);
    const r = await run(['config', 'path', '--layer', 'repo', '--repo', sub]);
    assert.equal(r.err, '');
    assert.equal(r.code, 0);
    assert.equal(r.out, `${path.join(repo.root, '.percolator', 'percolator.yaml')}\n`);
  } finally {
    await repo.cleanup();
  }
});

test('config path --layer x exits 2', async () => {
  const r = await run(['config', 'path', '--layer', 'x']);
  assert.equal(r.code, 2);
  assert.ok(r.err.startsWith('--layer must be user or repo, got "x"\n'), r.err);
});
