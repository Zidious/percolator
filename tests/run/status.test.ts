import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadState, saveState } from '../../src/engine/state.ts';
import type { RunState, StepRecord } from '../../src/engine/state.ts';
import { listRuns, writeRunMeta } from '../../src/run/meta.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import { writeStack } from '../../src/stack/file.ts';
import type { StackFile, StackPr } from '../../src/stack/file.ts';
import { terminalName } from '../../src/runtime/herdr-runtime.ts';
import { sessionLogFinder } from '../../src/run/session.ts';
import { driverAlive, runStatusJson, statusJson, transcriptIn } from '../../src/run/status.ts';
import { attentionNext, runAgain, yourTurn } from '../../src/run/next-steps.ts';
import type { AttentionJson, RunStatusJson, TimelineJson } from '../../src/run/status-json.ts';
import { gateItem, writeItems } from '../../src/tracker/gate-items.ts';
import type { Preset } from '../../src/tracker/gate-items.ts';
import { NOW, setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';
import { concurrentTests } from '../helpers/concurrent.ts';

// Git-heavy: each test builds its own run env, so the tests run concurrently (AGENTS.md); end() closes the file.
const { test, end } = concurrentTests('perc status');

const REPO = 'github.com/o/r';
const TICKET = `${REPO}#5`;
const URL = `https://${REPO}/issues/5#issuecomment-7`;
const T1 = '2026-03-04T05:10:00.000Z';
const T2 = '2026-03-04T05:20:00.000Z';
const STALLED_FRESH = {
  message: 'the driver stopped while intake was running',
  detail: 'Nothing is driving this run. Resume picks up at intake.',
};
const STALLED_PLAN = {
  message: 'the driver stopped while plan was running',
  detail: 'Nothing is driving this run. Resume picks up at plan.',
};

type Env = RunEnv & {
  clock: { t: number };
  dir(m: RunMeta): string;
  /** prepares a run on `ticket` (default #5) */
  prepare(ticket?: string): Promise<RunMeta>;
  edit(m: RunMeta, f: (s: RunState) => void): Promise<void>;
  liveDriver(m: RunMeta): void;
  /** `waiting.json` at approve-groom attempt 1, after a groom that produced `groomed_ticket` */
  waitAtGate(m: RunMeta): Promise<void>;
  /** the whole status JSON, `timeline` included */
  full(m: RunMeta): Promise<RunStatusJson>;
  /** `full` without `timeline` (the timeline has its own tests) */
  status(m: RunMeta): Promise<RunStatusJson>;
};

async function setup(): Promise<Env> {
  const base = await setupRunEnv();
  const clock = { t: NOW.getTime() };
  base.deps.now = () => new Date(clock.t);
  const dir = (m: RunMeta) => path.join(base.home, '.percolator', 'runs', m.runId);
  const edit = async (m: RunMeta, f: (s: RunState) => void) => {
    const s = await loadState(dir(m));
    f(s);
    await saveState(dir(m), s);
  };
  return {
    ...base,
    clock,
    dir,
    prepare: (ticket = '#5') => prepareRun({ ticket, repoDir: base.root, configFile: base.configFile, profile: 'work' }, base.deps),
    edit,
    liveDriver: (m) => {
      base.deps.hc.add({ name: m.driver, labels: { 'percolator.run': m.runId, 'percolator.role': 'driver' } });
    },
    waitAtGate: async (m) => {
      await edit(m, (s) => {
        s.currentStep = 'approve-groom';
        s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'pass', { groomed_ticket: rel('groom', 1, 'groomed_ticket') }));
      });
      await writeJson(path.join(dir(m), 'waiting.json'), {
        stepId: 'approve-groom',
        stepDir: path.join(dir(m), 'steps', 'approve-groom', '1'),
        since: NOW.toISOString(),
        commentUrl: URL,
      });
    },
    full: async (m) => {
      const l = (await listRuns(base.home)).find((x) => x.meta?.runId === m.runId)!;
      return runStatusJson(l, base.deps);
    },
    status: async (m) => {
      const l = (await listRuns(base.home)).find((x) => x.meta?.runId === m.runId)!;
      const { timeline: _t, ...rest } = (await runStatusJson(l, base.deps)) as Record<string, unknown>;
      return rest as RunStatusJson;
    },
  };
}

async function writeJson(file: string, v: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(v));
}

const rel = (step: string, attempt: number, key: string) => path.join('steps', step, String(attempt), 'outputs', `${key}.md`);

function rec(stepId: string, attempt: number, status: StepRecord['status'], outputs: Record<string, string> = {}): StepRecord {
  return { stepId, attempt, startedAt: T1, endedAt: T2, status, outputs };
}

type Readable = Exclude<RunStatusJson, { status: 'unreadable' }>;
const timelineOf = async (e: Env, m: RunMeta): Promise<TimelineJson[]> => ((await e.full(m)) as Readable).timeline;

/** The timeline of a fresh prepared run: the live intake attempt. */
const freshTimeline = (m: RunMeta) => [{ kind: 'attempt', step: 'intake', attempt: 1, status: 'running', startedAt: m.createdAt, outputs: {} }];

const GRAPH: [string, string, 'core' | 'node', 'agent' | 'builtin' | 'script' | 'gate'][] = [
  ['intake', 'intake', 'core', 'builtin'],
  ['groom', 'groom', 'core', 'script'],
  ['approve-groom', 'groom', 'node', 'gate'],
  ['plan', 'plan', 'core', 'script'],
  ['implement', 'implement', 'core', 'script'],
  ['review', 'review', 'core', 'script'],
  ['deliver', 'deliver', 'core', 'builtin'],
];

type Step = Record<string, unknown>;

/** Every graph step pending, with `over[id]` merged in. */
function steps(over: Record<string, Step> = {}): Step[] {
  return GRAPH.map(([id, stage, role, kind]) => ({
    id,
    stage,
    role,
    kind,
    // the feature's one exit step
    ...(id === 'deliver' ? { exit: true } : {}),
    status: 'pending',
    attempts: 0,
    outputs: {},
    ...over[id],
  }));
}

const done = (attempt = 1, outputs: Record<string, string> = {}): Step => ({ status: 'pass', attempts: attempt, startedAt: T1, endedAt: T2, outputs });

function loops(rounds: Record<string, number> = {}) {
  return [
    { id: 'approve-groom', from: 'approve-groom', to: 'groom', round: rounds['approve-groom'] ?? 0, max: 3, atCap: 'escalate' },
    { id: 'review', from: 'review', to: 'implement', round: rounds['review'] ?? 0, max: 3, atCap: 'continue' },
  ];
}

/** The run object of a fresh prepared run (no attention, nothing live), with `over` merged in. */
function expected(m: RunMeta, over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: m.runId,
    pipeline: 'feature',
    inputs: {},
    profile: 'work',
    config: m.configFile,
    ticket: { ref: TICKET, number: 5 },
    parent: null,
    children: [],
    opened: [],
    repo: m.repoRoot,
    branch: m.branch,
    worktree: m.worktree,
    createdAt: m.createdAt,
    status: 'running',
    driver: { alive: false, terminal: m.driver, space: m.space, shown: false },
    steps: steps(),
    loops: loops(),
    terminals: {},
    pr: null,
    graph: 'full',
    trigger: null,
    comment: null,
    stack: null,
    ...over,
  };
}

/** What a fresh running run adds to `expected`: it is running intake, its first step. */
const FRESH = { currentStep: 'intake', steps: steps({ intake: { status: 'running' } }) };

/** Steps of a run waiting at approve-groom (see `waitAtGate`). */
function gateSteps(e: Env, m: RunMeta, gate: Step = { status: 'waiting' }): Step[] {
  return steps({
    intake: done(),
    groom: done(1, { groomed_ticket: path.join(e.dir(m), rel('groom', 1, 'groomed_ticket')) }),
    'approve-groom': gate,
  });
}

function groomReview(e: Env, m: RunMeta) {
  return [{ step: 'groom', key: 'groomed_ticket', path: path.join(e.dir(m), rel('groom', 1, 'groomed_ticket')) }];
}

test('timeline lists every attempt in history order with absolute outputs', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'approve-groom';
      s.history.push(
        rec('intake', 1, 'pass'),
        rec('groom', 1, 'pass', { groomed_ticket: rel('groom', 1, 'groomed_ticket') }),
        rec('approve-groom', 1, 'fail', { findings: rel('approve-groom', 1, 'findings') }),
        rec('groom', 2, 'pass', { groomed_ticket: rel('groom', 2, 'groomed_ticket') }),
      );
    });
    const tl = await timelineOf(e, m);
    assert.deepEqual(
      tl.map((x) => x.kind === 'attempt' && `${x.step}#${x.attempt}:${x.status}`),
      ['intake#1:pass', 'groom#1:pass', 'approve-groom#1:fail', 'groom#2:pass'],
    );
    assert.deepEqual(tl[3], {
      kind: 'attempt',
      step: 'groom',
      attempt: 2,
      status: 'pass',
      startedAt: T1,
      endedAt: T2,
      outputs: { groomed_ticket: path.join(e.dir(m), rel('groom', 2, 'groomed_ticket')) },
    });
  } finally {
    await e.cleanup();
  }
});

test('timeline ends with the live attempt of a running step, started when the last record ended', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.currentStep = 'plan';
      s.executed = { intake: 1, groom: 1 };
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'pass'));
    });
    assert.deepEqual((await timelineOf(e, m)).at(-1), { kind: 'attempt', step: 'plan', attempt: 1, status: 'running', startedAt: T2, outputs: {} });
  } finally {
    await e.cleanup();
  }
});

test('timeline ends with a waiting gate attempt, started when it began waiting', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    await e.edit(m, (s) => {
      s.executed = { intake: 1, groom: 1 };
    });
    assert.deepEqual((await timelineOf(e, m)).at(-1), {
      kind: 'attempt',
      step: 'approve-groom',
      attempt: 1,
      status: 'waiting',
      startedAt: NOW.toISOString(),
      outputs: {},
    });
  } finally {
    await e.cleanup();
  }
});

test('a fresh run is running intake: its timeline is the live intake attempt, started at createdAt', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    assert.deepEqual(await timelineOf(e, m), freshTimeline(m));
  } finally {
    await e.cleanup();
  }
});

test('a completed or paused run has no live attempt', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    for (const status of ['completed', 'paused'] as const) {
      await e.edit(m, (s) => {
        s.status = status;
        s.currentStep = 'plan';
        s.history = [rec('intake', 1, 'pass'), rec('groom', 1, 'pass')];
      });
      assert.deepEqual(
        (await timelineOf(e, m)).map((x) => x.kind === 'attempt' && `${x.step}#${x.attempt}:${x.status}`),
        ['intake#1:pass', 'groom#1:pass'],
        status,
      );
    }
  } finally {
    await e.cleanup();
  }
});

// session ids as perc chooses them (UUIDs): findSessionLog looks up only ids of this shape
const U1 = '00000000-0000-4000-8000-000000000001';
const U2 = '00000000-0000-4000-8000-000000000002';
const U9 = '00000000-0000-4000-8000-000000000009';

const sessionsAt = (e: Env, m: RunMeta, step: string, attempt: number, ids: string[]) =>
  writeJson(path.join(e.dir(m), 'steps', step, String(attempt), 'sessions.json'), ids.map((id) => ({ id, at: T1 })));

/** A Claude log of session `id` under the test's home; returns its path. */
async function claudeLog(e: Env, id: string): Promise<string> {
  const file = path.join(e.home, '.claude', 'projects', 'p', `${id}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{}\n');
  return file;
}

const attemptOf = (tl: TimelineJson[], step: string, attempt: number) =>
  tl.find((x) => x.kind === 'attempt' && x.step === step && x.attempt === attempt) as { session?: unknown } | undefined;

/** The run's graph with `ids` as agent steps (the test config's stages are scripts). */
async function asAgents(e: Env, m: RunMeta, ...ids: string[]): Promise<void> {
  const file = path.join(e.dir(m), 'graph.json');
  const g = JSON.parse(await fs.readFile(file, 'utf8')) as { steps: { id: string; kind: string }[] };
  for (const st of g.steps) if (ids.includes(st.id)) st.kind = 'agent';
  await fs.writeFile(file, JSON.stringify(g));
}

/** A paused run on `ticket` (default #5) whose history is intake 1 and groom 1, groom an agent step. */
async function pausedAfterGroom(e: Env, ticket?: string): Promise<RunMeta> {
  const m = await e.prepare(ticket);
  await asAgents(e, m, 'groom');
  await e.edit(m, (s) => {
    s.status = 'paused';
    s.currentStep = 'plan';
    s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'pass'));
  });
  return m;
}

test('a finished claude attempt names its session log', async () => {
  const e = await setup();
  try {
    const m = await pausedAfterGroom(e);
    await sessionsAt(e, m, 'groom', 1, [U1]);
    const log = await claudeLog(e, U1);
    assert.deepEqual(attemptOf(await timelineOf(e, m), 'groom', 1)?.session, { id: U1, log, earlier: [], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

test('a relaunched attempt lists the earlier session', async () => {
  const e = await setup();
  try {
    const m = await pausedAfterGroom(e);
    await sessionsAt(e, m, 'groom', 1, [U1, U2]);
    const log = await claudeLog(e, U2);
    assert.deepEqual(attemptOf(await timelineOf(e, m), 'groom', 1)?.session, { id: U2, log, earlier: [U1], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

test("the live attempt's session comes from its terminal's label", async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.currentStep = 'groom';
      s.executed = { intake: 1, groom: 1 };
      s.history.push(rec('intake', 1, 'pass'));
    });
    await asAgents(e, m, 'groom');
    e.liveDriver(m);
    // adopted on resume: the terminal of attempt 1, whose dir holds its session; attempt 2's dir has no sessions.json
    await sessionsAt(e, m, 'groom', 1, [U1]);
    e.deps.hc.add({
      name: terminalName(m.runId, m.ticket!, 'groom', 1),
      labels: { 'percolator.run': m.runId, 'percolator.step': 'groom', 'percolator.session': U9 },
    });
    const log = await claudeLog(e, U9);
    const live = (await timelineOf(e, m)).at(-1) as { attempt?: number; session?: unknown };
    assert.equal(live.attempt, 2);
    assert.deepEqual(live.session, { id: U9, log, earlier: [], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

/** A paused run whose groom attempt 1 timed out and whose attempt 2 adopted its terminal and failed in steps/groom/1. */
async function adoptedGroom(e: Env, outputs: Record<string, string>): Promise<RunMeta> {
  const m = await e.prepare();
  await asAgents(e, m, 'groom');
  await e.edit(m, (s) => {
    s.status = 'paused';
    s.currentStep = 'groom';
    s.executed = { intake: 1, groom: 2 };
    s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'escalate'), rec('groom', 2, 'fail', outputs));
  });
  // the adopted terminal ran on in attempt 1's dir; attempt 2's dir was never created
  await sessionsAt(e, m, 'groom', 1, [U1]);
  return m;
}

test('#103: a round finished by an adopted terminal shows the session of the dir its outputs point into', async () => {
  const e = await setup();
  try {
    const m = await adoptedGroom(e, { findings: 'steps/groom/1/outputs/findings.md' });
    const log = await claudeLog(e, U1);
    assert.deepEqual(attemptOf(await timelineOf(e, m), 'groom', 2)?.session, { id: U1, log, earlier: [], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

test('#103: a round finished by an adopted terminal without outputs shows the nearest earlier attempt dir\'s session', async () => {
  const e = await setup();
  try {
    const m = await adoptedGroom(e, {});
    const log = await claudeLog(e, U1);
    assert.deepEqual(attemptOf(await timelineOf(e, m), 'groom', 2)?.session, { id: U1, log, earlier: [], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

test("the live attempt without a labelled terminal takes its dir's latest session", async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.currentStep = 'groom';
      s.executed = { intake: 1 };
      s.history.push(rec('intake', 1, 'pass'));
    });
    await asAgents(e, m, 'groom');
    await sessionsAt(e, m, 'groom', 1, [U1, U2]);
    const live = (await timelineOf(e, m)).at(-1) as { session?: unknown };
    assert.deepEqual(live.session, { id: U2, log: null, earlier: [U1], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

test("with kept terminals, the live attempt's session is its own dir's, not an older attempt's label", async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.currentStep = 'groom';
      s.executed = { intake: 1, groom: 1 };
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'fail'));
    });
    await asAgents(e, m, 'groom');
    e.liveDriver(m);
    await sessionsAt(e, m, 'groom', 1, [U1]);
    await sessionsAt(e, m, 'groom', 2, [U2]);
    const label = (attempt: number, id: string) => ({
      name: terminalName(m.runId, m.ticket!, 'groom', attempt),
      labels: { 'percolator.run': m.runId, 'percolator.step': 'groom', 'percolator.session': id },
    });
    // the older attempt's kept terminal is listed last
    e.deps.hc.add(label(2, U2));
    e.deps.hc.add(label(1, U1));
    const live = (await timelineOf(e, m)).at(-1) as { attempt?: number; session?: unknown };
    assert.equal(live.attempt, 2);
    assert.deepEqual(live.session, { id: U2, log: null, earlier: [], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

test('a layers: each step running its second layer shows that layer\'s terminal and session', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.currentStep = 'groom';
      s.executed = { intake: 1 };
      s.history.push(rec('intake', 1, 'pass'));
    });
    await asAgents(e, m, 'groom');
    e.liveDriver(m);
    // each layer runs under its own sub-id `<step>.l<k>`: layer 1 passed, layer 2 runs
    await sessionsAt(e, m, 'groom.l1', 1, [U1]);
    await sessionsAt(e, m, 'groom.l2', 1, [U2]);
    const name = terminalName(m.runId, m.ticket!, 'groom.l2', 1);
    e.deps.hc.add({ name, labels: { 'percolator.run': m.runId, 'percolator.step': 'groom' } });
    const j = (await e.full(m)) as Readable;
    assert.equal(j.terminals['groom'], name);
    const live = j.timeline.at(-1) as { step?: string; attempt?: number; session?: unknown };
    assert.deepEqual([live.step, live.attempt], ['groom', 1]);
    assert.deepEqual(live.session, { id: U2, log: null, earlier: [], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

test('a layers: each step that failed on a layer shows the session of the layer its outputs point into, else of its last layer', async () => {
  const e = await setup();
  try {
    const findings = path.join('steps', 'groom.l2', '1', 'outputs', 'findings.md');
    const m = await e.prepare();
    await asAgents(e, m, 'groom');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'groom';
      s.executed = { intake: 1, groom: 2 };
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'fail', { findings }), rec('groom', 2, 'escalate'));
    });
    await sessionsAt(e, m, 'groom.l1', 1, [U1]);
    await sessionsAt(e, m, 'groom.l2', 1, [U2]);
    await sessionsAt(e, m, 'groom.l3', 1, [U1]);
    await sessionsAt(e, m, 'groom.l1', 2, [U1]);
    await sessionsAt(e, m, 'groom.l2', 2, [U9]);
    const tl = await timelineOf(e, m);
    const failed = tl.find((x) => x.kind === 'attempt' && x.step === 'groom' && x.attempt === 1) as { outputs: Record<string, string>; session?: unknown };
    assert.equal(failed.outputs['findings'], path.join(e.dir(m), findings));
    assert.deepEqual(failed.session, { id: U2, log: null, earlier: [], subagents: [] });
    assert.deepEqual(attemptOf(tl, 'groom', 2)?.session, { id: U9, log: null, earlier: [], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

test('a builtin, script or gate attempt has no session field, even with a sessions.json', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    await e.edit(m, (s) => {
      s.executed = { intake: 1, groom: 1 };
    });
    for (const step of ['intake', 'groom', 'approve-groom']) await sessionsAt(e, m, step, 1, [U1]);
    const tl = await timelineOf(e, m);
    assert.deepEqual(
      tl.map((x) => x.kind === 'attempt' && `${x.step}#${x.attempt}:${'session' in x}`),
      ['intake#1:false', 'groom#1:false', 'approve-groom#1:false'],
    );
  } finally {
    await e.cleanup();
  }
});

