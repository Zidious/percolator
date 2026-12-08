import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BoardMover } from '../../src/run/board.ts';
import { builtinHandlers, movesCardOnPr } from '../../src/run/builtins.ts';
import type { BoardEvent } from '../../src/tracker/board.ts';
import type { StepHandler } from '../../src/runtime/herdr-runtime.ts';
import type { DriverDeps } from '../../src/run/prepare.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { BUILTIN_NAMES } from '../../src/tracker/index.ts';
import type { ValidateResult } from '../../src/validate.ts';
import { EVENT, REPO, stackFixture, urlOf } from '../helpers/stack-fixture.ts';

const meta = { runId: 'r', pipeline: 'feature', inputs: {}, worktree: 'w', branch: 'b', base: 'main', repo: 'o/r' } as unknown as RunMeta;
const deps = { home: 'h' } as unknown as DriverDeps;
const now = () => new Date('2026-01-01T00:00:00Z');
const gate: StepHandler = async () => ({ status: 'pass', outputs: {} });

function v(pipeline: object): ValidateResult {
  return { pipeline: { inputs: {}, ...pipeline }, pipelines: {}, profile: 'p' } as unknown as ValidateResult;
}

// stack_seed only in a PR run
const STACK_BUILTINS = ['percolator.stack_seed'];

test('builtinHandlers has a handler for every builtin but seed outside a fan-out pipeline', () => {
  const h = builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now, gate });
  assert.deepEqual(Object.keys(h).sort(), BUILTIN_NAMES.filter((n) => n !== 'percolator.seed' && !STACK_BUILTINS.includes(n)).sort());
  for (const f of Object.values(h)) assert.equal(typeof f, 'function');
});

test('builtinHandlers adds seed in a fan-out pipeline', () => {
  const h = builtinHandlers({ deps, meta, v: v({ fan_out: { slices: { output: 'plan' } } }), dir: 'd', runId: 'r', now, gate });
  assert.deepEqual(Object.keys(h).sort(), BUILTIN_NAMES.filter((n) => !STACK_BUILTINS.includes(n)).sort());
});

test('builtinHandlers adds stack_seed in a PR run of a stack', () => {
  const child = { ...meta, stack: { parent: 'p', k: 1, n: 2, title: 'One' } };
  const h = builtinHandlers({ deps, meta: child, v: v({}), dir: 'd', runId: 'r', now, gate });
  assert.equal(typeof h['percolator.stack_seed'], 'function');
  assert.equal(builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now, gate })['percolator.stack_seed'], undefined);
});

test('builtinHandlers wires stack.rebase, stack.push and stack.promote in every run', () => {
  const h = builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now, gate });
  assert.equal(typeof h['stack.rebase'], 'function');
  assert.equal(typeof h['stack.push'], 'function');
  assert.equal(typeof h['stack.promote'], 'function');
});

test("stack.promote follows the stack's parent pipeline: promote auto readies without asking", async () => {
  const fx = await stackFixture();
  try {
    fx.gh.prs[0]!.state = 'MERGED';
    fx.gh.prs[1]!.base = 'main';
    const event = { ...meta, runId: EVENT, repo: REPO, inputs: { pr: urlOf(2) } };
    const config = { ...v({}), pipelines: { feature: { stack: { promote: 'auto' } } } } as unknown as ValidateResult;
    const asked: string[] = [];
    const asking: StepHandler = async (step) => {
      asked.push(step.id);
      return { status: 'pass', outputs: {} };
    };
    const h = builtinHandlers({ deps: { ...deps, gh: fx.gh, home: fx.home }, meta: event, v: config, dir: fx.eventDir, runId: EVENT, now, gate: asking });
    const r = await fx.run(h['stack.promote'], 'promote');
    assert.equal(r.outcome.status, 'pass');
    assert.equal(await r.read('promoted'), 'PR #12 is ready for review\n');
    assert.deepEqual(asked, []);
  } finally {
    await fx.cleanup();
  }
});

test('builtinHandlers has github.pr_reply', () => {
  const h = builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now, gate });
  assert.equal(typeof (h as Record<string, unknown>)['github.pr_reply'], 'function');
});

function recordingMover(): BoardMover & { events: BoardEvent[] } {
  const events: BoardEvent[] = [];
  return {
    events, event: async (e) => void events.push(e), start: async () => void events.push('started'), waiting: async () => void events.push('waiting'), gate: (g) => g,
  };
}

const opened: StepHandler = async () => ({ status: 'pass', outputs: { pr_url: 'outputs/pr_url.md' } });
const stackMeta = (k: number) => ({ stack: { parent: 'p', k, n: 2, title: 'Part' } });
const runPr = (h: StepHandler) => h({} as never, {} as never, { stepDir: 'sd', outputsDir: 'od' });

test('open_pr in a stack PR run k=2 does not move the card', async () => {
  const board = recordingMover();
  const outcome = await runPr(movesCardOnPr(opened, stackMeta(2), board));
  assert.equal(outcome.status, 'pass');
  assert.deepEqual(board.events, []);
});

test('open_pr in PR 1 of a stack moves it', async () => {
  const board = recordingMover();
  await runPr(movesCardOnPr(opened, stackMeta(1), board));
  assert.deepEqual(board.events, ['pr_opened']);
});

test('open_pr outside a stack moves it and returns its outcome unchanged', async () => {
  const board = recordingMover();
  assert.deepEqual(await runPr(movesCardOnPr(opened, {}, board)), { status: 'pass', outputs: { pr_url: 'outputs/pr_url.md' } });
  assert.deepEqual(board.events, ['pr_opened']);
});

test('open_pr that fails or escalates moves nothing', async () => {
  const board = recordingMover();
  for (const status of ['fail', 'escalate'] as const) {
    const outcome = await runPr(movesCardOnPr(async () => ({ status, outputs: {}, reason: 'no' }), {}, board));
    assert.deepEqual(outcome, { status, outputs: {}, reason: 'no' });
  }
  assert.deepEqual(board.events, []);
});
