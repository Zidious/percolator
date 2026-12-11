import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import type { GraphFragment } from '../../src/config/schema.ts';
import { runGraph } from '../../src/engine/engine.ts';
import type { RunContext } from '../../src/engine/runtime.ts';
import { newState } from '../../src/engine/state.ts';
import type { StepRecord } from '../../src/engine/state.ts';
import { buildGraph, contractsFor } from '../../src/graph/build.ts';
import { FEATURE } from '../../src/graph/core.ts';
import type { Step } from '../../src/graph/build.ts';
import { mergeLayers } from '../../src/graph/merge.ts';
import type { ResolvedGround } from '../../src/grounds/resolve.ts';
import { HcError } from '../../src/herdr/hc.ts';
import type { HcRunOptions, Terminal } from '../../src/herdr/hc.ts';
import { HerdrRuntime, sweepTerminals, terminalName } from '../../src/runtime/herdr-runtime.ts';
import type { Attention, HerdrRuntimeOptions } from '../../src/runtime/herdr-runtime.ts';
import { readStack, writeStack } from '../../src/stack/file.ts';
import { layerBranch } from '../../src/stack/layers.ts';
import type { MaterializedMapping } from '../../src/workspace/run-dir.ts';
import { FakeHc } from '../helpers/fake-hc.ts';
import type { FakeTerminal } from '../helpers/fake-hc.ts';
import { git, makeRepo } from '../helpers/git-repo.ts';

const RUN_ID = 'Acme-Repo-#123-20261120T101500';
/** the labels of a terminal this run started */
const ours = { 'percolator.run': RUN_ID };
/** first 4 hex chars of sha256(runId + NUL + stepId), the name's hash */
const h4 = (stepId: string, runId = RUN_ID) => createHash('sha256').update(`${runId}\0${stepId}`).digest('hex').slice(0, 4);

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
});

async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-herdr-rt-'));
  dirs.push(d);
  return d;
}

function step(over: Partial<Step> = {}): Step {
  return {
    id: 'plan',
    name: 'plan',
    stage: 'plan',
    role: 'slot',
    def: { agent: 'claude' } as Step['def'],
    slotLast: true,
    source: 'test',
    layer: 0,
    locked: false,
    ...over,
  };
}

function ctx(executed: Record<string, number> = {}, history: StepRecord[] = []): RunContext {
  const state = newState({ runId: RUN_ID, ticket: '#123', profile: 'default', groundVersions: {} });
  state.executed = executed;
  state.history = history;
  const graph = { pipeline: 'feature', contracts: contractsFor(FEATURE, 'feature'), steps: [step()] } as unknown as RunContext['graph'];
  return { state, graph, round: 1, maxRounds: 1, previousOutputs: {} };
}

type Env = { root: string; runDir: string; worktree: string; hc: FakeHc; sleeps: number[]; attention: Attention[] };

async function env(behave?: ConstructorParameters<typeof FakeHc>[0]): Promise<Env> {
  const root = await tmp();
  const runDir = path.join(root, 'runs', RUN_ID);
  const worktree = path.join(root, 'work tree');
  await fs.mkdir(worktree, { recursive: true });
  return { root, runDir, worktree, hc: new FakeHc(behave), sleeps: [], attention: [] };
}

function runtime(e: Env, over: Partial<HerdrRuntimeOptions> = {}): HerdrRuntime {
  return new HerdrRuntime({
    hc: e.hc,
    runId: RUN_ID,
    ticket: '#123',
    runDir: e.runDir,
    worktree: e.worktree,
    branch: 'perc/123',
    base: 'main',
    mappings: [],
    grounds: {},
    space: 'space-1',
    sleep: async (ms) => {
      e.sleeps.push(ms);
    },
    now: () => 0,
    onAttention: (a) => e.attention.push(a),
    // the test worktree is not a git repo
    head: async () => '0000000',
    ...over,
  });
}

/** The step dir of a fake terminal, from the task path in its message. */
function dirOf(hc: FakeHc, t: FakeTerminal): string {
  return path.dirname(hc.taskFileOf(t));
}

async function finishWith(hc: FakeHc, t: FakeTerminal, done: unknown, outputs: Record<string, string> = {}) {
  const dir = dirOf(hc, t);
  await fs.mkdir(path.join(dir, 'outputs'), { recursive: true });
  for (const [k, v] of Object.entries(outputs)) await fs.writeFile(path.join(dir, 'outputs', `${k}.md`), v);
  await fs.writeFile(path.join(dir, 'done.json'), typeof done === 'string' ? done : JSON.stringify(done));
}

const subs = (hc: FakeHc) => hc.calls.map((c) => c[0]);

test('terminalName is self-documenting, valid, deterministic and distinct per step and attempt', () => {
  assert.equal(terminalName(RUN_ID, '#123', 'groom', 1), `t123_groom_a1_${h4('groom')}`);
  assert.equal(terminalName(RUN_ID, '#123', 'plan.1', 1), `t123_plan-1_a1_${h4('plan.1')}`);
  assert.equal(terminalName(RUN_ID, '#123', 'review', 2), `t123_review_a2_${h4('review')}`);
  assert.equal(terminalName(RUN_ID, '#123', 'Threat_Model', 1), `t123_threat-model_a1_${h4('Threat_Model')}`);
  assert.match(terminalName(RUN_ID, 'acme/repo#123', 'plan', 1), /^t123_plan_/);
  assert.match(terminalName(RUN_ID, 'https://github.com/acme/repo/issues/123', 'plan', 1), /^t123_plan_/);
  assert.equal(terminalName(RUN_ID, 'PROJ-42', 'plan', 1), `proj-42_plan_a1_${h4('plan')}`);

  const longId = `${'abcdefghi-'.repeat(4)}`;
  assert.equal(longId.length, 40);
  const long = terminalName(RUN_ID, '#123', longId, 1);
  const tail = `_a1_${h4(longId)}`;
  assert.ok(long.startsWith('t123_'));
  assert.ok(long.endsWith(tail));
  assert.ok(long.length <= 32, long);
  assert.ok(!long.slice(0, -tail.length).endsWith('-'), long);

  // steps whose slugs (or truncated slugs) agree still get distinct names
  assert.notEqual(terminalName(RUN_ID, '#123', 'plan.0', 1), terminalName(RUN_ID, '#123', 'plan-0', 1));
  assert.notEqual(terminalName(RUN_ID, '#123', 'Lint', 1), terminalName(RUN_ID, '#123', 'lint', 1));
  assert.notEqual(terminalName(RUN_ID, '#123', `${longId}x`, 1), terminalName(RUN_ID, '#123', `${longId}y`, 1));

  const bigTicket = terminalName(RUN_ID, `acme/repo#${'1234567890'.repeat(2)}12345`, 'plan', 1);
  assert.equal(bigTicket, `t89012345_plan_a1_${h4('plan')}`);
  const dashTicket = terminalName(RUN_ID, 'abcdefg-h', 'plan', 1);
  assert.equal(dashTicket, `abcdefg_plan_a1_${h4('plan')}`);

  for (const n of [long, bigTicket, dashTicket, terminalName(RUN_ID, '!!!', '???', 7), terminalName(RUN_ID, '#123', 'review', 2)]) {
    assert.match(n, /^[a-z0-9_-]{1,32}$/);
    assert.ok(n.length <= 32, n);
    assert.ok(!n.split('_')[0]!.endsWith('-'), n);
  }
  assert.equal(terminalName(RUN_ID, '#123', 'review', 2), terminalName(RUN_ID, '#123', 'review', 2));
  assert.notEqual(terminalName(RUN_ID, '#123', 'review', 2), terminalName(`${RUN_ID}x`, '#123', 'review', 2));
});

test('agent step: launches claude in the worktree with space label, collects outputs, saves transcript, cleans up', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: '# Plan' });
  });
  const out = await runtime(e, { newSessionId: () => 'u-1' }).executeStep(step(), ctx());
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });

  const name = terminalName(RUN_ID, '#123', 'plan', 1);
  const run = e.hc.calls.find((c) => c[0] === 'run')![1] as { name: string; cwd: string; argv: string[]; labels: Record<string, string> };
  const stepDir = path.join(e.runDir, 'steps', 'plan', '1');
  assert.equal(run.name, name);
  assert.equal(run.cwd, e.worktree);
  assert.equal(run.argv[0], 'claude');
  assert.deepEqual(run.argv.slice(-2), ['--', `Your task is in ${path.join(stepDir, 'task.md')}. Read it and follow it exactly.`]);
  assert.ok(run.argv.includes('--add-dir') && run.argv[run.argv.indexOf('--add-dir') + 1] === e.runDir);
  assert.deepEqual(run.labels, {
    'percolator.run': RUN_ID,
    'percolator.step': 'plan',
    'percolator.worktree': e.worktree,
    'herdr.space': 'space-1',
    'percolator.session': 'u-1',
  });
  assert.match(await fs.readFile(path.join(stepDir, 'task.md'), 'utf8'), /^# Percolator task: plan/);
  assert.equal(await fs.readFile(path.join(stepDir, 'transcript.txt'), 'utf8'), `screen of ${name}`);
  assert.deepEqual(subs(e.hc).slice(-2), ['kill', 'rm']);
  assert.equal(e.hc.terminals.size, 0);
});

test('agent step: the stack brief is asked for at each step, so a stack set up mid-run reaches the next task', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: '# Plan' });
  });
  const briefs = [
    { layersStage: 'plan', maxPrs: 4 },
    { layersStage: 'plan', maxPrs: 4, build: { buildStage: 'plan', layers: [{ k: 1, title: 'A', branch: 'percolator/r-l1' }] } },
  ];
  const rt = runtime(e, { stack: async () => briefs.shift() });
  await rt.executeStep(step(), ctx());
  const first = await fs.readFile(path.join(e.runDir, 'steps', 'plan', '1', 'task.md'), 'utf8');
  assert.match(first, /at most 4 layers/);
  assert.doesNotMatch(first, /percolator\/r-l1/);
  await rt.executeStep(step(), ctx({ plan: 1 }));
  const second = await fs.readFile(path.join(e.runDir, 'steps', 'plan', '2', 'task.md'), 'utf8');
  assert.match(second, /- 1 "A": percolator\/r-l1/);
  assert.match(second, /The stack is set up with 1 layer;/);
});

test('a claude step with model and effort launches with --model and --effort', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  await runtime(e).executeStep(step({ def: { agent: 'claude', model: 'opus', effort: 'medium' } as Step['def'] }), ctx());
  const run = e.hc.calls.find((c) => c[0] === 'run')![1] as { argv: string[] };
  assert.deepEqual(run.argv.slice(0, 5), ['claude', '--model', 'opus', '--effort', 'medium']);
});

test("a router's choose step with agent: command runs its program with the task message, placeholders untouched", async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { pick: 'pipeline: x\nunsure: true' });
  });
  const s = step({
    id: 'route.1',
    name: 'route',
    stage: 'route',
    slotLast: false,
    def: { agent: 'command', command: ['node', 'pick.js', '{run_dir}'], prompt: 'pick' } as Step['def'],
  });
  const out = await runtime(e).executeStep(s, ctx());
  assert.equal(out.status, 'pass');
  const run = e.hc.calls.find((c) => c[0] === 'run')![1] as { argv: string[] };
  const stepDir = path.join(e.runDir, 'steps', 'route.1', '1');
  assert.deepEqual(run.argv, ['node', 'pick.js', '{run_dir}', `Your task is in ${path.join(stepDir, 'task.md')}. Read it and follow it exactly.`]);
});

test('codex step argv has --no-daemon and skill files listed in task.md', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const groundDir = path.join(e.root, 'ground');
  await fs.mkdir(path.join(groundDir, 'skills', 'tdd'), { recursive: true });
  await fs.writeFile(path.join(groundDir, 'skills', 'tdd', 'SKILL.md'), '# tdd');
  const mapping = {
    from: 'g', dir: 'skills', as: 'skills', applies_to: ['*'], required: false,
    absPath: path.join(groundDir, 'skills'), ground: 'g', commit: 'local', source: 'test', runPath: path.join(groundDir, 'skills'),
  } as MaterializedMapping;
  const grounds: Record<string, ResolvedGround> = { g: { name: 'g', dir: groundDir, commit: 'local', source: { path: groundDir } } };
  const out = await runtime(e, { mappings: [mapping], grounds }).executeStep(
    step({ def: { agent: 'codex', skill: 'g:tdd' } as Step['def'] }),
    ctx(),
  );
  assert.equal(out.status, 'pass');
  const run = e.hc.calls.find((c) => c[0] === 'run')![1] as { argv: string[] };
  assert.deepEqual(run.argv.slice(0, 2), ['codex', '--no-daemon']);
  assert.ok(!run.argv.includes('--plugin-dir'));
  const task = await fs.readFile(path.join(e.runDir, 'steps', 'plan', '1', 'task.md'), 'utf8');
  assert.ok(task.includes(`- ${path.join(groundDir, 'skills', 'tdd', 'SKILL.md')}`), task);
});

test('review fail passes findings through', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'fail' }, { findings: '- bug' });
  });
  const out = await runtime(e).executeStep(step({ id: 'review', name: 'review', stage: 'review' }), ctx());
  assert.deepEqual(out, { status: 'fail', outputs: { findings: 'steps/review/1/outputs/findings.md' } });
});

test('idle without done.json keeps waiting and reports attention once per turn', async () => {
  let term: FakeTerminal | undefined;
  const e = await env((t, n) => {
    if (n === 1) {
      term = t;
      t.status = 'idle';
      t.turn = 1;
    }
  });
  const rt = runtime(e, {
    sleep: async (ms) => {
      e.sleeps.push(ms);
      if (e.sleeps.length === 3) await finishWith(e.hc, term!, { status: 'pass' }, { plan: 'p' });
    },
  });
  const out = await rt.executeStep(step(), ctx());
  assert.equal(out.status, 'pass');
  assert.deepEqual(e.attention, [{ stepId: 'plan', terminal: terminalName(RUN_ID, '#123', 'plan', 1), kind: 'idle' }]);
  assert.ok(e.sleeps.length >= 3);
  assert.deepEqual(e.sleeps, [2000, 2000, 2000]);
});