test('an attempt with no sessions.json has no session field', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    // builtin intake, groom, and the waiting gate: none launched a claude agent
    await e.waitAtGate(m);
    await e.edit(m, (s) => {
      s.executed = { intake: 1, groom: 1 };
    });
    const tl = await timelineOf(e, m);
    assert.equal(tl.length, 3);
    assert.deepEqual(
      tl.filter((x) => 'session' in x),
      [],
    );
  } finally {
    await e.cleanup();
  }
});

test('a missing log is null', async () => {
  const e = await setup();
  try {
    const m = await pausedAfterGroom(e);
    await sessionsAt(e, m, 'groom', 1, [U1]);
    assert.deepEqual(attemptOf(await timelineOf(e, m), 'groom', 1)?.session, { id: U1, log: null, earlier: [], subagents: [] });
  } finally {
    await e.cleanup();
  }
});

const CLAUDE_FIXTURE = path.join(import.meta.dirname, '..', 'fixtures', 'claude', 'projects', 'p');

/** The C1 fixture session (six sub-agents) as session `id` under the test's home, copied oldest first; returns its log. */
async function claudeFixture(e: Env, id: string): Promise<string> {
  const project = path.join(e.home, '.claude', 'projects', 'p');
  const sub = path.join(project, id, 'subagents');
  await fs.mkdir(sub, { recursive: true });
  await fs.copyFile(path.join(CLAUDE_FIXTURE, 'u-1.jsonl'), path.join(project, `${id}.jsonl`));
  for (const f of (await fs.readdir(path.join(CLAUDE_FIXTURE, 'u-1', 'subagents'))).sort()) {
    await fs.copyFile(path.join(CLAUDE_FIXTURE, 'u-1', 'subagents', f), path.join(sub, f));
  }
  return path.join(project, `${id}.jsonl`);
}

const subagentsOf = (x: { session?: unknown } | undefined) => (x?.session as { subagents: { id: string; name: string; status: string; depth: number; log: string }[] } | undefined)?.subagents;

test("the live attempt lists its session's sub-agents", async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.currentStep = 'groom';
      s.executed = { intake: 1 };
      s.history.push(rec('intake', 1, 'pass'));
    });
    await asAgents(e, m, 'groom');
    await sessionsAt(e, m, 'groom', 1, [U1]);
    await claudeFixture(e, U1);
    const sub = path.join(e.home, '.claude', 'projects', 'p', U1, 'subagents');
    assert.deepEqual(
      subagentsOf((await timelineOf(e, m)).at(-1) as { session?: unknown })?.map(({ id, name, status, depth, log }) => ({ id, name, status, depth, log })),
      [
        { id: 'a1', name: 'Review the diff', status: 'done', depth: 1, log: path.join(sub, 'agent-a1.jsonl') },
        { id: 'a2', name: 'a2', status: 'running', depth: 1, log: path.join(sub, 'agent-a2.jsonl') },
        { id: 'a3', name: 'digger', status: 'running', depth: 2, log: path.join(sub, 'agent-a3.jsonl') },
        { id: 'a4', name: 'Check the tests', status: 'done', depth: 1, log: path.join(sub, 'agent-a4.jsonl') },
        { id: 'a5', name: 'a5', status: 'running', depth: 1, log: path.join(sub, 'agent-a5.jsonl') },
        { id: 'actl-e-pr-ef356ba2d64788ce', name: 'pr-opener', status: 'done', depth: 1, log: path.join(sub, 'agent-actl-e-pr-ef356ba2d64788ce.jsonl') },
      ],
    );
  } finally {
    await e.cleanup();
  }
});

test("a finished claude attempt lists its session's sub-agents", async () => {
  const e = await setup();
  try {
    const m = await pausedAfterGroom(e);
    await sessionsAt(e, m, 'groom', 1, [U1]);
    await claudeFixture(e, U1);
    assert.deepEqual(subagentsOf(attemptOf(await timelineOf(e, m), 'groom', 1))?.map((s) => s.id), ['a1', 'a2', 'a3', 'a4', 'a5', 'actl-e-pr-ef356ba2d64788ce']);
  } finally {
    await e.cleanup();
  }
});

test('a sub-agent its session never finished reads unfinished once its attempt has ended', async () => {
  const e = await setup();
  try {
    const m = await pausedAfterGroom(e);
    await sessionsAt(e, m, 'groom', 1, [U1]);
    await claudeFixture(e, U1);
    assert.deepEqual(
      subagentsOf(attemptOf(await timelineOf(e, m), 'groom', 1))?.map((s) => `${s.id} ${s.status}`),
      ['a1 done', 'a2 unfinished', 'a3 unfinished', 'a4 done', 'a5 unfinished', 'actl-e-pr-ef356ba2d64788ce done'],
    );
  } finally {
    await e.cleanup();
  }
});

test("an attempt whose terminal the live attempt adopted keeps its sub-agents running, as the live attempt lists them", async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.currentStep = 'groom';
      s.executed = { intake: 1, groom: 1 };
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'fail'));
    });
    await asAgents(e, m, 'groom');
    e.liveDriver(m);
    // escalated attempt 1 has a record; attempt 2 adopted its live terminal, so only attempt 1's dir holds the session
    await sessionsAt(e, m, 'groom', 1, [U1]);
    e.deps.hc.add({
      name: terminalName(m.runId, m.ticket!, 'groom', 1),
      labels: { 'percolator.run': m.runId, 'percolator.step': 'groom', 'percolator.session': U1 },
    });
    await claudeFixture(e, U1);
    const timeline = await timelineOf(e, m);
    const statuses = (x: { session?: unknown } | undefined) => subagentsOf(x)?.map((s) => `${s.id} ${s.status}`);
    const want = ['a1 done', 'a2 running', 'a3 running', 'a4 done', 'a5 running', 'actl-e-pr-ef356ba2d64788ce done'];
    assert.deepEqual(statuses(attemptOf(timeline, 'groom', 1)), want);
    assert.deepEqual(statuses(timeline.at(-1) as { session?: unknown }), want);
  } finally {
    await e.cleanup();
  }
});

test("status json lists Claude's projects once for every run and attempt", async () => {
  const e = await setup();
  try {
    const a = await pausedAfterGroom(e);
    e.clock.t += 1000;
    const b = await pausedAfterGroom(e, '#6');
    await sessionsAt(e, a, 'intake', 1, [U1]);
    await sessionsAt(e, a, 'groom', 1, [U2]);
    await sessionsAt(e, b, 'groom', 1, [U9]);
    const log = await claudeLog(e, U9);
    let lists = 0;
    const find = sessionLogFinder(path.join(e.home, '.claude'), async (dir) => {
      lists++;
      return fs.readdir(dir, { withFileTypes: true });
    });
    const j = await statusJson(e.deps, find);
    const runB = j.runs.find((r) => r.id === b.runId) as Readable;
    assert.deepEqual(attemptOf(runB.timeline, 'groom', 1)?.session, { id: U9, log, earlier: [], subagents: [] });
    // projects, then its one project dir: once for the whole call
    assert.equal(lists, 2);
  } finally {
    await e.cleanup();
  }
});

const gateEntries = (tl: TimelineJson[]) => tl.filter((x) => x.kind === 'attempt' && x.step === 'approve-groom');

test('a gate attempt carries its decision and who made it, from decision.json', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.history.push(
        rec('intake', 1, 'pass'),
        rec('groom', 1, 'pass'),
        rec('approve-groom', 1, 'fail', { findings: rel('approve-groom', 1, 'findings') }),
        rec('groom', 2, 'pass'),
        rec('approve-groom', 2, 'pass', { approval: rel('approve-groom', 2, 'approval') }),
      );
    });
    await writeJson(path.join(e.dir(m), 'steps', 'approve-groom', '1', 'decision.json'), { decision: 'reject', by: 'zidious', via: 'local', feedback: 'x' });
    await writeJson(path.join(e.dir(m), 'steps', 'approve-groom', '2', 'decision.json'), { decision: 'approve', by: 'zidious', via: 'local' });
    assert.deepEqual(
      gateEntries(await timelineOf(e, m)).map((x) => x.kind === 'attempt' && x.decision),
      [{ decision: 'reject', by: 'zidious' }, { decision: 'approve', by: 'zidious' }],
    );
  } finally {
    await e.cleanup();
  }
});

test('a gate decided by a GitHub comment takes who from its approval or findings output', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.history.push(
        rec('approve-groom', 1, 'fail', { findings: rel('approve-groom', 1, 'findings') }),
        rec('approve-groom', 2, 'pass', { approval: rel('approve-groom', 2, 'approval') }),
      );
    });
    const out = async (attempt: number, key: string, text: string) => {
      const f = path.join(e.dir(m), rel('approve-groom', attempt, key));
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, text);
    };
    await out(2, 'approval', 'Approved by @octo via comment https://github.com/o/r/issues/5#issuecomment-9\n');
    await out(1, 'findings', 'Rejected by @octo-cat: tighten scope\n');
    assert.deepEqual(
      gateEntries(await timelineOf(e, m)).map((x) => x.kind === 'attempt' && x.decision),
      [{ decision: 'reject', by: 'octo-cat' }, { decision: 'approve', by: 'octo' }],
    );
  } finally {
    await e.cleanup();
  }
});

test('a gate decision without a readable decision.json or output has no by', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.history.push(rec('approve-groom', 1, 'pass', { approval: rel('approve-groom', 1, 'approval') }));
    });
    const f = path.join(e.dir(m), 'steps', 'approve-groom', '1', 'decision.json');
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, 'not json');
    const entry = gateEntries(await timelineOf(e, m))[0] as { decision?: unknown };
    assert.deepEqual(entry.decision, { decision: 'approve' });
    assert.notEqual((await e.full(m)).status, 'unreadable');
  } finally {
    await e.cleanup();
  }
});

test('agent attempts and escalated gate attempts carry no decision', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'approve-groom';
      s.history.push(rec('groom', 1, 'pass'), rec('approve-groom', 1, 'escalate'));
    });
    const [groomEntry, gateEntry] = await timelineOf(e, m);
    assert.equal('decision' in groomEntry!, false);
    assert.equal('decision' in gateEntry!, false);
  } finally {
    await e.cleanup();
  }
});

async function reviewLoop(e: Env, m: RunMeta, round: number): Promise<TimelineJson[]> {
  await e.edit(m, (s) => {
    s.currentStep = 'deliver';
    s.rounds = { review: round };
    s.history.push(
      rec('implement', 1, 'pass'),
      rec('review', 1, 'fail'),
      rec('implement', 2, 'pass'),
      rec('review', 2, 'fail'),
      rec('implement', 3, 'pass'),
      rec('review', 3, 'fail'),
    );
  });
  return timelineOf(e, m);
}

test('a loop at its cap adds a cap entry right after the attempt that hit it', async () => {
  const e = await setup();
  try {
    const tl = await reviewLoop(e, await e.prepare(), 3);
    const i = tl.findIndex((x) => x.kind === 'cap');
    assert.deepEqual(tl[i], { kind: 'cap', loop: 'review', from: 'review', to: 'implement', max: 3, at: T2 });
    assert.deepEqual(tl[i - 1], { ...tl[i - 1], step: 'review', attempt: 3 });
  } finally {
    await e.cleanup();
  }
});

test('a loop under its cap adds no cap entry', async () => {
  const e = await setup();
  try {
    const tl = await reviewLoop(e, await e.prepare(), 2);
    assert.equal(tl.some((x) => x.kind === 'cap'), false);
  } finally {
    await e.cleanup();
  }
});

