import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import fsp from 'node:fs/promises';
import { describe, test as nodeTest } from 'node:test';
import { loadState, saveState } from '../../src/engine/state.ts';
import type { RunState } from '../../src/engine/state.ts';
import { deleteFinished, deleteIds, deleteRun, isFinished, planDelete } from '../../src/run/delete.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import { statusJson } from '../../src/run/status.ts';
import type { StackFile } from '../../src/stack/file.ts';
import { renderGateComment } from '../../src/tracker/gate-comment.ts';
import { removeWorktree } from '../../src/workspace/worktree.ts';
import { git } from '../helpers/git-repo.ts';
import { NOW, setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';
import { concurrentTests } from '../helpers/concurrent.ts';

// Git-heavy: each test builds its own run env, so the tests run concurrently (AGENTS.md); end() closes the file.
// The stack-parent describe below is concurrent on its own, with node's test (nodeTest); the readdir-mock test is a serial nodeTest.
const { test, end } = concurrentTests('deleteRun, deleteIds and deleteFinished');

type Env = RunEnv & {
  dir(m: RunMeta): string;
  prepare(): Promise<RunMeta>;
  edit(m: RunMeta, f: (s: RunState) => void): Promise<void>;
  liveDriver(m: RunMeta): void;
  waitAtGate(m: RunMeta): Promise<void>;
  stepTerminal(m: RunMeta, name?: string): void;
};

async function setup(): Promise<Env> {
  const base = await setupRunEnv();
  const dir = (m: RunMeta) => path.join(base.home, '.percolator', 'runs', m.runId);
  const edit = async (m: RunMeta, f: (s: RunState) => void) => {
    const s = await loadState(dir(m));
    f(s);
    await saveState(dir(m), s);
  };
  return {
    ...base,
    dir,
    prepare: async () => {
      const m = await prepareRun({ ticket: '#5', repoDir: base.root, configFile: base.configFile, profile: 'work' }, base.deps);
      base.deps.gh.addIssue(m.repo, 5);
      return m;
    },
    edit,
    liveDriver: (m) => {
      base.deps.hc.add({ name: m.driver, labels: { 'percolator.run': m.runId, 'percolator.role': 'driver' } });
    },
    waitAtGate: async (m) => {
      await edit(m, (s) => {
        s.currentStep = 'approve-groom';
      });
      await fs.writeFile(
        path.join(dir(m), 'waiting.json'),
        JSON.stringify({
          stepId: 'approve-groom',
          stepDir: path.join(dir(m), 'steps', 'approve-groom', '1'),
          since: NOW.toISOString(),
          commentUrl: 'https://github.com/o/r/issues/5#issuecomment-7',
        }),
      );
    },
    stepTerminal: (m, name = `${m.runId}-plan`) => {
      base.deps.hc.add({ name, state: 'finished', labels: { 'percolator.run': m.runId, 'percolator.step': 'plan' } });
    },
  };
}

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

const line = (m: RunMeta, n: number) => `deleted run ${m.runId}: ${n} terminal(s), worktree ${m.worktree}; kept branch ${m.branch}`;
const goneLine = (m: RunMeta, n: number) => `deleted run ${m.runId}: ${n} terminal(s), worktree already removed; kept branch ${m.branch}`;

/** The worktree and run dir are gone, the branch is kept, and `perc status --json` no longer lists the run. */
async function assertDeleted(e: Env, m: RunMeta): Promise<void> {
  assert.equal(await exists(m.worktree), false);
  assert.equal(await exists(e.dir(m)), false);
  assert.match(await git(e.root, 'rev-parse', '--verify', m.branch), /^[0-9a-f]{40}$/);
  assert.equal((await statusJson(e.deps)).runs.some((r) => r.id === m.runId), false);
}

async function del(e: Env, m: RunMeta, o?: Parameters<typeof deleteRun>[2]): Promise<string> {
  return deleteRun(await planDelete(m.runId, e.deps), e.deps, o);
}

test('deleteRun removes a completed run', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => (s.status = 'completed'));
    e.deps.hc.add({ name: m.driver, state: 'finished', labels: { 'percolator.run': m.runId, 'percolator.role': 'driver' } });
    e.stepTerminal(m);
    e.deps.hc.add({ name: 'foreign', labels: {} });
    assert.equal(await del(e, m), line(m, 2));
    assert.deepEqual([...e.deps.hc.terminals.keys()], ['foreign']);
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

for (const status of ['failed', 'paused'] as const) {
  test(`deleteRun removes a ${status} run`, async () => {
    const e = await setup();
    try {
      const m = await e.prepare();
      await e.edit(m, (s) => (s.status = status));
      e.stepTerminal(m);
      assert.equal(await del(e, m), line(m, 1));
      await assertDeleted(e, m);
    } finally {
      await e.cleanup();
    }
  });
}

test('deleteRun stops a live driver terminal of a run waiting at a gate', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    e.liveDriver(m);
    await e.waitAtGate(m);
    const plan = await planDelete(m.runId, e.deps);
    assert.equal(plan.status, 'waiting');
    e.deps.hc.calls = [];
    assert.equal(await deleteRun(plan, e.deps), line(m, 1));
    assert.deepEqual(e.deps.hc.calls.find((c) => c[0] === 'kill'), ['kill', m.driver]);
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

async function writeLock(e: Env, m: RunMeta, host: string): Promise<void> {
  await fs.writeFile(
    path.join(e.dir(m), 'driver.json'),
    JSON.stringify({ pid: 4242, host, terminal: null, startedAt: NOW.toISOString() }),
  );
  e.deps.pidAlive = () => true;
}

test('deleteRun refuses a foreground driver on this host', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await writeLock(e, m, os.hostname());
    await assert.rejects(del(e, m), {
      message: `run ${m.runId} is being driven by process 4242; stop it (Ctrl-C) and run perc delete ${m.runId} again`,
    });
    assert.equal(await exists(m.worktree), true);
    assert.equal(await exists(e.dir(m)), true);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun deletes a run whose lock was left by its dead driver terminal (its pid reused)', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    // Herdr restarted: the driver terminal is gone, its driver.json is left behind and pid 4242 belongs to another process
    await fs.writeFile(path.join(e.dir(m), 'driver.json'), JSON.stringify({ pid: 4242, host: os.hostname(), terminal: 'w9:t9', startedAt: NOW.toISOString() }));
    e.deps.pidAlive = () => true;
    await del(e, m);
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun refuses a driver on another host', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await writeLock(e, m, 'elsewhere');
    await assert.rejects(del(e, m), {
      message: `run ${m.runId} is being driven by process 4242 on elsewhere; stop it there and run perc delete ${m.runId} again`,
    });
    assert.equal(await exists(e.dir(m)), true);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun finishes after the worktree was already removed', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => (s.status = 'completed'));
    await removeWorktree({ repoRoot: m.repoRoot, dir: m.worktree, force: true });
    assert.equal(await del(e, m), goneLine(m, 0));
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun keeps the record when it fails before removing the run dir, and a re-run finishes', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await assert.rejects(
      del(e, m, {
        removeWorktree: async () => {
          throw new Error('boom');
        },
      }),
      { message: `run ${m.runId}: boom` },
    );
    assert.equal(await exists(e.dir(m)), true);
    assert.equal(await del(e, m), line(m, 0));
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

const gate = (runId: string, approvedBy?: string) =>
  renderGateComment({
    runId, stepId: 'approve-groom', round: 1, outputs: '', rejected: [], ...(approvedBy !== undefined ? { approvedBy } : {}),
  });
const comments = async (e: Env, m: RunMeta) => (await e.deps.gh.issue(m.repo, 5)).comments.map((c) => c.body);
const deleteCalls = (e: Env) => e.deps.gh.calls.filter((c) => c.method === 'deleteComment').length;

test('deleteRun removes the run\'s open gate comment and says so', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    e.deps.gh.addComment(m.repo, 5, 'perc-bot', gate(m.runId));
    assert.equal(
      await del(e, m),
      `deleted run ${m.runId}: 0 terminal(s), 1 gate comment(s), worktree ${m.worktree}; kept branch ${m.branch}`,
    );
    assert.equal((await comments(e, m)).some((b) => b.includes(`run=${m.runId}`)), false);
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun leaves approved gate comments, other runs\' gate comments and other authors\' comments', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const kept = [gate(m.runId, 'owner'), gate('t5-other-run')];
    e.deps.gh.addComment(m.repo, 5, 'perc-bot', kept[0]!);
    e.deps.gh.addComment(m.repo, 5, 'PERC-BOT', kept[1]!);
    e.deps.gh.addComment(m.repo, 5, 'someone', gate(m.runId));
    const before = await comments(e, m);
    assert.equal(await del(e, m), line(m, 0));
    assert.deepEqual(await comments(e, m), before);
    assert.equal(deleteCalls(e), 0);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun of a ticketed run with no gate comment deletes as before', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    assert.equal(await del(e, m), line(m, 0));
    assert.equal(deleteCalls(e), 0);
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('a rerun after a partial delete whose gate comment is already gone finishes', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    e.deps.gh.addComment(m.repo, 5, 'perc-bot', gate(m.runId));
    await assert.rejects(
      del(e, m, {
        removeWorktree: async () => {
          throw new Error('boom');
        },
      }),
      { message: `run ${m.runId}: boom` },
    );
    assert.equal(await exists(e.dir(m)), true);
    assert.equal(await del(e, m), line(m, 0));
    assert.equal(deleteCalls(e), 1);
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun of a run whose issue no longer exists deletes as before', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    e.deps.gh.issues.clear();
    assert.equal(await del(e, m), line(m, 0));
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun of a run whose repo no longer resolves deletes as before', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    e.deps.gh.fail('issue', 'Could not resolve to a Repository with the name o/r');
    assert.equal(await del(e, m), line(m, 0));
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun keeps the record when gh fails', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    e.deps.gh.fail('issue', 'network down');
    await assert.rejects(del(e, m), {
      message: `run ${m.runId}: gh issue failed: network down; check gh auth status and run perc delete ${m.runId} again`,
    });
    assert.equal(await exists(e.dir(m)), true);
    assert.equal(await exists(m.worktree), true);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun retries a held worktree and then gives up', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    let calls = 0;
    await assert.rejects(
      del(e, m, {
        retryDelaysMs: [1, 1],
        removeWorktree: async () => {
          calls++;
          throw new Error(`git worktree remove failed: error: failed to delete '${m.worktree}': Permission denied`);
        },
      }),
      { message: `run ${m.runId}: worktree ${m.worktree} is still in use; close what holds it and run perc delete ${m.runId} again` },
    );
    assert.equal(calls, 3);
    assert.equal(await exists(e.dir(m)), true);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun retries a held worktree and succeeds when it is released', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    let calls = 0;
    const got = await del(e, m, {
      retryDelaysMs: [1, 1],
      removeWorktree: async (o) => {
        if (++calls === 1) throw new Error('EBUSY: resource busy or locked');
        return removeWorktree(o);
      },
    });
    assert.equal(got, line(m, 0));
    assert.equal(calls, 2);
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun finishes a run whose run.json is gone', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.rm(path.join(e.dir(m), 'run.json'));
    e.stepTerminal(m);
    const plan = await planDelete(m.runId, e.deps);
    assert.equal(plan.status, 'unreadable');
    assert.equal(
      await deleteRun(plan, e.deps),
      `deleted run ${m.runId}: 1 terminal(s); its worktree is unknown, check <repo>/.worktrees/${m.runId}; kept branch percolator/${m.runId}`,
    );
    assert.equal(await exists(e.dir(m)), false);
    assert.equal(e.deps.hc.terminals.size, 0);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun deletes a run whose state.json is corrupt', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.writeFile(path.join(e.dir(m), 'state.json'), 'garbage');
    const plan = await planDelete(m.runId, e.deps);
    assert.equal(plan.status, 'unreadable');
    assert.equal(await deleteRun(plan, e.deps), line(m, 0));
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun prunes a worktree removed by hand', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.rm(m.worktree, { recursive: true, force: true, maxRetries: 5 });
    assert.equal(await del(e, m), goneLine(m, 0));
    assert.equal((await git(e.root, 'worktree', 'list')).includes(m.runId), false);
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun with a missing repo removes the record and says so', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const missing = path.join(e.home, 'moved-away');
    await fs.writeFile(path.join(e.dir(m), 'run.json'), JSON.stringify({ ...m, repoRoot: missing }));
    e.stepTerminal(m);
    assert.equal(
      await del(e, m),
      `deleted run ${m.runId}: 1 terminal(s); repo ${missing} not found, worktree ${m.worktree} left as is; kept branch ${m.branch}`,
    );
    assert.equal(await exists(e.dir(m)), false);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun never touches a terminal named like the driver without the run label', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    e.deps.hc.add({ name: m.driver, labels: {} });
    assert.equal(await del(e, m), line(m, 0));
    assert.equal(e.deps.hc.terminals.get(m.driver)?.state, 'live');
    assert.equal(e.deps.hc.calls.some((c) => c[0] === 'kill'), false);
  } finally {
    await e.cleanup();
  }
});

// a run's Herdr space starts a shell in the worktree that carries no percolator label; on Windows it holds the folder
test('deleteRun ends live terminals inside the worktree, and only those', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const shell = e.deps.hc.add({ name: 'space-shell', cwd: m.worktree, labels: { 'herdr.space': 's1' } });
    const deeper = e.deps.hc.add({ name: 'editor', cwd: path.join(m.worktree, 'src') });
    e.deps.hc.add({ name: 'repo-shell', cwd: e.root });
    e.deps.hc.add({ name: 'sibling', cwd: `${m.worktree}-other` });
    assert.equal(await del(e, m), line(m, 2));
    for (const t of [shell, deeper]) {
      assert.ok(e.deps.hc.calls.some((c) => c[0] === 'kill' && c[1] === t.address), `${t.name} was not ended`);
    }
    assert.deepEqual([...e.deps.hc.terminals.keys()], ['repo-shell', 'sibling']);
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun refuses to run from a terminal inside the worktree', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    e.deps.selfTerminal = e.deps.hc.add({ name: 'space-shell', cwd: m.worktree }).address;
    await assert.rejects(del(e, m), {
      message: `run ${m.runId}: this terminal belongs to the run; run perc delete ${m.runId} from another terminal`,
    });
    assert.equal(e.deps.hc.calls.some((c) => c[0] === 'kill'), false);
    assert.equal(await exists(e.dir(m)), true);
  } finally {
    await e.cleanup();
  }
});

