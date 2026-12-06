import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadState, saveState } from '../../src/engine/state.ts';
import { runGit } from '../../src/grounds/git.ts';
import { readRunMeta } from '../../src/run/meta.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import { readStack, writeStack } from '../../src/stack/file.ts';
import { validate } from '../../src/validate.ts';
import { loadLedger, saveLedger } from '../../src/watch/ledger.ts';
import { triggerId } from '../../src/watch/poll.ts';
import { otherWatcher, watcherStatus, watchFile } from '../../src/watch/heartbeat.ts';
import { requestStop, stopFile, waitForWatcherExit, watchLoop } from '../../src/watch/watch.ts';
import { setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';
import { concurrentTests } from '../helpers/concurrent.ts';

// Git-heavy: each test builds its own run env, so the tests run concurrently (AGENTS.md); end() closes the file.
const { test, end } = concurrentTests('perc watch');

const REPO = 'github.com/o/r';

const TRIAGE = [
  '    pipelines:',
  '      triage:',
  '        stages: [intake, fix, deliver]',
  '        exit: pr',
  '        ticket: optional',
  '        bindings:',
  '          fix: { command: [echo, fix] }',
  '        triggers:',
  '          - { schedule: "0 * * * *", timezone: UTC }',
  '          - { label: triage }',
].join('\n');

/** The ledger mark of triage's schedule trigger. */
const HOURLY = `${REPO}:triage:${triggerId({ schedule: '0 * * * *', timezone: 'UTC' })}`;

const pdir = (e: RunEnv) => path.join(e.home, '.percolator');
const runPath = (e: RunEnv, id: string) => path.join(e.home, '.percolator', 'runs', id);
const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

/** Runs `watchLoop` for `polls` polls with a clock that moves a minute per poll; returns the log lines. */
async function loop(
  e: RunEnv,
  o: { polls?: number; start?: string; onSleep?: (n: number) => Promise<void> | void; repos?: string[]; pick?: Record<string, string[]> } = {},
): Promise<string[]> {
  const lines: string[] = [];
  const ac = new AbortController();
  let clock = new Date(o.start ?? '2026-11-22T10:15:00Z');
  let n = 0;
  await watchLoop(
    { repos: o.repos ?? [e.root], pick: o.pick ?? {}, configFile: e.configFile, profile: 'work', intervalS: 60 },
    {
      ...e.deps,
      now: () => clock,
      out: (s) => lines.push(s),
      pid: 4242,
      signal: ac.signal,
      sleep: async (ms) => {
        assert.equal(ms, 60_000);
        n++;
        await o.onSleep?.(n);
        clock = new Date(clock.getTime() + 60_000);
        if (n >= (o.polls ?? 1)) ac.abort();
      },
    },
  );
  return lines;
}

test('one poll starts a run for a label trigger', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    e.deps.gh.addIssue(REPO, 7, { labels: ['triage'] });
    const lines = await loop(e);
    const ledger = await loadLedger(pdir(e));
    const key = `label:${REPO}:triage:7`;
    const runId = ledger.fired[key]?.runId;
    assert.match(runId ?? '', /^t7-triage-20261122-101500-[0-9a-f]{4}$/);
    assert.deepEqual(lines, [`watch: ${key} → run ${runId}`]);
    const meta = await readRunMeta(runPath(e, runId!));
    assert.equal(meta.pipeline, 'triage');
    assert.equal(meta.ticket, `${REPO}#7`);
    assert.deepEqual(meta.trigger, { kind: 'label', detail: 'triage' });
    const driver = e.deps.hc.terminals.get(meta.driver);
    assert.deepEqual(driver?.argv.slice(-2), ['drive', runId]);
    assert.equal(driver?.labels['percolator.role'], 'driver');
  } finally {
    await e.cleanup();
  }
});

