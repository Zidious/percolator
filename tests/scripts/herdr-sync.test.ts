import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { syncMods } from '../../scripts/herdr-sync.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'perc-herdr-sync-'));
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

test('syncMods replaces every mod folder and says what it removed', async () => {
  const src = tmp();
  const home = tmp();
  try {
    put(path.join(src, 'percolator', 'main.js'), 'new main');
    put(path.join(src, 'percolator-cup', 'main.js'), 'cup main');
    put(path.join(home, 'mods', 'percolator', 'train.js'), 'stale');
    const said = await syncMods(src, home);
    assert.deepEqual(said, [
      `synced percolator -> ${path.join(home, 'mods', 'percolator')} (removed train.js)`,
      `synced percolator-cup -> ${path.join(home, 'mods', 'percolator-cup')}`,
    ]);
  } finally {
    fs.rmSync(src, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