test('planDelete reports ticket, status and dirty worktree', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.writeFile(path.join(e.dir(m), 'issue.json'), JSON.stringify({ title: 'Fix the thing' }));
    const clean = await planDelete(m.runId, e.deps);
    assert.deepEqual(clean.ticket, { ref: m.ticket, title: 'Fix the thing' });
    assert.equal(clean.status, 'running');
    assert.deepEqual(clean.worktree, { path: m.worktree, state: 'clean' });
    await fs.writeFile(path.join(m.worktree, 'x.txt'), 'x');
    assert.equal((await planDelete(m.runId, e.deps)).worktree?.state, 'dirty');
    await removeWorktree({ repoRoot: m.repoRoot, dir: m.worktree, force: true });
    assert.equal((await planDelete(m.runId, e.deps)).worktree?.state, 'gone');
  } finally {
    await e.cleanup();
  }
});

// nodeTest, not the suite's test: it mocks readdir on the fs/promises object src shares, which would catch the concurrent
// tests' calls too; a plain node:test test never overlaps the suite.
nodeTest("planDelete never lists Claude's session logs", async (t) => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'completed';
      s.history.push({ stepId: 'intake', attempt: 1, startedAt: NOW.toISOString(), endedAt: NOW.toISOString(), status: 'pass', outputs: {} });
    });
    // intake as a claude agent step that recorded a session
    const graph = path.join(e.dir(m), 'graph.json');
    const g = JSON.parse(await fs.readFile(graph, 'utf8')) as { steps: { id: string; kind: string }[] };
    for (const st of g.steps) if (st.id === 'intake') st.kind = 'agent';
    await fs.writeFile(graph, JSON.stringify(g));
    const attempt = path.join(e.dir(m), 'steps', 'intake', '1');
    await fs.mkdir(attempt, { recursive: true });
    await fs.writeFile(path.join(attempt, 'sessions.json'), JSON.stringify([{ id: '00000000-0000-4000-8000-000000000001', at: '' }]));
    await fs.mkdir(path.join(e.home, '.claude', 'projects', 'p'), { recursive: true });
    const claude = path.join(e.home, '.claude');
    const readdir = t.mock.method(fsp, 'readdir');
    const plan = await planDelete(m.runId, e.deps);
    assert.equal(plan.status, 'completed');
    assert.deepEqual(
      readdir.mock.calls.map((c) => String(c.arguments[0])).filter((d) => d.startsWith(claude)),
      [],
    );
  } finally {
    await e.cleanup();
  }
});

