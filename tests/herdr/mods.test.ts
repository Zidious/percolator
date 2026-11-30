import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { replaceMod } from '../../src/herdr/mods.ts';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'perc-mods-'));
  dirs.push(d);
  return d;
};
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const tree = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
const leftovers = (dir: string) => fs.readdirSync(dir).filter((n) => /\.(tmp|old)-[0-9a-f]{8}$/.test(n));

function setup() {
  const from = path.join(tmp(), 'percolator');
  const appHome = tmp();
  put(path.join(from, 'main.js'), 'new main');
  put(path.join(from, 'art', 'glyph.svg'), 'glyph');
  return { from, appHome, mod: path.join(appHome, 'mods', 'percolator') };
}

test('replaceMod mirrors the source: copies every file and removes what the source no longer has', async () => {
  const { from, appHome, mod } = setup();
  put(path.join(mod, 'main.js'), 'old main');
  put(path.join(mod, 'train.js'), 'stale');
  put(path.join(mod, 'old', 'train.svg'), 'stale');
  put(path.join(mod, 'art', 'gone.svg'), 'stale');
  const r = await replaceMod({ from, appHome, name: 'percolator' });
  assert.equal(r.dir, mod);
  assert.deepEqual(tree(mod), ['art/glyph.svg', 'main.js']);
  assert.equal(fs.readFileSync(path.join(mod, 'main.js'), 'utf8'), 'new main');
  assert.deepEqual(r.removed, ['art/gone.svg', 'old', 'train.js']);
});

test('replaceMod keeps an old perc.json unless files gives one', async () => {
  const { from, appHome, mod } = setup();
  put(path.join(mod, 'perc.json'), '{"fixtures": "x"}');
  const kept = await replaceMod({ from, appHome, name: 'percolator' });
  assert.equal(fs.readFileSync(path.join(mod, 'perc.json'), 'utf8'), '{"fixtures": "x"}');
  assert.deepEqual(kept.removed, []);
  const given = await replaceMod({ from, appHome, name: 'percolator', files: { 'perc.json': '{"node":"n"}\n' } });
  assert.equal(fs.readFileSync(path.join(mod, 'perc.json'), 'utf8'), '{"node":"n"}\n');
  assert.deepEqual(given.removed, []);
});

test('replaceMod leaves other mods and the app home alone and no tmp or old folder behind', async () => {
  const { from, appHome, mod } = setup();
  put(path.join(mod, 'main.js'), 'old main');
  put(path.join(appHome, 'mods', 'other', 'main.js'), 'theirs');
  put(path.join(appHome, 'config.toml'), 'cfg');
  await replaceMod({ from, appHome, name: 'percolator' });
  assert.equal(fs.readFileSync(path.join(appHome, 'mods', 'other', 'main.js'), 'utf8'), 'theirs');
  assert.equal(fs.readFileSync(path.join(appHome, 'config.toml'), 'utf8'), 'cfg');
  assert.deepEqual(leftovers(appHome), []);
  assert.deepEqual(fs.readdirSync(path.join(appHome, 'mods')).sort(), ['other', 'percolator']);
});

test('replaceMod into an app home without mods/ creates it', async () => {
  const { from, appHome, mod } = setup();
  const r = await replaceMod({ from, appHome, name: 'percolator' });
  assert.deepEqual(tree(mod), ['art/glyph.svg', 'main.js']);
  assert.deepEqual(r.removed, []);
});

test('replaceMod that fails to copy leaves the installed folder as it was and no tmp folder', async () => {
  const { appHome, mod } = setup();
  put(path.join(mod, 'main.js'), 'old main');
  put(path.join(mod, 'perc.json'), '{}');
  await assert.rejects(replaceMod({ from: path.join(appHome, 'missing'), appHome, name: 'percolator' }));
  assert.deepEqual(tree(mod), ['main.js', 'perc.json']);
  assert.equal(fs.readFileSync(path.join(mod, 'main.js'), 'utf8'), 'old main');
  assert.deepEqual(leftovers(appHome), []);
});
