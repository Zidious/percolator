import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { readSkill, skillFrontmatter, skillPath, skillVersion } from '../../src/skill/skill.ts';

test('skillPath is the shipped SKILL.md beside src/ and dist/', () => {
  assert.equal(skillPath(), path.resolve(import.meta.dirname, '..', '..', 'skills', 'percolator-config', 'SKILL.md'));
});

test('readSkill returns the shipped file byte for byte', async () => {
  assert.equal(await readSkill(), await fs.readFile(skillPath(), 'utf8'));
});

test('skillFrontmatter reads name and description of the shipped skill', async () => {
  const { name, description } = skillFrontmatter(await readSkill(), skillPath());
  assert.equal(name, 'percolator-config');
  assert.ok(description.startsWith('Use when the user wants to create or modify a Percolator config (perc):'));
  assert.ok(!description.includes('\n'));
});

test('skillFrontmatter tolerates CRLF', async () => {
  const text = await readSkill();
  const lf = skillFrontmatter(text, 'F');
  const crlf = skillFrontmatter(text.replaceAll('\n', '\r\n'), 'F');
  assert.deepEqual(crlf, lf);
  assert.ok(!crlf.description.includes('\r'));
  assert.ok(!crlf.name.includes('\r'));
});

test('skillFrontmatter names the file when a line is missing', () => {
  const expected = { message: 'F: its frontmatter has no name or description line; restore it from the Percolator package' };
  assert.throws(() => skillFrontmatter('---\nname: x\n---\nbody', 'F'), expected);
  assert.throws(() => skillFrontmatter('just a body', 'F'), expected);
});

const PLAIN = '---\nname: x\ndescription: Use when a, b; or c.\n---\nbody';

test('skillFrontmatter reads a quoted description as its value', () => {
  const quoted = '---\nname: x\ndescription: "Use when a, b; or c."\n---\nbody';
  assert.deepEqual(skillFrontmatter(quoted, 'F'), skillFrontmatter(PLAIN, 'F'));
  assert.deepEqual(skillFrontmatter(quoted, 'F'), { name: 'x', description: 'Use when a, b; or c.' });
});

test('skillFrontmatter reads a folded description as its value', () => {
  const folded = '---\nname: x\ndescription: >\n  Use when a,\n  b; or c.\n---\nbody';
  assert.deepEqual(skillFrontmatter(folded, 'F'), { name: 'x', description: 'Use when a, b; or c.' });
});

test('skillFrontmatter names the file when the frontmatter is not YAML', () => {
  assert.throws(() => skillFrontmatter('---\nname: x\ndescription: a: b\n---\nbody', 'F'), {
    message: 'F: its frontmatter has no name or description line; restore it from the Percolator package',
  });
});

test("skillVersion reads the shipped skill's version", async () => {
  assert.equal(skillVersion(await readSkill(), skillPath()), '1.0.0');
});

test('skillVersion names the file when the version is missing or not major.minor.patch', () => {
  const expected = { message: 'F: its frontmatter has no version line (major.minor.patch); restore it from the Percolator package' };
  assert.throws(() => skillVersion('---\nname: x\ndescription: d\nversion: 1.0\n---\nbody', 'F'), expected);
  assert.throws(() => skillVersion('---\nname: x\ndescription: d\n---\nbody', 'F'), expected);
});
