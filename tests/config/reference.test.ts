import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configReference, writeConfigReference } from '../../src/config/reference.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/** The table rows (`| key | type | description |`) of one `## ` section, keyed by their first cell without backticks. */
function rows(md: string, section: string): Map<string, string[]> {
  const body = md.split(`\n## ${section}\n`)[1]?.split('\n## ')[0];
  assert.ok(body !== undefined, `no "## ${section}" section`);
  const out = new Map<string, string[]>();
  for (const line of body.split('\n').filter((l) => l.startsWith('| `'))) {
    const cells = line.slice(1, -1).split(' | ').map((c) => c.trim());
    out.set(cells[0]!.replace(/`/g, ''), cells.slice(1));
  }
  return out;
}

test('the reference opens by saying it is generated and from what', () => {
  const md = configReference();
  assert.match(md, /^# Config reference\n/);
  assert.match(md, /Generated from `src\/config\/schema\.ts` by `pnpm schema`; do not edit\./);
});

test('one section per config object, in reading order', () => {
  const h2 = [...configReference().matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(h2, ['Config file', 'Profile', 'Pipeline', 'Node', 'Guard', 'Trigger', 'Stack', 'Input', 'Rules', 'Mapping', 'Ground']);
});

test('a row gives the key, its type and its description', () => {
  const node = rows(configReference(), 'Node');
  assert.deepEqual(node.get('agent'), ['string', 'Which agent runs the step (agent nodes only).']);
  assert.equal(node.get('effort')?.[0], '`low` \\| `medium` \\| `high` \\| `xhigh` \\| `max`');
  assert.equal(node.get('skills')?.[0], 'list of string');
});

test('a key that holds another config object links to its section', () => {
  const profile = rows(configReference(), 'Profile');
  assert.equal(profile.get('pipelines')?.[0], 'map of name → [Pipeline](#pipeline)');
  assert.equal(profile.get('bindings')?.[0], 'map of name → [Node](#node) or list of [Node](#node)');
  assert.equal(rows(configReference(), 'Node').get('when')?.[0], '[Guard](#guard)');
});

test('keys of an object written inline are listed under their parent with a dotted name', () => {
  const node = rows(configReference(), 'Node');
  assert.equal(node.get('on_fail')?.[0], 'object');
  assert.match(node.get('on_fail.back_to')?.[1] ?? '', /Earlier stage the run loops back to/);
  assert.equal(rows(configReference(), 'Profile').get('runtime.space')?.[0], 'boolean');
});

test('keys of the objects in a list are listed under the list with []', () => {
  const rules = rows(configReference(), 'Rules');
  assert.equal(rules.get('require_skills')?.[0], 'list of object');
  assert.match(rules.get('require_skills[].stage')?.[1] ?? '', /a named stage must be bound to an agent node/);
});

test('angle brackets in a description are escaped so GitHub shows them', () => {
  const profile = rows(configReference(), 'Profile');
  assert.match(profile.get('runtime.worktree_root')?.[1] ?? '', /under &lt;root&gt;\/&lt;repo&gt;\//);
  assert.doesNotMatch(configReference().split('\n').filter((l) => l.startsWith('| `')).join('\n'), /[<>]/);
});

test('every trigger key says what it starts', () => {
  for (const [key, [, description]] of rows(configReference(), 'Trigger'))
    assert.ok(description !== undefined && description.split(' ').length > 2, `trigger key ${key}: "${description}"`);
});

test('a config object with several forms lists the keys of every form once', () => {
  const ground = rows(configReference(), 'Ground');
  assert.deepEqual([...ground.keys()], ['git', 'ref', 'path']);
});

test('a pipe in a description does not break its table row', () => {
  for (const line of configReference().split('\n').filter((l) => l.startsWith('| `')))
    assert.equal(line.replace(/\\\|/g, '').split('|').length, 5, line);
});

test('writeConfigReference writes the reference, creating its folder', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-reference-'));
  try {
    const file = path.join(dir, 'reference', 'config.md');
    await writeConfigReference(file);
    assert.equal(await fs.readFile(file, 'utf8'), configReference());
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('docs/reference/config.md is the generated reference', async () => {
  const committed = await fs.readFile(path.join(ROOT, 'docs', 'reference', 'config.md'), 'utf8').catch(() => '');
  assert.ok(committed === configReference(), 'docs/reference/config.md is out of date; run pnpm schema');
});