test('gate with live driver', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    e.liveDriver(m);
    await writeJson(path.join(e.dir(m), 'issue.json'), { repo: REPO, number: 5, title: 'Fix the thing', url: `https://${REPO}/issues/5` });
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        ticket: { ref: TICKET, number: 5, title: 'Fix the thing', url: `https://${REPO}/issues/5` },
        status: 'waiting',
        currentStep: 'approve-groom',
        driver: { alive: true, terminal: m.driver, space: m.space, shown: false },
        attention: { kind: 'gate', since: NOW.toISOString(), message: 'approve-groom is waiting for approval', detail: 'Rejecting sends the run back to groom with your feedback.', commentUrl: URL, review: groomReview(e, m), actions: ['approve', 'reject'] },
        steps: gateSteps(e, m),
        terminals: { driver: m.driver },
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('dead-driver gate', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        status: 'waiting',
        currentStep: 'approve-groom',
        attention: { kind: 'gate', since: NOW.toISOString(), message: 'approve-groom is waiting for approval', detail: 'Rejecting sends the run back to groom with your feedback.', commentUrl: URL, review: groomReview(e, m), actions: ['approve', 'reject'] },
        steps: gateSteps(e, m),
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('decided gate', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    await writeJson(path.join(e.dir(m), 'steps', 'approve-groom', '1', 'decision.json'), { decision: 'approve', by: 'alice', via: 'local' });
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        status: 'waiting',
        currentStep: 'approve-groom',
        attention: { kind: 'stalled', since: NOW.toISOString(), message: 'approved; resume to continue', actions: ['resume'] },
        steps: gateSteps(e, m),
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('paused at cap', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const findings = rel('approve-groom', 3, 'findings');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'approve-groom';
      s.pausedReason = 'cap: approve-groom reached 3 rounds';
      s.pausedCap = 'approve-groom';
      s.rounds['approve-groom'] = 3;
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 3, 'pass'), rec('approve-groom', 3, 'fail', { findings }));
    });
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        status: 'paused',
        currentStep: 'approve-groom',
        attention: {
          kind: 'cap',
          since: T2,
          message: 'approve-groom hit its cap (reached 3 rounds)',
          detail: 'Grant one more round and the run goes back with the open findings.',
          review: [{ step: 'approve-groom', key: 'findings', path: path.join(e.dir(m), findings) }],
          actions: ['grant'],
        },
        steps: steps({
          intake: done(),
          groom: done(3),
          'approve-groom': { status: 'fail', attempts: 3, startedAt: T1, endedAt: T2, outputs: { findings: path.join(e.dir(m), findings) } },
        }),
        loops: loops({ 'approve-groom': 3 }),
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('paused on escalate', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.pausedReason = 'escalate: plan';
      s.history.push(rec('plan', 1, 'escalate'));
    });
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        status: 'paused',
        currentStep: 'plan',
        attention: { kind: 'paused', since: T2, message: 'plan paused', detail: 'escalate: plan', review: [], actions: ['resume'] },
        steps: steps({ plan: { status: 'escalate', attempts: 1, startedAt: T1, endedAt: T2, outputs: {} } }),
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('a run started with the default config file has config null, and Run again leaves --config out', async () => {
  const e = await setup();
  try {
    const m = { ...(await e.prepare()), configFile: path.join(e.home, '.percolator', 'config.yaml') };
    await writeRunMeta(e.dir(m), m);
    await e.edit(m, (s) => {
      s.status = 'failed';
      s.currentStep = 'implement';
    });
    const r = (await e.status(m)) as Extract<RunStatusJson, { pipeline: string }>;
    assert.equal(r.config, null);
    assert.equal(r.profile, 'work');
    assert.deepEqual(r.attention?.commands, [`perc run ${TICKET} --pipeline feature --repo ${m.repoRoot} --profile work`]);
  } finally {
    await e.cleanup();
  }
});

test('failed run with worktree → failed attention (clean)', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const summary = rel('implement', 1, 'summary');
    await e.edit(m, (s) => {
      s.status = 'failed';
      s.currentStep = 'implement';
      s.history.push(rec('implement', 1, 'fail', { summary }));
    });
    e.deps.hc.calls.length = 0;
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        status: 'failed',
        currentStep: 'implement',
        attention: {
          kind: 'failed',
          since: T2,
          message: 'implement failed',
          detail: "A failed run can't be resumed. Start a new run for the ticket, then delete this one (or clean it up to keep its record).",
          review: [{ step: 'implement', key: 'summary', path: path.join(e.dir(m), summary) }],
          actions: ['run-again', 'clean'],
          commands: [`perc run ${TICKET} --pipeline feature --repo ${m.repoRoot} --config ${m.configFile} --profile work`],
        },
        steps: steps({ implement: { status: 'fail', attempts: 1, startedAt: T1, endedAt: T2, outputs: { summary: path.join(e.dir(m), summary) } } }),
      }),
    );
    assert.deepEqual(e.deps.hc.calls, [], 'a failed run asks hc nothing');
  } finally {
    await e.cleanup();
  }
});

test('failed run after clean → no attention', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const summary = rel('implement', 1, 'summary');
    await e.edit(m, (s) => {
      s.status = 'failed';
      s.currentStep = 'implement';
      s.history.push(rec('implement', 1, 'fail', { summary }));
    });
    await fs.rm(m.worktree, { recursive: true, force: true });
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        status: 'failed',
        currentStep: 'implement',
        steps: steps({ implement: { status: 'fail', attempts: 1, startedAt: T1, endedAt: T2, outputs: { summary: path.join(e.dir(m), summary) } } }),
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('stalled running', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => (s.currentStep = 'plan'));
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        currentStep: 'plan',
        attention: { kind: 'stalled', since: m.createdAt, ...STALLED_PLAN, actions: ['resume'] },
        steps: steps({ plan: { status: 'running' } }),
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('agent blocked', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => (s.currentStep = 'groom'));
    e.liveDriver(m);
    const term = terminalName(m.runId, m.ticket!, 'groom', 1);
    e.deps.hc.add({ name: term, labels: { 'percolator.run': m.runId, 'percolator.step': 'groom' } });
    await writeJson(path.join(e.dir(m), 'attention.json'), { stepId: 'groom', terminal: term, kind: 'blocked', at: T1 });
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        currentStep: 'groom',
        driver: { alive: true, terminal: m.driver, space: m.space, shown: false },
        attention: { kind: 'agent', since: T1, terminal: term, agentState: 'blocked', message: `groom's agent is blocked in terminal ${term}`, detail: "Attend the agent's terminal.", actions: ['open-pane'] },
        steps: steps({ groom: { status: 'running' } }),
        terminals: { driver: m.driver, groom: term },
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('running', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => (s.currentStep = 'implement'));
    e.liveDriver(m);
    // attention.json of an earlier step is stale: no agent attention
    await writeJson(path.join(e.dir(m), 'attention.json'), { stepId: 'groom', terminal: 'x', kind: 'idle', at: T1 });
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        currentStep: 'implement',
        driver: { alive: true, terminal: m.driver, space: m.space, shown: false },
        steps: steps({ implement: { status: 'running' } }),
        terminals: { driver: m.driver },
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('completed', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const prFile = rel('deliver', 1, 'pr_url');
    await e.edit(m, (s) => {
      s.status = 'completed';
      delete s.currentStep;
      s.history.push(rec('deliver', 1, 'pass', { pr_url: prFile }));
    });
    await fs.mkdir(path.dirname(path.join(e.dir(m), prFile)), { recursive: true });
    await fs.writeFile(path.join(e.dir(m), prFile), `https://${REPO}/pull/3\n`);
    e.liveDriver(m); // a leftover driver terminal is not looked up
    e.deps.hc.calls.length = 0;
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        status: 'completed',
        steps: steps({ deliver: done(1, { pr_url: path.join(e.dir(m), prFile) }) }),
        pr: { url: `https://${REPO}/pull/3` },
      }),
    );
    assert.deepEqual(e.deps.hc.calls, [], 'a completed run asks hc nothing');
  } finally {
    await e.cleanup();
  }
});

test('steps from graph.json', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const f1 = rel('review', 1, 'findings');
    const f2 = rel('review', 2, 'findings');
    await e.edit(m, (s) => {
      s.currentStep = 'implement';
      s.rounds['review'] = 1;
      s.history.push(
        rec('implement', 1, 'pass'),
        rec('review', 1, 'fail', { findings: f1 }),
        rec('implement', 2, 'pass'),
        { stepId: 'review', attempt: 2, startedAt: T2, endedAt: T2, status: 'fail', outputs: { findings: f2 } },
      );
    });
    e.liveDriver(m);
    const r = await e.status(m);
    assert.deepEqual(
      r,
      expected(m, {
        currentStep: 'implement',
        driver: { alive: true, terminal: m.driver, space: m.space, shown: false },
        steps: steps({
          implement: { status: 'running', attempts: 2, startedAt: T1, endedAt: T2, outputs: {} },
          review: { status: 'fail', attempts: 2, startedAt: T2, endedAt: T2, outputs: { findings: path.join(e.dir(m), f2) } },
        }),
        loops: loops({ review: 1 }),
        terminals: { driver: m.driver },
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('steps from history only', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.rm(path.join(e.dir(m), 'graph.json'));
    await e.edit(m, (s) => {
      s.currentStep = 'lint';
      s.history.push(
        rec('intake', 1, 'pass'),
        rec('groom', 1, 'pass'),
        rec('approve-groom', 1, 'pass'),
        rec('plan', 1, 'pass'),
        rec('check', 1, 'pass'),
        rec('lint', 1, 'fail'),
      );
    });
    await writeJson(path.join(e.dir(m), 'steps', 'check', '1', 'decision.json'), { decision: 'approve', by: 'a', via: 'local' });
    await writeJson(path.join(e.dir(m), 'steps', 'approve-groom', '1', 'decision.json'), { decision: 'approve', by: 'a', via: 'local' });
    e.liveDriver(m);
    const pass = (id: string, stage: string, role: string, kind: string) => ({ id, stage, role, kind, ...done() });
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        currentStep: 'lint',
        driver: { alive: true, terminal: m.driver, space: m.space, shown: false },
        steps: [
          pass('intake', 'intake', 'core', 'agent'),
          pass('groom', 'groom', 'core', 'agent'),
          pass('approve-groom', 'groom', 'node', 'gate'),
          pass('plan', 'plan', 'core', 'agent'),
          pass('check', 'plan', 'node', 'gate'),
          { id: 'lint', stage: 'plan', role: 'node', kind: 'agent', status: 'running', attempts: 1, startedAt: T1, endedAt: T2, outputs: {} },
        ],
        loops: [],
        terminals: { driver: m.driver },
        graph: 'history',
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('history only: a waiting gate with no history record yet is still a step', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.rm(path.join(e.dir(m), 'graph.json'));
    await e.waitAtGate(m);
    const groomOut = path.join(e.dir(m), rel('groom', 1, 'groomed_ticket'));
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        status: 'waiting',
        currentStep: 'approve-groom',
        // without graph.json the loops are unknown, so the gate does not say where a reject goes
        attention: { kind: 'gate', since: NOW.toISOString(), message: 'approve-groom is waiting for approval', commentUrl: URL, review: groomReview(e, m), actions: ['approve', 'reject'] },
        steps: [
          { id: 'intake', stage: 'intake', role: 'core', kind: 'agent', ...done() },
          { id: 'groom', stage: 'groom', role: 'core', kind: 'agent', ...done(1, { groomed_ticket: groomOut }) },
          { id: 'approve-groom', stage: 'groom', role: 'node', kind: 'gate', status: 'waiting', attempts: 0, outputs: {} },
        ],
        loops: [],
        graph: 'history',
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('a configured gate with another name shows as a gate before it decides', async () => {
  const e = await setup();
  try {
    await e.writeConfig('    nodes:\n      sign-off: { kind: gate, after: groom, on_fail: { back_to: groom, max_rounds: 3 } }');
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.currentStep = 'sign-off';
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'pass', { groomed_ticket: rel('groom', 1, 'groomed_ticket') }));
    });
    await writeJson(path.join(e.dir(m), 'waiting.json'), {
      stepId: 'sign-off',
      stepDir: path.join(e.dir(m), 'steps', 'sign-off', '1'),
      since: NOW.toISOString(),
      commentUrl: URL,
    });
    const r = (await e.status(m)) as Readable;
    assert.deepEqual(r.steps.find((s) => s.id === 'sign-off'), {
      id: 'sign-off',
      stage: 'groom',
      role: 'node',
      kind: 'gate',
      status: 'waiting',
      attempts: 0,
      outputs: {},
    });
  } finally {
    await e.cleanup();
  }
});

test('history only: a step is a gate by its records, not its name', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.rm(path.join(e.dir(m), 'graph.json'));
    await e.edit(m, (s) => {
      s.currentStep = 'plan';
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'pass'), rec('approve-groom', 1, 'pass'));
    });
    e.liveDriver(m);
    const r = (await e.status(m)) as Readable;
    assert.equal(r.steps.find((s) => s.id === 'approve-groom')?.kind, 'agent');
  } finally {
    await e.cleanup();
  }
});

test('history only: a running step with no history record yet is still a step', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.rm(path.join(e.dir(m), 'graph.json'));
    await e.edit(m, (s) => {
      s.currentStep = 'groom';
      s.history.push(rec('intake', 1, 'pass'));
    });
    e.liveDriver(m);
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        currentStep: 'groom',
        driver: { alive: true, terminal: m.driver, space: m.space, shown: false },
        steps: [
          { id: 'intake', stage: 'intake', role: 'core', kind: 'agent', ...done() },
          { id: 'groom', stage: 'groom', role: 'core', kind: 'agent', status: 'running', attempts: 0, outputs: {} },
        ],
        loops: [],
        terminals: { driver: m.driver },
        graph: 'history',
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('history only: a custom first step gets stage before-all and role node', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.rm(path.join(e.dir(m), 'graph.json'));
    await e.edit(m, (s) => (s.currentStep = 'setup'));
    e.liveDriver(m);
    assert.deepEqual(
      await e.status(m),
      expected(m, {
        currentStep: 'setup',
        driver: { alive: true, terminal: m.driver, space: m.space, shown: false },
        steps: [{ id: 'setup', stage: 'before-all', role: 'node', kind: 'agent', status: 'running', attempts: 0, outputs: {} }],
        loops: [],
        terminals: { driver: m.driver },
        graph: 'history',
      }),
    );
  } finally {
    await e.cleanup();
  }
});

test('gate review is the groomed ticket', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    // an earlier step's outputs are not what the gate follows
    await e.edit(m, (s) => (s.history[0]!.outputs = { issue: rel('intake', 1, 'issue') }));
    const r = (await e.status(m)) as { attention?: { review?: unknown } };
    const abs = path.join(e.dir(m), 'steps', 'groom', '1', 'outputs', 'groomed_ticket.md');
    assert.ok(path.isAbsolute(abs));
    assert.deepEqual(r.attention?.review, [{ step: 'groom', key: 'groomed_ticket', path: abs }]);
  } finally {
    await e.cleanup();
  }
});

test('status json keeps going past a broken run', async () => {
  const e = await setup();
  try {
    const good = await e.prepare();
    e.clock.t += 1000;
    // one ticket each: a ticket has at most one live run
    const badGraph = await e.prepare('#6');
    await fs.writeFile(path.join(e.dir(badGraph), 'graph.json'), '{"version": 2}');
    const broken = path.join(e.home, '.percolator', 'runs', 't9-broken');
    await fs.mkdir(broken, { recursive: true });
    const graphFile = path.join(e.dir(badGraph), 'graph.json');
    e.clock.t += 1000;
    const noState = await e.prepare('#7');
    const noStateFile = path.join(e.dir(noState), 'state.json');
    await fs.rm(noStateFile);
    e.clock.t += 1000;
    const badState = await e.prepare('#8');
    const badStateFile = path.join(e.dir(badState), 'state.json');
    await fs.writeFile(badStateFile, '{not json');
    assert.deepEqual(await statusJson(e.deps), {
      schema: 4,
      runs: [
        {
          id: noState.runId,
          status: 'unreadable',
          error: `Cannot read run state ${noStateFile}: ENOENT: no such file or directory, open '${noStateFile}'`,
        },
        { id: badGraph.runId, status: 'unreadable', error: `Run graph ${graphFile} is invalid: version: Invalid input: expected 1; start a new run` },
        expected(good, { ...FRESH, attention: { kind: 'stalled', since: good.createdAt, ...STALLED_FRESH, actions: ['resume'] }, timeline: freshTimeline(good) }),
        { id: badState.runId, status: 'unreadable', error: `Run state ${badStateFile} is not valid JSON` },
        { id: 't9-broken', status: 'unreadable', error: `Run metadata ${path.join(broken, 'run.json')} is missing or invalid: file not found` },
      ],
      watcher: { alive: false, repos: [] },
    });
  } finally {
    await e.cleanup();
  }
});

