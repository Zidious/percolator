import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { saveState, newState } from '../../src/engine/state.ts';
import { writeRunMeta } from '../../src/run/meta.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import {
  findStackByPr, followedStacks, readPrDescription, readStack, StackFileError, stackFailure, updateStack, updateStackPr, withStackLock, writePrDescription,
  writeStack,
} from '../../src/stack/file.ts';
import type { StackFile } from '../../src/stack/file.ts';

const made: string[] = [];
const tmp = async (): Promise<string> => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-stack-'));
  made.push(d);
  return d;
};
after(async () => {
  for (const d of made) await fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
});

const stackOf = (over: Partial<StackFile> = {}): StackFile => ({
  version: 2, parent: 'p', pipeline: 'feature', ticket: 'github.com/o/r#5', issue: 5, repo: 'github.com/o/r', base: 'main', followed: true,
  prs: [
    { k: 1, title: 'One', branch: 'percolator/p-l1', criteria: [], number: 11, url: 'https://github.com/o/r/pull/11', state: 'ready' },
    { k: 2, title: 'Two', branch: 'percolator/p-l2', criteria: [1, 3], number: 12, url: 'https://github.com/o/r/pull/12', state: 'draft' },
  ],
  ...over,
});

test('writeStack and readStack round-trip; absent is undefined', async () => {
  const d = await tmp();
  assert.equal(await readStack(d), undefined);
  await writeStack(d, stackOf());
  assert.deepEqual(await readStack(d), stackOf());
});

test('a layer not pushed yet, its checks, its promote ask and openedAt round-trip', async () => {
  const d = await tmp();
  const s = stackOf({
    openedAt: '2026-12-08T00:00:00.000Z',
    prs: [
      { k: 1, title: 'One', branch: 'percolator/p-l1', criteria: [2], state: 'ready', number: 11, head: 'abc', checks: 'fail', promote: 'asked', promoteRun: 'p-e1' },
      { k: 2, title: 'Two', branch: 'percolator/p-l2', criteria: [], state: 'local' },
    ],
  });
  await writeStack(d, s);
  assert.deepEqual(await readStack(d), s);
});

test('a truncated stack.json is named, with what to do', async () => {
  const d = await tmp();
  await fs.writeFile(path.join(d, 'stack.json'), '{"version":2,"parent":"p","prs":[');
  await assert.rejects(readStack(d), { message: `${path.join(d, 'stack.json')} is not a valid stack file: prs; restore it or delete the run` });
  await fs.writeFile(path.join(d, 'stack.json'), JSON.stringify({ ...stackOf(), followed: 'yes' }));
  await assert.rejects(readStack(d), { message: `${path.join(d, 'stack.json')} is not a valid stack file: followed; restore it or delete the run` });
});

test('a layer without its criteria, or with a state or checks it cannot have, is named', async () => {
  const d = await tmp();
  const [one, two] = stackOf().prs;
  for (const pr of [{ ...one, criteria: undefined }, { ...one, criteria: ['1'] }, { ...one, state: 'pending' }, { ...one, checks: 'red' }]) {
    await fs.writeFile(path.join(d, 'stack.json'), JSON.stringify({ ...stackOf(), prs: [pr, two] }));
    await assert.rejects(readStack(d), { message: `${path.join(d, 'stack.json')} is not a valid stack file: prs; restore it or delete the run` });
  }
  await fs.writeFile(path.join(d, 'stack.json'), JSON.stringify({ ...stackOf(), openedAt: 5 }));
  await assert.rejects(readStack(d), { message: `${path.join(d, 'stack.json')} is not a valid stack file: openedAt; restore it or delete the run` });
});

test('a stack from before gh stack is refused, with what to do', async () => {
  const d = await tmp();
  const old = {
    version: 1, parent: 'p', pipeline: 'feature', ticket: 'github.com/o/r#5', issue: 5, repo: 'github.com/o/r', base: 'main', followed: true,
    prs: [{ k: 1, title: 'One', runId: 'p-p1', branch: 'percolator/p-p1', base: 'main', end: 'a1', state: 'pending' }],
  };
  await fs.writeFile(path.join(d, 'stack.json'), JSON.stringify(old));
  await assert.rejects(readStack(d), {
    message: `${path.join(d, 'stack.json')} is a stack from before gh stack; finish its PRs by hand, then perc delete p`,
  });
  await assert.rejects(readStack(d), StackFileError);
});