test('blocked is surfaced and the run keeps waiting', async () => {
  let term: FakeTerminal | undefined;
  const e = await env(async (t, n) => {
    if (n === 1) {
      term = t;
      t.status = 'blocked';
    }
    if (n === 2) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const rt = runtime(e, {
    sleep: async (ms) => {
      e.sleeps.push(ms);
      if (e.sleeps.length === 2) term!.status = 'working';
    },
  });
  const out = await rt.executeStep(step(), ctx());
  assert.equal(out.status, 'pass');
  assert.deepEqual(e.attention.map((a) => a.kind), ['blocked']);
  assert.equal(e.sleeps.length, 2);
  assert.equal(subs(e.hc).filter((s) => s === 'wait').length, 2);
});

test('blocked, then working again, clears the attention once', async () => {
  let term: FakeTerminal | undefined;
  const e = await env(async (t, n) => {
    if (n === 1) {
      term = t;
      t.status = 'blocked';
    }
    if (n === 2) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const cleared: unknown[] = [];
  const rt = runtime(e, {
    sleep: async (ms) => {
      e.sleeps.push(ms);
      if (e.sleeps.length === 2) term!.status = 'working';
    },
    onAttentionCleared: (a) => cleared.push(a),
  });
  assert.equal((await rt.executeStep(step(), ctx())).status, 'pass');
  assert.deepEqual(cleared, [{ stepId: 'plan', terminal: terminalName(RUN_ID, '#123', 'plan', 1) }]);
});

test('a single idle poll between working polls raises no attention', async () => {
  let term: FakeTerminal | undefined;
  const e = await env(async (t, n) => {
    if (n === 1) {
      term = t;
      t.status = 'idle';
      t.turn = 1;
    }
    if (n === 2) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const rt = runtime(e, {
    sleep: async (ms) => {
      e.sleeps.push(ms);
      term!.status = 'working';
    },
  });
  assert.equal((await rt.executeStep(step(), ctx())).status, 'pass');
  assert.deepEqual(e.attention, []);
});

test('idle is attention only after 3 consecutive polls', async () => {
  let term: FakeTerminal | undefined;
  const e = await env((t, n) => {
    if (n === 1) {
      term = t;
      t.status = 'idle';
      t.turn = 1;
    }
  });
  const atSleep: number[] = [];
  const rt = runtime(e, {
    sleep: async (ms) => {
      e.sleeps.push(ms);
      if (e.sleeps.length === 3) await finishWith(e.hc, term!, { status: 'pass' }, { plan: 'p' });
    },
    onAttention: (a) => {
      e.attention.push(a);
      atSleep.push(e.sleeps.length);
    },
  });
  assert.equal((await rt.executeStep(step(), ctx())).status, 'pass');
  assert.deepEqual(e.attention.map((a) => a.kind), ['idle']);
  assert.deepEqual(atSleep, [2]);
});

test('working again clears the attention, and idle again raises it again', async () => {
  let term: FakeTerminal | undefined;
  const e = await env((t, n) => {
    term = t;
    t.status = 'idle';
    t.turn = 1;
  });
  const cleared: unknown[] = [];
  const rt = runtime(e, {
    sleep: async (ms) => {
      e.sleeps.push(ms);
      if (e.sleeps.length === 3) term!.status = 'working';
      if (e.sleeps.length === 6) await finishWith(e.hc, term!, { status: 'pass' }, { plan: 'p' });
    },
    onAttentionCleared: (a) => cleared.push(a),
  });
  assert.equal((await rt.executeStep(step(), ctx())).status, 'pass');
  assert.deepEqual(e.attention.map((a) => a.kind), ['idle', 'idle']);
  assert.deepEqual(cleared, [{ stepId: 'plan', terminal: terminalName(RUN_ID, '#123', 'plan', 1) }]);
});

test('working again forgets every attention raised in the turn, so an earlier blocked prompt is raised again', async () => {
  let term: FakeTerminal | undefined;
  const e = await env((t) => {
    term = t;
    t.status = 'blocked';
    t.turn = 1;
  });
  const cleared: unknown[] = [];
  const rt = runtime(e, {
    sleep: async (ms) => {
      e.sleeps.push(ms);
      if (e.sleeps.length === 2) term!.status = 'idle';
      if (e.sleeps.length === 5) term!.status = 'working';
      if (e.sleeps.length === 7) await finishWith(e.hc, term!, { status: 'pass' }, { plan: 'p' });
    },
    onAttentionCleared: (a) => cleared.push(a),
  });
  assert.equal((await rt.executeStep(step(), ctx())).status, 'pass');
  assert.deepEqual(e.attention.map((a) => a.kind), ['blocked', 'idle', 'blocked']);
  assert.deepEqual(cleared, [{ stepId: 'plan', terminal: terminalName(RUN_ID, '#123', 'plan', 1) }]);
});

test('resume re-attaches to a live terminal without relaunching or rewriting task.md', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const name = terminalName(RUN_ID, '#123', 'plan', 2);
  const stepDir = path.join(e.runDir, 'steps', 'plan', '2');
  await fs.mkdir(stepDir, { recursive: true });
  await fs.writeFile(path.join(stepDir, 'task.md'), 'MARKER');
  e.hc.add({ name, labels: ours, argv: ['claude', '--', `Your task is in ${path.join(stepDir, 'task.md')}. Read it and follow it exactly.`] });

  const out = await runtime(e).executeStep(step(), ctx({ plan: 1 }));
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/2/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
  assert.equal(await fs.readFile(path.join(stepDir, 'task.md'), 'utf8'), 'MARKER');
});

test('a finished terminal without done.json is removed and relaunched', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const name = terminalName(RUN_ID, '#123', 'plan', 1);
  e.hc.add({ name, labels: ours, state: 'finished', exitCode: 1, address: 'old' });
  const out = await runtime(e).executeStep(step(), ctx());
  assert.equal(out.status, 'pass');
  assert.deepEqual(subs(e.hc).slice(0, 3), ['get', 'rm', 'run']);
});

test('a finished terminal with a done.json is collected without relaunching', async () => {
  const e = await env();
  const name = terminalName(RUN_ID, '#123', 'plan', 1);
  const stepDir = path.join(e.runDir, 'steps', 'plan', '1');
  const t = e.hc.add({ name, labels: ours, state: 'finished', exitCode: 0, argv: ['claude', '--', `Your task is in ${path.join(stepDir, 'task.md')}. Read it and follow it exactly.`] });
  await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  const out = await runtime(e).executeStep(step(), ctx());
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
});

test('agent exiting without done.json escalates with its exit code, last screen lines and saved transcript', async () => {
  const screen = 'Claude Code\n\n Adding a new directory: /runs/x\n ❯ No, exit\n   Yes, add it\n\nTo go on without it, start again without --add-dir\n\n';
  const e = await env((t, n) => {
    if (n === 1) {
      t.state = 'finished';
      t.exitCode = 1;
      t.screen = screen;
    }
  });
  const out = await runtime(e).executeStep(step(), ctx());
  const transcript = path.join(e.runDir, 'steps', 'plan', '1', 'transcript.txt');
  assert.deepEqual(out, {
    status: 'escalate',
    outputs: {},
    reason: `plan: agent exited with code 1 without a valid done.json; last lines: "❯ No, exit | Yes, add it | To go on without it, start again without --add-dir"; full screen in ${transcript}`,
  });
  assert.equal(await fs.readFile(transcript, 'utf8'), screen);
});

test('invalid done.json after the turn ends escalates naming the file', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) {
      t.status = 'idle';
      await finishWith(e.hc, t, '{"status":"maybe"}');
    }
  });
  const out = await runtime(e).executeStep(step(), ctx());
  const doneFile = path.join(e.runDir, 'steps', 'plan', '1', 'done.json');
  assert.equal(out.status, 'escalate');
  assert.ok(out.reason!.startsWith(`${doneFile} is invalid: status: `), out.reason);
  assert.equal(e.sleeps.length, 0);
  assert.ok(!subs(e.hc).includes('kill'));
});

test('done.json escalating with questions returns them', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) {
      t.status = 'idle';
      await finishWith(e.hc, t, '{"status":"escalate","questions":["q1"]}');
    }
  });
  const out = await runtime(e).executeStep(step(), ctx());
  assert.equal(out.status, 'escalate');
  assert.deepEqual(out.questions, ['q1']);
});

test('done.json passing with questions escalates naming the file', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) {
      t.status = 'idle';
      await finishWith(e.hc, t, '{"status":"pass","questions":["q1"]}');
    }
  });
  const out = await runtime(e).executeStep(step(), ctx());
  const doneFile = path.join(e.runDir, 'steps', 'plan', '1', 'done.json');
  assert.equal(out.status, 'escalate');
  assert.ok(out.reason!.startsWith(`${doneFile} is invalid: questions: only allowed with status "escalate"`), out.reason);
  assert.equal(out.questions, undefined);
});

test('timeout_s escalates and leaves the terminal live', async () => {
  const e = await env((t) => {
    t.status = 'working';
  });
  let clock = 0;
  const out = await runtime(e, {
    now: () => {
      const v = clock;
      clock += 4000;
      return v;
    },
  }).executeStep(step({ def: { agent: 'claude', timeout_s: 10 } as Step['def'] }), ctx());
  assert.deepEqual(out, { status: 'escalate', outputs: {}, reason: `plan timed out after 10s; its terminal ${terminalName(RUN_ID, '#123', 'plan', 1)} is still running: perc resume re-attaches to it (end the terminal first to start the step over)` });
  assert.ok(!subs(e.hc).includes('kill'));
  assert.equal(e.hc.terminals.get(terminalName(RUN_ID, '#123', 'plan', 1))!.state, 'live');
});

test('undelivered first message escalates and removes the terminal', async () => {
  const e = await env();
  e.hc.firstMessageSent = false;
  const out = await runtime(e).executeStep(step(), ctx());
  const name = terminalName(RUN_ID, '#123', 'plan', 1);
  const stepDir = path.join(e.runDir, 'steps', 'plan', '1');
  assert.deepEqual(out, {
    status: 'escalate',
    outputs: {},
    reason: `task was not delivered to ${name}; check its screen in ${path.join(stepDir, 'transcript.txt')}, then resume`,
  });
  assert.equal(await fs.readFile(path.join(stepDir, 'transcript.txt'), 'utf8'), `screen of ${name}`);
  assert.deepEqual(subs(e.hc).slice(-2), ['kill', 'rm']);
  assert.ok(!subs(e.hc).includes('wait'));
});

test('script step: exit code decides; placeholders are substituted', async () => {
  for (const [code, expected] of [
    [0, { status: 'pass', outputs: {} }],
    [2, { status: 'fail', outputs: { findings: 'steps/lint/1/outputs/findings.md' }, reason: 'exit code 2' }],
  ] as const) {
    const e = await env((t) => {
      t.state = 'finished';
      t.exitCode = code;
    });
    const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['node', 'x.js', '{outputs_dir}', '{run_dir}:{worktree}'] } as Step['def'] });
    const out = await runtime(e).executeStep(s, ctx());
    assert.deepEqual(out, expected);
    const run = e.hc.calls.find((c) => c[0] === 'run')![1] as { argv: string[] };
    assert.deepEqual(run.argv, ['node', 'x.js', path.join(e.runDir, 'steps', 'lint', '1', 'outputs'), `${e.runDir}:${e.worktree}`]);
  }
});

test('builtin and gate dispatch to handlers; missing ones escalate with the exact reasons', async () => {
  const e = await env();
  const seen: string[] = [];
  const rt = runtime(e, {
    builtins: {
      intake: async (s, _c, io) => {
        seen.push(io.outputsDir);
        return { status: 'pass', outputs: { ticket: 'x' } };
      },
    },
    gate: async (s) => ({ status: 'fail', outputs: {}, reason: `no ${s.id}` }),
  });
  const intake = step({ id: 'intake', name: 'intake', stage: 'intake', def: { builtin: 'intake' } as Step['def'] });
  assert.deepEqual(await rt.executeStep(intake, ctx()), { status: 'pass', outputs: { ticket: 'x' } });
  const outputsDir = path.join(e.runDir, 'steps', 'intake', '1', 'outputs');
  assert.deepEqual(seen, [outputsDir]);
  assert.ok((await fs.stat(outputsDir)).isDirectory());
  const gate = step({ id: 'approve-groom', name: 'approve-groom', role: 'hook', def: { kind: 'gate' } as Step['def'] });
  assert.deepEqual(await rt.executeStep(gate, ctx()), { status: 'fail', outputs: {}, reason: 'no approve-groom' });

  const bare = runtime(e);
  assert.deepEqual(await bare.executeStep(step({ def: { builtin: 'pr' } as Step['def'] }), ctx()), {
    status: 'escalate', outputs: {}, reason: 'no builtin "pr" is installed',
  });
  assert.deepEqual(await bare.executeStep(gate, ctx()), {
    status: 'escalate', outputs: {}, reason: 'gate approve-groom needs approval',
  });
  assert.equal(e.hc.calls.length, 0);
});

test('template error escalates before any terminal starts', async () => {
  const e = await env();
  const out = await runtime(e).executeStep(step({ def: { agent: 'claude', prompt: 'do {{ nope }}' } as Step['def'] }), ctx());
  assert.deepEqual(out, { status: 'escalate', outputs: {}, reason: 'unknown template variable(s): nope' });
  assert.equal(e.hc.calls.length, 0);
});

