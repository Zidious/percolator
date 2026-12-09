import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { loadState, saveState } from '../../src/engine/state.ts';
import { readRunMeta } from '../../src/run/meta.ts';
import { writeStack } from '../../src/stack/file.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { readRunGraph, toRunGraph } from '../../src/run/graph-file.ts';
import { validate } from '../../src/validate.ts';
import { launchDriver, prepareRun, worktreeIn } from '../../src/run/prepare.ts';
import type { DriverDeps } from '../../src/run/prepare.ts';
import { FakeHerdrApp } from '../helpers/fake-app.ts';
import { FakeGh } from '../helpers/fake-gh.ts';
import { FakeGhStack } from '../helpers/fake-gh-stack.ts';
import { FakeHc } from '../helpers/fake-hc.ts';
import { fakeRunDir } from '../helpers/fake-run.ts';
import { git } from '../helpers/git-repo.ts';
import { ENTRY, NOW, setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';

type Env = RunEnv;
const setup = () => setupRunEnv();

const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

async function assertNothingCreated(e: Env): Promise<void> {
  assert.equal(await exists(path.join(e.home, '.percolator', 'runs')), false);
  assert.equal(await exists(path.join(e.root, '.worktrees')), false);
  assert.deepEqual(e.deps.app.calls, []);
}

describe('prepareRun', { concurrency: true }, () => {
  test('prepareRun creates worktree, space, run.json and state', async () => {
    const e = await setup();
    try {
      const meta = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      assert.match(meta.runId, /^t5-20260304-050607-[0-9a-f]{4}$/);
      const worktree = path.join(e.root, '.worktrees', meta.runId);
      const dir = path.join(e.home, '.percolator', 'runs', meta.runId);
      const expected: RunMeta = {
        version: 2,
        runId: meta.runId,
        pipeline: 'feature',
        inputs: {},
        ticket: 'github.com/o/r#5',
        repo: 'github.com/o/r',
        issue: 5,
        repoRoot: e.root,
        configFile: e.configFile,
        profile: 'work',
        worktree,
        branch: `percolator/${meta.runId}`,
        base: 'origin/main',
        space: 'space-1',
        keepTerminals: false,
        driver: meta.driver,
        createdAt: NOW.toISOString(),
      };
      assert.deepEqual(meta, expected);
      assert.deepEqual(await readRunMeta(dir), expected);
      assert.equal(await git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), `percolator/${meta.runId}`);
      // the in-repo worktree folder is kept out of git without changing any tracked file
      assert.doesNotMatch(await git(e.root, 'status', '--porcelain', '--untracked-files=all'), /\.worktrees/);
      assert.deepEqual(e.deps.app.calls, [[`r #5 · ${meta.runId.slice(-4)}`, worktree]]);
      assert.equal(await fs.readFile(path.join(dir, 'grounds', 'team', 'policies', 'sdlc.md'), 'utf8'), 'be careful\n');
      const state = await loadState(dir);
      assert.match(state.graphFingerprint!, /^[0-9a-f]{64}$/);
      assert.equal(state.cursor, 0);
      assert.equal(state.status, 'running');
      assert.equal(state.ticket, 'github.com/o/r#5');
      assert.deepEqual(state.groundVersions, { team: 'local' });
    } finally {
      await e.cleanup();
    }
  });

  test('prepareRun follows the runtime block: worktree_root, base, keep_terminals, space: false', async () => {
    const e = await setup();
    try {
      await e.writeConfig(
        '    runtime: { worktree_root: ~/wt, base: main, keep_terminals: true, space: false }',
      );
      const meta = await prepareRun({ ticket: 'o/r#9', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      assert.equal(meta.worktree, path.join(e.home, 'wt', 'r', meta.runId));
      assert.equal(meta.base, 'main');
      assert.equal(meta.keepTerminals, true);
      assert.equal('space' in meta, false);
      assert.deepEqual(e.deps.app.calls, []);
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), `percolator/${meta.runId}`);
    } finally {
      await e.cleanup();
    }
  });

  test('a relative worktree_root resolves against the config dir', async () => {
    const e = await setup();
    try {
      await e.writeConfig('    runtime: { worktree_root: wt }');
      const meta = await prepareRun({ ticket: 'o/r#9', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      assert.equal(meta.worktree, path.join(path.dirname(e.configFile), 'wt', 'r', meta.runId));
      assert.equal(path.isAbsolute(meta.worktree), true);
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), `percolator/${meta.runId}`);
    } finally {
      await e.cleanup();
    }
  });

  test('a config error creates nothing', async () => {
    const e = await setup();
    try {
      await e.writeConfig('    runtime: { bogus: true }');
      await assert.rejects(
        prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps),
        /bogus/,
      );
      await assertNothingCreated(e);
    } finally {
      await e.cleanup();
    }
  });

  test('#5 without a GitHub origin gives the ticket message and creates nothing', async () => {
    const e = await setup();
    try {
      await git(e.root, 'remote', 'remove', 'origin');
      await assert.rejects(
        prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps),
        { message: 'ticket "#5" needs a repository: run inside a clone with a GitHub origin, or use owner/repo#123' },
      );
      await assertNothingCreated(e);
    } finally {
      await e.cleanup();
    }
  });

  test('a detached HEAD with no origin/HEAD is refused before anything is created', async () => {
    const e = await setup();
    try {
      await git(e.root, 'remote', 'remove', 'origin');
      await git(e.root, 'checkout', '--quiet', '--detach');
      await assert.rejects(
        prepareRun({ ticket: 'o/r#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps),
        { message: 'cannot detect a base branch (HEAD is detached); set runtime.base in profile "work"' },
      );
      await assertNothingCreated(e);
    } finally {
      await e.cleanup();
    }
  });

  test('a path-like or invalid ticket ref is refused before anything is created', async () => {
    const e = await setup();
    try {
      for (const ticket of ['o/..#1', 'o/..\\..\\..\\..\\Temp#1', '-x/r#1', '#0']) {
        await assert.rejects(
          prepareRun({ ticket, repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps),
          { message: `cannot read ticket "${ticket}": use #123, owner/repo#123 or an issue URL` },
          ticket,
        );
        await assertNothingCreated(e);
      }
    } finally {
      await e.cleanup();
    }
  });

  test("a ticket in another repo than the clone's origin is refused before anything is created", async () => {
    const e = await setup();
    try {
      await assert.rejects(
        prepareRun({ ticket: 'other/x#3', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps),
        {
          message:
            "ticket github.com/other/x#3 is in other/x, but this clone's origin is o/r; run perc in a clone of other/x or pass --repo <dir>",
        },
      );
      await assertNothingCreated(e);
    } finally {
      await e.cleanup();
    }
  });

  test('the origin check ignores the host and case, so an ssh host alias still passes', async () => {
    const e = await setup();
    try {
      await git(e.root, 'remote', 'set-url', 'origin', 'git@gh-work:O/R.git');
      await e.writeConfig('    runtime: { base: main }');
      const meta = await prepareRun({ ticket: 'o/r#4', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      assert.equal(meta.ticket, 'github.com/o/r#4');
    } finally {
      await e.cleanup();
    }
  });

  test('worktreeIn refuses a worktree that would leave its root', () => {
    const root = path.resolve('/wt');
    assert.equal(worktreeIn(root, 'r', 't1-x'), path.join(root, 'r', 't1-x'));
    for (const repoName of ['..', path.join('..', '..', 'Temp'), path.resolve('/elsewhere')]) {
      assert.throws(() => worktreeIn(root, repoName, 't1-x'), {
        message: `repository name "${repoName}" would put the worktree outside ${root}`,
      });
    }
  });

  test('space failure names the fix', async () => {
    const e = await setup();
    try {
      e.deps.app.fail('herdr-app space.new failed: connection refused');
      await assert.rejects(
        prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps),
        {
          message:
            'herdr-app space.new failed: connection refused; start the Herdr app or set runtime.space: false in profile "work"',
        },
      );
      assert.equal(await exists(path.join(e.home, '.percolator', 'runs')), false);
      const worktree = e.deps.app.calls[0]![1];
      const runId = path.basename(worktree);
      assert.match(runId, /^t5-20260304-050607-[0-9a-f]{4}$/);
      assert.equal(await exists(worktree), false);
      const listed = await git(e.root, 'worktree', 'list', '--porcelain');
      assert.equal(listed.includes(runId), false, listed);
      assert.equal(await git(e.root, 'branch', '--list', `percolator/${runId}`), '');
    } finally {
      await e.cleanup();
    }
  });

  const meta =(o: Partial<RunMeta> = {}): RunMeta => ({
    version: 2,
    runId: 't5-20260304-050607-ab12',
    pipeline: 'feature',
    inputs: {},
    ticket: 'github.com/o/r#5',
    repo: 'github.com/o/r',
    issue: 5,
    repoRoot: path.resolve('/r'),
    configFile: path.resolve('/c.yaml'),
    profile: 'work',
    worktree: path.resolve('/w'),
    branch: 'percolator/t5-20260304-050607-ab12',
    base: 'origin/main',
    space: 'space-1',
    keepTerminals: false,
    driver: 't5_driver_a0_abcd',
    createdAt: NOW.toISOString(),
    ...o,
  });

  const launchDeps = (hc: FakeHc): DriverDeps => ({
    hc,
    app: new FakeHerdrApp(),
    gh: new FakeGh(),
    ghStack: new FakeGhStack(),
    home: path.resolve('/home'),
    env: {},
    out: () => {},
    entry: ENTRY,
  });

  test("launchDriver argv and labels: the driver stays out of the run's Herdr space", async () => {
    const hc = new FakeHc();
    const m = meta();
    assert.equal(await launchDriver(m, launchDeps(hc)), m.driver);
    assert.deepEqual(hc.calls, [
      ['get', m.driver],
      [
        'run',
        {
          name: m.driver,
          cwd: m.worktree,
          argv: [process.execPath, ENTRY, 'drive', m.runId],
          labels: { 'percolator.run': m.runId, 'percolator.role': 'driver' },
          outliveParent: true,
        },
      ],
    ]);
  });

  test('launchDriver refuses a live driver', async () => {
    const hc = new FakeHc();
    const m = meta();
    hc.add({ name: m.driver, labels: { 'percolator.run': m.runId, 'percolator.role': 'driver' } });
    await assert.rejects(launchDriver(m, launchDeps(hc)), {
      message: `run ${m.runId} is already being driven by terminal ${m.driver}`,
    });
    assert.deepEqual(hc.calls, [['get', m.driver]]);
  });

  test('launchDriver removes a finished driver of this run, then relaunches', async () => {
    const hc = new FakeHc();
    const m = meta();
    hc.add({ name: m.driver, state: 'finished', labels: { 'percolator.run': m.runId } });
    await launchDriver(m, launchDeps(hc));
    assert.deepEqual(
      hc.calls.map((c) => c[0]),
      ['get', 'rm', 'run'],
    );
    assert.equal(hc.terminals.get(m.driver)!.state, 'live');
  });

  test('launchDriver refuses a terminal of another run, or unlabelled, and never removes it', async () => {
    const m = meta();
    for (const [labels, shown] of [
      [{ 'percolator.run': 'other-run' }, 'other-run'],
      [{}, 'none'],
    ] as const) {
      for (const state of ['live', 'finished'] as const) {
        const hc = new FakeHc();
        hc.add({ name: m.driver, state, labels });
        await assert.rejects(launchDriver(m, launchDeps(hc)), {
          message: `terminal ${m.driver} is not part of run ${m.runId} (percolator.run=${shown}); remove it with hc rm or rename it, then resume`,
        });
        assert.deepEqual(hc.calls, [['get', m.driver]]);
      }
    }
  });

  test('prepare writes graph.json matching the run\'s graph', async () => {
    const e = await setup();
    try {
      const meta = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      const dir = path.join(e.home, '.percolator', 'runs', meta.runId);
      const v = await validate({ configFile: e.configFile, cwd: e.root, home: e.home, profile: 'work' });
      assert.deepEqual(await readRunGraph(dir), toRunGraph(v.graph));
    } finally {
      await e.cleanup();
    }
  });

  const PIPELINES = [
    '    pipelines:',
    '      dd-alert:',
    '        stages: [intake, triage, deliver]',
    '        exit: pr',
    '        ticket: none',
    '        inputs:',
    '          alert_url: { required: true }',
    '        bindings:',
    '          triage: { command: [echo, triage] }',
    '      hotfix:',
    '        stages: [intake, implement, deliver]',
    '        exit: pr',
    '        ticket: optional',
    '        bindings:',
    '          implement: { command: [echo, implement] }',
  ].join('\n');

  test('a ticketless run is prepared from inputs', async () => {
    const e = await setup();
    try {
      await e.writeConfig(PIPELINES);
      const meta = await prepareRun(
        { pipeline: 'dd-alert', inputs: { alert_url: 'https://dd/x?a=b' }, repoDir: e.root, configFile: e.configFile, profile: 'work' },
        e.deps,
      );
      assert.match(meta.runId, /^dd-alert-20260304-050607-[0-9a-f]{4}$/);
      assert.equal(meta.branch, `percolator/${meta.runId}`);
      assert.equal('ticket' in meta, false);
      assert.equal('issue' in meta, false);
      assert.equal(meta.pipeline, 'dd-alert');
      assert.deepEqual(meta.inputs, { alert_url: 'https://dd/x?a=b' });
      assert.equal(meta.repo, 'github.com/o/r');
      const dir = path.join(e.home, '.percolator', 'runs', meta.runId);
      assert.deepEqual(await readRunMeta(dir), meta);
      assert.deepEqual(e.deps.app.calls, [[`r dd-alert · ${meta.runId.slice(-4)}`, meta.worktree]]);
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), meta.branch);
      assert.equal((await loadState(dir)).ticket, undefined);
      // nothing on GitHub is read for a run without a ticket
      assert.deepEqual(e.deps.gh.calls, []);
    } finally {
      await e.cleanup();
    }
  });

  test("a clone whose origin is an ssh host alias names the repository on the alias's real host", async () => {
    const e = await setup();
    try {
      await e.writeConfig(PIPELINES);
      await git(e.root, 'remote', 'set-url', 'origin', 'git@gh-work:o/r.git');
      const asked: string[] = [];
      const deps = { ...e.deps, sshHostname: async (h: string) => (asked.push(h), h === 'gh-work' ? 'github.com' : undefined) };
      const at = { repoDir: e.root, configFile: e.configFile, profile: 'work', base: 'main' };
      const ticketless = await prepareRun({ ...at, pipeline: 'dd-alert', inputs: { alert_url: 'https://dd/x' } }, deps);
      assert.equal(ticketless.repo, 'github.com/o/r');
      const bare = await prepareRun({ ...at, pipeline: 'hotfix', ticket: '#5' }, deps);
      assert.equal(bare.repo, 'github.com/o/r');
      assert.equal(bare.ticket, 'github.com/o/r#5');
      assert.deepEqual([...new Set(asked)], ['gh-work']);
    } finally {
      await e.cleanup();
    }
  });

  test('a ticket on a profile with several pipelines picks the pipeline its label names', async () => {
    const e = await setup();
    try {
      await e.writeConfig(PIPELINES);
      e.deps.gh.addIssue('github.com/o/r', 5, { labels: ['pipeline:hotfix'] });
      const meta = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      assert.equal(meta.pipeline, 'hotfix');
      assert.match(meta.runId, /^t5-hotfix-20260304-050607-[0-9a-f]{4}$/);
      assert.deepEqual(e.deps.gh.calls.filter((c) => c.method === 'issue').map((c) => c.args), [['github.com/o/r', 5]]);
    } finally {
      await e.cleanup();
    }
  });

  test('a second live run on a ticket is refused', async () => {
    const e = await setup();
    try {
      const first = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      const before = await git(e.root, 'worktree', 'list', '--porcelain');
      await assert.rejects(prepareRun({ ticket: 'o/r#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps), {
        message: `ticket github.com/o/r#5 already has a live run ${first.runId} (pipeline feature, running); finish or delete it first (perc delete ${first.runId})`,
      });
      assert.equal(await git(e.root, 'worktree', 'list', '--porcelain'), before);
      assert.equal(e.deps.app.calls.length, 1);
      assert.deepEqual(await fs.readdir(path.join(e.home, '.percolator', 'runs')), [first.runId]);
    } finally {
      await e.cleanup();
    }
  });

  test('a run on a ticket whose only run completed is allowed', async () => {
    const e = await setup();
    try {
      const first = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      const dir = path.join(e.home, '.percolator', 'runs', first.runId);
      await saveState(dir, { ...(await loadState(dir)), status: 'completed' });
      const second = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      assert.notEqual(second.runId, first.runId);
    } finally {
      await e.cleanup();
    }
  });

  test('a linked child run is exempt from its parent and siblings, and keeps a given run id', async () => {
    const e = await setup();
    try {
      const parent = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      const child = await prepareRun(
        { ticket: '#5', runId: `${parent.runId}-s1`, parent: parent.runId, repoDir: e.root, configFile: e.configFile, profile: 'work' },
        e.deps,
      );
      assert.equal(child.runId, `${parent.runId}-s1`);
      assert.equal(child.parent, parent.runId);
      const sibling = await prepareRun(
        { ticket: '#5', runId: `${parent.runId}-s2`, parent: parent.runId, repoDir: e.root, configFile: e.configFile, profile: 'work' },
        e.deps,
      );
      assert.equal(sibling.parent, parent.runId);
    } finally {
      await e.cleanup();
    }
  });

  test('prepareRun records the trigger that started the run in run.json', async () => {
    const e = await setup();
    try {
      const trigger = { kind: 'label', detail: 'ready' } as const;
      const meta = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work', trigger }, e.deps);
      assert.deepEqual(meta.trigger, trigger);
      assert.deepEqual((await readRunMeta(path.join(e.home, '.percolator', 'runs', meta.runId))).trigger, trigger);
    } finally {
      await e.cleanup();
    }
  });

  const STACKING = ['    pipelines:', '      feature:', '        outputs: { plan: [layers] }', '        stack: { base: develop }'].join('\n');

  test('stack.base is the base a stacking run works from', async () => {
    const e = await setup();
    try {
      await e.writeConfig(STACKING);
      await git(e.root, 'branch', 'develop');
      const meta = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      assert.equal(meta.base, 'develop');
      // an explicit base still wins
      const dir = path.join(e.home, '.percolator', 'runs', meta.runId);
      await saveState(dir, { ...(await loadState(dir)), status: 'completed' });
      const explicit = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work', base: 'main' }, e.deps);
      assert.equal(explicit.base, 'main');
    } finally {
      await e.cleanup();
    }
  });

  test('a stacking pipeline without gh stack is refused before any worktree exists', async () => {
    const e = await setup();
    try {
      await e.writeConfig(STACKING);
      (e.deps.ghStack as FakeGhStack).installed = undefined;
      await assert.rejects(prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps), {
        message: 'pipeline "feature" opens stacked PRs, which needs gh stack 0.3.0 or later, but it is not installed; run: gh extension install github/gh-stack',
      });
      assert.equal(await exists(path.join(e.root, '.worktrees')), false);
    } finally {
      await e.cleanup();
    }
  });

  test('a stacking run records its graph with stack-init after plan and stack-open before deliver', async () => {
    const e = await setup();
    try {
      await e.writeConfig(STACKING);
      await git(e.root, 'branch', 'develop');
      const meta = await prepareRun({ ticket: '#5', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
      const ids = (await readRunGraph(path.join(e.home, '.percolator', 'runs', meta.runId)))!.steps.map((s) => s.id);
      assert.deepEqual([ids[ids.indexOf('plan') + 1], ids[ids.indexOf('deliver') - 1]], ['stack-init', 'stack-open']);
    } finally {
      await e.cleanup();
    }
  });

  const EVENTS = [
    '    pipelines:',
    '      feature:',
    '        outputs: { plan: [layers] }',
    '        stack: { on: { merged: stack-restack } }',
    '      stack-restack:',
    '        stages: [intake, deliver]',
    '        exit: none',
    '        inputs: { pr: { required: true } }',
  ].join('\n');

  /**
   * A completed stacking parent (its run dir only) whose stack has three layers: layer k is PR #(10+k) on
   * `percolator/<parent>-l<k>`, a local branch checked out nowhere (stack.open detached the parent's worktree).
   */
  async function completedStackParent(e: RunEnv, merged: number[] = []): Promise<{ parent: string; layer: (k: number) => string }> {
    await e.writeConfig(EVENTS);
    const parent = await fakeRunDir(e.home, { repoRoot: e.root, configFile: e.configFile });
    const layer = (k: number): string => `percolator/${parent.runId}-l${k}`;
    for (const k of [1, 2, 3]) await git(e.root, 'branch', layer(k));
    const dir = path.join(e.home, '.percolator', 'runs', parent.runId);
    await writeStack(dir, {
      version: 2, parent: parent.runId, pipeline: 'feature', ticket: parent.ticket!, issue: 5, repo: parent.repo, base: 'main', followed: true,
      prs: [1, 2, 3].map((k) => ({
        k, title: `Layer ${k}`, branch: layer(k), criteria: [], number: 10 + k, url: `https://github.com/o/r/pull/${10 + k}`,
        state: merged.includes(k) ? ('merged' as const) : k === 1 ? ('ready' as const) : ('draft' as const),
      })),
    });
    return { parent: parent.runId, layer };
  }

  const eventRun = (e: RunEnv, pr: number) =>
    prepareRun(
      { ticket: '#5', pipeline: 'stack-restack', inputs: { pr: `https://github.com/o/r/pull/${pr}` }, repoDir: e.root, configFile: e.configFile, profile: 'work' },
      e.deps,
    );

  test("an event pipeline run checks out its PR's layer branch, on the stack's base fetched first", async () => {
    const e = await setup();
    try {
      const { layer } = await completedStackParent(e);
      // only a fetch can bring origin/main back
      await git(e.root, 'update-ref', '-d', 'refs/remotes/origin/main');
      const meta = await eventRun(e, 12);
      assert.equal(meta.branch, layer(2));
      assert.equal(meta.base, 'origin/main');
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), layer(2));
      assert.equal(meta.worktree, path.join(e.root, '.worktrees', meta.runId));
      // no percolator/<run> branch of its own
      await assert.rejects(git(e.root, 'rev-parse', '--verify', `refs/heads/percolator/${meta.runId}`));
    } finally {
      await e.cleanup();
    }
  });

  test('an event run whose layer branch is checked out in a worktree that is not a run of perc is refused before anything is created', async () => {
    const e = await setup();
    try {
      const { parent, layer } = await completedStackParent(e);
      const dir = path.join(e.root, '.worktrees', 'by-hand');
      await git(e.root, 'worktree', 'add', dir, layer(2));
      // git names the worktree by its real path (macOS: /private/var for /var)
      const held = await fs.realpath(dir);
      await assert.rejects(eventRun(e, 12), {
        message: `PR #12's branch ${layer(2)} is checked out in worktree ${held}; detach it there (git -C ${held} checkout --detach), then start the run again`,
      });
      assert.deepEqual(await fs.readdir(path.join(e.home, '.percolator', 'runs')), [parent]);
      assert.deepEqual(await fs.readdir(path.join(e.root, '.worktrees')), ['by-hand']);
      assert.equal(await git(held, 'rev-parse', '--abbrev-ref', 'HEAD'), layer(2));
    } finally {
      await e.cleanup();
    }
  });

  /** A finished event run on PR `pr` whose worktree, at `<repo>/.worktrees/<run-id>`, still has `branch` checked out. */
  async function finishedEventRunOn(e: RunEnv, pr: number, branch: string, status: 'completed' | 'failed' | 'running' | 'paused' = 'completed'): Promise<string> {
    const runId = `t5-stack-restack-20260304-05060${pr % 10}-ab${pr}`;
    const ev = await fakeRunDir(
      e.home,
      { runId, pipeline: 'stack-restack', inputs: { pr: `https://github.com/o/r/pull/${pr}` }, repoRoot: e.root, configFile: e.configFile, branch },
      status,
    );
    await git(e.root, 'worktree', 'add', ev.worktree, branch);
    // git names the worktree by its real path (macOS: /private/var for /var)
    return fs.realpath(ev.worktree);
  }

  test("an event run detaches its layer branch from a finished event run's worktree, then checks it out", async () => {
    const e = await setup();
    try {
      const { layer } = await completedStackParent(e);
      const held = await finishedEventRunOn(e, 12, layer(2));
      const meta = await eventRun(e, 12);
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), layer(2));
      assert.equal(await git(held, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    } finally {
      await e.cleanup();
    }
  });

  test("an event run detaches every other layer branch of the stack from a finished perc run's worktree", async () => {
    const e = await setup();
    try {
      const { parent, layer } = await completedStackParent(e);
      // gh stack rebase rebases each branch in whatever worktree holds it
      const below = await finishedEventRunOn(e, 11, layer(1), 'failed');
      const above = path.join(e.root, '.worktrees', parent);
      await git(e.root, 'worktree', 'add', above, layer(3));
      const meta = await eventRun(e, 12);
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), layer(2));
      assert.equal(await git(below, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
      assert.equal(await git(above, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    } finally {
      await e.cleanup();
    }
  });

  test('an event run is refused when a live run of perc holds another layer branch of the stack', async () => {
    const e = await setup();
    try {
      const { layer } = await completedStackParent(e);
      // a run waiting at #13's promote gate is live, but blocks only #13
      const held = await finishedEventRunOn(e, 13, layer(3), 'running');
      const dir = path.join(e.home, '.percolator', 'runs', path.basename(held));
      await fs.writeFile(path.join(dir, 'stack-promote.json'), JSON.stringify({ number: 13, stepId: 'deliver' }));
      await fs.writeFile(path.join(dir, 'waiting.json'), JSON.stringify({ stepId: 'deliver', stepDir: path.join(dir, 'steps', 'deliver', '1'), since: 'x' }));
      await assert.rejects(eventRun(e, 12), {
        message: `PR #13's branch ${layer(3)} is checked out by live run ${path.basename(held)}; let it finish or perc delete ${path.basename(held)}, then start the run again`,
      });
      assert.equal(await git(held, 'rev-parse', '--abbrev-ref', 'HEAD'), layer(3));
    } finally {
      await e.cleanup();
    }
  });

  test("an event run is refused when a finished run's worktree that holds a layer branch has uncommitted changes", async () => {
    const e = await setup();
    try {
      const { layer } = await completedStackParent(e);
      const held = await finishedEventRunOn(e, 12, layer(2));
      await fs.writeFile(path.join(held, 'wip.txt'), 'x');
      const runId = path.basename(held);
      await assert.rejects(eventRun(e, 12), {
        message: `PR #12's branch ${layer(2)} is checked out in worktree ${held} of finished run ${runId}, which has uncommitted changes; commit or discard them there, then start the run again`,
      });
      assert.equal(await git(held, 'rev-parse', '--abbrev-ref', 'HEAD'), layer(2));
    } finally {
      await e.cleanup();
    }
  });

  test("an event run leaves a merged layer's branch where it is checked out", async () => {
    const e = await setup();
    try {
      const { layer } = await completedStackParent(e, [1]);
      const dir = path.join(e.root, '.worktrees', 'by-hand');
      await git(e.root, 'worktree', 'add', dir, layer(1));
      const meta = await eventRun(e, 12);
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), layer(2));
      assert.equal(await git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), layer(1));
    } finally {
      await e.cleanup();
    }
  });

  test('an event run is refused when its locked layer worktree is gone, and runs no git in it', async () => {
    const e = await setup();
    try {
      const { layer } = await completedStackParent(e);
      const held = await finishedEventRunOn(e, 12, layer(2));
      // a locked worktree survives git worktree prune once its directory is gone
      await git(e.root, 'worktree', 'lock', held);
      await fs.rm(held, { recursive: true, force: true });
      await assert.rejects(eventRun(e, 12), {
        message: `PR #12's branch ${layer(2)} is checked out in worktree ${held}; detach it there (git -C ${held} checkout --detach), then start the run again`,
      });
    } finally {
      await e.cleanup();
    }
  });

  test('an event run checks out a layer branch whose worktree was deleted by hand', async () => {
    const e = await setup();
    try {
      const { parent, layer } = await completedStackParent(e);
      const gone = path.join(e.root, '.worktrees', parent);
      await git(e.root, 'worktree', 'add', gone, layer(2));
      await fs.rm(gone, { recursive: true, force: true });
      const meta = await eventRun(e, 12);
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), layer(2));
    } finally {
      await e.cleanup();
    }
  });

  test('an event run whose layer branch is not in the clone is refused before anything is created', async () => {
    const e = await setup();
    try {
      const { parent, layer } = await completedStackParent(e);
      await git(e.root, 'branch', '-D', layer(2));
      await assert.rejects(eventRun(e, 12), {
        message: `PR #12's branch ${layer(2)} is not in ${e.root}; start the run from the clone that opened the stack`,
      });
      assert.deepEqual(await fs.readdir(path.join(e.home, '.percolator', 'runs')), [parent]);
    } finally {
      await e.cleanup();
    }
  });

  test('an event pipeline run for a PR no stack lists falls back to the usual base', async () => {
    const e = await setup();
    try {
      await completedStackParent(e);
      const meta = await prepareRun(
        { ticket: '#5', pipeline: 'stack-restack', inputs: { pr: 'https://github.com/o/r/pull/99' }, repoDir: e.root, configFile: e.configFile, profile: 'work' },
        e.deps,
      );
      assert.equal(meta.base, 'origin/main');
    } finally {
      await e.cleanup();
    }
  });

  /** A completed stacking parent (completedStackParent), and an event run for #12 waiting at its promote gate. */
  async function waitingAtPromote(e: RunEnv): Promise<{ waiting: string; layer: (k: number) => string }> {
    const { layer } = await completedStackParent(e);
    // a gate waits inside its step, so the run stays running
    const ev = await fakeRunDir(
      e.home,
      { runId: 't5-stack-restack-20260304-050607-ef01', pipeline: 'stack-restack', inputs: { pr: 'https://github.com/o/r/pull/12' }, repoRoot: e.root, configFile: e.configFile },
      'running',
    );
    const dir = path.join(e.home, '.percolator', 'runs', ev.runId);
    await fs.writeFile(path.join(dir, 'stack-promote.json'), JSON.stringify({ number: 12, stepId: 'deliver' }));
    await fs.writeFile(path.join(dir, 'waiting.json'), JSON.stringify({ stepId: 'deliver', stepDir: path.join(dir, 'steps', 'deliver', '1'), since: 'x' }));
    return { waiting: ev.runId, layer };
  }

  test('an event run for another PR starts beside a run waiting at a promote gate', async () => {
    const e = await setup();
    try {
      const { layer } = await waitingAtPromote(e);
      const meta = await eventRun(e, 13);
      assert.equal(meta.branch, layer(3));
    } finally {
      await e.cleanup();
    }
  });

  test('an event run for the same PR is refused with the live-run text', async () => {
    const e = await setup();
    try {
      const { waiting } = await waitingAtPromote(e);
      await assert.rejects(
        eventRun(e, 12),
        { message: `ticket github.com/o/r#5 already has a live run ${waiting} (pipeline stack-restack, running); finish or delete it first (perc delete ${waiting})` },
      );
    } finally {
      await e.cleanup();
    }
  });

  test('a run of a pipeline that is not a stack event is still blocked by a run waiting at a promote gate', async () => {
    const e = await setup();
    try {
      const { waiting } = await waitingAtPromote(e);
      await assert.rejects(prepareRun({ ticket: '#5', pipeline: 'feature', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps), {
        message: `ticket github.com/o/r#5 already has a live run ${waiting} (pipeline stack-restack, running); finish or delete it first (perc delete ${waiting})`,
      });
    } finally {
      await e.cleanup();
    }
  });
});