test('closedAsk.skipped lists the ids of bare answers skipped as ambiguous; another type is named', async () => {
  const d = await tmp();
  const ask = { k: 2, number: 12, at: '2026-12-01T00:00:00.000Z' };
  await writeStack(d, { ...stackOf(), closedAsk: { ...ask, skipped: [7, 9] } });
  assert.deepEqual((await readStack(d))?.closedAsk?.skipped, [7, 9]);
  await fs.writeFile(path.join(d, 'stack.json'), JSON.stringify({ ...stackOf(), closedAsk: { ...ask, skipped: ['7'] } }));
  await assert.rejects(readStack(d), { message: `${path.join(d, 'stack.json')} is not a valid stack file: closedAsk; restore it or delete the run` });
});

test('closedAsk.consumed is the id of a refused answer comment; another type is named', async () => {
  const d = await tmp();
  const ask = { k: 2, number: 12, at: '2026-12-01T00:00:00.000Z' };
  await writeStack(d, { ...stackOf(), closedAsk: { ...ask, consumed: 7 } });
  assert.equal((await readStack(d))?.closedAsk?.consumed, 7);
  await fs.writeFile(path.join(d, 'stack.json'), JSON.stringify({ ...stackOf(), closedAsk: { ...ask, consumed: '7' } }));
  await assert.rejects(readStack(d), { message: `${path.join(d, 'stack.json')} is not a valid stack file: closedAsk; restore it or delete the run` });
});

test('closedRounds counts reopened questions by PR number; another type is named', async () => {
  const d = await tmp();
  await writeStack(d, { ...stackOf(), closedRounds: { '12': 1 } });
  assert.deepEqual((await readStack(d))?.closedRounds, { '12': 1 });
  await fs.writeFile(path.join(d, 'stack.json'), JSON.stringify({ ...stackOf(), closedRounds: { '12': 'x' } }));
  await assert.rejects(readStack(d), { message: `${path.join(d, 'stack.json')} is not a valid stack file: closedRounds; restore it or delete the run` });
});

test('updateStackPr patches one entry', async () => {
  const d = await tmp();
  await writeStack(d, stackOf());
  const s = await updateStackPr(d, 2, { state: 'ready', head: 'abc' });
  assert.deepEqual(s.prs[1], { ...stackOf().prs[1]!, state: 'ready', head: 'abc' });
  assert.deepEqual((await readStack(d))!.prs[0], stackOf().prs[0]);
  await assert.rejects(updateStackPr(d, 9, {}), { message: `${path.join(d, 'stack.json')} lists no PR 9; restore the file or delete the run` });
});

test('updateStack on a run without stack.json names the run and says to restore the file or delete it', async () => {
  const d = await tmp();
  await assert.rejects(updateStack(d, (s) => s), {
    message: `${path.join(d, 'stack.json')} does not exist; restore it or delete run ${path.basename(d)}`,
  });
});

test('two updateStackPr calls at once on different PRs keep both changes', async () => {
  const d = await tmp();
  await writeStack(d, stackOf());
  await Promise.all([updateStackPr(d, 1, { head: 'h1' }), updateStackPr(d, 2, { head: 'h2' })]);
  const s = (await readStack(d))!;
  assert.deepEqual(s.prs.map((p) => p.head), ['h1', 'h2']);
});