test('#103: each agent attempt records the HEAD it starts from; {{reviewed_head}} is the last finished attempt\'s', async () => {
  const done = [{ status: 'fail' }, { status: 'escalate', reason: 'stuck' }, { status: 'pass' }];
  const e = await env(async (t) => {
    const attempt = Number(path.basename(dirOf(e.hc, t)));
    await finishWith(e.hc, t, done[attempt - 1], { plan: 'p' });
    // the escalated agent exits, so the resume starts attempt 3
    if (done[attempt - 1]!.status === 'escalate') t.state = 'finished';
  });
  const heads = ['aaa1111', 'bbb2222', 'ccc3333'];
  const rt = runtime(e, { head: async (wt) => (assert.equal(wt, e.worktree), heads.shift()!) });
  const s = step({ def: { agent: 'claude', prompt: 'since [{{reviewed_head}}]' } as Step['def'] });
  const dir = (a: number) => path.join(e.runDir, 'steps', 'plan', String(a));

  assert.equal((await rt.executeStep(s, ctx())).status, 'fail');
  assert.match(await fs.readFile(path.join(dir(1), 'task.md'), 'utf8'), /## Task\n\nsince \[\]\n/);
  assert.equal(await fs.readFile(path.join(dir(1), 'head.txt'), 'utf8'), 'aaa1111\n');

  // attempt 2 escalates: it never finished a round, so attempt 3 still reads attempt 1's HEAD
  const record = (attempt: number, status: StepRecord['status']): StepRecord => ({ stepId: 'plan', attempt, startedAt: '', endedAt: '', status, outputs: {} });
  assert.equal((await rt.executeStep(s, ctx({ plan: 1 }, [record(1, 'fail')]))).status, 'escalate');
  assert.match(await fs.readFile(path.join(dir(2), 'task.md'), 'utf8'), /## Task\n\nsince \[aaa1111\]\n/);
  assert.equal((await rt.executeStep(s, ctx({ plan: 2 }, [record(1, 'fail'), record(2, 'escalate')]))).status, 'pass');
  assert.match(await fs.readFile(path.join(dir(3), 'task.md'), 'utf8'), /## Task\n\nsince \[aaa1111\]\n/);
  assert.equal(await fs.readFile(path.join(dir(3), 'head.txt'), 'utf8'), 'ccc3333\n');
});

test('#103: a contract retry keeps the earlier round\'s {{reviewed_head}}', async () => {
  // attempt 2 wrote a fail done.json without its outputs: the engine records a contract_error and retries the round
  const e = await env(async (t) => {
    const attempt = Number(path.basename(dirOf(e.hc, t)));
    await finishWith(e.hc, t, { status: attempt === 3 ? 'pass' : 'fail' }, attempt === 2 ? {} : { plan: 'p' });
  });
  const heads = ['aaa1111', 'bbb2222', 'ccc3333'];
  const rt = runtime(e, { head: async () => heads.shift()! });
  const s = step({ def: { agent: 'claude', prompt: 'since [{{reviewed_head}}]' } as Step['def'] });
  const record = (attempt: number, status: StepRecord['status']): StepRecord => ({ stepId: 'plan', attempt, startedAt: '', endedAt: '', status, outputs: {} });

  await rt.executeStep(s, ctx());
  await rt.executeStep(s, ctx({ plan: 1 }, [record(1, 'fail')]));
  assert.equal((await rt.executeStep(s, ctx({ plan: 2 }, [record(1, 'fail'), record(2, 'contract_error')]))).status, 'pass');
  assert.match(await fs.readFile(path.join(e.runDir, 'steps', 'plan', '3', 'task.md'), 'utf8'), /## Task\n\nsince \[aaa1111\]\n/);
});

test('#103: a round finished by an adopted terminal keeps the HEAD of the attempt that started it', async () => {
  // attempt 1 times out with its terminal live; the resume (attempt 2) adopts it, and it fails in steps/plan/1
  let phase = 1;
  let clock = 0;
  const e = await env(async (t) => {
    if (phase === 1) {
      t.status = 'working';
      clock += 20_000;
    } else {
      await finishWith(e.hc, t, { status: phase === 2 ? 'fail' : 'pass' }, { plan: 'p' });
    }
  });
  const heads = ['aaa1111', 'ccc3333'];
  const rt = runtime(e, { now: () => clock, head: async () => heads.shift()! });
  const s = step({ def: { agent: 'claude', timeout_s: 10, prompt: 'since [{{reviewed_head}}]' } as Step['def'] });
  const record = (attempt: number, status: StepRecord['status'], outputs: Record<string, string> = {}): StepRecord => ({ stepId: 'plan', attempt, startedAt: '', endedAt: '', status, outputs });

  assert.equal((await rt.executeStep(s, ctx())).status, 'escalate');
  phase = 2;
  const adopted = await rt.executeStep(s, ctx({ plan: 1 }, [record(1, 'escalate')]));
  assert.deepEqual(adopted, { status: 'fail', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  await assert.rejects(fs.stat(path.join(e.runDir, 'steps', 'plan', '2')));

  phase = 3;
  const history = [record(1, 'escalate'), record(2, 'fail', adopted.outputs)];
  assert.equal((await rt.executeStep(s, ctx({ plan: 2 }, history))).status, 'pass');
  assert.match(await fs.readFile(path.join(e.runDir, 'steps', 'plan', '3', 'task.md'), 'utf8'), /## Task\n\nsince \[aaa1111\]\n/);
});

test('#103: a round finished by an adopted terminal without outputs falls back to the nearest earlier HEAD', async () => {
  let phase = 1;
  let clock = 0;
  const e = await env(async (t) => {
    if (phase === 1) {
      t.status = 'working';
      clock += 20_000;
    } else {
      await finishWith(e.hc, t, { status: phase === 2 ? 'fail' : 'pass' });
    }
  });
  const heads = ['aaa1111', 'ccc3333'];
  const rt = runtime(e, { now: () => clock, head: async () => heads.shift()! });
  const s = step({ def: { agent: 'claude', timeout_s: 10, prompt: 'since [{{reviewed_head}}]' } as Step['def'] });
  const record = (attempt: number, status: StepRecord['status']): StepRecord => ({ stepId: 'plan', attempt, startedAt: '', endedAt: '', status, outputs: {} });

  await rt.executeStep(s, ctx());
  phase = 2;
  assert.equal((await rt.executeStep(s, ctx({ plan: 1 }, [record(1, 'escalate')]))).status, 'fail');
  phase = 3;
  await rt.executeStep(s, ctx({ plan: 2 }, [record(1, 'escalate'), record(2, 'fail')]));
  assert.match(await fs.readFile(path.join(e.runDir, 'steps', 'plan', '3', 'task.md'), 'utf8'), /## Task\n\nsince \[aaa1111\]\n/);
});

test('#103: an escalated first attempt leaves {{reviewed_head}} empty', async () => {
  const e = await env(async (t) => {
    const first = path.basename(dirOf(e.hc, t)) === '1';
    await finishWith(e.hc, t, first ? { status: 'escalate', reason: 'stuck' } : { status: 'pass' }, { plan: 'p' });
  });
  const rt = runtime(e, { head: async () => 'aaa1111' });
  const s = step({ def: { agent: 'claude', prompt: 'since [{{reviewed_head}}]' } as Step['def'] });
  await rt.executeStep(s, ctx());
  assert.equal((await rt.executeStep(s, ctx({ plan: 1 }))).status, 'pass');
  assert.match(await fs.readFile(path.join(e.runDir, 'steps', 'plan', '2', 'task.md'), 'utf8'), /## Task\n\nsince \[\]\n/);
});

test('#103: a HEAD that is not a commit escalates before any terminal starts', async () => {
  const e = await env();
  const out = await runtime(e, { head: async () => 'fatal: nope' }).executeStep(step(), ctx());
  assert.deepEqual(out, {
    status: 'escalate',
    outputs: {},
    reason: `git rev-parse HEAD in ${e.worktree} printed "fatal: nope", not a commit; check the worktree and resume the run`,
  });
  assert.equal(e.hc.calls.length, 0);
});

test('#103: a failing git rev-parse HEAD escalates naming the worktree and what to do', async () => {
  const e = await env();
  const head = async (): Promise<string> => {
    throw new Error('git rev-parse HEAD failed: fatal: not a git repository');
  };
  const out = await runtime(e, { head }).executeStep(step(), ctx());
  assert.deepEqual(out, {
    status: 'escalate',
    outputs: {},
    reason: `git rev-parse HEAD in ${e.worktree} failed: fatal: not a git repository; check the worktree and resume the run`,
  });
  assert.equal(e.hc.calls.length, 0);
});

test("the task renders the run's pipeline and inputs, defaulting to the graph's pipeline", async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const prompt = step({ def: { agent: 'claude', prompt: 'See {{input_alert_url}} for {{pipeline}}' } as Step['def'] });
  const out = await runtime(e, { pipeline: 'dd-alert', inputs: { alert_url: 'https://x' } }).executeStep(prompt, ctx());
  assert.equal(out.status, 'pass');
  assert.match(await fs.readFile(path.join(e.runDir, 'steps', 'plan', '1', 'task.md'), 'utf8'), /## Task\n\nSee https:\/\/x for dd-alert/);

  const bare = step({ def: { agent: 'claude', prompt: 'Run {{pipeline}}' } as Step['def'] });
  assert.equal((await runtime(e).executeStep(bare, ctx({ plan: 1 }))).status, 'pass');
  assert.match(await fs.readFile(path.join(e.runDir, 'steps', 'plan', '2', 'task.md'), 'utf8'), /## Task\n\nRun feature/);
});

test('a declared input the run was not given renders empty in the task', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const prompt = step({ def: { agent: 'claude', prompt: 'note={{input_note}}.' } as Step['def'] });
  const out = await runtime(e, { inputs: {}, declaredInputs: ['note'] }).executeStep(prompt, ctx());
  assert.equal(out.status, 'pass');
  assert.match(await fs.readFile(path.join(e.runDir, 'steps', 'plan', '1', 'task.md'), 'utf8'), /## Task\n\nnote=\./);
});

test('a prompt file is read from its ground; a missing one escalates', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const groundDir = path.join(e.root, 'g');
  await fs.mkdir(groundDir);
  await fs.writeFile(path.join(groundDir, 'plan.md'), 'Plan ticket {{ticket}} carefully.');
  const grounds: Record<string, ResolvedGround> = { g: { name: 'g', dir: groundDir, commit: 'local', source: { path: groundDir } } };
  const rt = runtime(e, { grounds });
  assert.equal((await rt.executeStep(step({ def: { agent: 'claude', prompt: { from: 'g', file: 'plan.md' } } as Step['def'] }), ctx())).status, 'pass');
  assert.match(await fs.readFile(path.join(e.runDir, 'steps', 'plan', '1', 'task.md'), 'utf8'), /Plan ticket #123 carefully\./);

  const missing = await rt.executeStep(step({ def: { agent: 'claude', prompt: { from: 'g', file: 'nope.md' } } as Step['def'] }), ctx({ plan: 1 }));
  assert.deepEqual(missing, { status: 'escalate', outputs: {}, reason: 'ground "g": nope.md does not exist' });
});

test('a status flip to blocked during a wait is surfaced and the run keeps waiting', async () => {
  let term: FakeTerminal | undefined;
  const e = await env((t, n) => {
    term = t;
    if (n === 1) t.status = 'blocked';
  });
  const rt = runtime(e, {
    sleep: async (ms) => {
      e.sleeps.push(ms);
      if (e.sleeps.length === 2) await finishWith(e.hc, term!, { status: 'pass' }, { plan: 'p' });
    },
  });
  const out = await rt.executeStep(step(), ctx());
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.deepEqual(e.attention.map((a) => a.kind), ['blocked']);
});

test('a script that finishes between get and wait is classified on the next poll', async () => {
  const e = await env((t) => {
    t.state = 'finished';
    t.exitCode = 0;
  });
  const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['node', 'x.js'] } as Step['def'] });
  assert.deepEqual(await runtime(e).executeStep(s, ctx()), { status: 'pass', outputs: {} });
  assert.deepEqual(e.sleeps, [2000]);
});

test('an error from wait that is not an HcError is rethrown', async () => {
  const e = await env(() => {
    throw new Error('boom');
  });
  await assert.rejects(runtime(e).executeStep(step(), ctx()), /^Error: boom$/);
});

test('resume after a timeout re-attaches to the live attempt-1 terminal and collects from its folder', async () => {
  let phase = 1;
  let clock = 0;
  const e = await env(async (t) => {
    if (phase === 1) {
      t.status = 'working';
      clock += 20_000;
    } else {
      await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
    }
  });
  const s = step({ def: { agent: 'claude', timeout_s: 10 } as Step['def'] });
  const rt = runtime(e, { now: () => clock });
  assert.deepEqual(await rt.executeStep(s, ctx()), { status: 'escalate', outputs: {}, reason: `plan timed out after 10s; its terminal ${terminalName(RUN_ID, '#123', 'plan', 1)} is still running: perc resume re-attaches to it (end the terminal first to start the step over)` });
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  assert.equal(e.hc.terminals.get(first)!.state, 'live');

  phase = 2;
  e.hc.calls = [];
  const out = await rt.executeStep(s, ctx({ plan: 1 }));
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
  assert.ok(e.hc.calls.every((c) => c[1] === first), JSON.stringify(e.hc.calls));
  assert.ok(await fs.stat(path.join(e.runDir, 'steps', 'plan', '1', 'transcript.txt')));
});

test('a later resume still adopts the newest live attempt, not just attempt N-1', async () => {
  let phase = 1;
  let clock = 0;
  const e = await env(async (t) => {
    if (phase === 1) {
      t.status = 'working';
      clock += 20_000;
    } else {
      await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
    }
  });
  const s = step({ def: { agent: 'claude', timeout_s: 10 } as Step['def'] });
  const rt = runtime(e, { now: () => clock });
  assert.equal((await rt.executeStep(s, ctx())).status, 'escalate');
  // attempt 2 adopted attempt 1 and timed out again: the engine counted it, so the next resume is attempt 3
  assert.equal((await rt.executeStep(s, ctx({ plan: 1 }))).status, 'escalate');
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  assert.equal(e.hc.terminals.get(first)!.state, 'live');

  phase = 2;
  e.hc.calls = [];
  const out = await rt.executeStep(s, ctx({ plan: 2 }));
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
  assert.equal(e.hc.terminals.size, 0);
});

test('a live prior-attempt terminal that already wrote done.json is not adopted', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p2' });
  });
  const dir1 = path.join(e.runDir, 'steps', 'plan', '1');
  const prev = e.hc.add({
    name: terminalName(RUN_ID, '#123', 'plan', 1),
    argv: ['claude', '--', `Your task is in ${path.join(dir1, 'task.md')}. Read it and follow it exactly.`],
  });
  await finishWith(e.hc, prev, { status: 'pass' }, { plan: 'p1' });
  const out = await runtime(e, { keepTerminals: true }).executeStep(step(), ctx({ plan: 1 }));
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/2/outputs/plan.md' } });
  const run = e.hc.calls.find((c) => c[0] === 'run')![1] as { name: string };
  assert.equal(run.name, terminalName(RUN_ID, '#123', 'plan', 2));
});

test('end-to-end: runGraph with HerdrRuntime and FakeHc completes a graph', async () => {
  const outputsFor: Record<string, string> = { groom: 'groomed_ticket', plan: 'plan', implement: 'summary', review: 'findings' };
  let reviews = 0;
  const e = await env(async (t) => {
    const stage = t.labels['percolator.step']!;
    let status = 'pass';
    if (stage === 'review' && ++reviews === 1) status = 'fail';
    await finishWith(e.hc, t, { status }, { [outputsFor[stage]!]: status === 'fail' ? '- fix it' : 'No findings.' });
  });
  const fragment: GraphFragment = {
    bindings: {
      intake: { builtin: 'intake' },
      groom: { agent: 'claude' },
      plan: { agent: 'claude' },
      implement: { agent: 'claude' },
      review: { agent: 'claude' },
      deliver: { builtin: 'deliver' },
    },
  };
  const g = buildGraph(mergeLayers([{ source: 'test', fragment }]));
  const rt = runtime(e, {
    builtins: {
      intake: async () => ({ status: 'pass', outputs: { ticket: 'x' } }),
      deliver: async () => ({ status: 'pass', outputs: { pr_url: 'y' } }),
    },
    gate: async () => ({ status: 'pass', outputs: {} }),
  });
  const state = newState({ runId: RUN_ID, ticket: '#123', profile: 'default', groundVersions: {} });
  const s = await runGraph(g, state, { runtime: rt, save: async () => {} });
  assert.equal(s.status, 'completed', s.pausedReason);
  assert.equal(s.executed['implement'], 2);
  const task2 = await fs.readFile(path.join(e.runDir, 'steps', 'implement', '2', 'task.md'), 'utf8');
  const inputs = task2.slice(task2.indexOf('## Inputs'), task2.indexOf('## Workspace'));
  assert.ok(
    inputs.includes(`- findings (from review): ${path.join(e.runDir, 'steps', 'review', '1', 'outputs', 'findings.md')}`),
    inputs,
  );
  assert.equal(e.hc.terminals.size, 0);
});

const taskArgv = (dir: string) => ['claude', '--', `Your task is in ${path.join(dir, 'task.md')}. Read it and follow it exactly.`];

test('a live prior attempt whose done.json is invalid is adopted on resume once it is fixed', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const dir1 = path.join(e.runDir, 'steps', 'plan', '1');
  const prev = e.hc.add({ name: terminalName(RUN_ID, '#123', 'plan', 1), labels: ours, status: 'working', argv: taskArgv(dir1) });
  await finishWith(e.hc, prev, '{"status":"maybe"}');
  const out = await runtime(e).executeStep(step(), ctx({ plan: 1 }));
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
});

test('a valid done.json of this attempt with no terminal is collected without launching', async () => {
  const e = await env();
  const dir = path.join(e.runDir, 'steps', 'plan', '1');
  await fs.mkdir(path.join(dir, 'outputs'), { recursive: true });
  await fs.writeFile(path.join(dir, 'outputs', 'plan.md'), '# Plan');
  await fs.writeFile(path.join(dir, 'done.json'), JSON.stringify({ status: 'fail', reason: 'nope' }));
  const out = await runtime(e).executeStep(step(), ctx());
  assert.deepEqual(out, { status: 'fail', outputs: { plan: 'steps/plan/1/outputs/plan.md' }, reason: 'nope' });
  assert.deepEqual([...new Set(subs(e.hc))], ['get']);
});

test('node terminals outlive perc by default; outliveParent false turns it off', async () => {
  for (const [over, expected] of [[{}, true], [{ outliveParent: false }, false]] as const) {
    const e = await env(async (t, n) => {
      if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
    });
    await runtime(e, over).executeStep(step(), ctx());
    const run = e.hc.calls.find((c) => c[0] === 'run')![1] as { outliveParent?: boolean };
    assert.equal(run.outliveParent, expected);
  }
});

test('a status-less terminal whose wait returns at once does not spin: it sleeps between polls', async () => {
  const e = await env((t, n) => {
    if (n === 4) {
      t.state = 'finished';
      t.exitCode = 0;
    }
  });
  const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['node', 'x.js'] } as Step['def'] });
  assert.deepEqual(await runtime(e).executeStep(s, ctx()), { status: 'pass', outputs: {} });
  assert.equal(subs(e.hc).filter((c) => c === 'wait').length, 4);
  assert.ok(e.sleeps.length >= 3, JSON.stringify(e.sleeps));
});

