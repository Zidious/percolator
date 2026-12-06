import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { main, USAGE } from '../../src/cli.ts';
import { STUB_MARKER } from '../../src/skill/install.ts';
import { skillPath } from '../../src/skill/skill.ts';

const ALL = 'claude, codex, copilot, cursor or gemini';
let homes: string[] = [];
before(() => {
  homes = [];
});
after(async () => {
  for (const d of homes) await fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
});

async function tmpHome(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-skill-cli-'));
  homes.push(d);
  return d;
}

async function run(argv: string[], home: string, env: NodeJS.ProcessEnv = {}) {
  let out = '';
  let err = '';
  const code = await main(argv, { stdout: (s) => (out += s), stderr: (s) => (err += s) }, { home, env });
  return { code, out, err };
}

const stubFile = (home: string, folder: string) => path.join(home, folder, 'skills', 'percolator-config', 'SKILL.md');

test('perc skill prints the shipped skill, then where the config schema is', async () => {
  const { code, out, err } = await run(['skill'], await tmpHome());
  assert.equal(code, 0);
  const schema = path.resolve(import.meta.dirname, '..', '..', 'schema', 'percolator.schema.json');
  assert.equal(
    out,
    `${await fs.readFile(skillPath(), 'utf8')}\nThe config schema, with a description of every key: ${schema}\n`,
  );
  assert.equal(err, '');
});

test('perc skill install --agent claude writes the stub and prints its path', async () => {
  const home = await tmpHome();
  const file = stubFile(home, '.claude');
  const { code, out, err } = await run(['skill', 'install', '--agent', 'claude'], home);
  assert.equal(code, 0);
  assert.equal(out, `wrote ${file}\n`);
  assert.equal(err, '');
  assert.ok((await fs.readFile(file, 'utf8')).includes(STUB_MARKER));
});

test('perc skill install again says it is up to date', async () => {
  const home = await tmpHome();
  const file = stubFile(home, '.claude');
  await run(['skill', 'install', '--agent', 'claude'], home);
  const { code, out } = await run(['skill', 'install', '--agent', 'claude'], home);
  assert.equal(code, 0);
  assert.equal(out, `${file} is up to date\n`);
});

test('perc skill install for a shared folder names who reads it', async () => {
  const home = await tmpHome();
  const file = stubFile(home, '.agents');
  const first = await run(['skill', 'install', '--agent', 'copilot'], home);
  assert.equal(first.code, 0);
  assert.equal(first.out, `wrote ${file}\ncodex, copilot and cursor read it\n`);
  const second = await run(['skill', 'install', '--agent', 'codex'], home);
  assert.equal(second.code, 0);
  assert.equal(second.out, `${file} is up to date\ncodex, copilot and cursor read it\n`);
});

test('perc skill install --agent gemini writes under .gemini/skills', async () => {
  const home = await tmpHome();
  const file = stubFile(home, '.gemini');
  const { code, out } = await run(['skill', 'install', '--agent', 'gemini'], home);
  assert.equal(code, 0);
  assert.equal(out, `wrote ${file}\n`);
  assert.ok((await fs.readFile(file, 'utf8')).includes(STUB_MARKER));
});

test('perc skill install refuses a foreign skill with exit 1', async () => {
  const home = await tmpHome();
  const file = stubFile(home, '.claude');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '---\nname: percolator-config\ndescription: mine\n---\n');
  const { code, out, err } = await run(['skill', 'install', '--agent', 'claude'], home);
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.equal(
    err,
    `${file} is a percolator-config skill perc did not write; remove it (or its folder) and rerun perc skill install, or keep it and skip the install\n`,
  );
});

const usageErrors: [string, string[], string][] = [
  ['install without --agent', ['skill', 'install'], `skill install needs --agent <agent>: ${ALL}`],
  ['an unknown agent', ['skill', 'install', '--agent', 'vim'], `unknown agent "vim"; use ${ALL}`],
  ['an unknown subcommand', ['skill', 'uninstall'], 'unknown skill subcommand "uninstall"; use install, or no subcommand to print the skill'],
  ['a flag before install', ['skill', '--agent', 'claude'], 'unknown skill subcommand "--agent"; use install, or no subcommand to print the skill'],
  ['a stray argument', ['skill', 'install', 'extra', '--agent', 'claude'], 'skill install takes no arguments; use --agent <agent>'],
];
for (const [name, argv, text] of usageErrors) {
  test(`perc skill: ${name} is a usage error`, async () => {
    const home = await tmpHome();
    const { code, err } = await run(argv, home);
    assert.equal(code, 2);
    assert.ok(err.startsWith(`${text}\n\nusage: perc`), err);
    assert.deepEqual(await fs.readdir(home), []);
  });
}

test('#88 perc skill install --agent claude writes under an absolute CLAUDE_CONFIG_DIR', async () => {
  const home = await tmpHome();
  const cfg = await tmpHome();
  const file = path.join(cfg, 'skills', 'percolator-config', 'SKILL.md');
  const { code, out, err } = await run(['skill', 'install', '--agent', 'claude'], home, { CLAUDE_CONFIG_DIR: cfg });
  assert.deepEqual({ code, out, err }, { code: 0, out: `wrote ${file}\n`, err: '' });
});

test('#88 perc skill install --agent claude refuses a relative CLAUDE_CONFIG_DIR, exit 2, writing nothing', async () => {
  const home = await tmpHome();
  const { code, out, err } = await run(['skill', 'install', '--agent', 'claude'], home, { CLAUDE_CONFIG_DIR: 'cfg' });
  assert.equal(code, 2);
  assert.equal(out, '');
  assert.ok(
    err.startsWith(
      `CLAUDE_CONFIG_DIR is "cfg", which Claude reads relative to the folder it runs in; set it to an absolute path to install Claude's skill\n\nusage: perc`,
    ),
    err,
  );
  assert.deepEqual(await fs.readdir(home), []);
});

test('the help lists skill and skill install', () => {
  assert.ok(USAGE.includes('  skill | skill install --agent <claude|codex|copilot|cursor|gemini>\n'));
});

test("#88 the help of skill install names the agent's personal skills folder, which CLAUDE_CONFIG_DIR can put anywhere", () => {
  assert.ok(USAGE.includes("install: write a stub skill into the agent's personal skills folder that tells it to run perc skill"), USAGE);
  assert.ok(!USAGE.includes('skills folder in your home'), USAGE);
});