test('status json reads runs four at a time, in listRuns order', async () => {
  const e = await setup();
  try {
    for (let i = 0; i < 6; i++) {
      await e.prepare(`#${5 + i}`);
      e.clock.t += 1000;
    }
    let inFlight = 0;
    let most = 0;
    // a barrier, not a delay: every read waits until four are in flight, then all go on (later reads pass
    // straight through), so the peak is four whatever the load; a limit below four would never fill it, and the
    // fallback timer opens it so the test fails on `most` instead of hanging
    let open: () => void = () => {};
    const opened = new Promise<void>((r) => {
      open = r;
    });
    const fallback = setTimeout(() => open(), 5000);
    const get = e.deps.hc.get.bind(e.deps.hc);
    e.deps.hc.get = async (name) => {
      inFlight++;
      most = Math.max(most, inFlight);
      // a moment more, so a fifth read a looser limit would let in arrives before the four go on
      if (inFlight === 4) setTimeout(() => open(), 50);
      await opened;
      inFlight--;
      return get(name);
    };
    const j = await statusJson(e.deps);
    clearTimeout(fallback);
    assert.deepEqual(
      j.runs.map((r) => r.id),
      (await listRuns(e.home)).map((l) => l.meta!.runId),
    );
    assert.equal(j.runs.length, 6);
    assert.equal(most, 4);
  } finally {
    await e.cleanup();
  }
});

test('status json never loads config', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await fs.rm(e.configFile);
    assert.deepEqual(await statusJson(e.deps), { schema: 4, runs: [expected(m, { ...FRESH, attention: { kind: 'stalled', since: m.createdAt, ...STALLED_FRESH, actions: ['resume'] }, timeline: freshTimeline(m) })], watcher: { alive: false, repos: [] } });
  } finally {
    await e.cleanup();
  }
});

/** Rewrites `m`'s run.json with `over` merged in, dropping the keys in `drop`; returns the new meta. */
async function rewriteMeta(e: Env, m: RunMeta, over: Partial<RunMeta>, drop: (keyof RunMeta)[] = []): Promise<RunMeta> {
  const next = { ...m, ...over } as Record<string, unknown>;
  for (const k of drop) delete next[k];
  await writeRunMeta(e.dir(m), next as RunMeta);
  return next as RunMeta;
}

/** A prepared run turned into a ticketless dd-alert run (run.json without ticket or issue). */
async function ticketless(e: Env): Promise<RunMeta> {
  const m = await e.prepare('#9');
  return rewriteMeta(e, m, { pipeline: 'dd-alert', inputs: { alert_url: 'https://dd/x' } }, ['ticket', 'issue']);
}

test('statusJson is schema 4 with pipeline and inputs', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const hotfix = await rewriteMeta(e, m, { pipeline: 'hotfix', inputs: { service: 'api', note: 'a=b c' } });
    const j = await statusJson(e.deps);
    assert.equal(j.schema, 4);
    const r = j.runs[0] as Readable;
    assert.deepEqual([r.pipeline, r.inputs, r.ticket, r.parent, r.children], ['hotfix', hotfix.inputs, { ref: TICKET, number: 5 }, null, []]);
  } finally {
    await e.cleanup();
  }
});

test('a ticketless run has ticket null', async () => {
  const e = await setup();
  try {
    const m = await ticketless(e);
    const r = (await e.status(m)) as Readable;
    assert.equal(r.ticket, null);
    assert.equal(r.pipeline, 'dd-alert');
    assert.deepEqual(r.inputs, { alert_url: 'https://dd/x' });
  } finally {
    await e.cleanup();
  }
});

test('a ticketless gate is answered here: no commentUrl, its own message', async () => {
  const e = await setup();
  try {
    const m = await ticketless(e);
    await e.edit(m, (s) => {
      s.currentStep = 'approve-groom';
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'pass', { groomed_ticket: rel('groom', 1, 'groomed_ticket') }));
    });
    await writeJson(path.join(e.dir(m), 'waiting.json'), {
      stepId: 'approve-groom',
      stepDir: path.join(e.dir(m), 'steps', 'approve-groom', '1'),
      since: NOW.toISOString(),
    });
    e.liveDriver(m);
    const r = (await e.status(m)) as Readable;
    assert.deepEqual(r.attention, {
      kind: 'gate',
      since: NOW.toISOString(),
      message: 'approve or reject here (no issue to comment on)',
      detail: 'Rejecting sends the run back to groom with your feedback.',
      review: groomReview(e, m),
      actions: ['approve', 'reject'],
    });
  } finally {
    await e.cleanup();
  }
});

test('a failed ticketless run says how to start it again with its pipeline and inputs', async () => {
  const e = await setup();
  try {
    const m = await ticketless(e);
    await e.edit(m, (s) => {
      s.status = 'failed';
      s.currentStep = 'implement';
      s.history.push(rec('implement', 1, 'fail'));
    });
    const r = (await e.status(m)) as Readable;
    const again = `perc run --pipeline dd-alert --input alert_url=https://dd/x --repo ${m.repoRoot} --config ${m.configFile} --profile work`;
    assert.deepEqual(r.attention?.commands, [again]);
    assert.deepEqual(attentionNext(r.attention!, r), [again, `perc delete ${m.runId}`, `perc clean ${m.runId}`]);
  } finally {
    await e.cleanup();
  }
});

test('a run where no exit ran fails at its last exit', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const reason = 'no exit ran: post (output reviewers < 2) was false; fix the guard or remove it';
    await e.edit(m, (s) => {
      s.status = 'failed';
      s.currentStep = 'post';
      s.failedReason = reason;
      s.history.push(rec('post', 1, 'skipped'));
    });
    const r = (await e.status(m)) as Readable;
    assert.equal(r.attention?.kind, 'failed');
    assert.equal(r.attention?.message, `post failed (${reason})`);
    assert.equal(r.currentStep, 'post');
  } finally {
    await e.cleanup();
  }
});

test('status lists the issues a run opened', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const write = async (attempt: number, text: string) => {
      const file = path.join(e.dir(m), rel('ship', attempt, 'issue_urls'));
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    };
    await write(1, `https://${REPO}/issues/40\n`);
    // the latest issue_urls wins; a line that is not an issue url is skipped
    await write(2, `https://${REPO}/issues/41\r\nnot a url\n\nhttps://github.com/O/Other/issues/7\n`);
    await e.edit(m, (s) => {
      s.status = 'completed';
      s.history.push(rec('ship', 1, 'pass', { issue_urls: rel('ship', 1, 'issue_urls') }), rec('ship', 2, 'pass', { issue_urls: rel('ship', 2, 'issue_urls') }));
    });
    const r = (await e.status(m)) as Readable;
    assert.deepEqual(r.opened, [
      { ref: `${REPO}#41`, url: `https://${REPO}/issues/41` },
      { ref: 'github.com/o/other#7', url: 'https://github.com/O/Other/issues/7' },
    ]);
  } finally {
    await e.cleanup();
  }
});

test('a recorded issue_urls output whose file is gone opens nothing and keeps the run readable', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'completed';
      s.history.push(rec('ship', 1, 'pass', { issue_urls: rel('ship', 1, 'issue_urls') }));
    });
    const r = (await e.status(m)) as Readable;
    assert.equal(r.status, 'completed');
    assert.deepEqual(r.opened, []);
  } finally {
    await e.cleanup();
  }
});

test('children list linked runs', async () => {
  const e = await setup();
  try {
    const parent = await e.prepare();
    e.clock.t += 1000;
    const c = await e.prepare('#6');
    const child = await rewriteMeta(e, c, { pipeline: 'hotfix', parent: parent.runId });
    const j = await statusJson(e.deps);
    const of = (id: string) => j.runs.find((r) => r.id === id) as Readable;
    assert.deepEqual(of(parent.runId).children, [{ id: child.runId, pipeline: 'hotfix', status: 'running' }]);
    assert.equal(of(child.runId).parent, parent.runId);
    assert.deepEqual(of(child.runId).children, []);
    // one run read alone lists its children too
    assert.deepEqual(((await e.status(parent)) as Readable).children, [{ id: child.runId, pipeline: 'hotfix', status: 'running' }]);
  } finally {
    await e.cleanup();
  }
});

test('status orders slices by index with their titles', async () => {
  const e = await setup();
  try {
    const parent = await e.prepare();
    e.clock.t += 1000;
    const a = await rewriteMeta(e, await e.prepare('#6'), { parent: parent.runId });
    e.clock.t += 1000;
    const b = await rewriteMeta(e, await e.prepare('#7'), { parent: parent.runId });
    const pending = `${parent.runId}-s3`;
    const fanout = {
      children: [
        { index: 2, id: a.runId, title: 'Panel rows' },
        { index: 3, id: pending, title: 'Docs' },
        { index: 1, id: b.runId, title: 'Status field' },
      ],
    };
    await fs.writeFile(path.join(e.dir(parent), 'fanout.json'), JSON.stringify(fanout));
    const j = await statusJson(e.deps);
    const of = (id: string) => j.runs.find((r) => r.id === id) as Readable;
    // a slice not started yet has no run dir: it is listed as pending, on the parent's pipeline
    assert.deepEqual(of(parent.runId).children, [
      { id: b.runId, pipeline: 'feature', status: 'running', slice: { index: 1, title: 'Status field' } },
      { id: a.runId, pipeline: 'feature', status: 'running', slice: { index: 2, title: 'Panel rows' } },
      { id: pending, pipeline: 'feature', status: 'pending', slice: { index: 3, title: 'Docs' } },
    ]);
  } finally {
    await e.cleanup();
  }
});

test('a broken fanout.json leaves the parent readable with its listed children', async () => {
  const e = await setup();
  try {
    const parent = await e.prepare();
    e.clock.t += 1000;
    const c = await rewriteMeta(e, await e.prepare('#6'), { parent: parent.runId });
    await fs.writeFile(path.join(e.dir(parent), 'fanout.json'), '{ not json');
    const r = (await e.status(parent)) as Readable;
    assert.deepEqual(r.children, [{ id: c.runId, pipeline: 'feature', status: 'running' }]);
  } finally {
    await e.cleanup();
  }
});

test('a failed fan-out slice says to delete it and resume its parent, never to start a new run', async () => {
  const e = await setup();
  try {
    const parent = await e.prepare();
    e.clock.t += 1000;
    const c = await e.prepare('#6');
    const fanOut = { parent: parent.runId, slice: 2, from: 'implement', title: 'Panel rows' };
    const slice = await rewriteMeta(e, c, { pipeline: 'epic', parent: parent.runId, fanOut });
    await e.edit(slice, (s) => {
      s.status = 'failed';
      s.currentStep = 'implement';
      s.history.push(rec('implement', 1, 'fail'));
    });
    const r = (await e.status(slice)) as Readable;
    assert.equal(r.attention?.detail, `Delete this slice (its branch stays), then resume ${parent.runId} to run it again`);
    assert.equal(r.attention?.commands, undefined);
    assert.deepEqual(r.attention?.actions, ['clean']);
    assert.deepEqual(attentionNext(r.attention!, r), [`perc delete ${slice.runId}`, `perc resume ${parent.runId}`]);
    // a routed child (a parent, no fanOut) still starts a new run
    const routed = await rewriteMeta(e, slice, { pipeline: 'hotfix' }, ['fanOut']);
    const rr = (await e.status(routed)) as Readable;
    assert.deepEqual(rr.attention?.commands, [`perc run ${REPO}#6 --pipeline hotfix --repo ${routed.repoRoot} --config ${routed.configFile} --profile work`]);
  } finally {
    await e.cleanup();
  }
});

test('a child with run.json but no state.json yet is listed as running', async () => {
  const e = await setup();
  try {
    const parent = await e.prepare();
    e.clock.t += 1000;
    const c = await rewriteMeta(e, await e.prepare('#6'), { parent: parent.runId });
    await fs.rm(path.join(e.dir(c), 'state.json'));
    const r = (await e.status(parent)) as Readable;
    assert.deepEqual(r.children, [{ id: c.runId, pipeline: 'feature', status: 'running' }]);
  } finally {
    await e.cleanup();
  }
});

const driverOf = (r: RunStatusJson) => (r as Extract<RunStatusJson, { driver: unknown }>).driver;

test('driver.shown is true when the owned driver carries the run\'s space', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    e.deps.hc.add({ name: m.driver, labels: { 'percolator.run': m.runId, 'percolator.role': 'driver', 'herdr.space': m.space! } });
    assert.deepEqual(driverOf(await e.status(m)), { alive: true, terminal: m.driver, space: m.space, shown: true });
  } finally {
    await e.cleanup();
  }
});

test('driver.shown is false when the driver\'s herdr.space is another space', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    e.deps.hc.add({ name: m.driver, labels: { 'percolator.run': m.runId, 'percolator.role': 'driver', 'herdr.space': 'space-9' } });
    assert.deepEqual(driverOf(await e.status(m)), { alive: true, terminal: m.driver, space: m.space, shown: false });
  } finally {
    await e.cleanup();
  }
});

test('driver.shown is false for a driver this run does not own', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    e.deps.hc.add({ name: m.driver, labels: { 'percolator.run': 'other-run', 'percolator.role': 'driver', 'herdr.space': m.space! } });
    const r = await e.status(m);
    assert.equal('terminals' in r && r.terminals['driver'], undefined);
    assert.equal('driver' in r && r.driver.shown, false);
  } finally {
    await e.cleanup();
  }
});

test('driver has no space when the run has none', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    const { space: _space, ...bare } = m;
    await writeRunMeta(e.dir(m), bare);
    e.liveDriver(m);
    assert.deepEqual(driverOf(await e.status(m)), { alive: true, terminal: m.driver, shown: false });
  } finally {
    await e.cleanup();
  }
});

test('driverAlive is null for another host', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => (s.currentStep = 'plan'));
    const lock = (host: string) => writeJson(path.join(e.dir(m), 'driver.json'), { pid: 4242, host, terminal: null, startedAt: NOW.toISOString() });
    await lock('elsewhere');
    assert.equal(await driverAlive(e.dir(m), m, e.deps), null);
    // no stalled attention when liveness can't be known
    assert.deepEqual(
      await e.status(m),
      expected(m, { currentStep: 'plan', driver: { alive: null, terminal: m.driver, space: m.space, shown: false }, steps: steps({ plan: { status: 'running' } }) }),
    );
    await lock(os.hostname());
    assert.equal(await driverAlive(e.dir(m), m, { ...e.deps, pidAlive: (p) => p === 4242 }), true);
    assert.equal(await driverAlive(e.dir(m), m, { ...e.deps, pidAlive: () => false }), false);
  } finally {
    await e.cleanup();
  }
});

test('driverAlive is false for a lock left by its dead driver terminal (its pid reused)', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    // Herdr restarted: the driver terminal is gone, its driver.json is left behind and pid 4242 belongs to another process
    await writeJson(path.join(e.dir(m), 'driver.json'), { pid: 4242, host: os.hostname(), terminal: 'w9:t9', startedAt: NOW.toISOString() });
    assert.equal(await driverAlive(e.dir(m), m, { ...e.deps, pidAlive: (p) => p === 4242 }), false);
  } finally {
    await e.cleanup();
  }
});