test('a terminal that vanishes during wait still returns its outcome; the transcript is skipped', async () => {
  const e = await env((t) => {
    e.hc.terminals.delete(t.name);
  });
  const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['node', 'x.js'] } as Step['def'] });
  assert.deepEqual(await runtime(e).executeStep(s, ctx()), { status: 'fail', outputs: { findings: 'steps/lint/1/outputs/findings.md' }, reason: 'exit code null' });
  await assert.rejects(fs.stat(path.join(e.runDir, 'steps', 'lint', '1', 'transcript.txt')), { code: 'ENOENT' });
});

test('wait never asks hc for longer than the time left before timeout_s', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const rt = runtime(e, { waitTimeoutS: 60 });
  const s = step({ def: { agent: 'claude', timeout_s: 5 } as Step['def'] });
  assert.equal((await rt.executeStep(s, ctx())).status, 'pass');
  const waits = e.hc.calls.filter((c) => c[0] === 'wait').map((c) => (c[2] as { timeoutS: number }).timeoutS);
  assert.deepEqual(waits, [5]);
});

test('a live terminal of another run is never adopted', async () => {
  const e = await env(async (_t, n) => {
    // if it were adopted, it would complete the step
    if (n === 1) {
      const dir = path.join(e.runDir, 'steps', 'plan', '1');
      await fs.mkdir(path.join(dir, 'outputs'), { recursive: true });
      await fs.writeFile(path.join(dir, 'done.json'), JSON.stringify({ status: 'pass' }));
    }
  });
  const name = terminalName(RUN_ID, '#123', 'plan', 1);
  e.hc.add({ name, labels: { 'percolator.run': 'other' } });
  const out = await runtime(e).executeStep(step(), ctx());
  assert.deepEqual(out, {
    status: 'escalate',
    outputs: {},
    reason: `terminal ${name} is not part of run ${RUN_ID} (percolator.run=other); remove it with hc rm or rename it, then resume`,
  });
  assert.deepEqual(subs(e.hc).filter((s) => s === 'run' || s === 'kill' || s === 'rm'), []);
  assert.equal(e.hc.terminals.get(name)!.state, 'live');
});

test('a live prior-attempt terminal without a percolator.run label is not adopted', async () => {
  const e = await env((t) => {
    // if it were adopted, it would exit here
    t.state = 'finished';
  });
  const name = terminalName(RUN_ID, '#123', 'plan', 1);
  e.hc.add({ name, status: 'working' });
  const out = await runtime(e).executeStep(step(), ctx({ plan: 1 }));
  assert.deepEqual(out, {
    status: 'escalate',
    outputs: {},
    reason: `terminal ${name} is not part of run ${RUN_ID} (percolator.run=none); remove it with hc rm or rename it, then resume`,
  });
  assert.deepEqual(subs(e.hc).filter((s) => s === 'run' || s === 'kill' || s === 'rm'), []);
});

test('keepTerminals false adopts a live attempt whose done.json is ok', async () => {
  const e = await env(async (t, n) => {
    // a relaunched attempt 2 would finish here
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p2' });
  });
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  const prev = e.hc.add({ name: first, labels: ours, argv: taskArgv(path.join(e.runDir, 'steps', 'plan', '1')) });
  await finishWith(e.hc, prev, { status: 'pass' }, { plan: 'p1' });
  const out = await runtime(e).executeStep(step(), ctx({ plan: 1 }));
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
  assert.deepEqual(e.hc.calls.filter((c) => c[0] === 'kill' || c[0] === 'rm'), [['kill', first], ['rm', first]]);
  assert.equal(e.hc.terminals.size, 0);
});

test('#51: an agent escalating with questions keeps its terminal live for the answer', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) {
      t.status = 'idle';
      await finishWith(e.hc, t, { status: 'escalate', questions: ['q1'] });
    }
  });
  const out = await runtime(e).executeStep(step(), ctx());
  assert.equal(out.status, 'escalate');
  assert.deepEqual(out.questions, ['q1']);
  assert.deepEqual(subs(e.hc).filter((s) => s === 'kill' || s === 'rm'), []);
  assert.equal(e.hc.terminals.get(terminalName(RUN_ID, '#123', 'plan', 1))?.state, 'live');
});

test('#51: a kept escalated terminal whose agent rewrote done.json to pass is collected on resume, not relaunched', async () => {
  const e = await env(async (t, n) => {
    // a fresh attempt 2 would finish here
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p2' });
  });
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  const prev = e.hc.add({ name: first, labels: ours, argv: taskArgv(path.join(e.runDir, 'steps', 'plan', '1')) });
  // attempt 1 escalated; the owner answered in its terminal and the agent then wrote a pass with its outputs
  await finishWith(e.hc, prev, { status: 'pass' }, { plan: 'p1' });
  const escalated: StepRecord = { stepId: 'plan', attempt: 1, startedAt: '', endedAt: '', status: 'escalate', outputs: {} };
  const out = await runtime(e, { keepTerminals: true }).executeStep(step(), ctx({ plan: 1 }, [escalated]));
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
});

/** The marker perc leaves in an agent's step dir beside an escalation it collected and showed the owner. */
const SEEN_MARKER = 'escalated-attempt.json';
/** What collecting `escalation` as `attempt` leaves in step dir `dir`, so no later resume shows it again. */
async function markSeen(dir: string, attempt: number, escalation: { reason?: string; questions?: string[] }): Promise<void> {
  await fs.writeFile(path.join(dir, SEEN_MARKER), JSON.stringify({ attempt, ...escalation }));
}

/** Attempt 1 escalated with questions and its terminal is still live; the owner's answers are in its step dir. */
async function escalatedWithAnswers(behave: (t: FakeTerminal, n: number, e: Env) => void | Promise<void>) {
  const e: Env = await env(async (t, n) => behave(t, n, e));
  const dir1 = path.join(e.runDir, 'steps', 'plan', '1');
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  const prev = e.hc.add({ name: first, labels: ours, argv: taskArgv(dir1), status: 'working' });
  await finishWith(e.hc, prev, { status: 'escalate', questions: ['q1'] });
  // what collecting that escalation leaves: the attempt the engine recorded for it
  await markSeen(dir1, 1, { questions: ['q1'] });
  await fs.writeFile(path.join(dir1, 'answers.md'), '# Answers\n');
  const c = ctx({ plan: 1 }, [{ stepId: 'plan', attempt: 1, startedAt: '', endedAt: '', status: 'escalate', outputs: {} }]);
  c.state.answered = { plan: { answers: 'steps/plan/1/answers.md' } };
  return { e, c, dir1, first };
}

const sendsOf = (hc: FakeHc) => hc.calls.filter((c) => c[0] === 'send');
/** A clock that moves 4 s each time it is read, so a 10 s timeout_s passes after a few polls. */
const clocked = () => {
  let clock = 0;
  return () => {
    const v = clock;
    clock += 4000;
    return v;
  };
};
const escalationRecord = (attempt: number): StepRecord => ({ stepId: 'plan', attempt, startedAt: '', endedAt: '', status: 'escalate', outputs: {} });

test('#51: an agent that escalates while paused after a timeout has its questions surfaced on resume, not answered', async () => {
  const e = await env((t) => {
    t.status = 'working';
  });
  const dir1 = path.join(e.runDir, 'steps', 'plan', '1');
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  const prev = e.hc.add({ name: first, labels: ours, argv: taskArgv(dir1), status: 'working' });
  // attempt 1 timed out (an escalation of the runtime's own); while paused, the agent escalated with questions
  await finishWith(e.hc, prev, { status: 'escalate', questions: ['q1'] });
  const c = ctx({ plan: 1 }, [escalationRecord(1)]);
  const s = step({ def: { agent: 'claude', timeout_s: 10 } as Step['def'] });
  const out = await runtime(e, { now: clocked() }).executeStep(s, c);
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q1'] });
  assert.deepEqual(sendsOf(e.hc), []);
  assert.equal(e.hc.terminals.get(first)?.state, 'live');
});

test('#51: an answered agent that times out, then escalates again while paused, has its questions surfaced; no agent starts beside it', async () => {
  const { e, c, dir1, first } = await escalatedWithAnswers((t) => {
    t.status = 'working';
  });
  const s = step({ def: { agent: 'claude', timeout_s: 10 } as Step['def'] });
  // attempt 2 adopts terminal 1, sends the answers and times out
  const timedOut = await runtime(e, { now: clocked() }).executeStep(s, c);
  assert.equal(timedOut.status, 'escalate');
  assert.match(timedOut.reason!, /timed out/);
  assert.equal(sendsOf(e.hc).length, 1);
  // while paused, the agent escalated again
  await finishWith(e.hc, e.hc.terminals.get(first)!, { status: 'escalate', questions: ['q2'] });
  c.state.executed = { plan: 2 };
  c.state.history.push(escalationRecord(2));
  const out = await runtime(e, { now: clocked() }).executeStep(s, c);
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q2'] });
  assert.ok(!subs(e.hc).includes('run'));
  assert.equal(sendsOf(e.hc).length, 1);
  assert.ok(await fs.stat(path.join(dir1, 'done.json')));
});

test('#51: perc stopping after the answers were sent, then the agent escalating again, surfaces the new questions on resume', async () => {
  const { e, c, first } = await escalatedWithAnswers((_t, _n, e) => {
    if (sendsOf(e.hc).length > 0) throw new Error('perc stopped');
  });
  await assert.rejects(runtime(e).executeStep(step(), c), { message: 'perc stopped' });
  assert.equal(sendsOf(e.hc).length, 1);
  // the engine recorded nothing; the agent escalates again
  await finishWith(e.hc, e.hc.terminals.get(first)!, { status: 'escalate', questions: ['q2'] });
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q2'] });
  assert.equal(sendsOf(e.hc).length, 1);
  assert.ok(!subs(e.hc).includes('run'));
});

test('#51: a reason-only escalation after a questions round tells the agent the owner resumed it, not that it has answers', async () => {
  const { e, c, dir1, first } = await escalatedWithAnswers(async (t, _n, e) => {
    if (sendsOf(e.hc).length > 0) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p1' });
  });
  // the answers to q1 went out in an earlier round and are still recorded; this escalation only reports a blocker
  await fs.writeFile(path.join(dir1, 'done.json'), JSON.stringify({ status: 'escalate', reason: 'log in to gh' }));
  await markSeen(dir1, 1, { reason: 'log in to gh' });
  const out = await runtime(e).executeStep(step(), c);
  assert.equal(out.status, 'pass');
  assert.deepEqual(sendsOf(e.hc), [[
    'send',
    first,
    `The owner resumed this step after your escalation. Carry on with your task in ${path.join(dir1, 'task.md')}, and write ${path.join(dir1, 'done.json')} again when you finish.`,
  ]]);
});

test('#51: a send that finds the escalated terminal gone starts a fresh agent with the answers', async () => {
  const { e, c, first } = await escalatedWithAnswers(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p2' });
  });
  const send = e.hc.send.bind(e.hc);
  e.hc.send = async (n, text) => {
    // the terminal closes between get and send
    e.hc.terminals.delete(n);
    return send(n, text);
  };
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/2/outputs/plan.md' } });
  const run = e.hc.calls.find((x) => x[0] === 'run')![1] as { name: string };
  assert.equal(run.name, terminalName(RUN_ID, '#123', 'plan', 2));
  assert.deepEqual(sendsOf(e.hc).map((x) => x[1]), [first]);
});

