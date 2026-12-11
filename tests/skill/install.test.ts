import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import {
  SKILL_AGENTS,
  STUB_MARKER,
  installStub,
  sharedBy,
  skillDir,
  staleStubs,
  stubState,
  stubText,
} from '../../src/skill/install.ts';
import { readSkill, skillFrontmatter, skillPath, skillVersion } from '../../src/skill/skill.ts';
import { UsageError } from '../../src/util/errors.ts';

const roots: string[] = [];
async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-skill-'));
  roots.push(d);
  return d;
}
after(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

const realStub = async () => {
  const text = await readSkill();
  return stubText(skillFrontmatter(text, skillPath()), skillVersion(text, skillPath()));
};
/** A stub as 0.1.0-beta.3 wrote it: no version line. */
const legacy = (text: string) => text.replace(/^<!-- percolator:skill-version .* -->\n/m, '');
const fm = { name: 'percolator-config', description: 'd' };
const target = (home: string) => path.join(home, '.claude', 'skills', 'percolator-config', 'SKILL.md');
const foreignError = (file: string) => ({
  message: `${file} is a percolator-config skill perc did not write; remove it (or its folder) and rerun perc skill install, or keep it and skip the install`,
});

test("skillDir puts each agent's stub in its home skills folder", () => {
  const h = path.join(os.tmpdir(), 'h');
  const want = {
    claude: path.join(h, '.claude', 'skills'),
    codex: path.join(h, '.agents', 'skills'),
    copilot: path.join(h, '.agents', 'skills'),
    cursor: path.join(h, '.agents', 'skills'),
    gemini: path.join(h, '.gemini', 'skills'),
  };
  for (const a of SKILL_AGENTS) assert.equal(skillDir(a, h, {}), want[a]);
});

test('#88 install puts the claude stub under CLAUDE_CONFIG_DIR when it is set', async () => {
  const home = await tmp();
  const claudeHome = await tmp();
  const { file } = await installStub('claude', home, { CLAUDE_CONFIG_DIR: claudeHome });
  assert.equal(file, path.join(claudeHome, 'skills', 'percolator-config', 'SKILL.md'));
});

test('codex, copilot and cursor share one folder', async () => {
  const h = await tmp();
  assert.deepEqual(sharedBy('cursor', h, {}), ['codex', 'copilot', 'cursor']);
  assert.deepEqual(sharedBy('claude', h, {}), ['claude']);
});

test('#88 a relative CLAUDE_CONFIG_DIR names no fixed folder: claude refuses it, the other agents ignore it', async () => {
  const h = await tmp();
  for (const value of ['cfg', '~/cfg', '']) {
    const env = { CLAUDE_CONFIG_DIR: value };
    const refused = (e: unknown) => {
      assert.ok(e instanceof UsageError);
      assert.equal(e.message, relativeRefusal(value));
      return true;
    };
    assert.throws(() => skillDir('claude', h, env), refused);
    await assert.rejects(installStub('claude', h, env), refused);
    assert.deepEqual(sharedBy('codex', h, env), ['codex', 'copilot', 'cursor']);
  }
  assert.deepEqual(await fs.readdir(h), []);
});

const relativeRefusal = (value: string) =>
  `CLAUDE_CONFIG_DIR is "${value}", which Claude reads relative to the folder it runs in; set it to an absolute path to install Claude's skill`;

test('#88 on Windows a CLAUDE_CONFIG_DIR without a drive is refused: Claude reads it on the drive it runs from', () => {
  const h = path.join(os.tmpdir(), 'h');
  for (const value of ['\\cfg', '/cfg']) {
    assert.throws(
      () => skillDir('claude', h, { CLAUDE_CONFIG_DIR: value }, 'win32'),
      (e: unknown) => e instanceof UsageError && e.message === relativeRefusal(value),
    );
  }
  assert.equal(skillDir('claude', h, { CLAUDE_CONFIG_DIR: 'D:\\cfg' }, 'win32'), path.join('D:\\cfg', 'skills'));
  assert.equal(skillDir('claude', h, { CLAUDE_CONFIG_DIR: '\\\\srv\\share\\cfg' }, 'win32'), path.join('\\\\srv\\share\\cfg', 'skills'));
  // a lone slash is a whole path elsewhere
  assert.equal(skillDir('claude', h, { CLAUDE_CONFIG_DIR: '/cfg' }, 'linux'), path.join('/cfg', 'skills'));
});

test('#88 sharedBy ignores case on macOS, where Claude and the .agents agents then read one folder', () => {
  const h = path.join(os.tmpdir(), 'h');
  const env = { CLAUDE_CONFIG_DIR: path.join(h, '.Agents') };
  assert.deepEqual(sharedBy('claude', h, env, 'darwin'), ['claude', 'codex', 'copilot', 'cursor']);
  assert.deepEqual(sharedBy('claude', h, env, 'linux'), ['claude']);
});

test("#88 skillDir and sharedBy follow CLAUDE_CONFIG_DIR for claude only", () => {
  const h = path.join(os.tmpdir(), 'h');
  const env = { CLAUDE_CONFIG_DIR: path.join(h, '.agents') };
  assert.equal(skillDir('claude', h, env), path.join(h, '.agents', 'skills'));
  assert.equal(skillDir('gemini', h, env), path.join(h, '.gemini', 'skills'));
  assert.deepEqual(sharedBy('claude', h, env), ['claude', 'codex', 'copilot', 'cursor']);
  assert.deepEqual(sharedBy('claude', h, {}), ['claude']);
});

test("the stub's frontmatter is valid YAML with the real name and description", async () => {
  const fm = skillFrontmatter(await readSkill(), skillPath());
  const text = stubText(fm, '1.0.0');
  assert.ok(text.startsWith('---\nname: percolator-config\ndescription: "'));
  const body = text.slice('---\n'.length, text.indexOf('\n---\n'));
  assert.deepEqual(parse(body), { name: 'percolator-config', description: fm.description });
  const after = text.slice(text.indexOf('\n---\n') + '\n---\n'.length);
  assert.equal(after.split('\n')[0], STUB_MARKER);
  assert.ok(text.includes('Run `perc skill` and follow what it prints'));
  assert.ok(!text.includes('\r'));
});

test('the stub records the shipped skill version on the line after the marker', async () => {
  const lines = (await realStub()).split('\n');
  assert.equal(lines[lines.indexOf(STUB_MARKER) + 1], '<!-- percolator:skill-version 1.0.0 -->');
});

test('install writes the stub and reports a change', async () => {
  const home = await tmp();
  const r = await installStub('claude', home, {});
  assert.deepEqual(r, { file: target(home), changed: true });
  assert.equal(await fs.readFile(r.file, 'utf8'), await realStub());
});

test('install again changes nothing', async () => {
  const home = await tmp();
  const first = await installStub('claude', home, {});
  const before = await fs.stat(first.file);
  const r = await installStub('claude', home, {});
  assert.equal(r.changed, false);
  assert.equal(await fs.readFile(r.file, 'utf8'), await realStub());
  assert.equal((await fs.stat(r.file)).mtimeMs, before.mtimeMs);
});

test('install for a second agent of the shared folder finds its own stub', async () => {
  const home = await tmp();
  const a = await installStub('cursor', home, {});
  const b = await installStub('codex', home, {});
  assert.equal(b.changed, false);
  assert.equal(b.file, a.file);
});

test('install rewrites its own stub from an older perc', async () => {
  const home = await tmp();
  const file = target(home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, legacy(stubText({ name: 'percolator-config', description: 'old' }, '1.0.0')));
  const r = await installStub('claude', home, {});
  assert.equal(r.changed, true);
  assert.equal(await fs.readFile(file, 'utf8'), await realStub());
});

test('install refuses a skill perc did not write and writes nothing', async () => {
  const home = await tmp();
  const file = target(home);
  const mine = '---\nname: percolator-config\ndescription: mine\n---\nmine\n';
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, mine);
  await assert.rejects(installStub('claude', home, {}), foreignError(file));
  assert.equal(await fs.readFile(file, 'utf8'), mine);
  const left = (await fs.readdir(path.dirname(file))).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(left, []);
});

