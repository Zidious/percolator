import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { withFileLock } from '../../src/util/lock-file.ts';

test('withFileLock held past waitMs throws an Error naming the lock and its user', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-lock-'));
  const file = path.join(d, 'board.json');
  const at = new Date().toISOString();
  await fs.writeFile(`${file}.lock`, JSON.stringify({ pid: 4242, at }));
  await assert.rejects(withFileLock(file, async () => 1, { user: 'run r1', waitMs: 100 }), {
    message: `${file}.lock is held by process 4242 since ${at}; if no perc process is using run r1, delete the file and try again`,
  });
});

test('withFileLock runs the function and removes its lock', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-lock-'));
  const file = path.join(d, 'board.json');
  assert.equal(await withFileLock(file, async () => (await fs.readFile(`${file}.lock`, 'utf8')).includes(String(process.pid)), { user: 'x' }), true);
  await assert.rejects(fs.stat(`${file}.lock`), { code: 'ENOENT' });
});