test('planDelete of an unknown id', async () => {
  const e = await setup();
  try {
    await assert.rejects(planDelete('nope', e.deps), { message: 'no run nope; perc status lists runs' });
  } finally {
    await e.cleanup();
  }
});

test('isFinished is true only for completed and failed', () => {
  for (const s of ['completed', 'failed'] as const) assert.equal(isFinished(s), true);
  for (const s of ['running', 'waiting', 'paused', 'unreadable'] as const) assert.equal(isFinished(s), false);
});

test('deleteRun removes a worktree dir that git no longer lists', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await removeWorktree({ repoRoot: m.repoRoot, dir: m.worktree, force: true });
    await fs.mkdir(m.worktree, { recursive: true });
    await fs.writeFile(path.join(m.worktree, 'left.txt'), 'x');
    assert.equal(await del(e, m), line(m, 0));
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun refuses a live foreground lock even when an unlabelled terminal has the driver name', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    e.deps.hc.add({ name: m.driver, labels: {} });
    await writeLock(e, m, os.hostname());
    await assert.rejects(del(e, m), {
      message: `run ${m.runId} is being driven by process 4242; stop it (Ctrl-C) and run perc delete ${m.runId} again`,
    });
    assert.equal(await exists(m.worktree), true);
    assert.equal(await exists(e.dir(m)), true);
    assert.equal(e.deps.hc.calls.some((c) => c[0] === 'kill'), false);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun names the run and what to do when hc fails', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const plan = await planDelete(m.runId, e.deps);
    const fail = async (): Promise<never> => {
      throw new Error('hc: cannot reach herdr');
    };
    e.deps.hc.get = fail;
    e.deps.hc.list = fail;
    await assert.rejects(deleteRun(plan, e.deps), {
      message: `run ${m.runId}: hc: cannot reach herdr; start herdr and run perc delete ${m.runId} again`,
    });
    assert.equal(await exists(e.dir(m)), true);
  } finally {
    await e.cleanup();
  }
});

