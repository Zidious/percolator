import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RunContext } from '../../src/engine/runtime.ts';
import type { Step } from '../../src/graph/build.ts';
import { boardMover } from '../../src/run/board.ts';
import type { BoardMover } from '../../src/run/board.ts';
import { builtinHandlers, movesCardOnPr } from '../../src/run/builtins.ts';
import type { BoardConfig, BoardEvent } from '../../src/tracker/board.ts';
import { githubGate } from '../../src/tracker/gate.ts';
import { stepDir } from '../../src/workspace/run-dir.ts';
import { boardCard, FakeGh } from '../helpers/fake-gh.ts';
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
    events, event: async (e) => void events.push(e), start: async () => void events.push('started'), stepStarts: async () => {}, release: async () => {},waiting: async () => void events.push('waiting'), gate: (g) => g,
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

const TICKET = `${REPO}#5`;
const BOARD_META = { repo: REPO, issue: 5, ticket: TICKET, pipeline: 'feature' };
const LANES = ['Todo', 'Needs input', 'In Progress', 'Has PR', 'Done'];
const onBoard = (gh: FakeGh, at: string): void => void gh.boards.set(TICKET, [boardCard({ id: 'P1', title: 'Roadmap', columns: LANES, at })]);
const prMoves = (gh: FakeGh): string[] => gh.calls.filter((c) => c.method === 'setBoardColumn').map((c) => (c.args[1] as { optionId: string }).optionId);
const realMover = (gh: FakeGh, runDir: string, board: BoardConfig): BoardMover =>
  boardMover({ gh, out: () => {}, meta: BOARD_META, board, runDir, now });
const sliceDir = (): Promise<string> => fs.mkdtemp(path.join(os.tmpdir(), 'perc-slice-'));

test('two fan-out slices that each open their PR move the card to Has PR once', async () => {
  const gh = new FakeGh();
  onBoard(gh, 'In Progress');
  const dirs = [await sliceDir(), await sliceDir(), await sliceDir()];
  try {
    for (const [i, dir] of dirs.slice(0, 2).entries()) {
      const slice: Pick<RunMeta, 'stack' | 'fanOut'> = { fanOut: { parent: 'p', slice: i + 1, from: 'plan', title: `Slice ${i + 1}` } };
      assert.equal((await runPr(movesCardOnPr(opened, slice, realMover(gh, dir, {})))).status, 'pass');
    }
    assert.deepEqual(prMoves(gh), ['P1:Has PR']);
    // a slice that starts after the card reached Has PR leaves it there
    gh.calls = [];
    await realMover(gh, dirs[2]!, {}).start({});
    assert.equal(gh.calls.filter((c) => c.method === 'issueBoards').length, 1);
    assert.deepEqual(prMoves(gh), []);
    assert.equal(gh.boards.get(TICKET)![0]!.values['P1:field'], 'P1:Has PR');
  } finally {
    for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
  }
});

test("stack.promote's ask waits with the card at Has PR and moves it neither to waiting nor back", async () => {
  const fx = await stackFixture();
  try {
    fx.gh.prs[0]!.state = 'MERGED';
    fx.gh.prs[1]!.base = 'main';
    await fs.writeFile(path.join(fx.eventDir, 'issue.json'), JSON.stringify({ repo: REPO, number: 5, title: 'T', url: `https://${REPO}/issues/5` }));
    fx.gh.addIssue(REPO, 5);
    onBoard(fx.gh, 'Has PR');
    const mover = realMover(fx.gh, fx.eventDir, { waiting: 'Needs input' });
    let t = 0;
    let sleeps = 0;
    // as the driver's gate does: the card moves to waiting at the gate's first sleep, and the owner approves in it
    const gate = mover.gate(githubGate({
      gh: fx.gh, runDir: fx.eventDir, runId: EVENT, approvers: ['owner'], now: () => t,
      sleep: async (ms) => {
        t += ms;
        if (++sleeps > 100) throw new Error('the gate never decided');
        if (sleeps === 1) {
          await mover.waiting();
          fx.gh.addComment(REPO, 5, 'owner', '/percolator approve');
        }
      },
    }));
    const event = { ...meta, runId: EVENT, repo: REPO, inputs: { pr: urlOf(2) } };
    const config = { ...v({}), pipelines: { feature: { stack: { promote: 'ask' } } } } as unknown as ValidateResult;
    const h = builtinHandlers({ deps: { ...deps, gh: fx.gh, home: fx.home }, meta: event, v: config, dir: fx.eventDir, runId: EVENT, now, gate });
    const step = { id: 'promote', def: { builtin: 'stack.promote' } } as unknown as Step;
    const ctx = { state: { history: [] }, graph: { steps: [step] }, previousOutputs: {} } as unknown as RunContext;
    const sd = stepDir(fx.eventDir, 'promote', 1);
    const outcome = await h['stack.promote'](step, ctx, { stepDir: sd, outputsDir: path.join(sd, 'outputs') });
    assert.equal(outcome.status, 'pass');
    assert.ok(sleeps >= 1);
    // read for waiting, which leaves the card where it is, so the decided gate has nothing to move back
    assert.equal(fx.gh.calls.filter((c) => c.method === 'issueBoards').length, 1);
    assert.deepEqual(prMoves(fx.gh), []);
    assert.equal(fx.gh.boards.get(TICKET)![0]!.values['P1:field'], 'P1:Has PR');
  } finally {
    await fx.cleanup();
  }
});

test('open_pr that fails or escalates moves nothing', async () => {
  const board = recordingMover();
  for (const status of ['fail', 'escalate'] as const) {
    const outcome = await runPr(movesCardOnPr(async () => ({ status, outputs: {}, reason: 'no' }), {}, board));
    assert.deepEqual(outcome, { status, outputs: {}, reason: 'no' });
  }
  assert.deepEqual(board.events, []);
});