test('#51: an agent that escalates and then exits has its finished terminal removed', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) {
      await finishWith(e.hc, t, { status: 'escalate', questions: ['q1'] });
      t.state = 'finished';
      t.exitCode = 0;
    }
  });
  const out = await runtime(e).executeStep(step(), ctx());
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q1'] });
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  assert.deepEqual(e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm'), [['kill', first], ['rm', first]]);
});

test('#51: with kept terminals, an escalation nobody has seen in an earlier attempt is collected, not skipped for a fresh agent', async () => {
  const e = await env(async (t, n) => {
    // a fresh attempt 2 would pass here
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p2' });
  });
  const dir1 = path.join(e.runDir, 'steps', 'plan', '1');
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  const prev = e.hc.add({ name: first, labels: ours, argv: taskArgv(dir1), status: 'idle' });
  // attempt 1 passed without its outputs (a contract error) and its terminal was kept; its agent then escalated
  await finishWith(e.hc, prev, { status: 'escalate', questions: ['q1'] });
  const broke: StepRecord = { stepId: 'plan', attempt: 1, startedAt: '', endedAt: '', status: 'contract_error', outputs: {} };
  const out = await runtime(e, { keepTerminals: true }).executeStep(step(), ctx({ plan: 1 }, [broke]));
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q1'] });
  assert.ok(!subs(e.hc).includes('run'));
});

test('#51: a live terminal still waiting on an escalation no resume will answer is removed before a fresh agent starts', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p3' });
  });
  const dir1 = path.join(e.runDir, 'steps', 'plan', '1');
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  const prev = e.hc.add({ name: first, labels: ours, argv: taskArgv(dir1), status: 'idle' });
  await finishWith(e.hc, prev, { status: 'escalate', questions: ['q1'] });
  await markSeen(dir1, 1, { questions: ['q1'] });
  // attempt 2 ran in a fresh terminal and passed; this is a later round
  const passed: StepRecord = { stepId: 'plan', attempt: 2, startedAt: '', endedAt: '', status: 'pass', outputs: {} };
  const out = await runtime(e).executeStep(step(), ctx({ plan: 2 }, [escalationRecord(1), passed]));
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/3/outputs/plan.md' } });
  const calls = e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm' || x[0] === 'run').map((x) => (x[0] === 'run' ? 'run' : `${x[0]} ${x[1]}`));
  assert.deepEqual(calls.slice(0, 3), [`kill ${first}`, `rm ${first}`, 'run']);
});

test('#51: resume sends the answers to the live escalated agent, which then completes the step in its own terminal', async () => {
  const { e, c, dir1, first } = await escalatedWithAnswers(async (t, _n, e) => {
    if (sendsOf(e.hc).length > 0) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p1' });
  });
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
  assert.deepEqual(sendsOf(e.hc), [[
    'send',
    first,
    `The owner answered your questions in ${path.join(e.runDir, 'steps', 'plan', '1', 'answers.md')}. Read the answers, carry on with your task in ${path.join(dir1, 'task.md')}, and write ${path.join(dir1, 'done.json')} again when you finish.`,
  ]]);
  // the escalated done.json was moved aside before the answers went out, so it is never read as the outcome again
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir1, 'escalated.sent.json'), 'utf8')), { status: 'escalate', questions: ['q1'] });
  // the step passed: its terminal is closed as usual
  assert.deepEqual(e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm'), [['kill', first], ['rm', first]]);
});

test('#51: resume after a reason-only escalation tells the live agent the owner resumed it', async () => {
  const { e, c, dir1, first } = await escalatedWithAnswers(async (t, _n, e) => {
    if (sendsOf(e.hc).length > 0) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p1' });
  });
  delete c.state.answered;
  const out = await runtime(e).executeStep(step(), c);
  assert.equal(out.status, 'pass');
  assert.deepEqual(sendsOf(e.hc), [[
    'send',
    first,
    `The owner resumed this step after your escalation. Carry on with your task in ${path.join(dir1, 'task.md')}, and write ${path.join(dir1, 'done.json')} again when you finish.`,
  ]]);
});

test('#51: a resume that stopped after moving the escalated done.json aside still sends the answers, once', async () => {
  const { e, c, dir1 } = await escalatedWithAnswers(async (t, _n, e) => {
    if (sendsOf(e.hc).length > 0) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p1' });
  });
  await fs.rename(path.join(dir1, 'done.json'), path.join(dir1, 'escalated.json'));
  assert.equal((await runtime(e).executeStep(step(), c)).status, 'pass');
  assert.equal(sendsOf(e.hc).length, 1);
});

test('#51: an agent that escalates again after the answer keeps its terminal, and the next answer reaches it too', async () => {
  let round = 1;
  const { e, c, first } = await escalatedWithAnswers(async (t, _n, e) => {
    const sent = sendsOf(e.hc).length;
    if (sent === 1 && round === 1) await finishWith(e.hc, t, { status: 'escalate', questions: ['q2'] });
    if (sent === 2) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p1' });
  });
  const rt = runtime(e);
  const again = await rt.executeStep(step(), c);
  assert.deepEqual(again, { status: 'escalate', outputs: {}, questions: ['q2'] });
  assert.equal(e.hc.terminals.get(first)?.state, 'live');
  // the engine recorded that escalation as attempt 2, though attempt 1's terminal raised it
  round = 2;
  c.state.executed = { plan: 2 };
  c.state.history.push({ stepId: 'plan', attempt: 2, startedAt: '', endedAt: '', status: 'escalate', outputs: {} });
  const out = await rt.executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
  assert.equal(sendsOf(e.hc).length, 2);
});

test('#51: with the escalated terminal gone, resume starts a fresh agent and sends nothing', async () => {
  const { e, c, first } = await escalatedWithAnswers(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p2' });
  });
  e.hc.terminals.delete(first);
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/2/outputs/plan.md' } });
  assert.equal(sendsOf(e.hc).length, 0);
});

test('#51: a send that hc refuses escalates naming the terminal, and keeps the answers for the next resume', async () => {
  const { e, c, dir1, first } = await escalatedWithAnswers(async (t, _n, e) => {
    if (e.hc.sendError === undefined && sendsOf(e.hc).length > 0) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p1' });
  });
  e.hc.sendError = new HcError('send', 'blocked', `terminal ${first} is blocked`, 9);
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, {
    status: 'escalate',
    outputs: {},
    reason: `could not send the owner's answers to ${first} (hc send failed: terminal ${first} is blocked (blocked)); check that terminal, then resume`,
  });
  assert.ok(await fs.stat(path.join(dir1, 'escalated.json')));
  assert.equal(e.hc.terminals.get(first)?.state, 'live');

  // the next resume (the engine recorded the refused send as attempt 2) adopts the same terminal and sends again
  e.hc.sendError = undefined;
  c.state.executed = { plan: 2 };
  c.state.history.push({ stepId: 'plan', attempt: 2, startedAt: '', endedAt: '', status: 'escalate', outputs: {} });
  e.hc.calls = [];
  assert.deepEqual(await runtime(e).executeStep(step(), c), { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'));
  assert.equal(sendsOf(e.hc).length, 1);
});

test('#51: a kept terminal adopted for an escalation nobody had seen gets the owner\'s answers on the next resume, not killed', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p3' });
  });
  const dir1 = path.join(e.runDir, 'steps', 'plan', '1');
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  const prev = e.hc.add({ name: first, labels: ours, argv: taskArgv(dir1), status: 'idle' });
  await finishWith(e.hc, prev, { status: 'escalate', questions: ['q1'] });
  const broke: StepRecord = { stepId: 'plan', attempt: 1, startedAt: '', endedAt: '', status: 'contract_error', outputs: {} };
  const rt = runtime(e, { keepTerminals: true });
  const c = ctx({ plan: 1 }, [broke]);
  assert.deepEqual(await rt.executeStep(step(), c), { status: 'escalate', outputs: {}, questions: ['q1'] });
  // the engine records that escalation as attempt 2; the owner answers
  c.state.executed = { plan: 2 };
  c.state.history.push(escalationRecord(2));
  await fs.writeFile(path.join(dir1, 'answers.md'), '# Answers\n');
  c.state.answered = { plan: { answers: 'steps/plan/1/answers.md' } };
  // the answer gets the agent working again; it then passes in its own terminal
  prev.status = 'working';
  assert.deepEqual(await rt.executeStep(step(), c), { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.deepEqual(sendsOf(e.hc).map((x) => x[1]), [first]);
  assert.ok(!e.hc.calls.some((x) => x[0] === 'kill' && x[1] === first));
  assert.ok(!subs(e.hc).includes('run'));
});

test('#51: a kept terminal\'s escalation collected but not recorded before perc stopped is collected again, not killed', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p3' });
  });
  const dir1 = path.join(e.runDir, 'steps', 'plan', '1');
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  const prev = e.hc.add({ name: first, labels: ours, argv: taskArgv(dir1), status: 'idle' });
  await finishWith(e.hc, prev, { status: 'escalate', questions: ['q1'] });
  const broke: StepRecord = { stepId: 'plan', attempt: 1, startedAt: '', endedAt: '', status: 'contract_error', outputs: {} };
  const q1 = { status: 'escalate', outputs: {}, questions: ['q1'] };
  assert.deepEqual(await runtime(e, { keepTerminals: true }).executeStep(step(), ctx({ plan: 1 }, [broke])), q1);
  // perc stopped before the engine recorded it: attempt 2 runs again
  assert.deepEqual(await runtime(e, { keepTerminals: true }).executeStep(step(), ctx({ plan: 1 }, [broke])), q1);
  assert.ok(!e.hc.calls.some((x) => x[0] === 'kill' && x[1] === first));
  assert.ok(!subs(e.hc).includes('run'));
});

test('#51: a stop between moving the escalation aside and clearing its marker, then a stop after the send, still surfaces the next questions', async () => {
  const { e, c, dir1, first } = await escalatedWithAnswers((_t, _n, e) => {
    if (sendsOf(e.hc).length > 0) throw new Error('perc stopped');
  });
  // the first stop: done.json moved aside, escalated-attempt.json still there
  await fs.rename(path.join(dir1, 'done.json'), path.join(dir1, 'escalated.json'));
  // the resume sends the answers, then perc stops before the agent's next done.json
  await assert.rejects(runtime(e).executeStep(step(), c), { message: 'perc stopped' });
  assert.equal(sendsOf(e.hc).length, 1);
  await finishWith(e.hc, e.hc.terminals.get(first)!, { status: 'escalate', questions: ['q2'] });
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q2'] });
  assert.equal(sendsOf(e.hc).length, 1);
});

test('#51: a stop between clearing the marker and moving the escalation aside asks the owner again, and sends nothing', async () => {
  const { e, c, dir1, first } = await escalatedWithAnswers(() => {
    throw new Error('nothing should be awaited');
  });
  await fs.rm(path.join(dir1, SEEN_MARKER));
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q1'] });
  assert.equal(sendsOf(e.hc).length, 0);
  assert.equal(e.hc.terminals.get(first)?.state, 'live');
});

test('#51: an escalation whose outputs cannot be collected closes the terminal, and the earlier round\'s answers are never sent for it', async () => {
  const { e, c, dir1, first } = await escalatedWithAnswers(async (t, n, e) => {
    // after the answers to q1: the agent asks q2 and leaves two files for one output key
    if (sendsOf(e.hc).length === 1 && !e.hc.calls.some((x) => x[0] === 'run')) {
      await finishWith(e.hc, t, { status: 'escalate', questions: ['q2'] }, { plan: 'a' });
      await fs.writeFile(path.join(dir1, 'outputs', 'plan.txt'), 'b');
    }
    // a fresh attempt 3 passes
    if (e.hc.calls.some((x) => x[0] === 'run') && n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p3' });
  });
  const out = await runtime(e).executeStep(step(), c);
  assert.equal(out.status, 'escalate');
  assert.equal(out.questions, undefined);
  assert.match(out.reason!, /both produce "plan"/);
  assert.deepEqual(e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm'), [['kill', first], ['rm', first]]);
  // the owner fixes the outputs and resumes; q1's answers are still on record, but q2 was never shown: it is asked now
  await fs.rm(path.join(dir1, 'outputs', 'plan.txt'));
  c.state.executed = { plan: 2 };
  c.state.history.push(escalationRecord(2));
  assert.deepEqual(await runtime(e).executeStep(step(), c), { status: 'escalate', outputs: { plan: 'steps/plan/1/outputs/plan.md' }, questions: ['q2'] });
  assert.equal(sendsOf(e.hc).length, 1);
  assert.ok(!subs(e.hc).includes('run'));
  // the owner answers q2: its agent is gone, so a fresh attempt starts, and nothing is sent
  c.state.executed = { plan: 3 };
  c.state.history.push(escalationRecord(3));
  assert.deepEqual(await runtime(e).executeStep(step(), c), { status: 'pass', outputs: { plan: 'steps/plan/4/outputs/plan.md' } });
  assert.equal(sendsOf(e.hc).length, 1);
});

test('#51: an agent that exits between the last poll and the escalation being kept has its terminal removed', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'escalate', questions: ['q1'] });
  });
  const read = e.hc.read.bind(e.hc);
  e.hc.read = async (n, lines) => {
    // the agent exits after its done.json was read
    e.hc.terminals.get(n)!.state = 'finished';
    return read(n, lines);
  };
  const out = await runtime(e).executeStep(step(), ctx());
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q1'] });
  const first = terminalName(RUN_ID, '#123', 'plan', 1);
  assert.deepEqual(e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm'), [['kill', first], ['rm', first]]);
});

test('#51: a send refused because the terminal finished, whatever kind hc reports, removes it and starts a fresh agent', async () => {
  const { e, c, first } = await escalatedWithAnswers(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p2' });
  });
  e.hc.send = async (n, text) => {
    e.hc.calls.push(['send', n, text]);
    // the agent exits as the reply goes out; hc's kind for that is not pinned down
    e.hc.terminals.get(n)!.state = 'finished';
    throw new HcError('send', 'exited', `terminal ${n} has exited`, 11);
  };
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/2/outputs/plan.md' } });
  const calls = e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm' || x[0] === 'run').map((x) => (x[0] === 'run' ? 'run' : `${x[0]} ${x[1]}`));
  assert.deepEqual(calls.slice(0, 3), [`kill ${first}`, `rm ${first}`, 'run']);
});

