import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { RunContext } from '../../src/engine/runtime.ts';
import { newState, saveState } from '../../src/engine/state.ts';
import type { Step } from '../../src/graph/build.ts';
import { githubGate } from '../../src/tracker/gate.ts';
import { FakeGh } from '../helpers/fake-gh.ts';
import { terminalName } from '../../src/runtime/herdr-runtime.ts';
import { blockingRunOn, driverName, detectBase, gatesWaitingOn, listRuns, newRunId, readRunMeta, otherRunsOn, spaceName, writeRunMeta } from '../../src/run/meta.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { makeRepo, git } from '../helpers/git-repo.ts';

const meta = (runId: string, createdAt: string): RunMeta => ({
  version: 2,
  runId,
  pipeline: 'feature',
  inputs: {},
  ticket: 'o/r#7',
  repo: 'github.com/o/r',
  issue: 7,
  repoRoot: '/r',
  configFile: '/c.yaml',
  profile: 'work',
  worktree: '/w',
  branch: `percolator/${runId}`,
  base: 'origin/main',
  keepTerminals: false,
  driver: 'd',
  createdAt,
});

async function tmp(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-meta-'));
  return { dir, cleanup: () => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }) };
}

test('RunMeta round-trips through run.json', async () => {
  const { dir, cleanup } = await tmp();
  try {
    const m = { ...meta('r1', '2026-01-01T00:00:00.000Z'), space: 's1' };
    await writeRunMeta(dir, m);
    assert.deepEqual(await readRunMeta(dir), m);
  } finally {
    await cleanup();
  }
});

test('readRunMeta names the invalid field', async () => {
  const { dir, cleanup } = await tmp();
  try {
    await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify({ ...meta('r1', 'x'), issue: 'seven' }));
    await assert.rejects(readRunMeta(dir), {
      message: `Run metadata ${path.join(dir, 'run.json')} is missing or invalid: issue`,
    });
  } finally {
    await cleanup();
  }
});

test('readRunMeta reports a missing file', async () => {
  const { dir, cleanup } = await tmp();
  try {
    await assert.rejects(readRunMeta(dir), /Run metadata .*run\.json is missing or invalid: /);
  } finally {
    await cleanup();
  }
});

test('newRunId is t<issue>-<YYYYMMDD>-<HHMMSS>-<rand> in UTC', () => {
  assert.equal(newRunId({ issue: 42, pipeline: 'feature' }, new Date('2026-03-04T05:06:07Z'), 'ab12'), 't42-20260304-050607-ab12');
  assert.match(newRunId({ issue: 1, pipeline: 'feature' }, new Date()), /^t1-\d{8}-\d{6}-[0-9a-f]{4}$/);
});

const AT = new Date('2026-03-04T05:06:07Z');

test('newRunId for feature on a ticket is unchanged', () => {
  assert.equal(newRunId({ issue: 12, pipeline: 'feature' }, AT, 'ab12'), 't12-20260304-050607-ab12');
});

test('newRunId for another pipeline on a ticket', () => {
  assert.equal(newRunId({ issue: 12, pipeline: 'hotfix' }, AT, 'ab12'), 't12-hotfix-20260304-050607-ab12');
});

test('newRunId for a ticketless run', () => {
  assert.equal(newRunId({ pipeline: 'dd-alert' }, AT, 'ab12'), 'dd-alert-20260304-050607-ab12');
});

test('spaceName for a ticketed run keeps the issue number', () => {
  assert.equal(spaceName({ repo: 'github.com/o/repo', issue: 7, pipeline: 'feature', runId: 't7-20260304-050607-ab12' }), 'repo #7 · ab12');
});

test('spaceName for a ticketless run', () => {
  assert.equal(spaceName({ repo: 'github.com/o/repo', pipeline: 'dd-alert', runId: 'dd-alert-20260304-050607-ab12' }), 'repo dd-alert · ab12');
});

test('readRunMeta accepts version 1 as pipeline feature', async () => {
  const { dir, cleanup } = await tmp();
  try {
    const { pipeline: _p, inputs: _i, ...v2 } = meta('r1', '2026-01-01T00:00:00.000Z');
    const v1 = { ...v2, version: 1 };
    const text = JSON.stringify(v1, null, 2);
    await fs.writeFile(path.join(dir, 'run.json'), text);
    assert.deepEqual(await readRunMeta(dir), { ...v1, pipeline: 'feature', inputs: {} });
    // never rewritten
    assert.equal(await fs.readFile(path.join(dir, 'run.json'), 'utf8'), text);
  } finally {
    await cleanup();
  }
});