test('deleteRun finishes when the repo is no longer a git repo and the worktree is gone', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const plain = path.join(e.home, 'plain');
    await fs.mkdir(plain);
    await fs.writeFile(path.join(e.dir(m), 'run.json'), JSON.stringify({ ...m, repoRoot: plain, worktree: path.join(plain, '.worktrees', m.runId) }));
    assert.equal(
      await del(e, m),
      `deleted run ${m.runId}: 0 terminal(s), worktree already removed; repo ${plain} is not a git repo, nothing to prune; kept branch ${m.branch}`,
    );
    assert.equal(await exists(e.dir(m)), false);
  } finally {
    await e.cleanup();
  }
});

for (const self of ['driver', 'step'] as const) {
  test(`deleteRun refuses to run from the run's own ${self} terminal`, async () => {
    const e = await setup();
    try {
      const m = await e.prepare();
      const t =
        self === 'driver'
          ? e.deps.hc.add({ name: m.driver, labels: { 'percolator.run': m.runId, 'percolator.role': 'driver' } })
          : e.deps.hc.add({ name: `${m.runId}-plan`, labels: { 'percolator.run': m.runId, 'percolator.step': 'plan' } });
      e.deps.selfTerminal = t.address;
      await assert.rejects(del(e, m), {
        message: `run ${m.runId}: this terminal belongs to the run; run perc delete ${m.runId} from another terminal`,
      });
      assert.equal(e.deps.hc.calls.some((c) => c[0] === 'kill'), false);
      assert.equal(await exists(e.dir(m)), true);
    } finally {
      await e.cleanup();
    }
  });
}