test('driverAlive is null when hc fails and there is no lock, and no stalled attention is raised', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => (s.currentStep = 'plan'));
    e.deps.hc.get = async () => {
      throw new Error('hc not found');
    };
    assert.equal(await driverAlive(e.dir(m), m, e.deps), null);
    assert.deepEqual(
      await e.status(m),
      expected(m, { currentStep: 'plan', driver: { alive: null, terminal: m.driver, space: m.space, shown: false }, steps: steps({ plan: { status: 'running' } }) }),
    );
  } finally {
    await e.cleanup();
  }
});

test('terminals when hc ls returns no labels', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => (s.currentStep = 'groom'));
    e.liveDriver(m);
    const term = terminalName(m.runId, m.ticket!, 'groom', 1);
    e.deps.hc.add({ name: term, labels: { 'percolator.run': m.runId, 'percolator.step': 'groom' } });
    const list = e.deps.hc.list.bind(e.deps.hc);
    // like the real hc ls: the label filter applies, but no labels come back
    e.deps.hc.list = async (o) => (await list(o)).map((t) => ({ ...t, labels: {} }));
    const r = (await e.status(m)) as { terminals?: unknown };
    assert.deepEqual(r.terminals, { driver: m.driver, groom: term });
  } finally {
    await e.cleanup();
  }
});

test('a corrupt waiting.json makes the run unreadable with a located error', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const file = path.join(e.dir(m), 'waiting.json');
    await fs.writeFile(file, '{"stepId": 1}');
    assert.deepEqual(await e.status(m), {
      id: m.runId,
      status: 'unreadable',
      error: `Waiting file ${file} is invalid: stepId: Invalid input: expected string, received number; delete it and resume the run`,
    });
    await fs.writeFile(file, '{oops');
    const r = (await e.status(m)) as { error?: string };
    assert.equal(r.error, `Waiting file ${file} is invalid: ${jsonError('{oops')}; delete it and resume the run`);
  } finally {
    await e.cleanup();
  }
});

function jsonError(text: string): string {
  try {
    JSON.parse(text);
  } catch (err) {
    return (err as Error).message;
  }
  return '';
}

const TURN = { runId: 'r1', step: 'groom', ticket: 'github.com/o/r#5', repoRoot: '/repo' };

test('yourTurn gate', () => {
  assert.deepEqual(yourTurn({ ...TURN, kind: 'gate', step: 'approve-plan', backTo: 'groom' }), {
    message: 'approve-plan is waiting for approval',
    detail: 'Rejecting sends the run back to groom with your feedback.',
    next: ['perc approve r1', 'perc reject r1 "<what to change>"'],
  });
  assert.equal(yourTurn({ ...TURN, kind: 'gate', step: 'approve-plan' }).detail, "Rejecting ends the run; a failed run can't be resumed.");
});

test('yourTurn gate on the last round of its loop says a reject pauses at the cap', () => {
  const gate = { ...TURN, kind: 'gate' as const, step: 'sign-off', backTo: 'plan', capRounds: 3 };
  assert.equal(yourTurn(gate).detail, 'Rejecting pauses the run at its cap (3 rounds); perc resume grants one more.');
  assert.equal(
    yourTurn({ ...gate, capAsksFindings: true }).detail,
    'Rejecting pauses the run at its cap (3 rounds) to ask which findings to fix.',
  );
});

test('a gate on the last round of its loop says a reject pauses at the cap', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    await e.edit(m, (s) => {
      s.rounds['approve-groom'] = 2;
    });
    const r = (await e.status(m)) as Readable;
    assert.equal(r.attention?.detail, 'Rejecting pauses the run at its cap (3 rounds); perc resume grants one more.');
  } finally {
    await e.cleanup();
  }
});

test('yourTurn cap', () => {
  assert.deepEqual(yourTurn({ ...TURN, kind: 'cap', reason: '3 rounds' }), {
    message: 'groom hit its cap (3 rounds)',
    detail: 'Grant one more round and the run goes back with the open findings.',
    next: ['perc resume r1'],
  });
});

test('yourTurn paused', () => {
  assert.deepEqual(yourTurn({ ...TURN, kind: 'paused', reason: 'escalate: groom' }), {
    message: 'groom paused',
    detail: 'escalate: groom',
    next: ['perc resume r1'],
  });
});

test('yourTurn paused names the step once', () => {
  assert.deepEqual(yourTurn({ ...TURN, kind: 'paused', reason: 'groom: agent exited with code 1 without a valid done.json' }), {
    message: 'groom paused',
    detail: 'agent exited with code 1 without a valid done.json',
    next: ['perc resume r1'],
  });
});

test('yourTurn paused with no reason has no detail', () => {
  assert.deepEqual(yourTurn({ ...TURN, kind: 'paused', reason: '' }), { message: 'groom paused', next: ['perc resume r1'] });
  assert.deepEqual(yourTurn({ ...TURN, kind: 'paused', reason: 'groom: ' }), { message: 'groom paused', next: ['perc resume r1'] });
});

test('a transcript path with spaces is found whole', () => {
  const runDir = path.join(os.tmpdir(), 'with space', 'runs', 'r1');
  const t = path.join(runDir, 'steps', 'plan', '2', 'transcript.txt');
  assert.equal(transcriptIn(`task was not delivered to x; check its screen in ${t}, then resume`, runDir, 'plan'), t);
  assert.equal(transcriptIn(`plan: agent exited without a valid done.json; full screen in ${t}`, runDir, 'plan'), t);
  assert.equal(transcriptIn('escalate: plan', runDir, 'plan'), undefined);
  assert.equal(transcriptIn(`full screen in ${path.join(runDir, 'steps', 'groom', '1', 'transcript.txt')}`, runDir, 'plan'), undefined, 'another step');
});

test("a layers: each step's transcript is found in its layer's dir", () => {
  const runDir = path.join(os.tmpdir(), 'runs', 'r1');
  const t = path.join(runDir, 'steps', 'plan.l2', '1', 'transcript.txt');
  assert.equal(transcriptIn(`layer 2 (b2): full screen in ${t}`, runDir, 'plan'), t);
  assert.equal(transcriptIn(`full screen in ${path.join(runDir, 'steps', 'plan.lx', '1', 'transcript.txt')}`, runDir, 'plan'), undefined);
});

test("paused with the agent's saved screen gives its transcript", async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const t = path.join(e.dir(m), 'steps', 'plan', '1', 'transcript.txt');
    await fs.mkdir(path.dirname(t), { recursive: true });
    await fs.writeFile(t, 'screen\n');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.pausedReason = `plan: agent exited with code 1 without a valid done.json; full screen in ${t}`;
      s.history.push(rec('plan', 1, 'escalate'));
    });
    const a = ((await e.status(m)) as { attention?: AttentionJson }).attention;
    assert.equal(a?.message, 'plan paused');
    assert.equal(a?.detail, `agent exited with code 1 without a valid done.json; full screen in ${t}`);
    assert.equal(a?.transcript, t);
  } finally {
    await e.cleanup();
  }
});

test('a transcript the runtime could not save is not given', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const t = path.join(e.dir(m), 'steps', 'plan', '1', 'transcript.txt');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.pausedReason = `plan: agent exited; full screen in ${t}`;
      s.history.push(rec('plan', 1, 'escalate'));
    });
    const a = ((await e.status(m)) as { attention?: AttentionJson }).attention;
    assert.equal(a?.detail, `agent exited; full screen in ${t}`, 'the detail keeps the path');
    assert.equal(a?.transcript, undefined);
  } finally {
    await e.cleanup();
  }
});

test('a transcript of another step is not given', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.pausedReason = `plan: agent exited; full screen in ${path.join(e.dir(m), 'steps', 'groom', '1', 'transcript.txt')}`;
      s.history.push(rec('plan', 1, 'escalate'));
    });
    assert.equal(((await e.status(m)) as { attention?: AttentionJson }).attention?.transcript, undefined);
  } finally {
    await e.cleanup();
  }
});

test('yourTurn failed', () => {
  assert.deepEqual(yourTurn({ ...TURN, kind: 'failed' }), {
    message: 'groom failed',
    detail: "A failed run can't be resumed. Start a new run for the ticket, then delete this one (or clean it up to keep its record).",
    next: ['perc run github.com/o/r#5 --repo /repo', 'perc delete r1', 'perc clean r1'],
  });
});

test('yourTurn failed says why the step failed', () => {
  assert.equal(yourTurn({ ...TURN, kind: 'failed', reason: 'exit code 1', step: 'lint' }).message, 'lint failed (exit code 1)');
  assert.equal(yourTurn({ ...TURN, kind: 'failed' }).message, 'groom failed');
});

test('yourTurn failed on a ticketless run starts a new run of its pipeline', () => {
  const { ticket: _t, ...ticketless } = TURN;
  assert.equal(
    yourTurn({ ...ticketless, kind: 'failed', pipeline: 'dry-fail', inputs: {} }).detail,
    "A failed run can't be resumed. Start a new run of pipeline dry-fail, then delete this one (or clean it up to keep its record).",
  );
});

test('yourTurn failed on another pipeline starts it again with its inputs, quoted when they hold a blank or a quote', () => {
  const { ticket: _t, ...ticketless } = TURN;
  const t = yourTurn({ ...ticketless, kind: 'failed', pipeline: 'dd-alert', inputs: { alert_url: 'https://dd/x', note: 'a b', q: 'say "hi"' } });
  assert.equal(t.next[0], `perc run --pipeline dd-alert --input alert_url=https://dd/x --input note="a b" --input q='say "hi"' --repo /repo`);
  assert.equal(yourTurn({ ...TURN, kind: 'failed', pipeline: 'hotfix', inputs: {} }).next[0], 'perc run github.com/o/r#5 --pipeline hotfix --repo /repo');
  assert.equal(yourTurn({ ...TURN, kind: 'failed', pipeline: 'feature', inputs: {} }).next[0], 'perc run github.com/o/r#5 --pipeline feature --repo /repo');
});

test('runAgain always names the pipeline, and carries the profile and a config file other than the default', () => {
  // a profile may mark another pipeline default: true, so feature is named too
  assert.equal(runAgain({ ticket: 'o/r#1', pipeline: 'feature', repoRoot: '/repo' }), 'perc run o/r#1 --pipeline feature --repo /repo');
  assert.equal(
    runAgain({ ticket: 'o/r#1', pipeline: 'feature', repoRoot: '/repo', profile: 'work', config: 'C:\My Configs\p.yaml' }),
    'perc run o/r#1 --pipeline feature --repo /repo --config "C:\My Configs\p.yaml" --profile work',
  );
});

test('yourTurn gate on a ticketless run is answered here', () => {
  const { ticket: _t, ...ticketless } = TURN;
  assert.equal(yourTurn({ ...ticketless, kind: 'gate', step: 'sign-off' }).message, 'approve or reject here (no issue to comment on)');
});

test('yourTurn stalled after a decision', () => {
  assert.deepEqual(yourTurn({ ...TURN, kind: 'stalled', decision: 'approve' }), {
    message: 'approved; resume to continue',
    next: ['perc resume r1'],
  });
  assert.equal(yourTurn({ ...TURN, kind: 'stalled', decision: 'reject' }).message, 'rejected; resume to continue');
});

test('yourTurn stalled while running', () => {
  assert.deepEqual(yourTurn({ ...TURN, kind: 'stalled' }), {
    message: 'the driver stopped while groom was running',
    detail: 'Nothing is driving this run. Resume picks up at groom.',
    next: ['perc resume r1'],
  });
});

test('yourTurn agent', () => {
  assert.deepEqual(yourTurn({ ...TURN, kind: 'agent', agentState: 'blocked', terminal: 't-1' }), {
    message: "groom's agent is blocked in terminal t-1",
    detail: "Attend the agent's terminal.",
    next: [],
  });
});

/** A prepared run turned into a triage router waiting at pick-pipeline, after a choose agent that wrote `pick`. */
async function waitAtPick(e: Env, pick: string): Promise<RunMeta> {
  const m = await rewriteMeta(e, await e.prepare(), { pipeline: 'triage' });
  await writeJson(path.join(e.dir(m), 'graph.json'), {
    version: 1,
    steps: [
      { id: 'intake', stage: 'intake', role: 'core', kind: 'builtin' },
      { id: 'route.0', stage: 'route', role: 'core', kind: 'builtin' },
      { id: 'route.1', stage: 'route', role: 'core', kind: 'agent' },
      { id: 'pick-pipeline', stage: 'route', role: 'core', kind: 'gate', choices: ['hotfix', 'feature'] },
      { id: 'route.3', stage: 'route', role: 'core', kind: 'builtin' },
    ],
    loops: [{ id: 'pick-pipeline', from: 'pick-pipeline', to: 'route.0', max: 3, atCap: 'escalate' }],
  });
  const pickRel = rel('route.1', 1, 'pick');
  await fs.mkdir(path.dirname(path.join(e.dir(m), pickRel)), { recursive: true });
  await fs.writeFile(path.join(e.dir(m), pickRel), pick);
  await e.edit(m, (s) => {
    s.currentStep = 'pick-pipeline';
    s.history.push(rec('intake', 1, 'pass'), rec('route.0', 1, 'pass'), rec('route.1', 1, 'pass', { pick: pickRel }));
  });
  await writeJson(path.join(e.dir(m), 'waiting.json'), {
    stepId: 'pick-pipeline',
    stepDir: path.join(e.dir(m), 'steps', 'pick-pipeline', '1'),
    since: NOW.toISOString(),
    commentUrl: URL,
  });
  e.liveDriver(m);
  return m;
}

test("a pick-pipeline gate asks you to pick from the router's pipelines, naming the agent's suggestion", async () => {
  const e = await setup();
  try {
    const m = await waitAtPick(e, 'pipeline: hotfix\nunsure: true\nlooks like a bug\n');
    const r = (await e.status(m)) as Readable;
    assert.deepEqual(r.attention, {
      kind: 'gate',
      since: NOW.toISOString(),
      message: 'pick the pipeline for this ticket (the agent suggests hotfix)',
      detail: 'Rejecting has the agent pick again with your feedback.',
      commentUrl: URL,
      review: [{ step: 'route.1', key: 'pick', path: path.join(e.dir(m), rel('route.1', 1, 'pick')) }],
      actions: ['pick', 'reject'],
      choices: ['hotfix', 'feature'],
    });
  } finally {
    await e.cleanup();
  }
});

test('a pick-pipeline gate without a valid suggestion only asks you to pick', async () => {
  const e = await setup();
  try {
    const m = await waitAtPick(e, 'pipeline: spike\nunsure: false\n');
    const a = ((await e.status(m)) as Readable).attention!;
    assert.equal(a.message, 'pick the pipeline for this ticket');
    assert.deepEqual([a.actions, a.choices], [['pick', 'reject'], ['hotfix', 'feature']]);
  } finally {
    await e.cleanup();
  }
});

test('perc status on a pick-pipeline gate names --pipeline for each choice, then reject', async () => {
  const e = await setup();
  try {
    const m = await waitAtPick(e, '');
    const r = (await e.status(m)) as Readable;
    assert.deepEqual(attentionNext(r.attention!, r), [
      `perc approve ${m.runId} --pipeline hotfix`,
      `perc approve ${m.runId} --pipeline feature`,
      `perc reject ${m.runId} "<what to change>"`,
    ]);
  } finally {
    await e.cleanup();
  }
});

test('a pick-pipeline gate decided while the driver is dead asks you to resume, not to pick', async () => {
  const e = await setup();
  try {
    const m = await waitAtPick(e, 'pipeline: hotfix\nunsure: false\n');
    await writeJson(path.join(e.dir(m), 'steps', 'pick-pipeline', '1', 'decision.json'), { decision: 'approve', by: 'alice', via: 'local' });
    await e.deps.hc.rm(m.driver);
    const r = (await e.status(m)) as Readable;
    assert.deepEqual(r.attention, { kind: 'stalled', since: NOW.toISOString(), message: 'approved; resume to continue', actions: ['resume'] });
  } finally {
    await e.cleanup();
  }
});