test('install refuses a symlinked percolator-config folder and leaves its SKILL.md untouched', async () => {
  const home = await tmp();
  const realDir = path.join(home, 'real', 'percolator-config');
  const mine = '---\nname: percolator-config\ndescription: mine\n---\nmine\n';
  await fs.mkdir(realDir, { recursive: true });
  await fs.writeFile(path.join(realDir, 'SKILL.md'), mine);
  const link = path.join(home, '.claude', 'skills', 'percolator-config');
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(realDir, link, 'junction');
  await assert.rejects(installStub('claude', home, {}), foreignError(target(home)));
  assert.equal(await fs.readFile(path.join(realDir, 'SKILL.md'), 'utf8'), mine);
});

test('install fills an existing folder that has no SKILL.md', async () => {
  const home = await tmp();
  await fs.mkdir(path.dirname(target(home)), { recursive: true });
  const r = await installStub('claude', home, {});
  assert.equal(r.changed, true);
});

test('install reads name, description and version from the skill file it is given', async () => {
  const home = await tmp();
  const skill = path.join(await tmp(), 'SKILL.md');
  await fs.writeFile(skill, '---\nname: percolator-config\ndescription: Use when testing\nversion: 2.3.4\n---\n');
  const r = await installStub('claude', home, {}, skill);
  const text = await fs.readFile(r.file, 'utf8');
  assert.ok(text.includes('description: "Use when testing"'));
  assert.ok(text.includes('<!-- percolator:skill-version 2.3.4 -->'));
});