test('deleteRun removes a worktree whose .git is gone, and planDelete shows it as unknown', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.rm(path.join(m.worktree, '.git'));
    const plan = await planDelete(m.runId, e.deps);
    assert.deepEqual(plan.worktree, { path: m.worktree, state: 'unknown' });
    assert.equal(await deleteRun(plan, e.deps), line(m, 0));
    await assertDeleted(e, m);
    assert.doesNotMatch(await git(e.root, 'worktree', 'list', '--porcelain'), new RegExp(m.runId));
  } finally {
    await e.cleanup();
  }
});

test('deleteRun removes the worktree dir when the repo is no longer a git repo', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const plain = path.join(e.home, 'plain');
    const worktree = path.join(plain, '.worktrees', m.runId);
    await fs.mkdir(worktree, { recursive: true });
    await fs.writeFile(path.join(worktree, 'left.txt'), 'x');
    await fs.writeFile(path.join(e.dir(m), 'run.json'), JSON.stringify({ ...m, repoRoot: plain, worktree }));
    assert.equal(
      await del(e, m),
      `deleted run ${m.runId}: 0 terminal(s), worktree ${worktree}; repo ${plain} is not a git repo, nothing to prune; kept branch ${m.branch}`,
    );
    assert.equal(await exists(worktree), false);
    assert.equal(await exists(e.dir(m)), false);
  } finally {
    await e.cleanup();
  }
});