test("a stack trigger answers its stack's question with the approver's command", async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig([
      '    pipelines:',
      '      feature:',
      '        stack: { on: { merged: stack-restack } }',
      '        triggers: [{ stack: true }]',
      '      stack-restack:',
      '        stages: [intake, deliver]',
      '        exit: none',
      '        inputs: { pr: { required: true } }',
    ].join('\n'));
    const parent = await prepareRun({ ticket: '#5', pipeline: 'feature', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
    const dir = runPath(e, parent.runId);
    await saveState(dir, { ...(await loadState(dir)), status: 'completed' });
    const branch = (k: number) => `percolator/${parent.runId}-p${k}`;
    await writeStack(dir, {
      version: 1, parent: parent.runId, pipeline: 'feature', ticket: parent.ticket!, issue: 5, repo: REPO, base: 'main', followed: true,
      prs: [1, 2, 3].map((k) => ({
        k, title: `Part ${k}`, runId: `${parent.runId}-p${k}`, branch: branch(k), base: k === 1 ? 'main' : branch(k - 1), end: 'e',
        number: 10 + k, url: `https://github.com/o/r/pull/${10 + k}`, state: k === 2 ? ('closed' as const) : ('draft' as const),
      })),
      closedAsk: { k: 2, number: 12, at: '2025-12-31T00:00:00.000Z' },
    });
    e.deps.gh.addIssue(REPO, 5);
    for (const k of [1, 2, 3]) {
      e.deps.gh.prs.push({
        number: 10 + k, url: `https://github.com/o/r/pull/${10 + k}`, repo: REPO, base: 'main', head: branch(k), title: `Part ${k}`, body: '',
        state: k === 2 ? 'CLOSED' : 'OPEN',
      });
    }
    // no tracker.approvers: the gh user approves
    e.deps.gh.addComment(REPO, 5, e.deps.gh.userLogin, '/percolator stack drop');
    const lines = await loop(e);
    assert.deepEqual(lines, [`watch: stack of run ${parent.runId}: drop: closed #13; the stack of run ${parent.runId} is no longer followed`]);
    assert.equal((await readStack(dir))!.reason, 'dropped');
  } finally {
    await e.cleanup();
  }
});

test("a clone whose origin is an ssh host alias is watched on the alias's real host", async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    await runGit(['remote', 'set-url', 'origin', 'git@gh-work:o/r.git'], e.root);
    e.deps.sshHostname = async (h) => (h === 'gh-work' ? 'github.com' : undefined);
    e.deps.gh.addIssue(REPO, 7, { labels: ['triage'] });
    await loop(e);
    assert.deepEqual(
      e.deps.gh.calls.filter((c) => c.method === 'listIssues').map((c) => c.args[0]),
      [REPO],
    );
    assert.deepEqual(Object.keys((await loadLedger(pdir(e))).fired), [`label:${REPO}:triage:7`]);
  } finally {
    await e.cleanup();
  }
});

test('a broken config is logged and skipped', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig('    nope: 1');
    const message = await validate({ configFile: e.configFile, cwd: e.root, home: e.home, profile: 'work' }).then(
      () => assert.fail('the config should not validate'),
      (err: Error) => err.message,
    );
    const lines = await loop(e);
    assert.deepEqual(lines, [`watch: ${e.root}: ${message}`]);
    assert.deepEqual(e.deps.hc.calls, []);
    assert.deepEqual(e.deps.gh.calls, []);
    assert.deepEqual((await watchJson(e)).polls, { [e.root]: { at: '2026-11-22T10:15:00.000Z', error: message } });
  } finally {
    await e.cleanup();
  }
});

const watchJson = async (e: RunEnv) => JSON.parse(await fs.readFile(path.join(pdir(e), 'watch', 'watch.json'), 'utf8')) as {
  pick?: Record<string, string[]>;
  polls?: Record<string, { at: string; error?: string }>;
};

const TWO = [
  '    pipelines:',
  ...['triage', 'bugs', 'review'].flatMap((name) => [
    `      ${name}:`,
    '        stages: [intake, fix, deliver]',
    '        exit: pr',
    '        ticket: optional',
    '        bindings:',
    '          fix: { command: [echo, fix] }',
    ...(name === 'review' ? [] : ['        triggers:', `          - { label: ${name === 'triage' ? 'triage' : 'bug'} }`]),
  ]),
].join('\n');

test('an unpicked pipeline never fires', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TWO);
    e.deps.gh.addIssue(REPO, 7, { labels: ['triage'] });
    e.deps.gh.addIssue(REPO, 8, { labels: ['bug'] });
    await loop(e, { pick: { [e.root]: ['triage'] } });
    assert.deepEqual(Object.keys((await loadLedger(pdir(e))).fired), [`label:${REPO}:triage:7`]);
    assert.deepEqual((await watchJson(e)).pick, { [e.root]: ['triage'] });
    assert.deepEqual((await watchJson(e)).polls, { [e.root]: { at: '2026-11-22T10:15:00.000Z' } });
  } finally {
    await e.cleanup();
  }
});