test('runAgain double-quotes a repo or input with a blank and keeps Windows backslashes single', () => {
  assert.equal(
    runAgain({ ticket: 'o/r#1', pipeline: 'hotfix', inputs: { path: 'C:\\a b\\c' }, repoRoot: 'C:\\My Repos\\r' }),
    'perc run o/r#1 --pipeline hotfix --input path="C:\\a b\\c" --repo "C:\\My Repos\\r"',
  );
});

test('runAgain single-quotes a value with a double quote, $ or backtick, which PowerShell and sh then take as typed', () => {
  const line = (v: string) => runAgain({ inputs: { q: v }, repoRoot: '/repo' });
  assert.equal(line('say "hi"'), `perc run --input q='say "hi"' --repo /repo`);
  assert.equal(line('cost $5'), `perc run --input q='cost $5' --repo /repo`);
  assert.equal(line('a`b'), "perc run --input q='a`b' --repo /repo");
  assert.equal(line("it's"), `perc run --input q="it's" --repo /repo`);
  // both kinds of quote: PowerShell's '' escape (Windows is the owner's OS)
  assert.equal(line(`it's "x"`), `perc run --input q='it''s "x"' --repo /repo`);
});

/** Writes `~/.percolator/watch/watch.json` as perc watch does. */
async function writeWatch(e: Env, over: Record<string, unknown> = {}): Promise<void> {
  await writeJson(path.join(e.home, '.percolator', 'watch', 'watch.json'), {
    pid: 4242,
    host: os.hostname(),
    terminal: 'w1',
    startedAt: T1,
    heartbeatAt: new Date(e.clock.t - 30_000).toISOString(),
    repos: ['/r/a', '/r/b'],
    intervalS: 60,
    ...over,
  });
}

test('watcher alive from a fresh heartbeat; dead from a stale one', async () => {
  const e = await setup();
  try {
    assert.deepEqual((await statusJson(e.deps)).watcher, { alive: false, repos: [] });
    e.deps.pidAlive = (pid) => pid === 4242;
    await writeWatch(e);
    const repos = [
      { dir: '/r/a', pipelines: null },
      { dir: '/r/b', pipelines: null },
    ];
    assert.deepEqual((await statusJson(e.deps)).watcher, { alive: true, since: T1, intervalS: 60, repos });
    await writeWatch(e, { heartbeatAt: new Date(e.clock.t - 181_000).toISOString() });
    assert.deepEqual((await statusJson(e.deps)).watcher, { alive: false, repos });
    await writeWatch(e);
    e.deps.pidAlive = () => false;
    assert.deepEqual((await statusJson(e.deps)).watcher, { alive: false, repos });
  } finally {
    await e.cleanup();
  }
});

test('paused on questions', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const plan = rel('plan', 1, 'notes');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.pausedReason = 'questions: plan asks 2';
      s.asking = { kind: 'questions', stepId: 'plan', attempt: 1, items: ['Which DB?', 'Keep v1?'] };
      s.history.push(rec('plan', 1, 'escalate', { notes: plan }));
    });
    const run = (await e.status(m)) as Readable;
    assert.deepEqual(run.attention, {
      kind: 'questions',
      since: T2,
      message: 'plan has questions for you',
      detail: "Answer each one or mark it N/A; your answers go back to plan's agent, or plan runs again with them if its terminal has closed.",
      review: [{ step: 'plan', key: 'notes', path: path.join(e.dir(m), plan) }],
      actions: ['answer'],
      asked: {
        step: 'plan',
        attempt: 1,
        items: [
          { text: 'Which DB?', label: 'Which DB?' },
          { text: 'Keep v1?', label: 'Keep v1?' },
        ],
        tabs: [{ label: 'notes.md', path: plan.split(path.sep).join('/'), file: path.join(e.dir(m), plan) }],
      },
    });
  } finally {
    await e.cleanup();
  }
});

test('a paused run that asks questions while a gate waits asks for the gate first', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.waitAtGate(m);
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.pausedReason = 'questions: plan asks 1';
      s.asking = { kind: 'questions', stepId: 'plan', attempt: 1, items: ['Which DB?'] };
    });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.deepEqual([a.kind, a.message, a.actions], ['gate', 'approve-groom is waiting for approval', ['approve', 'reject']]);
  } finally {
    await e.cleanup();
  }
});

test('a paused run that asks questions and is at a cap asks the questions first', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.pausedReason = 'questions: plan asks 1';
      s.pausedCap = 'approve-groom';
      s.asking = { kind: 'questions', stepId: 'plan', attempt: 1, items: ['Which DB?'] };
      s.history.push(rec('plan', 1, 'escalate'));
    });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.deepEqual([a.kind, a.message, a.actions], ['questions', 'plan has questions for you', ['answer']]);
  } finally {
    await e.cleanup();
  }
});

test('paused on findings at a cap, split from the findings file when state has no items', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const findings = rel('review', 3, 'findings');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'review';
      s.pausedReason = 'findings: review reached 3 rounds';
      s.rounds['review'] = 3;
      s.asking = { kind: 'findings', stepId: 'review', attempt: 3, edgeId: 'review', findings: findings.split(path.sep).join('/') };
      s.history.push(rec('review', 3, 'fail', { findings }));
    });
    await fs.mkdir(path.dirname(path.join(e.dir(m), findings)), { recursive: true });
    await fs.writeFile(path.join(e.dir(m), findings), '## Missing test\n\nwhy\n\n## Typo\n');
    const run = (await e.status(m)) as Readable;
    assert.deepEqual(run.attention, {
      kind: 'findings',
      since: T2,
      message: 'review hit its cap with findings left',
      detail: 'Tick the findings to fix: the run goes back to implement for one more round with only those. With none ticked, it moves on.',
      review: [{ step: 'review', key: 'findings', path: path.join(e.dir(m), findings) }],
      actions: ['answer'],
      asked: {
        step: 'review',
        attempt: 3,
        items: [
          { text: '## Missing test\n\nwhy', label: 'Missing test', ticked: false },
          { text: '## Typo', label: 'Typo', ticked: false },
        ],
        tabs: [{ label: 'findings.md', path: findings.split(path.sep).join('/'), file: path.join(e.dir(m), findings) }],
      },
    });
  } finally {
    await e.cleanup();
  }
});

test('paused on findings of two failing reviewers lists both steps\' files under review, the others first', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const f0 = rel('review.0', 3, 'findings');
    const f1 = rel('review.1', 3, 'findings');
    const posix = (p: string) => p.split(path.sep).join('/');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'review.1';
      s.pausedReason = 'findings: review reached 3 rounds';
      s.rounds['review'] = 3;
      s.asking = {
        kind: 'findings',
        stepId: 'review.1',
        attempt: 3,
        edgeId: 'review',
        findings: posix(f1),
        also: [{ stepId: 'review.0', attempt: 3, findings: posix(f0) }, { stepId: 'review.0', attempt: 3, findings: posix(f0) }],
        items: ['## A0', '## A1'],
      };
      s.history.push(rec('review.0', 3, 'fail', { findings: f0 }), rec('review.1', 3, 'fail', { findings: f1 }));
    });
    const run = (await e.status(m)) as Readable;
    assert.ok(run.attention?.kind === 'findings');
    assert.deepEqual(run.attention.review, [
      { step: 'review.0', key: 'findings', path: path.join(e.dir(m), f0) },
      { step: 'review.1', key: 'findings', path: path.join(e.dir(m), f1) },
    ]);
  } finally {
    await e.cleanup();
  }
});

test('yourTurn findings with nothing to tick says the only answer is to move on, and attentionNext agrees', () => {
  const f = yourTurn({ ...TURN, kind: 'findings', step: 'report', nothingToTick: true });
  assert.deepEqual(f, {
    message: 'report hit its cap and wrote no findings to tick',
    detail: 'The only answer is to move on past it.',
    next: ['perc answer r1'],
  });
  const run = { id: 'r1', ticket: null, pipeline: 'feature', inputs: {}, repo: '/repo' };
  const a = { kind: 'findings' as const, since: T1, message: '', actions: ['answer' as const], asked: { step: 'report', attempt: 2, items: [], tabs: [] } };
  assert.deepEqual(attentionNext(a, run), f.next);
  const back = yourTurn({ ...TURN, kind: 'findings', step: 'review', backTo: 'fix' });
  assert.equal(back.detail, 'Tick the findings to fix: the run goes back to fix for one more round with only those. With none ticked, it moves on.');
});

test('yourTurn questions and findings, and attentionNext gives the same', () => {
  const q = yourTurn({ ...TURN, kind: 'questions', step: 'plan' });
  assert.deepEqual(q, {
    message: 'plan has questions for you',
    detail: "Answer each one or mark it N/A; your answers go back to plan's agent, or plan runs again with them if its terminal has closed.",
    next: ['perc answer r1 --answer <n>="<text>" --na <n> …'],
  });
  const f = yourTurn({ ...TURN, kind: 'findings', step: 'review' });
  assert.deepEqual(f, {
    message: 'review hit its cap with findings left',
    detail: 'Tick the findings to fix: the run goes back for one more round with only those. With none ticked, it moves on.',
    next: ['perc answer r1 --agree <n>[,<n>…]', 'perc answer r1'],
  });
  const run = { id: 'r1', ticket: null, pipeline: 'feature', inputs: {}, repo: '/repo' };
  assert.deepEqual(attentionNext({ kind: 'questions', since: T1, message: '', actions: ['answer'] }, run), q.next);
  assert.deepEqual(attentionNext({ kind: 'findings', since: T1, message: '', actions: ['answer'] }, run), f.next);
});

/** Adds steps and loops to the run's graph.json. */
async function addToGraph(e: Env, m: RunMeta, steps: Step[], loops: Step[] = []): Promise<void> {
  const file = path.join(e.dir(m), 'graph.json');
  const g = JSON.parse(await fs.readFile(file, 'utf8'));
  g.steps.push(...steps);
  g.loops.push(...loops);
  await fs.writeFile(file, JSON.stringify(g));
}

test('a gate in a loop stage says a reject goes back to the stage the loop returns to', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await addToGraph(e, m, [{ id: 'approve-x', stage: 'review', role: 'node', kind: 'gate' }]);
    await e.edit(m, (s) => {
      s.currentStep = 'approve-x';
    });
    await writeJson(path.join(e.dir(m), 'waiting.json'), { stepId: 'approve-x', stepDir: path.join(e.dir(m), 'steps', 'approve-x', '1'), since: NOW.toISOString() });
    const r = (await e.status(m)) as Readable;
    assert.equal(r.attention?.detail, 'Rejecting sends the run back to implement with your feedback.');
  } finally {
    await e.cleanup();
  }
});

test('a failed run says why it failed and offers to run again', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await addToGraph(e, m, [{ id: 'lint', stage: 'implement', role: 'node', kind: 'script' }]);
    await e.edit(m, (s) => {
      s.status = 'failed';
      s.currentStep = 'lint';
      s.failedReason = 'exit code 1';
      s.history.push(rec('lint', 1, 'fail'));
    });
    const r = (await e.status(m)) as Readable;
    assert.equal(r.attention?.message, 'lint failed (exit code 1)');
    assert.deepEqual(r.attention?.actions, ['run-again', 'clean']);
  } finally {
    await e.cleanup();
  }
});

test('a run started by a trigger carries it; a manual run has trigger null', async () => {
  const e = await setup();
  try {
    const manual = await e.prepare();
    e.clock.t += 1000;
    const trigger = { kind: 'schedule', detail: '0 9 * * 1' } as const;
    const fired = await rewriteMeta(e, await e.prepare('#6'), { trigger });
    assert.equal(((await e.status(manual)) as Readable).trigger, null);
    assert.deepEqual(((await e.status(fired)) as Readable).trigger, trigger);
  } finally {
    await e.cleanup();
  }
});

test("the comment a comment exit posted is the run's comment; a gone or blank file gives null and no error", async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const file = path.join(e.dir(m), rel('deliver', 1, 'comment_url'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'https://github.com/o/r/issues/47#issuecomment-1\n');
    await e.edit(m, (s) => {
      s.status = 'completed';
      s.history.push(rec('deliver', 1, 'pass', { comment_url: rel('deliver', 1, 'comment_url') }));
    });
    assert.deepEqual(((await e.status(m)) as Readable).comment, { url: 'https://github.com/o/r/issues/47#issuecomment-1' });
    await fs.writeFile(file, '  \n');
    assert.equal(((await e.status(m)) as Readable).comment, null);
    await fs.rm(file);
    const r = (await e.status(m)) as Readable;
    assert.equal(r.status, 'completed');
    assert.equal(r.comment, null);
  } finally {
    await e.cleanup();
  }
});

test('a run stalled before its first step is at intake: intake running, the stalled message names it', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const r = (await e.status(m)) as Readable;
    assert.equal(r.currentStep, 'intake');
    assert.equal(r.steps[0]?.status, 'running');
    assert.equal(r.attention?.kind, 'stalled');
    assert.equal(r.attention?.message, 'the driver stopped while intake was running');
  } finally {
    await e.cleanup();
  }
});

test('a paused or failed run with no history is at its first step, which only a running run marks running', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    for (const status of ['paused', 'failed'] as const) {
      await e.edit(m, (s) => (s.status = status));
      const r = (await e.status(m)) as Readable;
      assert.equal(r.currentStep, 'intake', status);
      assert.equal(r.steps[0]?.status, 'pending', status);
    }
  } finally {
    await e.cleanup();
  }
});

test('a fan-out slice with no history is at its first step, the fanned stage', async () => {
  const e = await setup();
  try {
    const m = await rewriteMeta(e, await e.prepare(), { parent: 'p1', fanOut: { parent: 'p1', slice: 1, from: 'implement', title: 'One' } });
    const file = path.join(e.dir(m), 'graph.json');
    const g = JSON.parse(await fs.readFile(file, 'utf8'));
    const at = g.steps.findIndex((x: { id: string }) => x.id === 'implement');
    g.steps = g.steps.slice(at);
    g.loops = g.loops.filter((l: { from: string }) => g.steps.some((x: { id: string }) => x.id === l.from));
    await fs.writeFile(file, JSON.stringify(g));
    const r = (await e.full(m)) as Readable;
    assert.equal(r.currentStep, 'implement');
    assert.equal(r.attention?.message, 'the driver stopped while implement was running');
    const liveAttempt = r.timeline.at(-1);
    assert.equal(liveAttempt?.kind === 'attempt' && liveAttempt.step, 'implement');
  } finally {
    await e.cleanup();
  }
});

test('a failed run with history and no current step in state has no currentStep', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'failed';
      s.history.push(rec('intake', 1, 'pass'));
    });
    const r = (await e.status(m)) as Readable;
    assert.equal(Object.hasOwn(r, 'currentStep'), false);
    assert.equal(r.steps[0]?.status, 'pass');
  } finally {
    await e.cleanup();
  }
});

test('a completed run with no history has no currentStep', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => (s.status = 'completed'));
    assert.equal(Object.hasOwn((await e.status(m)) as Readable, 'currentStep'), false);
  } finally {
    await e.cleanup();
  }
});

test('status --json marks a skipped step and says why', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const graphFile = path.join(e.dir(m), 'graph.json');
    const graph = JSON.parse(await fs.readFile(graphFile, 'utf8'));
    graph.steps.find((s: { id: string }) => s.id === 'review').when = 'output reviewers < 2';
    await fs.writeFile(graphFile, JSON.stringify(graph));
    await e.edit(m, (s) => {
      s.currentStep = 'deliver';
      s.history.push({ ...rec('review', 1, 'skipped'), skipReason: 'reviewers is 2, needs < 2' });
    });
    const run = (await e.status(m)) as Readable;
    assert.deepEqual(run.steps.find((s) => s.id === 'review'), {
      id: 'review',
      stage: 'review',
      role: 'core',
      kind: 'script',
      when: 'output reviewers < 2',
      status: 'skipped',
      skipReason: 'reviewers is 2, needs < 2',
      attempts: 1,
      startedAt: T1,
      endedAt: T2,
      outputs: {},
    });
    assert.equal(run.steps.find((s) => s.id === 'plan')!.skipReason, undefined);
  } finally {
    await e.cleanup();
  }
});