test('deleteIds reports each unknown id on stderr, deletes the rest, and returns 1', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    let err = '';
    const code = await deleteIds(['nope-1', m.runId, 'nope-2'], true, e.deps, { stderr: (s) => (err += s) });
    assert.equal(code, 1);
    assert.equal(err, 'no run nope-1; perc status lists runs\nno run nope-2; perc status lists runs\n');
    await assertDeleted(e, m);
  } finally {
    await e.cleanup();
  }
});

test("deleteRun of an event run removes its worktree and keeps its PR's layer branch", async () => {
  const e = await setup();
  try {
    await e.writeConfig([
      '    pipelines:',
      '      feature:',
      '        outputs: { plan: [layers] }',
      '        stack: { on: { merged: stack-restack } }',
      '      stack-restack:',
      '        stages: [intake, deliver]',
      '        exit: none',
      '        inputs: { pr: { required: true } }',
    ].join('\n'));
    const parent = await prepareRun({ ticket: '#5', pipeline: 'feature', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
    await e.edit(parent, (s) => (s.status = 'completed'));
    const layer = `percolator/${parent.runId}-l1`;
    await git(e.root, 'branch', layer);
    await fs.writeFile(path.join(e.dir(parent), 'stack.json'), JSON.stringify({
      version: 2, parent: parent.runId, pipeline: 'feature', ticket: parent.ticket!, issue: 5, repo: parent.repo, base: 'main', followed: true,
      prs: [{ k: 1, title: 'T1', branch: layer, criteria: [], number: 11, url: 'https://github.com/o/r/pull/11', state: 'ready' }],
    } satisfies StackFile));
    const m = await prepareRun(
      { ticket: '#5', pipeline: 'stack-restack', inputs: { pr: 'https://github.com/o/r/pull/11' }, repoDir: e.root, configFile: e.configFile, profile: 'work' },
      e.deps,
    );
    assert.equal(await del(e, m), `deleted run ${m.runId}: 0 terminal(s), worktree ${m.worktree}; kept branch ${layer}`);
    await assertDeleted(e, m);
    assert.match(await git(e.root, 'show-ref', '--verify', `refs/heads/${layer}`), new RegExp(`refs/heads/${layer}$`));
  } finally {
    await e.cleanup();
  }
});

describe('deleting a stack parent', { concurrency: true }, () => {
  const stackFile = (m: RunMeta, states: ('draft' | 'ready' | 'merged' | 'closed')[]): StackFile => ({
    version: 2, parent: m.runId, pipeline: 'feature', ticket: m.ticket ?? '#5', issue: 5, repo: m.repo, base: 'main', followed: true,
    prs: states.map((state, i) => ({
      k: i + 1, title: `T${i + 1}`, branch: `percolator/${m.runId}-l${i + 1}`, criteria: [],
      number: 11 + i, url: `https://github.com/o/r/pull/${11 + i}`, state,
    })),
  });

  function capture(e: Env): void {
    const lines: string[] = [];
    captured.set(e.deps, lines);
    e.deps.out = (l: string) => void lines.push(l);
  }

  async function finishedStack(e: Env, states: ('draft' | 'ready' | 'merged' | 'closed')[], over: Partial<StackFile> = {}): Promise<RunMeta> {
    capture(e);
    const m = await e.prepare();
    await e.edit(m, (s) => (s.status = 'completed'));
    await fs.writeFile(path.join(e.dir(m), 'stack.json'), JSON.stringify({ ...stackFile(m, states), ...over }));
    return m;
  }

  const captured = new WeakMap<object, string[]>();
  const outLines = (e: Env): string[] => captured.get(e.deps) ?? [];
  const io = () => {
    const o = { err: '', stderr: (s: string) => void (o.err += s) };
    return o;
  };

  nodeTest('deleteFinished keeps a run whose stack has open PRs and says so', async () => {
    const e = await setup();
    try {
      const m = await finishedStack(e, ['merged', 'draft', 'ready']);
      assert.equal(await deleteFinished(true, e.deps, io()), 0);
      assert.ok(outLines(e).includes(`kept run ${m.runId}: its stack has open PRs (#12, #13); perc delete ${m.runId} to delete it anyway`));
      assert.equal(await exists(e.dir(m)), true);
      assert.equal(await exists(m.worktree), true);
    } finally {
      await e.cleanup();
    }
  });

  nodeTest('deleteFinished deletes a run whose stack is all merged or closed, or no longer followed', async () => {
    const e = await setup();
    try {
      const m = await finishedStack(e, ['merged', 'closed']);
      assert.equal(await deleteFinished(true, e.deps, io()), 0);
      await assertDeleted(e, m);
      const f = await finishedStack(e, ['draft'], { followed: false });
      assert.equal(await deleteFinished(true, e.deps, io()), 0);
      await assertDeleted(e, f);
    } finally {
      await e.cleanup();
    }
  });

  nodeTest('deleteFinished treats a broken stack.json as no open PRs', async () => {
    const e = await setup();
    try {
      const m = await e.prepare();
      await e.edit(m, (s) => (s.status = 'completed'));
      await fs.writeFile(path.join(e.dir(m), 'stack.json'), '{"version": 1, "prs": [');
      assert.equal(await deleteFinished(true, e.deps, io()), 0);
      await assertDeleted(e, m);
    } finally {
      await e.cleanup();
    }
  });

  nodeTest('deleteIds deletes a run with open stack PRs and says its stack is no longer followed', async () => {
    const e = await setup();
    try {
      const m = await finishedStack(e, ['draft', 'ready']);
      assert.equal(await deleteIds([m.runId], true, e.deps, io()), 0);
      assert.ok(outLines(e).includes(`run ${m.runId}'s stack (#11, #12) is no longer followed by perc watch`));
      await assertDeleted(e, m);
    } finally {
      await e.cleanup();
    }
  });

  nodeTest('deleteFinished leaves the PR descriptions of a kept stack', async () => {
    const e = await setup();
    try {
      const m = await finishedStack(e, ['draft']);
      await fs.mkdir(path.join(e.dir(m), 'stack-prs'));
      await fs.writeFile(path.join(e.dir(m), 'stack-prs', '11.md'), 'description');
      assert.equal(await deleteFinished(true, e.deps, io()), 0);
      assert.equal(await fs.readFile(path.join(e.dir(m), 'stack-prs', '11.md'), 'utf8'), 'description');
    } finally {
      await e.cleanup();
    }
  });

  nodeTest('deleteFinished deletes a run whose open-looking stack PRs the watcher saw merged or closed', async () => {
    const e = await setup();
    try {
      const m = await finishedStack(e, ['draft', 'ready']);
      const view = (state: string) => ({ state, isDraft: false, baseRefName: 'main', headRefName: 'b', headRefOid: 'h', mergeable: 'MERGEABLE', url: 'u' });
      await fs.writeFile(path.join(e.dir(m), 'stack-seen.json'), JSON.stringify({
        version: 1, at: new Date().toISOString(), issueState: 'OPEN', pending: [], prs: { 11: view('MERGED'), 12: view('CLOSED') },
      }));
      assert.equal(await deleteFinished(true, e.deps, io()), 0);
      await assertDeleted(e, m);
    } finally {
      await e.cleanup();
    }
  });
});

end();
