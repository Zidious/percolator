import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { SESSIONS_FILE, appendSession, findSessionLog, readSessions, sessionLogFinder } from '../../src/run/session.ts';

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

const SID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';

test('findSessionLog finds the log in any project dir', async () => {
  const home = await tmp();
  await fs.mkdir(path.join(home, 'projects', 'C--x-y'), { recursive: true });
  await fs.mkdir(path.join(home, 'projects', 'other'), { recursive: true });
  const file = path.join(home, 'projects', 'C--x-y', `${SID}.jsonl`);
  await fs.writeFile(file, '{}\n');
  assert.equal(await findSessionLog(home, SID), file);
});

test('findSessionLog finds it in a dir name with spaces', async () => {
  const home = await tmp();
  await fs.mkdir(path.join(home, 'projects', 'C--my project'), { recursive: true });
  const file = path.join(home, 'projects', 'C--my project', `${SID}.jsonl`);
  await fs.writeFile(file, '{}\n');
  assert.equal(await findSessionLog(home, SID), file);
});

test('findSessionLog is null for a missing home, a missing projects dir or no match', async () => {
  const home = await tmp();
  assert.equal(await findSessionLog(path.join(home, 'nope'), SID), null);
  assert.equal(await findSessionLog(home, SID), null);
  await fs.mkdir(path.join(home, 'projects', 'a'), { recursive: true });
  assert.equal(await findSessionLog(home, SID), null);
});

test('findSessionLog refuses an id that is not uuid-shaped', async () => {
  const home = await tmp();
  await fs.mkdir(path.join(home, 'projects', 'a'), { recursive: true });
  await fs.writeFile(path.join(home, 'x.jsonl'), '{}\n');
  assert.equal(await findSessionLog(home, '../x'), null);
  assert.equal(await findSessionLog(home, ['..', '..', 'x'].join(path.sep)), null);
  assert.equal(await findSessionLog(home, ''), null);
});

test('sessionLogFinder lists the projects dir once for every lookup', async () => {
  const home = await tmp();
  const file = path.join(home, 'projects', 'p', `${SID}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{}\n');
  const listed: string[] = [];
  const find = sessionLogFinder(home, async (dir) => {
    listed.push(dir);
    return fs.readdir(dir);
  });
  assert.equal(await find(SID), file);
  assert.equal(await find('00000000-0000-4000-8000-00000000000f'), null);
  assert.equal(await find(SID), file);
  assert.deepEqual(listed, [path.join(home, 'projects')]);
});

test('sessionLogFinder reads a missing projects dir once', async () => {
  const home = await tmp();
  let calls = 0;
  const find = sessionLogFinder(home, async (dir) => {
    calls++;
    return fs.readdir(dir);
  });
  assert.equal(await find(SID), null);
  assert.equal(await find(SID), null);
  assert.equal(calls, 1);
});