test('a step another step did instead is skipped with doneBy naming that step', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'completed';
      s.history.push({ ...rec('review', 1, 'skipped'), skipReason: '3 stacked PRs', doneBy: 'implement' });
    });
    const run = (await e.status(m)) as Readable;
    const review = run.steps.find((s) => s.id === 'review')!;
    assert.deepEqual([review.status, review.skipReason, review.doneBy], ['skipped', '3 stacked PRs', 'implement']);
    assert.equal(run.steps.find((s) => s.id === 'plan')!.doneBy, undefined);
  } finally {
    await e.cleanup();
  }
});

// ---- #41: wording of the cap, paused and findings messages ----

test('#41 a cap whose step wrote no findings says where the run goes back, not "with the open findings"', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'approve-groom';
      s.pausedReason = 'cap: approve-groom reached 3 rounds';
      s.pausedCap = 'approve-groom';
      s.rounds['approve-groom'] = 3;
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 3, 'pass'), rec('approve-groom', 3, 'fail'));
    });
    const r = (await e.status(m)) as Readable;
    assert.equal(r.attention?.kind, 'cap');
    assert.equal(r.attention?.detail, 'Grant one more round and the run goes back to groom.');
  } finally {
    await e.cleanup();
  }
});

test('#41 the cap message names the step once', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const findings = rel('approve-groom', 3, 'findings');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'approve-groom';
      s.pausedReason = 'cap: approve-groom reached 3 rounds';
      s.pausedCap = 'approve-groom';
      s.rounds['approve-groom'] = 3;
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 3, 'pass'), rec('approve-groom', 3, 'fail', { findings }));
    });
    const r = (await e.status(m)) as Readable;
    assert.equal(r.attention?.message, 'approve-groom hit its cap (reached 3 rounds)');
    // the step wrote findings: the findings wording stays
    assert.equal(r.attention?.detail, 'Grant one more round and the run goes back with the open findings.');
  } finally {
    await e.cleanup();
  }
});

test('#41 a contract pause names the step once', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'review';
      // as the engine writes it
      s.pausedReason = 'contract: review missing findings';
      s.history.push(rec('review', 1, 'contract_error'), rec('review', 2, 'contract_error'));
    });
    const r = (await e.status(m)) as Readable;
    assert.equal(r.attention?.message, 'review paused');
    assert.equal(r.attention?.detail, 'contract: missing findings');
  } finally {
    await e.cleanup();
  }
});

test('#41 two review slots at the cap: the message names the stage, not only the last slot', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const f0 = rel('review.0', 3, 'findings');
    const f1 = rel('review.1', 3, 'findings');
    const posix = (p: string) => p.split(path.sep).join('/');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'review.1';
      s.pausedReason = 'findings: review reached 3 rounds';
      s.rounds['review'] = 3;
      s.asking = {
        kind: 'findings',
        stepId: 'review.1',
        attempt: 3,
        edgeId: 'review',
        findings: posix(f1),
        also: [{ stepId: 'review.0', attempt: 3, findings: posix(f0) }],
        items: ['## A0', '## A1'],
      };
      s.history.push(rec('review.0', 3, 'fail', { findings: f0 }), rec('review.1', 3, 'fail', { findings: f1 }));
    });
    const r = (await e.status(m)) as Readable;
    assert.equal(r.attention?.message, 'review hit its cap with findings left');
    // the panel's row names the stage too; the answer still goes to the slot that decided
    // both slots wrote findings.md: each tab names its step
    assert.deepEqual(r.attention?.asked, {
      step: 'review.1',
      stage: 'review',
      attempt: 3,
      items: [
        { text: '## A0', label: 'A0', ticked: false },
        { text: '## A1', label: 'A1', ticked: false },
      ],
      tabs: [
        { label: 'review.0 · findings.md', path: posix(f0), file: path.join(e.dir(m), f0) },
        { label: 'review.1 · findings.md', path: posix(f1), file: path.join(e.dir(m), f1) },
      ],
    });
  } finally {
    await e.cleanup();
  }
});

test('#41 yourTurn cap with no findings and no known stage to go back to does not mention findings', () => {
  assert.equal(
    yourTurn({ ...TURN, kind: 'cap', reason: 'reached 3 rounds', nothingToTick: true }).detail,
    'Grant one more round and the run goes back.',
  );
});

test('#41 a gate on the last round of a one-round loop says "1 round"', () => {
  assert.equal(
    yourTurn({ ...TURN, kind: 'gate', step: 'approve-plan', backTo: 'groom', capRounds: 1 }).detail,
    'Rejecting pauses the run at its cap (1 round); perc resume grants one more.',
  );
  assert.equal(
    yourTurn({ ...TURN, kind: 'gate', step: 'approve-plan', backTo: 'groom', capRounds: 1, capAsksFindings: true }).detail,
    'Rejecting pauses the run at its cap (1 round) to ask which findings to fix.',
  );
});

test('#41 runAgain quotes a profile with a blank', () => {
  assert.equal(
    runAgain({ ticket: 'o/r#1', pipeline: 'feature', repoRoot: '/repo', profile: 'work laptop' }),
    'perc run o/r#1 --pipeline feature --repo /repo --profile "work laptop"',
  );
});

const posix = (p: string) => p.split(path.sep).join('/');
const tab = (e: Env, m: RunMeta, step: string, attempt: number, key: string) => ({
  label: `${key}.md`,
  path: posix(rel(step, attempt, key)),
  file: path.join(e.dir(m), rel(step, attempt, key)),
});

type GateOpts = { findings?: string; show?: string[]; ticked?: 'back' | 'forward'; noted?: 'back' | 'forward'; items?: string[]; preset?: Preset; rounds?: number };

/**
 * A run waiting at gate approve-plan (after plan and its plan-advice agent, with a loop back to plan); with `items`,
 * the gate wrote them to items.json from plan-advice's `plan_review`.
 */
async function waitAtFindingsGate(e: Env, m: RunMeta, o: GateOpts = {}): Promise<void> {
  const file = path.join(e.dir(m), 'graph.json');
  const g = JSON.parse(await fs.readFile(file, 'utf8'));
  const at = g.steps.findIndex((s: { id: string }) => s.id === 'plan') + 1;
  const gateStep = {
    id: 'approve-plan',
    stage: 'plan',
    role: 'node',
    kind: 'gate',
    ...(o.findings !== undefined ? { findings: o.findings } : {}),
    ...(o.show !== undefined ? { show: o.show } : {}),
    ...(o.ticked !== undefined ? { ticked: o.ticked } : {}),
    ...(o.noted !== undefined ? { noted: o.noted } : {}),
  };
  g.steps.splice(at, 0, { id: 'plan-advice', stage: 'plan', role: 'node', kind: 'agent' }, gateStep);
  g.loops.push({ id: 'approve-plan', from: 'approve-plan', to: 'plan', max: 3, atCap: 'escalate' });
  await fs.writeFile(file, JSON.stringify(g));
  await e.edit(m, (s) => {
    s.currentStep = 'approve-plan';
    s.rounds['approve-plan'] = o.rounds ?? 0;
    s.history.push(
      rec('intake', 1, 'pass'),
      rec('groom', 1, 'pass', { groomed_ticket: rel('groom', 1, 'groomed_ticket') }),
      rec('approve-groom', 1, 'pass'),
      rec('plan', 1, 'pass', { plan: rel('plan', 1, 'plan') }),
      rec('plan-advice', 1, 'pass', { plan_review: rel('plan-advice', 1, 'plan_review') }),
    );
  });
  const stepDir = path.join(e.dir(m), 'steps', 'approve-plan', '1');
  await writeJson(path.join(e.dir(m), 'waiting.json'), { stepId: 'approve-plan', stepDir, since: NOW.toISOString(), commentUrl: URL });
  if (o.items !== undefined) {
    await writeItems(stepDir, {
      source: posix(rel('plan-advice', 1, 'plan_review')),
      items: o.items.map(gateItem),
      ...(o.preset !== undefined ? { preset: o.preset } : {}),
    });
  }
}

const REPLY_ITEM =
  '## F3 Rename the flag\n\nAuthor: @bob\nComment: https://github.com/o/r/pull/1#discussion_r11\nLocation: src/cli.ts:12\n\n### Reply if fixed\n\nRenamed.\n\n### Reply if declined\n\nKeeping it.';

test('a gate with items asks to tick them: gate-findings with tags, presets, replies and the shown outputs as tabs', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, {
      findings: 'plan_review',
      show: ['plan_review', 'plan', 'risks'],
      items: ['## F1 Missing test [agree]\n\nwhy', '## F2 Typo [owner]', REPLY_ITEM, '## F4 Lint [AGREE]'],
      preset: { '1': { ticked: false }, '2': { ticked: true } },
    });
    const run = (await e.status(m)) as Readable;
    assert.deepEqual(run.attention, {
      kind: 'gate-findings',
      since: NOW.toISOString(),
      message: 'tick the findings of plan-advice to send back to plan',
      detail: 'Ticked items go back to plan for one more round, with your notes; with none ticked, the run goes on.',
      commentUrl: URL,
      review: [{ step: 'plan-advice', key: 'plan_review', path: path.join(e.dir(m), rel('plan-advice', 1, 'plan_review')) }],
      actions: ['answer', 'reject'],
      asked: {
        step: 'approve-plan',
        attempt: 1,
        items: [
          { text: '## F1 Missing test [agree]\n\nwhy', label: 'F1 Missing test', tag: 'agree', ticked: false },
          { text: '## F2 Typo [owner]', label: 'F2 Typo', tag: 'owner', ticked: true },
          {
            text: REPLY_ITEM,
            label: 'F3 Rename the flag',
            ticked: false,
            author: 'bob',
            link: 'https://github.com/o/r/pull/1#discussion_r11',
            location: 'src/cli.ts:12',
            reply: { fixed: 'Renamed.', declined: 'Keeping it.', text: 'Keeping it.', post: true },
          },
          { text: '## F4 Lint [AGREE]', label: 'F4 Lint', tag: 'agree', ticked: true },
        ],
        tabs: [
          tab(e, m, 'plan-advice', 1, 'plan_review'),
          tab(e, m, 'plan', 1, 'plan'),
          { label: 'risks.md', path: 'risks.md', missing: true },
        ],
        ticked: 'back',
        backTo: 'plan',
      },
    });
  } finally {
    await e.cleanup();
  }
});

test('a ticked: forward gate asks for the items to go on with; a preset reply wins over the draft', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, {
      findings: 'plan_review',
      ticked: 'forward',
      items: [REPLY_ITEM],
      preset: { '1': { ticked: true, reply: { text: 'Done in abc.', post: false } } },
    });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.equal(a.kind, 'gate-findings');
    assert.equal(a.message, 'tick the items of plan-advice to go on with');
    assert.equal(a.detail, 'Ticked items go on and the others are declined; a note on an item sends the whole answer back to plan to redo the noted items.');
    assert.deepEqual([a.asked?.ticked, a.asked?.noted, a.asked?.backTo], ['forward', 'back', 'plan']);
    assert.deepEqual(a.asked?.items[0]?.reply, { fixed: 'Renamed.', declined: 'Keeping it.', text: 'Done in abc.', post: false });
    // no show: the tabs are the outputs the gate posts, as review lists them
    assert.deepEqual(a.asked?.tabs, [tab(e, m, 'plan-advice', 1, 'plan_review')]);
  } finally {
    await e.cleanup();
  }
});

test('a ticked: forward, noted: forward gate lets noted items go on: nothing goes back', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, { findings: 'plan_review', ticked: 'forward', noted: 'forward', items: ['## F1 x'] });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.equal(a.detail, 'Ticked items go on, with your notes; the others are declined.');
    assert.equal(a.asked?.noted, 'forward');
    assert.equal('backTo' in a.asked!, false);
  } finally {
    await e.cleanup();
  }
});

test('a noted-back forward gate on the last round of its loop says a note pauses at the cap', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, { findings: 'plan_review', ticked: 'forward', items: ['## F1 x'], rounds: 2 });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.equal(
      a.detail,
      'Ticked items go on and the others are declined; a note on an item sends the whole answer back to plan to redo the noted items, which on this last round pauses the run at its cap (3 rounds).',
    );
  } finally {
    await e.cleanup();
  }
});

test('a gate with items on the last round of its loop says sending items back pauses at the cap', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, { findings: 'plan_review', items: ['## F1 x'], rounds: 2 });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.equal(a.detail, 'Ticked items go back to plan, with your notes; on this last round that pauses the run at its cap (3 rounds). With none ticked, the run goes on.');
  } finally {
    await e.cleanup();
  }
});

test('a gate with findings whose items.json is not written yet is a plain gate; with show it carries the tabs', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, { findings: 'plan_review', show: ['plan'] });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.deepEqual([a.kind, a.message, a.actions], ['gate', 'approve-plan is waiting for approval', ['approve', 'reject']]);
    assert.deepEqual(a.asked, { step: 'approve-plan', attempt: 1, items: [], tabs: [tab(e, m, 'plan', 1, 'plan')] });
  } finally {
    await e.cleanup();
  }
});

test("a gate's findings and show keys resolve from steps before it, never its own earlier findings", async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, { findings: 'findings', show: ['findings'], items: ['## F1 x'] });
    await e.edit(m, (s) => {
      s.history.push(
        rec('plan-advice', 2, 'pass', { findings: rel('plan-advice', 2, 'findings') }),
        rec('approve-plan', 1, 'fail', { findings: rel('approve-plan', 1, 'findings') }),
        rec('plan', 2, 'pass', { plan: rel('plan', 2, 'plan') }),
      );
    });
    // the gate's second attempt waits
    const stepDir = path.join(e.dir(m), 'steps', 'approve-plan', '2');
    await writeJson(path.join(e.dir(m), 'waiting.json'), { stepId: 'approve-plan', stepDir, since: NOW.toISOString(), commentUrl: URL });
    await writeItems(stepDir, { source: posix(rel('plan-advice', 2, 'findings')), items: [gateItem('## F1 x')] });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.equal(a.message, 'tick the findings of plan-advice to send back to plan');
    assert.equal(a.asked?.attempt, 2);
    assert.deepEqual(a.asked?.tabs, [tab(e, m, 'plan-advice', 2, 'findings')]);
  } finally {
    await e.cleanup();
  }
});

test("a gate without a findings key whose items came from a layers: each step's layer names that step", async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, { items: ['## F1 x'] });
    // the layer's sub-id `<step>.l<k>` is where the runtime wrote them
    const stepDir = path.join(e.dir(m), 'steps', 'approve-plan', '1');
    await writeItems(stepDir, { source: posix(rel('plan-advice.l2', 1, 'findings')), items: [gateItem('## F1 x')] });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.equal(a.message, 'tick the findings of plan-advice to send back to plan');
  } finally {
    await e.cleanup();
  }
});

test('a gate with items answered while the driver is dead asks to resume', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, { findings: 'plan_review', items: ['## F1 x'] });
    await writeJson(path.join(e.dir(m), 'steps', 'approve-plan', '1', 'decision.json'), { decision: 'fix', agree: [1], by: 'alice', via: 'local' });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.deepEqual([a.kind, a.message, a.actions], ['stalled', 'answered; resume to continue', ['resume']]);
  } finally {
    await e.cleanup();
  }
});