test('install refuses a percolator-config link to a folder that no longer exists and writes nothing', async () => {
  const home = await tmp();
  const gone = path.join(home, 'gone', 'percolator-config');
  await fs.mkdir(gone, { recursive: true });
  const link = path.join(home, '.claude', 'skills', 'percolator-config');
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(gone, link, 'junction');
  await fs.rm(path.join(home, 'gone'), { recursive: true });
  await assert.rejects(installStub('claude', home, {}), {
    message: `${link} is a link to a folder that no longer exists; remove the link and rerun perc skill install`,
  });
  assert.deepEqual(await fs.readdir(path.dirname(link)), ['percolator-config']);
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
  await assert.rejects(fs.stat(link), { code: 'ENOENT' });
});

const stubAt = (home: string, folder: string) => path.join(home, folder, 'skills', 'percolator-config', 'SKILL.md');
async function put(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}
const old = stubText({ name: 'percolator-config', description: 'old' }, '1.0.0');
async function danglingLink(home: string): Promise<string> {
  const gone = path.join(home, 'gone', 'percolator-config');
  await fs.mkdir(gone, { recursive: true });
  const link = path.join(home, '.claude', 'skills', 'percolator-config');
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(gone, link, 'junction');
  await fs.rm(path.join(home, 'gone'), { recursive: true });
  return link;
}

test('stubState classifies missing, foreign, current and stale', async () => {
  const home = await tmp();
  const f = target(home);
  const stub = await realStub();
  assert.equal(await stubState(f, stub), 'missing');
  await put(f, 'mine\n');
  assert.equal(await stubState(f, stub), 'foreign');
  await fs.writeFile(f, stub);
  assert.equal(await stubState(f, stub), 'current');
  await fs.writeFile(f, old);
  assert.equal(await stubState(f, stub), 'stale');
});

