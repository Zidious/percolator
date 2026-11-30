import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { SESSIONS_FILE, appendSession, readSessions } from '../../src/run/session.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
});

async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-session-'));
  dirs.push(d);
  return d;
}

test('readSessions of a missing dir is empty', async () => {
  const d = await tmp();
  assert.deepEqual(await readSessions(path.join(d, 'nope')), []);
});

test('readSessions of invalid JSON is empty', async () => {
  const d = await tmp();
  await fs.writeFile(path.join(d, SESSIONS_FILE), '{not json');
  assert.deepEqual(await readSessions(d), []);
});

test('readSessions drops entries without a string id', async () => {
  const d = await tmp();
  await fs.writeFile(path.join(d, SESSIONS_FILE), JSON.stringify([{ id: 'a', at: 't' }, { id: 3, at: 't' }, null, 'x', { at: 't' }]));
  assert.deepEqual(await readSessions(d), [{ id: 'a', at: 't' }]);
});

test('readSessions of a JSON value that is not a list is empty', async () => {
  const d = await tmp();
  await fs.writeFile(path.join(d, SESSIONS_FILE), JSON.stringify({ id: 'a' }));
  assert.deepEqual(await readSessions(d), []);
});

test('appendSession twice keeps both, in order', async () => {
  const d = await tmp();
  await appendSession(d, { id: 'u-1', at: '2026-11-30T00:00:00.000Z' });
  await appendSession(d, { id: 'u-2', at: '2026-11-30T00:01:00.000Z' });
  assert.deepEqual(await readSessions(d), [
    { id: 'u-1', at: '2026-11-30T00:00:00.000Z' },
    { id: 'u-2', at: '2026-11-30T00:01:00.000Z' },
  ]);
  assert.equal(SESSIONS_FILE, 'sessions.json');
});