test("a picked pipeline without triggers is the repo's poll error, and the others still poll", async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TWO);
    e.deps.gh.addIssue(REPO, 7, { labels: ['triage'] });
    const lines = await loop(e, { pick: { [e.root]: ['review', 'triage'] } });
    const error = `pipeline review has no triggers in ${e.root}; add a trigger or stop watching it`;
    assert.deepEqual((await watchJson(e)).polls, { [e.root]: { at: '2026-11-22T10:15:00.000Z', error } });
    assert.deepEqual(Object.keys((await loadLedger(pdir(e))).fired), [`label:${REPO}:triage:7`]);
    assert.equal(lines[0], `watch: ${e.root}: ${error}`);
  } finally {
    await e.cleanup();
  }
});

for (const name of ['nope', 'constructor', 'toString']) {
  test(`a picked pipeline that does not exist (${name}) is the repo's poll error`, async () => {
    const e = await setupRunEnv();
    try {
      await e.writeConfig(TWO);
      await loop(e, { pick: { [e.root]: [name] } });
      assert.deepEqual((await watchJson(e)).polls, {
        [e.root]: { at: '2026-11-22T10:15:00.000Z', error: `no pipeline ${name} in ${e.root}; perc pipelines --repo ${e.root} lists them` },
      });
    } finally {
      await e.cleanup();
    }
  });
}

test('a broken repo records its poll error and the next repo still polls', async () => {
  const e = await setupRunEnv();
  const bare = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'perc-bare-')));
  try {
    await e.writeConfig(TWO);
    e.deps.gh.addIssue(REPO, 7, { labels: ['triage'] });
    await loop(e, { repos: [bare, e.root], pick: { [e.root]: ['triage'] } });
    const w = await watchJson(e);
    assert.match(w.polls?.[bare]?.error ?? '', /has no origin to watch; add one/);
    assert.deepEqual(w.polls?.[e.root], { at: '2026-11-22T10:15:00.000Z' });
    assert.deepEqual(w.pick, { [e.root]: ['triage'] });
    assert.deepEqual(Object.keys((await loadLedger(pdir(e))).fired), [`label:${REPO}:triage:7`]);
  } finally {
    await fs.rm(bare, { recursive: true, force: true });
    await e.cleanup();
  }
});

test("a later successful poll clears the repo's error", async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig('    nope: 1');
    const polls: unknown[] = [];
    await loop(e, {
      polls: 2,
      onSleep: async (n) => {
        polls.push((await watchJson(e)).polls);
        if (n === 1) await e.writeConfig(TWO);
      },
    });
    assert.equal(typeof (polls[0] as Record<string, { error?: string }>)[e.root]?.error, 'string');
    assert.deepEqual(polls[1], { [e.root]: { at: '2026-11-22T10:16:00.000Z' } });
  } finally {
    await e.cleanup();
  }
});

test('heartbeat is written each poll', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    const file = path.join(pdir(e), 'watch', 'watch.json');
    const beats: unknown[] = [];
    await loop(e, { polls: 2, onSleep: async () => void beats.push(JSON.parse(await fs.readFile(file, 'utf8'))) });
    const beat = (at: string) => ({
      pid: 4242,
      host: os.hostname(),
      startedAt: '2026-11-22T10:15:00.000Z',
      heartbeatAt: at,
      repos: [e.root],
      intervalS: 60,
      pick: {},
      polls: { [e.root]: { at } },
    });
    assert.deepEqual(beats, [beat('2026-11-22T10:15:00.000Z'), beat('2026-11-22T10:16:00.000Z')]);
  } finally {
    await e.cleanup();
  }
});

test('the heartbeat is written before the first poll and after each repo, so a long pass does not look dead', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    const file = path.join(pdir(e), 'watch', 'watch.json');
    const seen: string[] = [];
    const gh = e.deps.gh;
    const listIssues = gh.listIssues.bind(gh);
    gh.listIssues = async (repo, o) => {
      seen.push((JSON.parse(await fs.readFile(file, 'utf8')) as { heartbeatAt: string }).heartbeatAt);
      return listIssues(repo, o);
    };
    let clock = new Date('2026-11-22T10:15:00Z');
    const ac = new AbortController();
    await watchLoop(
      { repos: [e.root, e.root], configFile: e.configFile, profile: 'work', intervalS: 60 },
      {
        ...e.deps,
        // every read of the clock moves it 10s on, as a slow pass would
        now: () => (clock = new Date(clock.getTime() + 10_000)),
        out: () => {},
        pid: 4242,
        signal: ac.signal,
        sleep: async () => ac.abort(),
      },
    );
    assert.equal(seen.length, 2);
    // the second repo's poll sees a beat written after the first repo, newer than the one before the pass
    assert.ok(Date.parse(seen[1]!) > Date.parse(seen[0]!), seen.join(' '));
  } finally {
    await e.cleanup();
  }
});