test('a ticketless v2 run.json round-trips without ticket or issue', async () => {
  const { dir, cleanup } = await tmp();
  try {
    const { ticket: _t, issue: _n, ...rest } = meta('dd-alert-20260304-050607-ab12', '2026-01-01T00:00:00.000Z');
    const m: RunMeta = { ...rest, pipeline: 'dd-alert', inputs: { service: 'api' }, parent: 'p1' };
    await writeRunMeta(dir, m);
    assert.deepEqual(await readRunMeta(dir), m);
  } finally {
    await cleanup();
  }
});

test('readRunMeta refuses a v2 run.json without a pipeline', async () => {
  const { dir, cleanup } = await tmp();
  try {
    const { pipeline: _p, ...rest } = meta('r1', 'x');
    await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(rest));
    await assert.rejects(readRunMeta(dir), {
      message: `Run metadata ${path.join(dir, 'run.json')} is missing or invalid: pipeline`,
    });
  } finally {
    await cleanup();
  }
});

test('fanOut round-trips in run.json', async () => {
  const { dir, cleanup } = await tmp();
  try {
    const m: RunMeta = {
      ...meta('p1-s2', '2026-01-01T00:00:00.000Z'),
      parent: 'p1',
      fanOut: { parent: 'p1', slice: 2, from: 'implement', title: 'Second slice' },
    };
    await writeRunMeta(dir, m);
    assert.deepEqual(await readRunMeta(dir), m);
  } finally {
    await cleanup();
  }
});

test('readRunMeta refuses a fanOut without a slice number', async () => {
  const { dir, cleanup } = await tmp();
  try {
    const bad = { ...meta('p1-s2', 'x'), parent: 'p1', fanOut: { parent: 'p1', slice: 'two', from: 'implement', title: 't' } };
    await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(bad));
    await assert.rejects(readRunMeta(dir), {
      message: `Run metadata ${path.join(dir, 'run.json')} is missing or invalid: fanOut`,
    });
  } finally {
    await cleanup();
  }
});

test('trigger round-trips in run.json', async () => {
  const { dir, cleanup } = await tmp();
  try {
    const m: RunMeta = { ...meta('r1', '2026-01-01T00:00:00.000Z'), trigger: { kind: 'label', detail: 'ready' } };
    await writeRunMeta(dir, m);
    assert.deepEqual(await readRunMeta(dir), m);
  } finally {
    await cleanup();
  }
});

test('readRunMeta refuses a trigger of an unknown kind or with a non-string detail', async () => {
  const { dir, cleanup } = await tmp();
  try {
    for (const trigger of [{ kind: 'cron' }, { kind: 'label', detail: 3 }, 'label']) {
      await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify({ ...meta('r1', 'x'), trigger }));
      await assert.rejects(readRunMeta(dir), {
        message: `Run metadata ${path.join(dir, 'run.json')} is missing or invalid: trigger`,
      });
    }
  } finally {
    await cleanup();
  }
});

test('driverName uses terminalName with @driver, attempt 0', () => {
  assert.equal(driverName('r1', 'o/r#7'), terminalName('r1', 'o/r#7', '@driver', 0));
});

test('listRuns is newest first, broken runs last with their error, missing dir is empty', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    assert.deepEqual(await listRuns(home), []);
    const runs = path.join(home, '.percolator', 'runs');
    for (const [id, at] of [
      ['old', '2026-01-01T00:00:00.000Z'],
      ['new', '2026-02-01T00:00:00.000Z'],
    ] as const) {
      await fs.mkdir(path.join(runs, id), { recursive: true });
      await writeRunMeta(path.join(runs, id), meta(id, at));
    }
    await fs.mkdir(path.join(runs, 'broken'), { recursive: true });
    const list = await listRuns(home);
    assert.deepEqual(
      list.map((r) => path.basename(r.dir)),
      ['new', 'old', 'broken'],
    );
    assert.equal(list[0]!.state, undefined);
    assert.match(list[2]!.error!, /Run metadata .*run\.json is missing or invalid/);
    assert.equal(list[2]!.meta, undefined);
  } finally {
    await cleanup();
  }
});

test('detectBase gives origin/main, else the current branch', async () => {
  const { root, cleanup } = await makeRepo();
  try {
    assert.equal(await detectBase(root), 'origin/main');
    await git(root, 'remote', 'remove', 'origin');
    await git(root, 'checkout', '--quiet', '-b', 'topic');
    assert.equal(await detectBase(root), 'topic');
  } finally {
    await cleanup();
  }
});

