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

test("#88 readSessions keeps a session's Claude home when it is a string, and drops it otherwise", async () => {
  const d = await tmp();
  await fs.writeFile(path.join(d, SESSIONS_FILE), JSON.stringify([{ id: 'a', at: 't', claudeHome: '/c' }, { id: 'b', at: 't', claudeHome: 3 }]));
  assert.deepEqual(await readSessions(d), [{ id: 'a', at: 't', claudeHome: '/c' }, { id: 'b', at: 't' }]);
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

/** A directory entry as `readdir(dir, { withFileTypes: true })` gives it. */
const entry = (name: string, kind: 'file' | 'dir') => ({ name, isFile: () => kind === 'file', isDirectory: () => kind === 'dir' });

const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('sessionLogFinder indexes every project dir once: 1 + N readdirs for any number of lookups, no stat', async () => {
  // nothing of this exists on disk: a lookup that stat'ed a file could not find it
  const home = path.join(os.tmpdir(), 'perc-session-never-created');
  const projects = path.join(home, 'projects');
  const tree: Record<string, ReturnType<typeof entry>[]> = {
    [projects]: [entry('a', 'dir'), entry('b', 'dir'), entry('c', 'dir'), entry('stray.jsonl', 'file')],
    [path.join(projects, 'a')]: [entry(`${sid(1)}.jsonl`, 'file'), entry('notes.txt', 'file')],
    [path.join(projects, 'b')]: [entry(`${sid(2)}.jsonl`, 'file'), entry(`${sid(3)}.jsonl`, 'dir')],
    [path.join(projects, 'c')]: [],
  };
  const listed: string[] = [];
  const find = sessionLogFinder(home, async (dir) => {
    listed.push(dir);
    return tree[dir] ?? [];
  });
  assert.equal(await find(sid(1)), path.join(projects, 'a', `${sid(1)}.jsonl`));
  assert.equal(await find(sid(2)), path.join(projects, 'b', `${sid(2)}.jsonl`));
  // a dir named <id>.jsonl is not a log
  assert.equal(await find(sid(3)), null);
  assert.equal(await find(sid(4)), null);
  assert.equal(await find(sid(1)), path.join(projects, 'a', `${sid(1)}.jsonl`));
  assert.deepEqual(listed, [projects, path.join(projects, 'a'), path.join(projects, 'b'), path.join(projects, 'c')]);
});

test('sessionLogFinder does no filesystem work until a lookup, nor for an id that is not uuid-shaped', async () => {
  let calls = 0;
  const find = sessionLogFinder('/nowhere', async () => {
    calls++;
    return [];
  });
  assert.equal(await find('../x'), null);
  assert.equal(calls, 0);
});

test('sessionLogFinder reads a missing projects dir once', async () => {
  const home = await tmp();
  let calls = 0;
  const find = sessionLogFinder(home, async (dir) => {
    calls++;
    return fs.readdir(dir, { withFileTypes: true });
  });
  assert.equal(await find(SID), null);
  assert.equal(await find(SID), null);
  assert.equal(calls, 1);
});

test('sessionLogFinder never throws: a failing project dir contributes nothing, a lister that throws at once finds nothing', async () => {
  const projects = path.join('/h', 'projects');
  const find = sessionLogFinder('/h', async (dir) => {
    if (dir === projects) return [entry('bad', 'dir'), entry('good', 'dir')];
    if (dir === path.join(projects, 'bad')) throw new Error('EACCES');
    return [entry(`${SID}.jsonl`, 'file')];
  });
  assert.equal(await find(SID), path.join(projects, 'good', `${SID}.jsonl`));
  const sync = sessionLogFinder('/h', (() => {
    throw new Error('boom');
  }) as unknown as Parameters<typeof sessionLogFinder>[1]);
  assert.equal(await sync(SID), null);
});