test('a poll that throws loses no schedule tick', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    const mark = HOURLY;
    await saveLedger(pdir(e), { version: 1, fired: {}, lastPoll: { [mark]: '2026-11-22T07:30:00.000Z' } });
    const gh = e.deps.gh;
    const listIssues = gh.listIssues.bind(gh);
    let failing = true;
    gh.listIssues = async (repo, o) => {
      if (failing) throw new Error('gh issue list: HTTP 502');
      return listIssues(repo, o);
    };
    const lines = await loop(e, {
      polls: 2,
      onSleep: async (n) => {
        if (n !== 1) return;
        // the failed poll saved nothing that moves the schedule past its tick
        assert.equal((await loadLedger(pdir(e))).lastPoll[mark], '2026-11-22T07:30:00.000Z');
        failing = false;
      },
    });
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0]!, new RegExp(`^watch: ${e.root.replaceAll('\\', '\\\\')}: .*HTTP 502`));
    const key = `schedule:${HOURLY}:2026-11-22T10:00`;
    assert.match(lines[1]!, new RegExp(`^watch: ${key} → run triage-20261122-101600-[0-9a-f]{4}$`));
  } finally {
    await e.cleanup();
  }
});

test('a restarted watcher prepares a firing it recorded but never started, with the same id', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    e.deps.gh.addIssue(REPO, 7, { labels: ['triage'] });
    const key = `label:${REPO}:triage:7`;
    await saveLedger(pdir(e), {
      version: 1,
      fired: { [key]: { runId: 't7-triage-20261122-100000-abcd', at: '2026-11-22T10:00:00.000Z', pipeline: 'triage', ticket: `https://${REPO}/issues/7`, inputs: {} } },
      lastPoll: {},
    });
    const lines = await loop(e);
    assert.deepEqual(lines, [`watch: ${key} → run t7-triage-20261122-100000-abcd`]);
    assert.equal((await readRunMeta(runPath(e, 't7-triage-20261122-100000-abcd'))).ticket, `${REPO}#7`);
  } finally {
    await e.cleanup();
  }
});

test('a restarted watcher starts a recorded firing with the trigger the ledger kept', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    const key = `schedule:${HOURLY}:2026-11-22T10:00`;
    const id = 'triage-20261122-100000-abcd';
    const trigger = { kind: 'schedule', detail: '0 * * * * UTC' } as const;
    await saveLedger(pdir(e), {
      version: 1,
      fired: { [key]: { runId: id, at: '2026-11-22T10:00:30.000Z', pipeline: 'triage', inputs: {}, trigger } },
      lastPoll: { [HOURLY]: '2026-11-22T10:00:30.000Z' },
    });
    await loop(e);
    assert.deepEqual((await readRunMeta(runPath(e, id))).trigger, trigger);
  } finally {
    await e.cleanup();
  }
});

test('a restarted watcher starts a firing recorded without a trigger as a run with no trigger', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    const key = `schedule:${HOURLY}:2026-11-22T10:00`;
    const id = 'triage-20261122-100000-abcd';
    await saveLedger(pdir(e), {
      version: 1,
      fired: { [key]: { runId: id, at: '2026-11-22T10:00:30.000Z', pipeline: 'triage', inputs: {} } },
      lastPoll: { [HOURLY]: '2026-11-22T10:00:30.000Z' },
    });
    await loop(e);
    const raw = JSON.parse(await fs.readFile(path.join(runPath(e, id), 'run.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(Object.hasOwn(raw, 'trigger'), false);
  } finally {
    await e.cleanup();
  }
});

test('a restarted watcher starts a schedule firing it recorded but never prepared', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    const key = `schedule:${HOURLY}:2026-11-22T10:00`;
    const id = 'triage-20261122-100000-abcd';
    // fire() saved the entry (and the poll moved the mark past the tick), then the watcher crashed before prepareRun
    await saveLedger(pdir(e), {
      version: 1,
      fired: { [key]: { runId: id, at: '2026-11-22T10:00:30.000Z', pipeline: 'triage', inputs: {} } },
      lastPoll: { [HOURLY]: '2026-11-22T10:00:30.000Z' },
    });
    const lines = await loop(e);
    assert.deepEqual(lines, [`watch: ${key} → run ${id}`]);
    assert.equal((await readRunMeta(runPath(e, id))).pipeline, 'triage');
    assert.equal((await loadLedger(pdir(e))).fired[key]?.prepared, true);
  } finally {
    await e.cleanup();
  }
});