test('stack round-trips in run.json', async () => {
  const { dir, cleanup } = await tmp();
  try {
    const m: RunMeta = { ...meta('p1-p2', '2026-01-01T00:00:00.000Z'), parent: 'p1', stack: { parent: 'p1', k: 2, n: 3, title: 'Cut the stack' } };
    await writeRunMeta(dir, m);
    assert.deepEqual(await readRunMeta(dir), m);
  } finally {
    await cleanup();
  }
});

test('run.json with a bad stack is invalid', async () => {
  const { dir, cleanup } = await tmp();
  try {
    const bad = { ...meta('p1-p1', 'x'), parent: 'p', stack: { parent: 'p', k: '1' } };
    await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(bad));
    await assert.rejects(readRunMeta(dir), {
      message: `Run metadata ${path.join(dir, 'run.json')} is missing or invalid: stack`,
    });
  } finally {
    await cleanup();
  }
});

/** A run on o/r#7 in `status`; `promote` writes its stack-promote.json, `waiting` its waiting.json. */
async function liveRun(
  home: string,
  runId: string,
  status: 'running' | 'paused',
  o: { promote?: { number: number; stepId: string }; waiting?: string } = {},
): Promise<void> {
  const dir = path.join(home, '.percolator', 'runs', runId);
  await fs.mkdir(dir, { recursive: true });
  await writeRunMeta(dir, { ...meta(runId, '2026-01-01T00:00:00.000Z'), pipeline: 'stack-restack' });
  await saveState(dir, { ...newState({ runId, ticket: 'o/r#7', profile: 'work', groundVersions: {} }), status });
  if (o.promote !== undefined) await fs.writeFile(path.join(dir, 'stack-promote.json'), JSON.stringify(o.promote));
  if (o.waiting !== undefined) {
    await fs.writeFile(path.join(dir, 'waiting.json'), JSON.stringify({ stepId: o.waiting, stepDir: path.join(dir, 'steps', o.waiting, '1'), since: 'x' }));
  }
}

test('a run waiting at a promote gate blocks only its own PR', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    // a gate waits inside its step: the run is running while waiting.json names the step
    await liveRun(home, 'ev', 'running', { promote: { number: 12, stepId: 'promote' }, waiting: 'promote' });
    assert.deepEqual(await blockingRunOn(home, 'o/r#7', 12), { runId: 'ev', pipeline: 'stack-restack', status: 'running' });
    assert.equal(await blockingRunOn(home, 'o/r#7', 13), undefined);
  } finally {
    await cleanup();
  }
});

test('a running run blocks every PR', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    // stack-promote.json is written, but the gate is not waiting (no waiting.json): the step is still working
    await liveRun(home, 'ev', 'running', { promote: { number: 12, stepId: 'promote' } });
    assert.deepEqual(await blockingRunOn(home, 'o/r#7', 13), { runId: 'ev', pipeline: 'stack-restack', status: 'running' });
  } finally {
    await cleanup();
  }
});

test('a run paused for another reason blocks every PR', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    await liveRun(home, 'ev', 'paused');
    assert.deepEqual(await blockingRunOn(home, 'o/r#7', 13), { runId: 'ev', pipeline: 'stack-restack', status: 'paused' });
    assert.equal(await blockingRunOn(home, 'o/r#8', 13), undefined);
  } finally {
    await cleanup();
  }
});

test('a stale stack-promote.json whose step is not the one waiting does not exempt the run', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    await liveRun(home, 'ev', 'running', { promote: { number: 12, stepId: 'promote' }, waiting: 'approve-fix' });
    assert.deepEqual(await blockingRunOn(home, 'o/r#7', 13), { runId: 'ev', pipeline: 'stack-restack', status: 'running' });
  } finally {
    await cleanup();
  }
});

test('blockingRunOn exempts a linked child from its parent and siblings, like liveRunOn', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    await liveRun(home, 'p', 'running');
    assert.equal(await blockingRunOn(home, 'o/r#7', 13, { parent: 'p' }), undefined);
  } finally {
    await cleanup();
  }
});

test('a paused run whose waiting.json names its promote step is exempt too', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    await liveRun(home, 'ev', 'paused', { promote: { number: 12, stepId: 'promote' }, waiting: 'promote' });
    assert.equal(await blockingRunOn(home, 'o/r#7', 13), undefined);
  } finally {
    await cleanup();
  }
});