test('stubState reads a higher recorded version as ahead', async () => {
  const home = await tmp();
  const f = target(home);
  const stub = await realStub();
  await put(f, stubText(skillFrontmatter(await readSkill(), skillPath()), '1.0.1'));
  assert.equal(await stubState(f, stub), 'ahead');
  await fs.writeFile(f, stubText({ name: 'percolator-config', description: 'old' }, '2.0.0'));
  assert.equal(await stubState(f, stub), 'ahead');
});

test('stubState compares versions numerically', async () => {
  const home = await tmp();
  const f = target(home);
  await put(f, stubText(fm, '10.0.0'));
  assert.equal(await stubState(f, stubText(fm, '9.0.0')), 'ahead');
});

test('stubState reads a lower version, no version and different text at the same version as stale', async () => {
  const home = await tmp();
  const f = target(home);
  const stub = await realStub();
  await put(f, stubText(skillFrontmatter(await readSkill(), skillPath()), '0.9.0'));
  assert.equal(await stubState(f, stub), 'stale');
  await fs.writeFile(f, legacy(stub));
  assert.equal(await stubState(f, stub), 'stale');
  await fs.writeFile(f, old);
  assert.equal(await stubState(f, stub), 'stale');
});

test('install rewrites an ahead stub as it does a stale one', async () => {
  const home = await tmp();
  await put(target(home), stubText({ name: 'percolator-config', description: 'old' }, '2.0.0'));
  assert.deepEqual(await installStub('claude', home, {}), { file: target(home), changed: true });
  assert.equal(await fs.readFile(target(home), 'utf8'), await realStub());
});

test('staleStubs reports an ahead stub with both versions', async () => {
  const home = await tmp();
  await put(stubAt(home, '.claude'), stubText({ name: 'percolator-config', description: 'old' }, '2.0.0'));
  assert.deepEqual(await staleStubs(home, {}), [
    { file: stubAt(home, '.claude'), agents: ['claude'], kind: 'ahead', installed: '2.0.0', shipped: '1.0.0' },
  ]);
});

test('staleStubs reports nothing when the shipped skill has no version', async () => {
  const home = await tmp();
  await put(stubAt(home, '.claude'), old);
  const skill = path.join(await tmp(), 'SKILL.md');
  await fs.writeFile(skill, '---\nname: percolator-config\ndescription: d\n---\nbody\n');
  assert.deepEqual(await staleStubs(home, {}, skill), []);
});

test('stubState reports a dangling percolator-config link', async () => {
  const home = await tmp();
  await danglingLink(home);
  assert.equal(await stubState(target(home), await realStub()), 'dangling');
});

test('staleStubs reports nothing in an empty home', async () => {
  const home = await tmp();
  assert.deepEqual(await staleStubs(home, {}), []);
  assert.deepEqual(await fs.readdir(home), []);
});

test('staleStubs reports a stale stub in one folder', async () => {
  const home = await tmp();
  await put(stubAt(home, '.claude'), old);
  assert.deepEqual(await staleStubs(home, {}), [{ file: stubAt(home, '.claude'), agents: ['claude'], kind: 'stale' }]);
});

test('staleStubs reports the shared folder once with every agent that reads it', async () => {
  const home = await tmp();
  await put(stubAt(home, '.agents'), old);
  assert.deepEqual(await staleStubs(home, {}), [{ file: stubAt(home, '.agents'), agents: ['codex', 'copilot', 'cursor'], kind: 'stale' }]);
});

test('staleStubs reports every stale folder once, in order', async () => {
  const home = await tmp();
  for (const f of ['.gemini', '.agents', '.claude']) await put(stubAt(home, f), old);
  assert.deepEqual(await staleStubs(home, {}), [
    { file: stubAt(home, '.claude'), agents: ['claude'], kind: 'stale' },
    { file: stubAt(home, '.agents'), agents: ['codex', 'copilot', 'cursor'], kind: 'stale' },
    { file: stubAt(home, '.gemini'), agents: ['gemini'], kind: 'stale' },
  ]);
});