test('a restarted watcher whose first poll of a repo fails still starts its unprepared firing on a later poll', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig('    nope: 1');
    const key = `schedule:${HOURLY}:2026-11-22T10:00`;
    const id = 'triage-20261122-100000-abcd';
    await saveLedger(pdir(e), {
      version: 1,
      fired: { [key]: { runId: id, at: '2026-11-22T10:00:30.000Z', pipeline: 'triage', inputs: {} } },
      lastPoll: { [HOURLY]: '2026-11-22T10:00:30.000Z' },
    });
    const lines = await loop(e, {
      polls: 2,
      onSleep: async (n) => {
        if (n === 1) await e.writeConfig(TRIAGE);
      },
    });
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.equal(lines[1], `watch: ${key} → run ${id}`);
    assert.equal((await readRunMeta(runPath(e, id))).pipeline, 'triage');
  } finally {
    await e.cleanup();
  }
});

test('a restarted watcher whose first poll of a repo fails still records PRs opened while it was stopped as seen', async () => {
  const e = await setupRunEnv();
  try {
    const PRS = [
      '    pipelines:',
      '      review-pr:',
      '        stages: [intake, fix, deliver]',
      '        exit: pr',
      '        ticket: none',
      '        inputs: { pr: { required: true } }',
      '        bindings:',
      '          fix: { command: [echo, fix] }',
      '        triggers:',
      '          - { pr_opened: true }',
    ].join('\n');
    await e.writeConfig('    nope: 1');
    await saveLedger(pdir(e), { version: 1, fired: {}, lastPoll: { [`${REPO}:review-pr:${triggerId({ pr_opened: true })}`]: '2026-11-22T09:00:00.000Z' } });
    e.deps.gh.addPr(REPO, { number: 3, author: 'alice' });
    const lines = await loop(e, {
      polls: 2,
      onSleep: async (n) => {
        if (n === 1) await e.writeConfig(PRS);
      },
    });
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.equal((await loadLedger(pdir(e))).fired[`pr:${REPO}:review-pr:3`]?.runId, '');
  } finally {
    await e.cleanup();
  }
});

test('a run the user deleted is not started again by a restarted watcher', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    e.deps.gh.addIssue(REPO, 7, { labels: ['triage'] });
    await loop(e);
    const key = `label:${REPO}:triage:7`;
    const id = (await loadLedger(pdir(e))).fired[key]!.runId;
    // perc delete <id>: the run dir is gone
    await fs.rm(runPath(e, id), { recursive: true, force: true });
    assert.deepEqual(await loop(e), []);
    assert.equal(await exists(runPath(e, id)), false);
  } finally {
    await e.cleanup();
  }
});

test('a poll prunes schedule firings older than the lookback from fired.json', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    const old = `schedule:${HOURLY}:2026-11-10T10:00`;
    await saveLedger(pdir(e), {
      version: 1,
      fired: { [old]: { runId: 'triage-20261110-100000-abcd', at: '2026-11-10T10:00:00.000Z', pipeline: 'triage', inputs: {}, prepared: true } },
      lastPoll: {},
    });
    await loop(e);
    assert.equal(Object.hasOwn((await loadLedger(pdir(e))).fired, old), false);
  } finally {
    await e.cleanup();
  }
});

test('a recorded firing two triggers ask for is started once after a restart', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig([
      '    pipelines:',
      '      deps:',
      '        stages: [intake, fix, deliver]',
      '        exit: pr',
      '        ticket: none',
      '        inputs: { pr: { required: true } }',
      '        bindings:',
      '          fix: { command: [echo, fix] }',
      '        triggers:',
      '          - { pr_opened: true }',
      '          - { dependabot: true }',
    ].join('\n'));
    e.deps.gh.addPr(REPO, { number: 3, author: 'dependabot[bot]' });
    const key = `pr:${REPO}:deps:3`;
    const id = 'deps-20261122-100000-abcd';
    await saveLedger(pdir(e), {
      version: 1,
      fired: { [key]: { runId: id, at: '2026-11-22T10:00:00.000Z', pipeline: 'deps', inputs: { pr: `https://${REPO}/pull/3` } } },
      lastPoll: { [`${REPO}:deps:${triggerId({ pr_opened: true })}`]: '2026-11-22T10:00:00.000Z', [`${REPO}:deps:${triggerId({ dependabot: true })}`]: '2026-11-22T10:00:00.000Z' },
    });
    assert.deepEqual(await loop(e), [`watch: ${key} → run ${id}`]);
  } finally {
    await e.cleanup();
  }
});