test('while the real gate waits in a running run, only its own PR is blocked', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    await liveRun(home, 'ev', 'running', { promote: { number: 12, stepId: 'promote' } });
    const dir = path.join(home, '.percolator', 'runs', 'ev');
    const sd = path.join(dir, 'steps', 'promote', '1');
    const seen: unknown[] = [];
    const gate = githubGate({
      gh: new FakeGh(),
      runDir: dir,
      runId: 'ev',
      now: () => 0,
      sleep: async () => {
        seen.push((await blockingRunOn(home, 'o/r#7', 13))?.runId, (await blockingRunOn(home, 'o/r#7', 12))?.runId);
        await fs.writeFile(path.join(sd, 'decision.json'), JSON.stringify({ decision: 'approve', by: 'owner', via: 'local' }));
      },
    });
    const step = { id: 'promote', def: { builtin: 'stack.promote' } } as unknown as Step;
    const ctx = { state: { history: [] }, graph: { steps: [step] }, previousOutputs: {} } as unknown as RunContext;
    await fs.mkdir(sd, { recursive: true });
    const out = await gate(step, ctx, { stepDir: sd, outputsDir: path.join(sd, 'gate') });
    assert.equal(out.status, 'pass');
    assert.deepEqual(seen, [undefined, 'ev']);
  } finally {
    await cleanup();
  }
});

test('gatesWaitingOn lists the other live runs on the ticket whose gate waits', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    await liveRun(home, 'a', 'running', { waiting: 'promote' });
    await liveRun(home, 'b', 'paused', { waiting: 'approve-fix' });
    await liveRun(home, 'c', 'running');
    const done = path.join(home, '.percolator', 'runs', 'd');
    await liveRun(home, 'd', 'running', { waiting: 'promote' });
    await saveState(done, { ...newState({ runId: 'd', ticket: 'o/r#7', profile: 'work', groundVersions: {} }), status: 'completed' });
    assert.deepEqual((await gatesWaitingOn(home, 'o/r#7', 'a')).sort(), ['b']);
    assert.deepEqual((await gatesWaitingOn(home, 'o/r#7', 'x')).sort(), ['a', 'b']);
    assert.deepEqual(await gatesWaitingOn(home, 'o/r#8', 'a'), []);
  } finally {
    await cleanup();
  }
});

test('otherRunsOn lists every other run on the ticket, and those that are paused or wait at a gate with a live driver', async () => {
  const { dir: home, cleanup } = await tmp();
  try {
    const dirOf = (id: string) => path.join(home, '.percolator', 'runs', id);
    const driven = async (id: string, pid: number) => fs.writeFile(path.join(dirOf(id), 'driver.json'),
      JSON.stringify({ pid, host: os.hostname(), terminal: null, startedAt: 'x' }));
    const l = { pidAlive: (pid: number) => pid === 1 };
    const runs = async (except: string, ticket = 'o/r#7') => {
      const r = await otherRunsOn(home, ticket, except, l);
      return { waiting: r.waiting, all: [...r.all].sort() };
    };
    await liveRun(home, 'a', 'running');
    assert.deepEqual(await runs('b'), { waiting: [], all: [dirOf('a')] });
    await liveRun(home, 'g', 'running', { waiting: 'approve-fix' });
    await driven('g', 1);
    assert.deepEqual(await runs('a'), { waiting: [dirOf('g')], all: [dirOf('g')] });
    assert.deepEqual(await runs('g'), { waiting: [], all: [dirOf('a')] });
    // its driver died mid-gate: status stays running and waiting.json stays, but nothing waits there any more
    await driven('g', 2);
    assert.deepEqual(await runs('a'), { waiting: [], all: [dirOf('g')] });
    await fs.rm(path.join(dirOf('g'), 'driver.json'));
    assert.deepEqual(await runs('a'), { waiting: [], all: [dirOf('g')] });
    // a paused run waits without a driver
    await liveRun(home, 'p', 'paused');
    assert.deepEqual(await runs('g'), { waiting: [dirOf('p')], all: [dirOf('a'), dirOf('p')] });
    assert.deepEqual(await runs('a', 'o/r#8'), { waiting: [], all: [] });
    // a finished run waits no more, but is still on the ticket
    await saveState(dirOf('p'), { ...newState({ runId: 'p', ticket: 'o/r#7', profile: 'work', groundVersions: {} }), status: 'completed' });
    assert.deepEqual(await runs('g'), { waiting: [], all: [dirOf('a'), dirOf('p')] });
    // perc delete removes the run dir: a deleted run is not listed
    await liveRun(home, 'd', 'paused');
    await fs.rm(dirOf('d'), { recursive: true });
    assert.deepEqual(await runs('g'), { waiting: [], all: [dirOf('a'), dirOf('p')] });
  } finally {
    await cleanup();
  }
});