test('a gate attempt answered with a fix shows as a fix with how many items were ticked', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.history.push(
        rec('approve-groom', 1, 'fail', { findings: rel('approve-groom', 1, 'findings') }),
        rec('approve-groom', 2, 'pass', { approval: rel('approve-groom', 2, 'approval') }),
      );
    });
    await writeJson(path.join(e.dir(m), 'steps', 'approve-groom', '1', 'decision.json'), { decision: 'fix', agree: [1, 3], notes: { '4': 'x' }, by: 'zidious', via: 'local' });
    await writeJson(path.join(e.dir(m), 'steps', 'approve-groom', '2', 'decision.json'), { decision: 'fix', agree: [2], by: 'octo', via: 'comment' });
    assert.deepEqual(
      gateEntries(await timelineOf(e, m)).map((x) => x.kind === 'attempt' && x.decision),
      [{ decision: 'fix', ticked: 3, by: 'zidious' }, { decision: 'fix', ticked: 1, by: 'octo' }],
    );
  } finally {
    await e.cleanup();
  }
});

test('findings at a cap carry their tags, [agree] ones ticked, and tabs: the step\'s outputs, then its inputs, deduped', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    const findings = rel('review', 3, 'findings');
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'review';
      s.pausedReason = 'findings: review reached 3 rounds';
      s.rounds['review'] = 3;
      s.asking = { kind: 'findings', stepId: 'review', attempt: 3, edgeId: 'review', findings: posix(findings), items: ['## Missing test [agree]\n\nwhy', '## **Typo**'] };
      s.history.push(
        rec('groom', 1, 'pass', { groomed_ticket: rel('groom', 1, 'groomed_ticket') }),
        rec('implement', 3, 'pass', { summary: rel('implement', 3, 'summary'), findings: findings }),
        rec('review', 3, 'fail', { notes: rel('review', 3, 'notes'), findings }),
      );
    });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.deepEqual(a.asked, {
      step: 'review',
      attempt: 3,
      items: [
        { text: '## Missing test [agree]\n\nwhy', label: 'Missing test', tag: 'agree', ticked: true },
        { text: '## **Typo**', label: 'Typo', ticked: false },
      ],
      tabs: [
        tab(e, m, 'review', 3, 'findings'),
        tab(e, m, 'review', 3, 'notes'),
        tab(e, m, 'groom', 1, 'groomed_ticket'),
        tab(e, m, 'implement', 3, 'summary'),
      ],
    });
  } finally {
    await e.cleanup();
  }
});

test('questions carry the recommendation each one ends with', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.status = 'paused';
      s.currentStep = 'plan';
      s.asking = { kind: 'questions', stepId: 'plan', attempt: 1, items: ['Which DB?\n\nRecommended: Postgres, as today.', 'Keep v1?'] };
      s.history.push(rec('plan', 1, 'escalate', { notes: rel('plan', 1, 'notes') }));
    });
    const a = ((await e.status(m)) as Readable).attention!;
    assert.deepEqual(a.asked?.items, [
      { text: 'Which DB?\n\nRecommended: Postgres, as today.', label: 'Which DB?', recommendation: 'Postgres, as today.' },
      { text: 'Keep v1?', label: 'Keep v1?' },
    ]);
  } finally {
    await e.cleanup();
  }
});

test('a gate with items that no stage precedes and the graph does not know says only send back, never undefined', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, { findings: 'plan_review', items: ['## F1 x'] });
    const file = path.join(e.dir(m), 'graph.json');
    const g = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...g, steps: [{ id: 'plan-advice', stage: 'plan', role: 'node', kind: 'agent' }], loops: [] }));
    const a = ((await e.status(m)) as Readable).attention!;
    assert.equal(a.message, 'tick the findings of plan-advice to send back');
    assert.equal(a.detail, 'Ticked items go back for one more round, with your notes; with none ticked, the run goes on.');
    assert.equal('backTo' in a.asked!, false);
  } finally {
    await e.cleanup();
  }
});

test('a gate with items that no stage precedes sends ticked items back to its own stage', async () => {
  const e = await setup();
  try {
    const m = await e.prepare();
    await waitAtFindingsGate(e, m, { findings: 'plan_review', items: ['## F1 x'] });
    const file = path.join(e.dir(m), 'graph.json');
    const g = JSON.parse(await fs.readFile(file, 'utf8'));
    const keep = new Set(['plan-advice', 'approve-plan']);
    await fs.writeFile(file, JSON.stringify({ ...g, steps: g.steps.filter((s: { id: string }) => keep.has(s.id)), loops: [] }));
    const a = ((await e.status(m)) as Readable).attention!;
    assert.equal(a.message, 'tick the findings of plan-advice to send back to plan');
    assert.equal(a.asked?.backTo, 'plan');
  } finally {
    await e.cleanup();
  }
});

test('yourTurn gate-findings names the findings step and where ticked items go, and attentionNext agrees', () => {
  const back = yourTurn({ ...TURN, kind: 'gate-findings', step: 'approve-plan', findingsStep: 'plan-advice', ticked: 'back', backTo: 'plan' });
  assert.deepEqual(back, {
    message: 'tick the findings of plan-advice to send back to plan',
    detail: 'Ticked items go back to plan for one more round, with your notes; with none ticked, the run goes on.',
    next: ['perc answer r1 --agree <n>[,<n>…] [--answer <n>="<note>"]', 'perc approve r1', 'perc reject r1 "<what to change>"'],
  });
  const run = { id: 'r1', ticket: null, pipeline: 'feature', inputs: {}, repo: '/repo' };
  assert.deepEqual(attentionNext({ kind: 'gate-findings', since: T1, message: '', actions: ['answer', 'reject'] }, run), back.next);
});

/** A parent run whose graph has the stack's two steps and whose stack.json lists three layers, opened or not. */
async function stacking(e: Env, opened = true): Promise<{ parent: RunMeta; stack: StackFile }> {
  const parent = await e.prepare();
  const file = path.join(e.dir(parent), 'graph.json');
  const g = JSON.parse(await fs.readFile(file, 'utf8')) as { steps: { id: string; stage: string }[] };
  const at = (id: string) => g.steps.findIndex((s) => s.id === id);
  g.steps.splice(at('plan') + 1, 0, { id: 'stack-init', stage: 'plan', role: 'node', kind: 'builtin' } as never);
  g.steps.splice(at('deliver'), 0, { id: 'stack-open', stage: 'deliver', role: 'node', kind: 'builtin' } as never);
  await fs.writeFile(file, JSON.stringify(g));
  const pr = (k: number, state: StackPr['state']): StackPr => ({
    k, title: `Part ${k}`, branch: `percolator/${parent.runId}-l${k}`, criteria: [k], checks: 'pass',
    ...(state === 'local' ? {} : { number: 10 + k, url: `https://github.com/o/r/pull/${10 + k}` }), state,
  });
  const stack: StackFile = {
    version: 2, parent: parent.runId, pipeline: 'feature', ticket: parent.ticket!, issue: 5, repo: parent.repo, base: 'main',
    prs: opened ? [pr(1, 'ready'), pr(2, 'draft'), pr(3, 'draft')] : [pr(1, 'local'), pr(2, 'local'), pr(3, 'local')], followed: true,
    ...(opened ? { openedAt: T1 } : {}),
  };
  await writeStack(e.dir(parent), stack);
  return { parent, stack };
}

test("a stacking parent's JSON has the stack with each PR, the live run on it, and the exit stage once opened", async () => {
  const e = await setup();
  try {
    const { parent } = await stacking(e);
    const restack = await rewriteMeta(e, await e.prepare('#6'), { ticket: TICKET, issue: 5, pipeline: 'stack-restack', inputs: { pr: 'https://github.com/o/r/pull/12' } });
    const j = ((await statusJson(e.deps)).runs.find((r) => r.id === parent.runId) as Readable).stack;
    const row = (k: number, state: StackPr['state'], ready: boolean, run: string | null) => ({
      k, title: `Part ${k}`, branch: `percolator/${parent.runId}-l${k}`, number: 10 + k, url: `https://github.com/o/r/pull/${10 + k}`,
      state, checks: 'pass', ready, restackDue: false, run,
    });
    assert.deepEqual(j, {
      base: 'main', followed: true, reason: null, anchorStage: 'deliver', seenAt: null, pending: [], asking: null,
      prs: [row(1, 'ready', true, null), row(2, 'draft', false, restack.runId), row(3, 'draft', false, null)],
    });
  } finally {
    await e.cleanup();
  }
});

test("a stacking parent's layers hang under the layers stage before the stack is opened", async () => {
  const e = await setup();
  try {
    const { parent } = await stacking(e, false);
    const j = ((await statusJson(e.deps)).runs.find((r) => r.id === parent.runId) as Readable).stack;
    assert.equal(j?.anchorStage, 'plan');
    assert.deepEqual(j?.prs.map((p) => [p.state, p.number, p.checks]), [['local', null, 'pass'], ['local', null, 'pass'], ['local', null, 'pass']]);
  } finally {
    await e.cleanup();
  }
});

test('a run without a stack has stack: null, and a broken stack.json reads as stack: null', async () => {
  const e = await setup();
  try {
    const { parent } = await stacking(e);
    await fs.writeFile(path.join(e.dir(parent), 'stack.json'), '{ "version": 1, "prs": [');
    const plain = await e.prepare('#6');
    const runs = (await statusJson(e.deps)).runs as Readable[];
    assert.equal(runs.find((r) => r.id === parent.runId)!.stack, null);
    assert.deepEqual(runs.find((r) => r.id === parent.runId)!.children, []);
    assert.equal(runs.find((r) => r.id === plain.runId)!.stack, null);
  } finally {
    await e.cleanup();
  }
});

test("a stack's layers are no children: a stacking parent lists only the runs it started", async () => {
  const e = await setup();
  try {
    const { parent } = await stacking(e);
    const child = await rewriteMeta(e, await e.prepare('#6'), { parent: parent.runId });
    const of = ((await statusJson(e.deps)).runs.find((r) => r.id === parent.runId) as Readable).children;
    assert.deepEqual(of, [{ id: child.runId, pipeline: 'feature', status: 'running' }]);
  } finally {
    await e.cleanup();
  }
});

test('#88 a finished claude attempt recorded without its Claude home finds its session log and sub-agents under CLAUDE_CONFIG_DIR', async () => {
  const e = await setup();
  const claudeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-claude-config-'));
  try {
    e.deps.env = { CLAUDE_CONFIG_DIR: claudeHome };
    const m = await pausedAfterGroom(e);
    await sessionsAt(e, m, 'groom', 1, [U1]);
    await claudeFixture(e, U1);
    await fs.rename(path.join(e.home, '.claude', 'projects'), path.join(claudeHome, 'projects'));
    const session = attemptOf(await timelineOf(e, m), 'groom', 1)?.session as { log: string | null } | undefined;
    assert.equal(session?.log, path.join(claudeHome, 'projects', 'p', `${U1}.jsonl`));
    assert.equal(subagentsOf(attemptOf(await timelineOf(e, m), 'groom', 1))?.length, 6);
  } finally {
    await fs.rm(claudeHome, { recursive: true, force: true });
    await e.cleanup();
  }
});

test('#88 a session recorded without its Claude home and a relative CLAUDE_CONFIG_DIR is looked for under the run worktree, not where perc runs', async () => {
  const e = await setup();
  try {
    e.deps.env = { CLAUDE_CONFIG_DIR: 'cfg' };
    const m = await pausedAfterGroom(e);
    await sessionsAt(e, m, 'groom', 1, [U1]);
    await claudeFixture(e, U1);
    await fs.mkdir(path.join(m.worktree, 'cfg'), { recursive: true });
    await fs.rename(path.join(e.home, '.claude', 'projects'), path.join(m.worktree, 'cfg', 'projects'));
    const want = path.join(m.worktree, 'cfg', 'projects', 'p', `${U1}.jsonl`);
    assert.equal((attemptOf(await timelineOf(e, m), 'groom', 1)?.session as { log: string | null } | undefined)?.log, want);
    const run = (await statusJson(e.deps)).runs.find((r) => r.id === m.runId) as Readable;
    assert.equal((attemptOf(run.timeline, 'groom', 1)?.session as { log: string | null } | undefined)?.log, want);
  } finally {
    await e.cleanup();
  }
});

test("#88 a live attempt that adopted an earlier attempt's terminal finds its log under the Claude home that launch recorded", async () => {
  const e = await setup();
  const claudeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-claude-config-'));
  try {
    e.deps.env = { CLAUDE_CONFIG_DIR: path.join(e.home, 'elsewhere') };
    const m = await e.prepare();
    await e.edit(m, (s) => {
      s.currentStep = 'groom';
      s.executed = { intake: 1, groom: 1 };
      s.history.push(rec('intake', 1, 'pass'), rec('groom', 1, 'fail'));
    });
    await asAgents(e, m, 'groom');
    e.liveDriver(m);
    // attempt 2 adopted attempt 1's live terminal: only attempt 1's dir records the session, with its home
    await writeJson(path.join(e.dir(m), 'steps', 'groom', '1', 'sessions.json'), [{ id: U1, at: T1, claudeHome }]);
    e.deps.hc.add({
      name: terminalName(m.runId, m.ticket!, 'groom', 1),
      labels: { 'percolator.run': m.runId, 'percolator.step': 'groom', 'percolator.session': U1 },
    });
    await claudeFixture(e, U1);
    await fs.rename(path.join(e.home, '.claude', 'projects'), path.join(claudeHome, 'projects'));
    const want = path.join(claudeHome, 'projects', 'p', `${U1}.jsonl`);
    const live = (await timelineOf(e, m)).at(-1) as { attempt?: number; session?: { log: string | null } };
    assert.equal(live.attempt, 2);
    assert.equal(live.session?.log, want);
    const run = (await statusJson(e.deps)).runs.find((r) => r.id === m.runId) as Readable;
    assert.equal(((run.timeline as { session?: { log: string | null } }[]).at(-1))?.session?.log, want);
  } finally {
    await fs.rm(claudeHome, { recursive: true, force: true });
    await e.cleanup();
  }
});

test('#88 a session from before perc recorded Claude homes is still found under ~/.claude once CLAUDE_CONFIG_DIR is set', async () => {
  const e = await setup();
  try {
    e.deps.env = { CLAUDE_CONFIG_DIR: path.join(e.home, 'elsewhere') };
    const m = await pausedAfterGroom(e);
    await sessionsAt(e, m, 'groom', 1, [U1]);
    const log = await claudeFixture(e, U1);
    assert.equal((attemptOf(await timelineOf(e, m), 'groom', 1)?.session as { log: string | null } | undefined)?.log, log);
    const run = (await statusJson(e.deps)).runs.find((r) => r.id === m.runId) as Readable;
    assert.equal((attemptOf(run.timeline, 'groom', 1)?.session as { log: string | null } | undefined)?.log, log);
  } finally {
    await e.cleanup();
  }
});

test('#88 a finished claude attempt finds its session log under the Claude home its session recorded, whatever perc is run with', async () => {
  const e = await setup();
  const claudeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-claude-config-'));
  try {
    const m = await pausedAfterGroom(e);
    await writeJson(path.join(e.dir(m), 'steps', 'groom', '1', 'sessions.json'), [{ id: U1, at: T1, claudeHome }]);
    await claudeFixture(e, U1);
    await fs.rename(path.join(e.home, '.claude', 'projects'), path.join(claudeHome, 'projects'));
    const want = path.join(claudeHome, 'projects', 'p', `${U1}.jsonl`);
    for (const env of [{}, { CLAUDE_CONFIG_DIR: path.join(e.home, 'elsewhere') }]) {
      e.deps.env = env;
      const attempt = attemptOf(await timelineOf(e, m), 'groom', 1);
      assert.equal((attempt?.session as { log: string | null } | undefined)?.log, want);
      assert.equal(subagentsOf(attempt)?.length, 6);
      // perc status --json and the panel
      const run = (await statusJson(e.deps)).runs.find((r) => r.id === m.runId) as Readable;
      assert.equal((attemptOf(run.timeline, 'groom', 1)?.session as { log: string | null } | undefined)?.log, want);
    }
  } finally {
    await fs.rm(claudeHome, { recursive: true, force: true });
    await e.cleanup();
  }
});

end();