test('a restarted watcher starts nothing for a PR opened while it was stopped, and fires a later one', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig([
      '    pipelines:',
      '      review-pr:',
      '        stages: [intake, fix, deliver]',
      '        exit: pr',
      '        ticket: none',
      '        inputs: { pr: { required: true } }',
      '        bindings:',
      '          fix: { command: [echo, fix] }',
      '        triggers:',
      '          - { pr_opened: true }',
    ].join('\n'));
    // the watcher polled this trigger before it stopped; PR 3 was opened while it was stopped
    await saveLedger(pdir(e), { version: 1, fired: {}, lastPoll: { [`${REPO}:review-pr:0`]: '2026-11-22T09:00:00.000Z' } });
    e.deps.gh.addPr(REPO, { number: 3, author: 'alice' });
    const lines = await loop(e, {
      polls: 2,
      onSleep: (n) => {
        if (n === 1) e.deps.gh.addPr(REPO, { number: 4, author: 'bob' });
      },
    });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, new RegExp(`^watch: pr:${REPO}:review-pr:4 → run review-pr-`));
    assert.equal((await loadLedger(pdir(e))).fired[`pr:${REPO}:review-pr:3`]?.runId, '');
  } finally {
    await e.cleanup();
  }
});

test('a restarted watcher relaunches a run it prepared but never launched', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    e.deps.gh.addIssue(REPO, 7, { labels: ['triage'] });
    const key = `label:${REPO}:triage:7`;
    const id = 't7-triage-20261122-100000-abcd';
    const meta = await prepareRun(
      { ticket: `https://${REPO}/issues/7`, pipeline: 'triage', runId: id, repoDir: e.root, configFile: e.configFile, profile: 'work' },
      e.deps,
    );
    await saveLedger(pdir(e), { version: 1, fired: { [key]: { runId: id, at: '2026-11-22T10:00:00.000Z' } }, lastPoll: {} });
    const lines = await loop(e);
    assert.deepEqual(lines, [`watch: ${key} → run ${id} (relaunched)`]);
    assert.deepEqual(e.deps.hc.terminals.get(meta.driver)?.argv.slice(-2), ['drive', id]);
    assert.equal((await loadState(runPath(e, id))).history.length, 0);
  } finally {
    await e.cleanup();
  }
});

test('a restarted watcher prepares again a firing whose prepare stopped before run.json', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    const key = `label:${REPO}:triage:7`;
    const id = 't7-triage-20261122-100000-abcd';
    // prepareRun made the run dir (state.json, graph) and the watcher recorded it prepared, then it crashed before run.json
    await prepareRun(
      { ticket: `https://${REPO}/issues/7`, pipeline: 'triage', runId: id, repoDir: e.root, configFile: e.configFile, profile: 'work' },
      e.deps,
    );
    await fs.rm(path.join(runPath(e, id), 'run.json'));
    await saveLedger(pdir(e), {
      version: 1,
      fired: { [key]: { runId: id, at: '2026-11-22T10:00:00.000Z', pipeline: 'triage', ticket: `https://${REPO}/issues/7`, inputs: {}, prepared: true } },
      lastPoll: {},
    });
    assert.deepEqual(await loop(e), [`watch: ${key} → run ${id}`]);
    assert.equal((await readRunMeta(runPath(e, id))).ticket, `${REPO}#7`);
  } finally {
    await e.cleanup();
  }
});

test('watcher alive from a fresh heartbeat; dead from a stale one', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-watcher-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const now = new Date('2026-11-22T10:15:00Z');
  assert.deepEqual(await watcherStatus(home, now, () => true), { alive: false, repos: [] });
  const write = (over: Record<string, unknown>) =>
    fs.mkdir(path.join(home, '.percolator', 'watch'), { recursive: true }).then(() =>
      fs.writeFile(
        path.join(home, '.percolator', 'watch', 'watch.json'),
        JSON.stringify({ pid: 9, host: os.hostname(), startedAt: '2026-11-22T09:00:00.000Z', heartbeatAt: '2026-11-22T10:13:00.000Z', repos: ['/r'], intervalS: 60, ...over }),
      ),
    );
  await write({});
  const repos = [{ dir: '/r', pipelines: null }];
  assert.deepEqual(await watcherStatus(home, now, (pid) => pid === 9), { alive: true, since: '2026-11-22T09:00:00.000Z', intervalS: 60, repos });
  assert.deepEqual(await watcherStatus(home, now, () => false), { alive: false, repos });
  await write({ heartbeatAt: '2026-11-22T10:11:59.000Z' });
  assert.deepEqual(await watcherStatus(home, now, () => true), { alive: false, repos });
  await write({ host: 'elsewhere' });
  assert.deepEqual(await watcherStatus(home, now, () => true), { alive: false, repos });
});