test('staleStubs reports nothing when every stub is current', async () => {
  const home = await tmp();
  for (const a of ['claude', 'codex', 'gemini'] as const) await installStub(a, home, {});
  assert.deepEqual(await staleStubs(home, {}), []);
});

test('staleStubs skips a skill perc did not write', async () => {
  const home = await tmp();
  const mine = '---\nname: percolator-config\ndescription: mine\n---\nmine\n';
  await put(stubAt(home, '.claude'), mine);
  assert.deepEqual(await staleStubs(home, {}), []);
  assert.equal(await fs.readFile(stubAt(home, '.claude'), 'utf8'), mine);
});

test('staleStubs skips a dangling percolator-config link', async () => {
  const home = await tmp();
  const link = await danglingLink(home);
  assert.deepEqual(await staleStubs(home, {}), []);
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
  await assert.rejects(fs.stat(link), { code: 'ENOENT' });
});

test('staleStubs skips folders it cannot read and checks the rest', async () => {
  const home = await tmp();
  await fs.mkdir(stubAt(home, '.claude'), { recursive: true });
  await put(path.join(home, '.gemini', 'skills'), 'not a folder\n');
  await put(stubAt(home, '.agents'), old);
  assert.deepEqual(await staleStubs(home, {}), [{ file: stubAt(home, '.agents'), agents: ['codex', 'copilot', 'cursor'], kind: 'stale' }]);
});

test('staleStubs follows a linked folder to a current stub', async () => {
  const home = await tmp();
  const realDir = path.join(home, 'real', 'percolator-config');
  await put(path.join(realDir, 'SKILL.md'), await realStub());
  const link = path.join(home, '.claude', 'skills', 'percolator-config');
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(realDir, link, 'junction');
  assert.deepEqual(await staleStubs(home, {}), []);
});

test('staleStubs reports nothing when the shipped skill has no frontmatter', async () => {
  const home = await tmp();
  await put(stubAt(home, '.claude'), old);
  const skill = path.join(await tmp(), 'SKILL.md');
  await fs.writeFile(skill, 'no frontmatter\n');
  assert.deepEqual(await staleStubs(home, {}, skill), []);
});

test('staleStubs writes nothing', async () => {
  const home = await tmp();
  const files = ['.claude', '.agents', '.gemini'].map((f) => stubAt(home, f));
  for (const f of files) await put(f, old);
  const before = await Promise.all(files.map(async (f) => ({ text: await fs.readFile(f, 'utf8'), mtime: (await fs.stat(f)).mtimeMs })));
  assert.equal((await staleStubs(home, {})).length, 3);
  for (const [i, f] of files.entries()) {
    assert.deepEqual({ text: await fs.readFile(f, 'utf8'), mtime: (await fs.stat(f)).mtimeMs }, before[i]);
    assert.deepEqual(await fs.readdir(path.dirname(f)), ['SKILL.md']);
  }
});

test('#88 staleStubs looks for the claude stub under an absolute CLAUDE_CONFIG_DIR', async () => {
  const home = await tmp();
  const cfg = await tmp();
  const file = path.join(cfg, 'skills', 'percolator-config', 'SKILL.md');
  await put(file, old);
  await put(stubAt(home, '.claude'), old);
  assert.deepEqual(await staleStubs(home, { CLAUDE_CONFIG_DIR: cfg }), [{ file, agents: ['claude'], kind: 'stale' }]);
});

test('#88 staleStubs skips claude under a relative CLAUDE_CONFIG_DIR and checks the rest', async () => {
  const home = await tmp();
  await put(stubAt(home, '.claude'), old);
  await put(stubAt(home, '.gemini'), old);
  assert.deepEqual(await staleStubs(home, { CLAUDE_CONFIG_DIR: 'cfg' }), [{ file: stubAt(home, '.gemini'), agents: ['gemini'], kind: 'stale' }]);
});