test('#51: a send that fails while hc itself is unreachable escalates naming the terminal, it does not throw', async () => {
  const { e, c, dir1, first } = await escalatedWithAnswers(() => {});
  e.hc.send = async (n, text) => {
    e.hc.calls.push(['send', n, text]);
    throw new HcError('send', 'unavailable', 'herdr server is not running', 1);
  };
  const get = e.hc.get.bind(e.hc);
  e.hc.get = async (n) => {
    if (sendsOf(e.hc).length > 0) throw new HcError('get', 'unavailable', 'herdr server is not running', 1);
    return get(n);
  };
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, {
    status: 'escalate',
    outputs: {},
    reason: `could not send the owner's answers to ${first} (hc send failed: herdr server is not running (unavailable)); check that terminal, then resume`,
  });
  // the answers wait for the next resume
  assert.ok(await fs.stat(path.join(dir1, 'escalated.json')));
});

test('#51: an agent that passes and exits as the reply goes out is collected, not relaunched', async () => {
  const { e, c, first } = await escalatedWithAnswers(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'fresh' });
  });
  e.hc.send = async (n, text) => {
    e.hc.calls.push(['send', n, text]);
    // the agent, still working after the escalation, finishes and exits just before the reply arrives
    const t = e.hc.terminals.get(n)!;
    await finishWith(e.hc, t, { status: 'pass' }, { plan: 'done by the first agent' });
    t.state = 'finished';
    throw new HcError('send', 'finished', `terminal ${n} has finished`, 11);
  };
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'), 'no fresh agent');
  assert.deepEqual(e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm'), [['kill', first], ['rm', first]]);
});

test('#51: an escalated agent that passed in its terminal and then exited is collected on resume, not relaunched', async () => {
  const { e, c, first } = await escalatedWithAnswers(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'fresh' });
  });
  // the owner answered in the terminal; the agent wrote pass with its outputs, then the owner closed the agent
  const t = e.hc.terminals.get(first)!;
  await finishWith(e.hc, t, { status: 'pass' }, { plan: 'done by the first agent' });
  t.state = 'finished';
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.ok(!subs(e.hc).includes('run'), 'no fresh agent');
  assert.deepEqual(sendsOf(e.hc), []);
  assert.deepEqual(e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm'), [['kill', first], ['rm', first]]);
});

test('#51: an escalation collected after its terminal was gone is asked once, and the next resume starts a fresh agent', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p2' });
  });
  const dir1 = path.join(e.runDir, 'steps', 'plan', '1');
  await fs.mkdir(path.join(dir1, 'outputs'), { recursive: true });
  // attempt 1's agent escalated and its terminal is gone; perc stopped before the engine recorded it
  await fs.writeFile(path.join(dir1, 'done.json'), JSON.stringify({ status: 'escalate', questions: ['q1'] }));
  assert.deepEqual(await runtime(e).executeStep(step(), ctx()), { status: 'escalate', outputs: {}, questions: ['q1'] });
  const out = await runtime(e).executeStep(step(), ctx({ plan: 1 }, [escalationRecord(1)]));
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/2/outputs/plan.md' } });
});

test('#51: a new escalation collected from an exited agent is asked again when perc stopped before recording it', async () => {
  const { e, c, dir1 } = await escalatedWithAnswers(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'fresh' });
  });
  // the answers went out; the agent asked q2 and exited
  await fs.rm(path.join(dir1, SEEN_MARKER));
  await fs.rename(path.join(dir1, 'done.json'), path.join(dir1, 'escalated.sent.json'));
  e.hc.terminals.delete(terminalName(RUN_ID, '#123', 'plan', 1));
  await fs.writeFile(path.join(dir1, 'done.json'), JSON.stringify({ status: 'escalate', questions: ['q2'] }));
  const q2 = { status: 'escalate', outputs: {}, questions: ['q2'] };
  assert.deepEqual(await runtime(e).executeStep(step(), c), q2);
  // perc stopped before the engine recorded it: the same attempt runs again
  assert.deepEqual(await runtime(e).executeStep(step(), c), q2);
  assert.ok(!subs(e.hc).includes('run'));
});

test('#51: an escalated agent that exited still waiting on the escalation the owner saw is removed, and a fresh agent starts', async () => {
  const { e, c, first } = await escalatedWithAnswers(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'fresh' });
  });
  e.hc.terminals.get(first)!.state = 'finished';
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/2/outputs/plan.md' } });
  assert.deepEqual(sendsOf(e.hc), []);
  const calls = e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm' || x[0] === 'run').map((x) => (x[0] === 'run' ? 'run' : `${x[0]} ${x[1]}`));
  assert.deepEqual(calls.slice(0, 3), [`kill ${first}`, `rm ${first}`, 'run']);
});

test('#51: an agent that asks new questions after the owner answered in its terminal has them surfaced on resume, not answered with the old ones', async () => {
  const { e, c, first } = await escalatedWithAnswers(() => {
    throw new Error('nothing should be awaited');
  });
  // the owner answered q1 in the terminal itself; the agent asked q2 before the run was resumed
  await finishWith(e.hc, e.hc.terminals.get(first)!, { status: 'escalate', questions: ['q2'] });
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q2'] });
  assert.deepEqual(sendsOf(e.hc), []);
  assert.equal(e.hc.terminals.get(first)?.state, 'live');
  assert.ok(!subs(e.hc).includes('run'));
});

test('#51: an agent that asked new questions and exited has them surfaced on resume, not a fresh agent started', async () => {
  const { e, c, first } = await escalatedWithAnswers(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'fresh' });
  });
  const t = e.hc.terminals.get(first)!;
  await finishWith(e.hc, t, { status: 'escalate', questions: ['q2'] });
  t.state = 'finished';
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'escalate', outputs: {}, questions: ['q2'] });
  assert.ok(!subs(e.hc).includes('run'), 'no fresh agent');
  assert.deepEqual(sendsOf(e.hc), []);
});

test('#51: a pass the agent writes as its escalation is moved aside is collected, not answered', async (tc) => {
  const { e, c, dir1 } = await escalatedWithAnswers(() => {
    throw new Error('nothing should be awaited');
  });
  const rename = fs.rename;
  tc.mock.method(fs, 'rename', async (from: string, to: string) => {
    // the agent, answered in its terminal, writes its pass just before done.json is moved aside
    if (path.basename(to) === 'escalated.json' && (await fs.readFile(from, 'utf8')).includes('q1')) {
      await fs.writeFile(path.join(dir1, 'outputs', 'plan.md'), 'p1');
      await fs.writeFile(from, JSON.stringify({ status: 'pass' }));
    }
    return rename(from, to);
  });
  const out = await runtime(e).executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.deepEqual(sendsOf(e.hc), []);
  assert.ok(!subs(e.hc).includes('run'));
});

test('#51: with kept terminals, an escalated agent that passed in its terminal and then exited keeps its terminal', async () => {
  const { e, c, first } = await escalatedWithAnswers(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'fresh' });
  });
  const t = e.hc.terminals.get(first)!;
  await finishWith(e.hc, t, { status: 'pass' }, { plan: 'done by the first agent' });
  t.state = 'finished';
  const out = await runtime(e, { keepTerminals: true }).executeStep(step(), c);
  assert.deepEqual(out, { status: 'pass', outputs: { plan: 'steps/plan/1/outputs/plan.md' } });
  assert.deepEqual(e.hc.calls.filter((x) => x[0] === 'kill' || x[0] === 'rm'), []);
  assert.ok(e.hc.terminals.has(first));
});

test('a finished script terminal is collected from its exit code on resume', async () => {
  const e = await env((t) => {
    // a relaunched script would pass here
    t.state = 'finished';
    t.exitCode = 0;
  });
  const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['node', 'x.js'] } as Step['def'] });
  const name = terminalName(RUN_ID, '#123', 'lint', 1);
  e.hc.add({ name, labels: ours, state: 'finished', exitCode: 3 });
  const out = await runtime(e).executeStep(s, ctx());
  assert.deepEqual(out, { status: 'fail', outputs: { findings: 'steps/lint/1/outputs/findings.md' }, reason: 'exit code 3' });
  assert.ok(!subs(e.hc).includes('run'));
  assert.deepEqual(subs(e.hc).slice(-2), ['kill', 'rm']);
});

/** idle at turn 0 from the first wait; `now` advances 10 s per sleep; done.json appears on the 3rd sleep */
async function idleAtTurn0(over: Partial<HerdrRuntimeOptions>) {
  let term: FakeTerminal | undefined;
  let clock = 0;
  const e = await env((t, n) => {
    if (n === 1) {
      term = t;
      t.status = 'idle';
    }
  });
  const atSleep: number[] = [];
  const out = await runtime(e, {
    now: () => clock,
    sleep: async (ms) => {
      e.sleeps.push(ms);
      clock += 10_000;
      if (e.sleeps.length === 3) await finishWith(e.hc, term!, { status: 'pass' }, { plan: 'p' });
    },
    onAttention: (a) => {
      e.attention.push(a);
      atSleep.push(e.sleeps.length);
    },
    ...over,
  }).executeStep(step(), ctx());
  return { e, out, atSleep };
}

test('idle at turn 0 within the boot grace is not attention', async () => {
  const { e, out } = await idleAtTurn0({});
  assert.equal(out.status, 'pass');
  assert.deepEqual(e.attention, []);
  assert.deepEqual(e.sleeps, [2000, 2000, 2000]);
});

test('idle at turn 0 past the boot grace is attention once', async () => {
  const { e, out, atSleep } = await idleAtTurn0({ bootGraceS: 5, idlePolls: 1 });
  assert.equal(out.status, 'pass');
  assert.deepEqual(e.attention, [{ stepId: 'plan', terminal: terminalName(RUN_ID, '#123', 'plan', 1), kind: 'idle' }]);
  // the first poll (0 s) is inside the grace; the second (10 s) is past it
  assert.deepEqual(atSleep, [1]);
  assert.deepEqual(e.sleeps, [2000, 2000, 2000]);
});

/** Like the real hc: `ls` returns no labels, only `get` does. */
class LsWithoutLabels extends FakeHc {
  override async list(o?: { labels?: Record<string, string>; all?: boolean }): Promise<Terminal[]> {
    return (await super.list(o)).map((t) => ({ ...t, labels: {} }));
  }
}

test('sweepTerminals removes the run\'s terminals but not the driver', async () => {
  const hc = new LsWithoutLabels();
  hc.add({ name: 'driver', labels: { ...ours, 'percolator.role': 'driver' } });
  hc.add({ name: 'plan-live', labels: { ...ours, 'percolator.step': 'plan' } });
  hc.add({ name: 'lint-done', labels: { ...ours, 'percolator.step': 'lint' }, state: 'finished', exitCode: 0 });
  hc.add({ name: 'other-run', labels: { 'percolator.run': 'other' } });

  assert.deepEqual(await sweepTerminals(hc, RUN_ID, { exceptRole: 'driver' }), ['plan-live', 'lint-done']);
  assert.deepEqual(hc.calls, [
    ['list', { labels: ours, all: true }],
    ['get', 'driver'],
    ['get', 'plan-live'],
    ['kill', 'plan-live'],
    ['rm', 'plan-live'],
    ['get', 'lint-done'],
    ['kill', 'lint-done'],
    ['rm', 'lint-done'],
  ]);
  assert.deepEqual([...hc.terminals.keys()], ['driver', 'other-run']);

  // without exceptRole every terminal of the run goes, driver included (still fetched: ownership is re-checked)
  hc.calls = [];
  assert.deepEqual(await sweepTerminals(hc, RUN_ID), ['driver']);
  assert.deepEqual(hc.calls, [['list', { labels: ours, all: true }], ['get', 'driver'], ['kill', 'driver'], ['rm', 'driver']]);
  assert.deepEqual([...hc.terminals.keys()], ['other-run']);
});

test('a finished terminal of another run is neither removed nor relaunched over', async () => {
  const e = await env((t) => {
    // a relaunch over it would exit here
    t.state = 'finished';
  });
  const name = terminalName(RUN_ID, '#123', 'plan', 1);
  e.hc.add({ name, labels: { 'percolator.run': 'other' }, state: 'finished', exitCode: 0 });
  const out = await runtime(e).executeStep(step(), ctx());
  assert.deepEqual(out, {
    status: 'escalate',
    outputs: {},
    reason: `terminal ${name} is not part of run ${RUN_ID} (percolator.run=other); remove it with hc rm or rename it, then resume`,
  });
  assert.deepEqual(subs(e.hc), ['get']);
  assert.ok(e.hc.terminals.has(name));
});

/** An hc whose `ls` ignores the label filter and returns no labels. */
class LsIgnoringLabels extends FakeHc {
  override async list(o?: { labels?: Record<string, string>; all?: boolean }): Promise<Terminal[]> {
    return (await super.list({ ...(o?.all !== undefined ? { all: o.all } : {}) })).map((t) => ({ ...t, labels: {} }));
  }
}

test('sweepTerminals re-checks run ownership: a terminal of another run listed by hc is left alone', async () => {
  for (const o of [undefined, { exceptRole: 'driver' }]) {
    const hc = new LsIgnoringLabels();
    hc.add({ name: 'plan-live', labels: { ...ours, 'percolator.step': 'plan' } });
    hc.add({ name: 'other-run', labels: { 'percolator.run': 'other' } });
    hc.add({ name: 'unlabelled' });
    assert.deepEqual(await sweepTerminals(hc, RUN_ID, o), ['plan-live']);
    assert.deepEqual(
      hc.calls.filter((c) => c[0] === 'kill' || c[0] === 'rm'),
      [['kill', 'plan-live'], ['rm', 'plan-live']],
    );
    assert.deepEqual([...hc.terminals.keys()], ['other-run', 'unlabelled']);
    assert.equal(hc.terminals.get('other-run')!.state, 'live');
  }
});

/** A finished script step named reviewers with this command; returns the outcome and the argv it launched (if any). */
async function reviewersStep(command: string[], over: Partial<HerdrRuntimeOptions> = {}, extra: Partial<Step['def']> = {}) {
  const e = await env((t) => {
    t.state = 'finished';
    t.exitCode = 0;
  });
  const s = step({ id: 'reviewers', name: 'reviewers', role: 'hook', slotLast: false, def: { command, ...extra } as Step['def'] });
  const out = await runtime(e, over).executeStep(s, ctx());
  const run = e.hc.calls.find((c) => c[0] === 'run')?.[1] as { argv: string[] } | undefined;
  return { e, out, argv: run?.argv };
}

test("a script's argv fills {input_<name>}", async () => {
  const { argv } = await reviewersStep(['gh', 'pr', 'view', '{input_pr}', 'pr={input_pr}'], { inputs: { pr: 'owner/r#12 x=y' } });
  assert.deepEqual(argv, ['gh', 'pr', 'view', 'owner/r#12 x=y', 'pr=owner/r#12 x=y']);
});