test("watcherStatus reports each repo's pick, last poll and error", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-watcher-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, '.percolator', 'watch'), { recursive: true });
  await fs.writeFile(
    path.join(home, '.percolator', 'watch', 'watch.json'),
    JSON.stringify({
      pid: 9,
      host: os.hostname(),
      startedAt: '2026-11-22T09:00:00.000Z',
      heartbeatAt: '2026-11-22T10:14:00.000Z',
      repos: ['/a', '/b', '/c'],
      intervalS: 60,
      pick: { '/a': ['triage', 'nightly'], '/b': ['fix-ci'] },
      polls: { '/a': { at: '2026-11-22T10:13:00.000Z' }, '/b': { at: '2026-11-22T10:14:00.000Z', error: 'config.yaml:3: nope' } },
    }),
  );
  assert.deepEqual(await watcherStatus(home, new Date('2026-11-22T10:15:00Z'), () => true), {
    alive: true,
    since: '2026-11-22T09:00:00.000Z',
    intervalS: 60,
    repos: [
      { dir: '/a', pipelines: ['triage', 'nightly'], polledAt: '2026-11-22T10:13:00.000Z' },
      { dir: '/b', pipelines: ['fix-ci'], polledAt: '2026-11-22T10:14:00.000Z', error: 'config.yaml:3: nope' },
      { dir: '/c', pipelines: null },
    ],
  });
});

test('watcherStatus reads a watch.json from before polls as repos without polls', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-watcher-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, '.percolator', 'watch'), { recursive: true });
  await fs.writeFile(
    path.join(home, '.percolator', 'watch', 'watch.json'),
    JSON.stringify({ pid: 9, host: os.hostname(), startedAt: 'x', heartbeatAt: '2026-11-22T10:14:00.000Z', repos: ['/a'], intervalS: 60, pick: 3, polls: { '/a': 'no' } }),
  );
  assert.deepEqual((await watcherStatus(home, new Date('2026-11-22T10:15:00Z'), () => true)).repos, [{ dir: '/a', pipelines: null }]);
});

test('otherWatcher is a live watcher in watch.json that is not this process', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-watcher-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const now = new Date('2026-11-22T10:15:00Z');
  assert.equal(await otherWatcher(home, now, () => true, 10), undefined);
  await fs.mkdir(path.join(home, '.percolator', 'watch'), { recursive: true });
  await fs.writeFile(
    path.join(home, '.percolator', 'watch', 'watch.json'),
    JSON.stringify({ pid: 9, host: os.hostname(), startedAt: '2026-11-22T09:00:00.000Z', heartbeatAt: '2026-11-22T10:14:00.000Z', repos: ['/r'], intervalS: 60 }),
  );
  assert.equal(await otherWatcher(home, now, () => true, 10), 9);
  // a pid reused by this very process is not another watcher
  assert.equal(await otherWatcher(home, now, () => true, 9), undefined);
  assert.equal(await otherWatcher(home, now, () => false, 10), undefined);
});

/** Runs `watchLoop` once with `sleep` and `signal` recorded; the stop file, not them, is meant to end it. */
async function stopLoop(e: RunEnv, repos: string[]): Promise<{ slept: number; aborted: boolean }> {
  const ac = new AbortController();
  let slept = 0;
  await watchLoop(
    { repos, configFile: e.configFile, profile: 'work', intervalS: 60 },
    {
      ...e.deps,
      now: () => new Date('2026-11-22T10:15:00Z'),
      out: () => {},
      pid: 4242,
      signal: ac.signal,
      sleep: async () => {
        slept++;
        ac.abort();
      },
    },
  );
  return { slept, aborted: ac.signal.aborted };
}

test('a stop requested during a poll still launches the firing\'s driver, then the watcher exits', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    e.deps.gh.addIssue(REPO, 7, { labels: ['triage'] });
    const gh = e.deps.gh;
    const listIssues = gh.listIssues.bind(gh);
    gh.listIssues = async (repo, o) => {
      await requestStop(e.home, 4242, new Date('2026-11-22T10:15:00Z'));
      return listIssues(repo, o);
    };
    assert.deepEqual(await stopLoop(e, [e.root]), { slept: 0, aborted: false });
    const runId = (await loadLedger(pdir(e))).fired[`label:${REPO}:triage:7`]?.runId;
    const meta = await readRunMeta(runPath(e, runId!));
    assert.equal(e.deps.hc.terminals.get(meta.driver)?.labels['percolator.role'], 'driver');
    assert.equal(await exists(watchFile(e.home)), false);
    assert.equal(await exists(stopFile(e.home)), false);
  } finally {
    await e.cleanup();
  }
});