test('a held lock makes the writer wait, then go on', async () => {
  const d = await tmp();
  await writeStack(d, stackOf());
  const lock = path.join(d, 'stack.json.lock');
  await fs.writeFile(lock, JSON.stringify({ pid: 1, at: new Date().toISOString() }));
  setTimeout(() => void fs.rm(lock), 100);
  const t = Date.now();
  await updateStackPr(d, 1, { head: 'x' });
  assert.ok(Date.now() - t >= 90);
  assert.equal((await readStack(d))!.prs[0]!.head, 'x');
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

test('a stale lock is taken', async () => {
  const d = await tmp();
  await writeStack(d, stackOf());
  await fs.writeFile(path.join(d, 'stack.json.lock'), JSON.stringify({ pid: 1, at: new Date(Date.now() - 120_000).toISOString() }));
  await updateStackPr(d, 1, { head: 'x' });
  assert.equal((await readStack(d))!.prs[0]!.head, 'x');
});

test('a lock held past waitMs throws the held text, and is left alone', async () => {
  const d = await tmp();
  const at = new Date().toISOString();
  const lock = path.join(d, 'stack.json.lock');
  await fs.writeFile(lock, JSON.stringify({ pid: 4242, at }));
  await assert.rejects(withStackLock(d, async () => 1, { waitMs: 100 }), {
    message: `${lock} is held by process 4242 since ${at}; if no perc process is using the stack, delete the file and try again`,
  });
  assert.ok((await fs.stat(lock)).isFile());
});

test('the lock is removed when the function throws', async () => {
  const d = await tmp();
  await assert.rejects(withStackLock(d, async () => { throw new Error('boom'); }), { message: 'boom' });
  await assert.rejects(fs.stat(path.join(d, 'stack.json.lock')), { code: 'ENOENT' });
});

test('PR descriptions round-trip, absent is empty', async () => {
  const d = await tmp();
  assert.equal(await readPrDescription(d, 12), '');
  await writePrDescription(d, 12, 'text\n');
  assert.equal(await readPrDescription(d, 12), 'text\n');
});

async function addRun(home: string, runId: string, o: { stack?: StackFile | string; meta?: Partial<RunMeta>; status?: 'completed' | 'running' } = {}): Promise<string> {
  const dir = path.join(home, '.percolator', 'runs', runId);
  await fs.mkdir(dir, { recursive: true });
  const meta: RunMeta = {
    version: 2, runId, pipeline: 'feature', inputs: {}, ticket: 'github.com/o/r#5', issue: 5, repo: 'github.com/o/r', repoRoot: '/x',
    configFile: '/c', profile: 'work', worktree: '/w', branch: `percolator/${runId}`, base: 'main', keepTerminals: false, driver: 'd',
    createdAt: new Date().toISOString(), ...o.meta,
  };
  await writeRunMeta(dir, meta);
  await saveState(dir, { ...newState({ runId, profile: 'work', groundVersions: {} }), status: o.status ?? 'completed' });
  if (typeof o.stack === 'string') await fs.writeFile(path.join(dir, 'stack.json'), o.stack);
  else if (o.stack !== undefined) await writeStack(dir, o.stack);
  return dir;
}

test('findStackByPr finds by URL and by #n; a PR no stack lists is undefined', async () => {
  const home = await tmp();
  const dir = await addRun(home, 'p', { stack: stackOf() });
  const byUrl = await findStackByPr(home, 'github.com/o/r', 'https://github.com/o/r/pull/12');
  assert.equal(byUrl?.runDir, dir);
  assert.equal(byUrl?.pr.k, 2);
  assert.equal((await findStackByPr(home, 'github.com/o/r', '#11'))?.pr.k, 1);
  assert.equal(await findStackByPr(home, 'github.com/o/r', 'https://github.com/o/r/pull/99'), undefined);
  assert.equal(await findStackByPr(home, 'github.com/o/other', '#11'), undefined);
});

test('followedStacks lists completed followed parents, and reports a broken file', async () => {
  const home = await tmp();
  const good = await addRun(home, 'p', { stack: stackOf() });
  await addRun(home, 'running', { stack: stackOf(), status: 'running' });
  await addRun(home, 'p-p1', { stack: stackOf(), meta: { stack: { parent: 'p', k: 1, n: 2, title: 'One' } } });
  await addRun(home, 'off', { stack: stackOf({ followed: false }) });
  await addRun(home, 'other', { stack: stackOf(), meta: { pipeline: 'epic' } });
  const bad = await addRun(home, 'bad', { stack: '{"version":2,' });
  const got = await followedStacks(home, 'github.com/o/r', 'feature');
  const byDir = new Map(got.map((g) => [g.runDir, g]));
  assert.equal(got.length, 2);
  assert.deepEqual(byDir.get(good)?.stack, stackOf());
  assert.equal(byDir.get(bad)?.error, `${path.join(bad, 'stack.json')} is not a valid stack file: prs; restore it or delete the run`);
});

test('two waiters that judge the same lock stale never hold it together', async () => {
  const d = await tmp();
  await fs.writeFile(path.join(d, 'stack.json.lock'), JSON.stringify({ pid: 1, at: new Date(Date.now() - 120_000).toISOString() }));
  // deterministic: both judge the old lock stale; the first takes over and holds its own lock; the second tries its
  // takeover only then, and the first lets go only once the second has either failed to create the lock (it waits)
  // or entered fn (both hold: what this test catches)
  const signal = () => {
    let done: () => void = () => {};
    const p = new Promise<void>((r) => {
      done = r;
    });
    return { p, done };
  };
  const bothJudged = signal();
  const firstHolds = signal();
  const secondTried = signal();
  let reached = 0;
  let order = 0;
  const barrier = async () => {
    if (++reached === 2) bothJudged.done();
    await bothJudged.p;
    if (order++ === 1) await firstHolds.p;
  };
  let holders = 0;
  let most = 0;
  let first = true;
  const hold = async () => {
    holders++;
    most = Math.max(most, holders);
    if (first) {
      first = false;
      firstHolds.done();
      await secondTried.p;
    } else {
      secondTried.done();
    }
    holders--;
  };
  // the second waiter's create after its takeover attempt: EEXIST means it waits behind the first
  const open = async (f: string, flags: string) => {
    try {
      return await fs.open(f, flags);
    } catch (err) {
      if (order === 2 && (err as NodeJS.ErrnoException).code === 'EEXIST') secondTried.done();
      throw err;
    }
  };
  await Promise.all([withStackLock(d, hold, { beforeTakeover: barrier, open }), withStackLock(d, hold, { beforeTakeover: barrier, open })]);
  assert.equal(most, 1);
  assert.deepEqual((await fs.readdir(d)).sort(), []);
});

test('an EPERM from creating the lock (delete pending on Windows) is retried', async () => {
  const d = await tmp();
  let calls = 0;
  const open = async (p: string, flags: string) => {
    if (calls++ === 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return fs.open(p, flags);
  };
  assert.equal(await withStackLock(d, async () => 'ok', { open }), 'ok');
  assert.equal(calls, 2);
});

test('removing the lock tolerates a brief EPERM', async () => {
  const d = await tmp();
  let calls = 0;
  const rm = async (p: string, o: { force: boolean }) => {
    if (calls++ === 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return fs.rm(p, o);
  };
  await withStackLock(d, async () => 1, { rm });
  assert.equal(calls, 2);
  assert.deepEqual(await fs.readdir(d), []);
});

test('a lock whose contents cannot be written is removed', async () => {
  const d = await tmp();
  const open = async (p: string, flags: string) => {
    const h = await fs.open(p, flags);
    h.writeFile = async () => { throw new Error('disk full'); };
    return h;
  };
  await assert.rejects(withStackLock(d, async () => 1, { open }), { message: 'disk full' });
  assert.deepEqual(await fs.readdir(d), []);
});

test('a lock someone else took over meanwhile is left alone', async () => {
  const d = await tmp();
  const lock = path.join(d, 'stack.json.lock');
  const theirs = JSON.stringify({ pid: 7, at: new Date().toISOString() });
  await withStackLock(d, async () => { await fs.writeFile(lock, theirs); });
  assert.equal(await fs.readFile(lock, 'utf8'), theirs);
});

test('an unexpected stack error over several lines escalates as one line with the resume step', () => {
  const err = new Error('git cherry-pick a..b failed: error: could not apply a\nhint: after resolving the conflicts\nhint: run git cherry-pick --continue\n');
  assert.equal(
    stackFailure(err, 'r1'),
    'git cherry-pick a..b failed: error: could not apply a hint: after resolving the conflicts hint: run git cherry-pick --continue; fix the cause, then perc resume r1',
  );
});