test('a declared input not given fills in empty', async () => {
  const { argv } = await reviewersStep(['gh', 'pr', 'view', '{input_pr}', 'n={input_n}'], { inputs: { n: '3' }, declaredInputs: ['pr', 'n'] });
  assert.deepEqual(argv, ['gh', 'pr', 'view', '', 'n=3']);
});

test('an input starting with - fails the step', async () => {
  const { e, out, argv } = await reviewersStep(['gh', 'pr', 'view', '{input_pr}'], { inputs: { pr: '--web' } });
  assert.deepEqual(out, { status: 'fail', outputs: {}, reason: 'reviewers: input "pr" starts with "-"; pass a value that does not start with -' });
  assert.equal(argv, undefined);
  assert.ok(!subs(e.hc).includes('run'));
});

test('a script with stdout runs through perc capture', async () => {
  const entry = path.join('/perc', 'src', 'cli.ts');
  const { e, argv } = await reviewersStep(['gh', 'pr', 'view', '{input_pr}'], { entry, inputs: { pr: '12' } }, { stdout: 'reviewers' });
  const outputsDir = path.join(e.runDir, 'steps', 'reviewers', '1', 'outputs');
  assert.deepEqual(argv, [process.execPath, entry, 'capture', path.join(outputsDir, 'reviewers.md'), '--', 'gh', 'pr', 'view', '12']);
});

test('a script with stdout and no perc entry escalates', async () => {
  const { e, out } = await reviewersStep(['gh', 'pr', 'view'], {}, { stdout: 'reviewers' });
  assert.deepEqual(out, { status: 'escalate', outputs: {}, reason: 'reviewers: stdout needs the perc entry; run it through perc drive' });
  assert.ok(!subs(e.hc).includes('run'));
});

test('#58: an agent step gets an artifacts dir in its step dir', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: '# Plan' });
  });
  await runtime(e).executeStep(step(), ctx());
  const stat = await fs.stat(path.join(e.runDir, 'steps', 'plan', '1', 'artifacts')).catch(() => undefined);
  assert.ok(stat?.isDirectory(), 'steps/plan/1/artifacts is missing');
});

const NOW = Date.parse('2026-11-30T01:02:03.000Z');
const sessionsOf = async (e: Env, attempt = 1): Promise<unknown> => {
  const file = path.join(e.runDir, 'steps', 'plan', String(attempt), 'sessions.json');
  return JSON.parse(await fs.readFile(file, 'utf8'));
};

test('a claude step launch records its session and labels its terminal', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  await runtime(e, { newSessionId: () => 'u-1', now: () => NOW }).executeStep(step(), ctx());
  assert.deepEqual(await sessionsOf(e), [{ id: 'u-1', at: '2026-11-30T01:02:03.000Z' }]);
  const run = e.hc.calls.find((c) => c[0] === 'run')![1] as { argv: string[]; labels: Record<string, string> };
  assert.equal(run.argv[run.argv.indexOf('--session-id') + 1], 'u-1');
  assert.equal(run.labels['percolator.session'], 'u-1');
});

test("#88 a claude step launch records the Claude home it was given, so status finds the log whatever env asks", async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const claudeHome = path.resolve('/c/cfg');
  await runtime(e, { newSessionId: () => 'u-1', now: () => NOW, claudeHome }).executeStep(step(), ctx());
  assert.deepEqual(await sessionsOf(e), [{ id: 'u-1', at: '2026-11-30T01:02:03.000Z', claudeHome }]);
});

test('a relaunch in the same attempt dir appends a second session', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) {
      t.state = 'finished';
      t.exitCode = 1;
    }
    if (n === 2) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const first = await runtime(e, { newSessionId: () => 'u-1', now: () => NOW }).executeStep(step(), ctx());
  assert.equal(first.status, 'escalate');
  const out = await runtime(e, { newSessionId: () => 'u-2', now: () => NOW }).executeStep(step(), ctx());
  assert.equal(out.status, 'pass');
  assert.deepEqual(((await sessionsOf(e)) as { id: string }[]).map((s) => s.id), ['u-1', 'u-2']);
  const runs = e.hc.calls.filter((c) => c[0] === 'run').map((c) => (c[1] as { labels: Record<string, string> }).labels['percolator.session']);
  assert.deepEqual(runs, ['u-1', 'u-2']);
});

test('a finished terminal without done.json is relaunched with a new session', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const name = terminalName(RUN_ID, '#123', 'plan', 1);
  e.hc.add({ name, labels: { ...ours, 'percolator.session': 'u-1' }, state: 'finished', exitCode: 1 });
  const stepDir = path.join(e.runDir, 'steps', 'plan', '1');
  await fs.mkdir(stepDir, { recursive: true });
  await fs.writeFile(path.join(stepDir, 'sessions.json'), JSON.stringify([{ id: 'u-1', at: 'earlier' }]));
  await runtime(e, { newSessionId: () => 'u-2', now: () => NOW }).executeStep(step(), ctx());
  assert.deepEqual(await sessionsOf(e), [{ id: 'u-1', at: 'earlier' }, { id: 'u-2', at: '2026-11-30T01:02:03.000Z' }]);
});

test('re-attaching a live terminal records no session', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const stepDir = path.join(e.runDir, 'steps', 'plan', '1');
  await fs.mkdir(stepDir, { recursive: true });
  const before = JSON.stringify([{ id: 'u-1', at: 'earlier' }]);
  await fs.writeFile(path.join(stepDir, 'sessions.json'), before);
  e.hc.add({ name: terminalName(RUN_ID, '#123', 'plan', 1), labels: { ...ours, 'percolator.session': 'u-1' }, argv: ['claude', '--', `Your task is in ${path.join(stepDir, 'task.md')}. Read it and follow it exactly.`] });
  const out = await runtime(e, { newSessionId: () => 'u-2', now: () => NOW }).executeStep(step(), ctx());
  assert.equal(out.status, 'pass');
  assert.ok(!subs(e.hc).includes('run'));
  assert.equal(await fs.readFile(path.join(stepDir, 'sessions.json'), 'utf8'), before);
});

test('adopting a live terminal of an earlier attempt records no session', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  const stepDir = path.join(e.runDir, 'steps', 'plan', '1');
  await fs.mkdir(stepDir, { recursive: true });
  e.hc.add({ name: terminalName(RUN_ID, '#123', 'plan', 1), labels: ours, argv: ['claude', '--', `Your task is in ${path.join(stepDir, 'task.md')}. Read it and follow it exactly.`] });
  const out = await runtime(e, { newSessionId: () => 'u-2', now: () => NOW }).executeStep(step(), ctx({ plan: 1 }));
  assert.equal(out.status, 'pass');
  assert.ok(!subs(e.hc).includes('run'));
  for (const attempt of ['1', '2']) {
    assert.equal(await fs.stat(path.join(e.runDir, 'steps', 'plan', attempt, 'sessions.json')).catch(() => undefined), undefined);
  }
});

test('a codex step records no session', async () => {
  const e = await env(async (t, n) => {
    if (n === 1) await finishWith(e.hc, t, { status: 'pass' }, { plan: 'p' });
  });
  await runtime(e, { newSessionId: () => 'u-1', now: () => NOW }).executeStep(step({ def: { agent: 'codex' } as Step['def'] }), ctx());
  const run = e.hc.calls.find((c) => c[0] === 'run')![1] as { argv: string[]; labels: Record<string, string> };
  assert.ok(!run.argv.includes('--session-id'));
  assert.equal(run.labels['percolator.session'], undefined);
  assert.equal(await fs.stat(path.join(e.runDir, 'steps', 'plan', '1', 'sessions.json')).catch(() => undefined), undefined);
});

test('a failing script step that wrote no findings gets its failure and the last lines of its output as findings', async () => {
  const screen = [...Array.from({ length: 60 }, (_, i) => `line ${i + 1}`), 'src/a.ts:3 error: unused x', '', ''].join('\n');
  const e = await env((t) => {
    t.state = 'finished';
    t.exitCode = 2;
    t.screen = screen;
  });
  const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['pnpm', 'lint'] } as Step['def'] });
  const out = await runtime(e).executeStep(s, ctx());
  assert.deepEqual(out, { status: 'fail', outputs: { findings: 'steps/lint/1/outputs/findings.md' }, reason: 'exit code 2' });
  const tail = [...Array.from({ length: 49 }, (_, i) => `line ${i + 12}`), 'src/a.ts:3 error: unused x'].join('\n');
  assert.equal(
    await fs.readFile(path.join(e.runDir, 'steps', 'lint', '1', 'outputs', 'findings.md'), 'utf8'),
    `## lint failed: exit code 2\n\nThe last 50 lines of its output:\n\n\`\`\`\n${tail}\n\`\`\`\n`,
  );
});

test('a failing script step whose terminal vanished gets its failure alone as findings', async () => {
  const e = await env((t) => {
    e.hc.terminals.delete(t.name);
  });
  const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['node', 'x.js'] } as Step['def'] });
  const out = await runtime(e).executeStep(s, ctx());
  assert.deepEqual(out, { status: 'fail', outputs: { findings: 'steps/lint/1/outputs/findings.md' }, reason: 'exit code null' });
  assert.equal(await fs.readFile(path.join(e.runDir, 'steps', 'lint', '1', 'outputs', 'findings.md'), 'utf8'), '## lint failed: exit code null\n');
});

test('a failing script step that wrote its own findings keeps them', async () => {
  const e = await env(async (t) => {
    const outputs = path.join(e.runDir, 'steps', 'lint', '1', 'outputs');
    await fs.mkdir(outputs, { recursive: true });
    await fs.writeFile(path.join(outputs, 'findings.md'), '## unused x\n\nsrc/a.ts:3\n');
    t.state = 'finished';
    t.exitCode = 1;
  });
  const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['pnpm', 'lint'] } as Step['def'] });
  const out = await runtime(e).executeStep(s, ctx());
  assert.deepEqual(out, { status: 'fail', outputs: { findings: 'steps/lint/1/outputs/findings.md' }, reason: 'exit code 1' });
  assert.equal(await fs.readFile(path.join(e.runDir, 'steps', 'lint', '1', 'outputs', 'findings.md'), 'utf8'), '## unused x\n\nsrc/a.ts:3\n');
});

test('a failing script step that wrote its own findings under another extension keeps them', async () => {
  const e = await env(async (t) => {
    const outputs = path.join(e.runDir, 'steps', 'lint', '1', 'outputs');
    await fs.mkdir(outputs, { recursive: true });
    await fs.writeFile(path.join(outputs, 'findings.txt'), 'unused x at src/a.ts:3\n');
    t.state = 'finished';
    t.exitCode = 1;
  });
  const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['pnpm', 'lint'] } as Step['def'] });
  const out = await runtime(e).executeStep(s, ctx());
  assert.deepEqual(out, { status: 'fail', outputs: { findings: 'steps/lint/1/outputs/findings.txt' }, reason: 'exit code 1' });
  assert.deepEqual(await fs.readdir(path.join(e.runDir, 'steps', 'lint', '1', 'outputs')), ['findings.txt']);
});

// ---- layers: each ----

const LAYER = (k: number) => layerBranch(RUN_ID, k);
const layerName = (stepId: string, k: number, attempt = 1) => terminalName(RUN_ID, '#123', `${stepId}.l${k}`, attempt);

/** A FakeHc that records the worktree's branch at each run, and throws from run for `throwOn`. */
class LayerHc extends FakeHc {
  heads: string[] = [];
  worktree = '';
  throwOn: string | undefined;
  /** runs in the worktree's terminal before it exits */
  hook: ((t: FakeTerminal) => Promise<void>) | undefined;
  override async run(o: HcRunOptions): Promise<{ address: string; firstMessageSent?: boolean }> {
    this.heads.push(await git(this.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'));
    if (o.name === this.throwOn) throw new Error(`hc run ${o.name} broke`);
    return super.run(o);
  }
}

/**
 * An env whose worktree is a real repo with the three layer branches of a stack, on the top one, and the stack's
 * stack.json in the run dir; scripts exit with `codes[k]` (default 0) on layer k.
 */
async function layeredEnv(codes: Record<number, number> = {}) {
  const repo = await makeRepo();
  dirs.push(path.dirname(repo.root));
  const hc: LayerHc = new LayerHc(async (t) => {
    await hc.hook?.(t);
    t.state = 'finished';
    const k = [1, 2, 3].find((n) => [1, 2, 3].some((a) => t.name === layerName('lint', n, a))) ?? 0;
    t.exitCode = codes[k] ?? 0;
  });
  hc.worktree = repo.root;
  const e: Env = { ...(await env()), worktree: repo.root, hc };
  for (const k of [1, 2, 3]) await git(repo.root, 'branch', LAYER(k));
  await git(repo.root, 'checkout', '--quiet', LAYER(3));
  await fs.mkdir(e.runDir, { recursive: true });
  await writeStack(e.runDir, {
    version: 2, parent: RUN_ID, pipeline: 'feature', ticket: 'acme/repo#123', issue: 123, repo: 'github.com/acme/repo', base: 'main', followed: true,
    prs: [1, 2, 3].map((k) => ({ k, title: `Part ${k}`, branch: LAYER(k), criteria: [], state: 'local' as const })),
  });
  const layers = async () => ({ layers: [1, 2, 3].map((k) => ({ k, title: `Part ${k}`, branch: LAYER(k) })), restore: LAYER(3), stackDir: e.runDir });
  return { e, hc, layers, head: () => git(repo.root, 'rev-parse', '--abbrev-ref', 'HEAD') };
}

const eachScript = (over: Partial<Step['def']> = {}) =>
  step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['node', 'check.js', '{layer}'], layers: 'each', ...over } as Step['def'] });

const runs = (hc: FakeHc) => hc.calls.filter((c) => c[0] === 'run').map((c) => c[1] as HcRunOptions);

test('runs a layers: each script once per layer, bottom up', async () => {
  const { e, hc, layers } = await layeredEnv();
  const out = await runtime(e, { layers }).executeStep(eachScript(), ctx());
  assert.equal(out.status, 'pass');
  assert.deepEqual(runs(hc).map((r) => r.name), [layerName('lint', 1), layerName('lint', 2), layerName('lint', 3)]);
  assert.deepEqual(hc.heads, [LAYER(1), LAYER(2), LAYER(3)]);
  assert.deepEqual(runs(hc).map((r) => r.argv), [1, 2, 3].map((k) => ['node', 'check.js', LAYER(k)]));
  assert.deepEqual((await readStack(e.runDir))!.prs.map((p) => p.checks), ['pass', 'pass', 'pass']);
});