test('a stop request between repos skips the remaining repos', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    const gh = e.deps.gh;
    const listIssues = gh.listIssues.bind(gh);
    gh.listIssues = async (repo, o) => {
      await requestStop(e.home, 4242, new Date('2026-11-22T10:15:00Z'));
      return listIssues(repo, o);
    };
    assert.deepEqual(await stopLoop(e, [e.root, e.root]), { slept: 0, aborted: false });
    assert.equal(gh.calls.filter((c) => c.method === 'listIssues').length, 1);
  } finally {
    await e.cleanup();
  }
});

test('a stop file naming another pid does not stop the watcher', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    await requestStop(e.home, 999, new Date('2026-11-22T10:15:00Z'));
    assert.deepEqual(await stopLoop(e, [e.root]), { slept: 1, aborted: true });
    assert.equal(e.deps.gh.calls.filter((c) => c.method === 'listIssues').length, 1);
    assert.equal(await exists(stopFile(e.home)), true);
  } finally {
    await e.cleanup();
  }
});

test('a starting watcher drops a leftover stop request for its own pid', async () => {
  const e = await setupRunEnv();
  try {
    await e.writeConfig(TRIAGE);
    // left by an earlier watcher with this pid that was ended before it saw the request
    await requestStop(e.home, 4242, new Date('2026-11-22T10:00:00Z'));
    assert.deepEqual(await stopLoop(e, [e.root]), { slept: 1, aborted: true });
    assert.equal(e.deps.gh.calls.filter((c) => c.method === 'listIssues').length, 1);
    assert.equal(await exists(stopFile(e.home)), false);
  } finally {
    await e.cleanup();
  }
});

// Waits for the watcher's first heartbeat, failing if the watcher ends first (with its error) or takes over 30s, so a watcher
// that rejects early fails the test instead of leaving the wait polling forever, which would hold up the whole suite. The limit
// only catches a stuck watcher: the file's other tests run alongside this one and can slow its first beat.
async function heartbeatOf(done: Promise<void>, home: string): Promise<void> {
  let waiting = true;
  let timer: NodeJS.Timeout | undefined;
  const beat = (async () => {
    while (waiting && !(await exists(watchFile(home)))) await new Promise((r) => setTimeout(r, 20));
  })();
  try {
    await Promise.race([
      beat,
      done.then(() => {
        throw new Error('the watcher stopped before it wrote watch.json');
      }),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('the watcher did not write watch.json within 30s')), 30_000))),
    ]);
  } finally {
    waiting = false;
    clearTimeout(timer);
  }
}

test('the default sleep wakes on a stop request', async () => {
  const e = await setupRunEnv();
  // the loop ends only on a stop request or an abort: the finally aborts it however the test ends, so a failed wait never
  // leaves it running (its timers would keep the test process alive) or outliving its home
  const ac = new AbortController();
  let done: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const { sleep: _sleep, ...deps } = e.deps;
    done = watchLoop({ repos: [], configFile: e.configFile, profile: 'work', intervalS: 60 }, { ...deps, out: () => {}, pid: 4242, signal: ac.signal });
    await heartbeatOf(done, e.home);
    await requestStop(e.home, 4242, new Date());
    await Promise.race([
      done,
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('the watcher did not stop within 5s')), 5000))),
    ]);
  } finally {
    clearTimeout(timer);
    ac.abort();
    await done?.catch(() => {});
    await e.cleanup();
  }
});

test('waitForWatcherExit is true once watch.json is gone', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-wait-'));
  try {
    await fs.mkdir(path.dirname(watchFile(home)), { recursive: true });
    await fs.writeFile(watchFile(home), '{}');
    let slept = 0;
    const gone = await waitForWatcherExit(
      home,
      9,
      { now: () => new Date(0), pidAlive: () => true, sleep: async () => { slept++; await fs.rm(watchFile(home)); } },
      30,
    );
    assert.equal(gone, true);
    assert.equal(slept, 1);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('waitForWatcherExit is false after the timeout, polling every 500ms', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-wait-'));
  try {
    await fs.mkdir(path.dirname(watchFile(home)), { recursive: true });
    await fs.writeFile(watchFile(home), '{}');
    let clock = 0;
    const sleeps: number[] = [];
    const gone = await waitForWatcherExit(
      home,
      9,
      { now: () => new Date(clock), pidAlive: () => true, sleep: async (ms) => { sleeps.push(ms); clock += 500; } },
      30,
    );
    assert.equal(gone, false);
    assert.equal(sleeps.length, 60);
    assert.ok(sleeps.every((ms) => ms === 500));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

end();