test('stops at the first failing layer', async () => {
  const { e, hc, layers } = await layeredEnv({ 2: 1 });
  const out = await runtime(e, { layers }).executeStep(eachScript(), ctx());
  assert.deepEqual(out, {
    status: 'fail',
    outputs: { findings: 'steps/lint.l2/1/outputs/findings.md' },
    reason: `layer 2 (${LAYER(2)}): exit code 1`,
  });
  assert.deepEqual(runs(hc).map((r) => r.name), [layerName('lint', 1), layerName('lint', 2)]);
  const findings = await fs.readFile(path.join(e.runDir, 'steps', 'lint.l2', '1', 'outputs', 'findings.md'), 'utf8');
  assert.ok(findings.startsWith('## lint.l2 failed: exit code 1\n'), findings);
  assert.deepEqual((await readStack(e.runDir))!.prs.map((p) => p.checks), ['pass', 'fail', undefined]);
});

test('restores the top layer after a failure', async () => {
  const failed = await layeredEnv({ 2: 1 });
  await runtime(failed.e, { layers: failed.layers }).executeStep(eachScript(), ctx());
  assert.equal(await failed.head(), LAYER(3));

  // an agent escalating on layer 1: its task names the layer
  const esc = await layeredEnv();
  const agentHc = new LayerHc(async (t) => {
    await finishWith(agentHc, t, { status: 'escalate', reason: 'which db?' });
    t.state = 'finished';
  });
  agentHc.worktree = esc.e.worktree;
  const agent = step({ id: 'check', name: 'check', role: 'hook', slotLast: false, def: { agent: 'claude', layers: 'each' } as Step['def'] });
  const out = await runtime({ ...esc.e, hc: agentHc }, { layers: esc.layers }).executeStep(agent, ctx());
  assert.deepEqual(out, { status: 'escalate', outputs: {}, reason: `layer 1 (${LAYER(1)}): which db?` });
  assert.deepEqual(runs(agentHc).map((r) => r.name), [layerName('check', 1)]);
  const task = await fs.readFile(path.join(esc.e.runDir, 'steps', 'check.l1', '1', 'task.md'), 'utf8');
  assert.ok(task.includes(`This run checks layer 1 of 3, "Part 1", on branch ${LAYER(1)}, which is checked out.`), task);
  assert.equal(await esc.head(), LAYER(3));

  const thrown = await layeredEnv();
  thrown.hc.throwOn = layerName('lint', 2);
  await assert.rejects(runtime(thrown.e, { layers: thrown.layers }).executeStep(eachScript(), ctx()), { message: `hc run ${layerName('lint', 2)} broke` });
  assert.equal(await thrown.head(), LAYER(3));
});

test('resume skips passed layers and adopts the live terminal', async () => {
  const { e, hc, layers } = await layeredEnv();
  const l1 = path.join(e.runDir, 'steps', 'lint.l1', '1');
  await fs.mkdir(path.join(l1, 'outputs'), { recursive: true });
  await fs.writeFile(path.join(l1, 'done.json'), JSON.stringify({ status: 'pass' }));
  hc.add({ name: layerName('lint', 2), labels: ours });
  const out = await runtime(e, { layers }).executeStep(eachScript(), ctx());
  assert.equal(out.status, 'pass');
  assert.deepEqual(runs(hc).map((r) => r.name), [layerName('lint', 3)]);
  assert.ok(hc.calls.some((c) => c[0] === 'wait' && c[1] === layerName('lint', 2)));
});

test('a new attempt runs the layers the previous attempt passed again', async () => {
  const { e, hc, layers } = await layeredEnv();
  const l1 = path.join(e.runDir, 'steps', 'lint.l1', '1');
  await fs.mkdir(path.join(l1, 'outputs'), { recursive: true });
  await fs.writeFile(path.join(l1, 'done.json'), JSON.stringify({ status: 'pass' }));
  const out = await runtime(e, { layers }).executeStep(eachScript(), ctx({ lint: 1 }));
  assert.equal(out.status, 'pass');
  assert.deepEqual(runs(hc).map((r) => r.name), [1, 2, 3].map((k) => layerName('lint', k, 2)));
});

/** A history record of step `stepId`. */
const record = (stepId: string, attempt: number, status: StepRecord['status'], outputs: Record<string, string> = {}): StepRecord =>
  ({ stepId, attempt, startedAt: '', endedAt: '', status, outputs }) as StepRecord;

/** Writes a passing done.json in the step dir of `<stepId>.l<k>` at `attempt`. */
async function passed(runDir: string, stepId: string, k: number, attempt: number): Promise<string> {
  const dir = path.join(runDir, 'steps', `${stepId}.l${k}`, String(attempt));
  await fs.mkdir(path.join(dir, 'outputs'), { recursive: true });
  await fs.writeFile(path.join(dir, 'done.json'), JSON.stringify({ status: 'pass' }));
  return dir;
}

test('a resume after a layer escalated does not run the layers that passed before it again (script)', async () => {
  const { e, hc, layers } = await layeredEnv();
  await passed(e.runDir, 'lint', 1, 1);
  const out = await runtime(e, { layers }).executeStep(eachScript(), ctx({ lint: 1 }, [record('lint', 1, 'escalate')]));
  assert.equal(out.status, 'pass');
  assert.deepEqual(runs(hc).map((r) => r.name), [layerName('lint', 2, 2), layerName('lint', 3, 2)]);
});

test('a retry after a fail that followed an escalation runs every layer again', async () => {
  const { e, hc, layers } = await layeredEnv();
  await passed(e.runDir, 'lint', 1, 1);
  const history = [record('lint', 1, 'escalate'), record('lint', 2, 'fail')];
  const out = await runtime(e, { layers }).executeStep(eachScript(), ctx({ lint: 2 }, history));
  assert.equal(out.status, 'pass');
  assert.deepEqual(runs(hc).map((r) => r.name), [1, 2, 3].map((k) => layerName('lint', k, 3)));
});

test('a resume after a layer escalated twice does not run the layers that passed before it again (agent)', async () => {
  // attempt 1: layer 1 passed, layer 2 escalated; attempt 2 (a resume): layer 2 escalated again; attempt 3 resumes
  const { e, layers } = await layeredEnv();
  const hc = new LayerHc(async (t) => {
    await finishWith(hc, t, { status: 'pass' });
    t.state = 'finished';
  });
  hc.worktree = e.worktree;
  await passed(e.runDir, 'check', 1, 1);
  const agent = step({ id: 'check', name: 'check', role: 'hook', slotLast: false, def: { agent: 'claude', layers: 'each' } as Step['def'] });
  const history = [record('check', 1, 'escalate'), record('check', 2, 'escalate')];
  const out = await runtime({ ...e, hc }, { layers }).executeStep(agent, ctx({ check: 2 }, history));
  assert.equal(out.status, 'pass');
  assert.deepEqual(runs(hc).map((r) => r.name), [layerName('check', 2, 3), layerName('check', 3, 3)]);
});

test('a layer checkout that fails escalates naming the run and the branch, and the top layer is restored', async () => {
  const { e, hc, layers, head } = await layeredEnv();
  // layer 2 changes a.txt, so a change to a.txt left on layer 1 blocks its checkout
  await git(e.worktree, 'checkout', '--quiet', LAYER(2));
  await fs.writeFile(path.join(e.worktree, 'a.txt'), 'layer 2');
  await git(e.worktree, 'commit', '--quiet', '-am', 'layer 2');
  await git(e.worktree, 'checkout', '--quiet', LAYER(3));
  hc.hook = async (t) => {
    if (t.name === layerName('lint', 1)) await fs.writeFile(path.join(e.worktree, 'a.txt'), 'dirty');
  };
  const out = await runtime(e, { layers }).executeStep(eachScript(), ctx());
  assert.equal(out.status, 'escalate');
  const prefix = `layer 2 (${LAYER(2)}): git checkout ${LAYER(2)} in ${e.worktree} failed for run ${RUN_ID}: `;
  assert.ok(out.reason!.startsWith(prefix), out.reason);
  assert.ok(out.reason!.endsWith(`; commit or discard the changes there, then perc resume ${RUN_ID}`), out.reason);
  assert.match(out.reason!, /a\.txt/);
  assert.ok(!out.reason!.includes('\n'), out.reason);
  assert.deepEqual(runs(hc).map((r) => r.name), [layerName('lint', 1)]);
  assert.deepEqual((await readStack(e.runDir))!.prs.map((p) => p.checks), ['pass', undefined, undefined]);
  assert.equal(await head(), LAYER(3));
});

test("a restore that fails escalates, after a failing layer's reason too, and keeps a thrown error", async () => {
  const missing = 'percolator/missing';
  const passing = await layeredEnv();
  const badRestore = (l: typeof passing.layers) => async () => ({ ...(await l())!, restore: missing });
  const out = await runtime(passing.e, { layers: badRestore(passing.layers) }).executeStep(eachScript(), ctx());
  assert.equal(out.status, 'escalate');
  assert.ok(out.reason!.startsWith(`git checkout ${missing} in ${passing.e.worktree} failed for run ${RUN_ID}: `), out.reason);
  assert.ok(out.reason!.endsWith(`; check out ${missing} there, then perc resume ${RUN_ID}`), out.reason);

  const failing = await layeredEnv({ 2: 1 });
  const failed = await runtime(failing.e, { layers: badRestore(failing.layers) }).executeStep(eachScript(), ctx());
  // left on a layer branch, a later on_fail loop would commit there: the owner is asked to restore it first
  assert.equal(failed.status, 'escalate');
  assert.ok(failed.reason!.startsWith(`layer 2 (${LAYER(2)}): exit code 1; then restoring ${missing} failed: `), failed.reason);
  assert.ok(failed.reason!.endsWith(`; check out ${missing} in ${failing.e.worktree}, then perc resume ${RUN_ID}`), failed.reason);
  assert.ok(!failed.reason!.includes('\n'), failed.reason);
  assert.deepEqual(failed.outputs, { findings: 'steps/lint.l2/1/outputs/findings.md' });

  const thrown = await layeredEnv();
  thrown.hc.throwOn = layerName('lint', 1);
  await assert.rejects(runtime(thrown.e, { layers: badRestore(thrown.layers) }).executeStep(eachScript(), ctx()), {
    message: `hc run ${layerName('lint', 1)} broke`,
  });
});

test("a restore that fails after a layer agent escalated keeps the agent's questions", async () => {
  const missing = 'percolator/missing';
  const esc = await layeredEnv();
  const agentHc = new LayerHc(async (t) => {
    await finishWith(agentHc, t, { status: 'escalate', reason: 'which db?', questions: ['Which database?'] });
    t.state = 'finished';
  });
  agentHc.worktree = esc.e.worktree;
  const agent = step({ id: 'check', name: 'check', role: 'hook', slotLast: false, def: { agent: 'claude', layers: 'each' } as Step['def'] });
  const layers = async () => ({ ...(await esc.layers()), restore: missing });
  const out = await runtime({ ...esc.e, hc: agentHc }, { layers }).executeStep(agent, ctx());
  assert.equal(out.status, 'escalate');
  assert.ok(out.reason!.startsWith(`layer 1 (${LAYER(1)}): which db?; then restoring ${missing} failed: `), out.reason);
  assert.deepEqual(out.questions, ['Which database?']);
});

test('a layers: each script whose layer branch starts with "-" never gets it as an argument', async () => {
  const { e, hc, layers } = await layeredEnv();
  const dashed = async () => {
    const l = await layers();
    return { ...l, layers: l.layers.map((x) => (x.k === 1 ? { ...x, branch: '-x' } : x)) };
  };
  const out = await runtime(e, { layers: dashed }).executeStep(eachScript(), ctx());
  assert.equal(out.status, 'escalate');
  assert.ok(out.reason!.startsWith('layer 1 (-x): git checkout -x in '), out.reason);
  assert.deepEqual(runs(hc), []);
});

test('outside a layers: each loop {layer} is the branch checked out in the worktree', async () => {
  for (const layersMode of [undefined, 'top'] as const) {
    const { e, hc, layers } = await layeredEnv();
    const s = step({ id: 'lint', name: 'lint', role: 'hook', slotLast: false, def: { command: ['node', 'check.js', '{layer}'], ...(layersMode ? { layers: layersMode } : {}) } as Step['def'] });
    const out = await runtime(e, { layers }).executeStep(s, ctx());
    assert.equal(out.status, 'pass');
    assert.deepEqual(runs(hc).map((r) => r.argv), [['node', 'check.js', LAYER(3)]]);
  }
});

test('{layer} in a worktree git cannot read escalates', async () => {
  const { e, out, argv } = await reviewersStep(['node', 'check.js', '{layer}']);
  assert.equal(argv, undefined);
  assert.equal(out.status, 'escalate');
  assert.ok(out.reason!.startsWith(`reviewers: git rev-parse --abbrev-ref HEAD in ${e.worktree} failed: `), out.reason);
  assert.ok(out.reason!.endsWith('; check the worktree and resume the run'), out.reason);
});

test("a layer agent's {{reviewed_head}} is the HEAD its own layer's previous round started from", async () => {
  const { e, layers } = await layeredEnv();
  const hc = new LayerHc(async (t) => {
    await finishWith(hc, t, { status: 'pass' });
    t.state = 'finished';
  });
  hc.worktree = e.worktree;
  // round 1 failed on layer 2: its outputs are layer 2's; layer 1 started from abc1234
  const l1 = await passed(e.runDir, 'check', 1, 1);
  await fs.writeFile(path.join(l1, 'head.txt'), 'abc1234\n');
  const history = [record('check', 1, 'fail', { findings: 'steps/check.l2/1/outputs/findings.md' })];
  const agent = step({ id: 'check', name: 'check', role: 'hook', slotLast: false, def: { agent: 'claude', layers: 'each', prompt: 'reviewed {{reviewed_head}}' } as Step['def'] });
  await runtime({ ...e, hc }, { layers }).executeStep(agent, ctx({ check: 1 }, history));
  const task = await fs.readFile(path.join(e.runDir, 'steps', 'check.l1', '2', 'task.md'), 'utf8');
  assert.ok(task.includes('reviewed abc1234'), task);
});

test('runs once without a stack', async () => {
  const { e, hc } = await layeredEnv();
  const out = await runtime(e, { layers: async () => undefined }).executeStep(eachScript({ command: ['node', 'check.js'] }), ctx());
  assert.equal(out.status, 'pass');
  assert.deepEqual(runs(hc).map((r) => r.name), [terminalName(RUN_ID, '#123', 'lint', 1)]);
});
