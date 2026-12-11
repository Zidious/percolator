import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtinHandlers } from '../../src/run/builtins.ts';
import type { StepHandler } from '../../src/runtime/herdr-runtime.ts';
import type { DriverDeps } from '../../src/run/prepare.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { BUILTIN_NAMES } from '../../src/tracker/index.ts';
import type { ValidateResult } from '../../src/validate.ts';
import { git, makeRepo } from '../helpers/git-repo.ts';
import { EVENT, REPO, branchOf, stackFixture, urlOf } from '../helpers/stack-fixture.ts';

const meta = { runId: 'r', pipeline: 'feature', inputs: {}, worktree: 'w', branch: 'b', base: 'main', repo: 'o/r' } as unknown as RunMeta;
const deps = { home: 'h' } as unknown as DriverDeps;
const now = () => new Date('2026-01-01T00:00:00Z');
const gate: StepHandler = async () => ({ status: 'pass', outputs: {} });

function v(pipeline: object): ValidateResult {
  return { pipeline: { inputs: {}, ...pipeline }, pipelines: {}, profile: 'p' } as unknown as ValidateResult;
}

test('builtinHandlers has a handler for every builtin but seed outside a fan-out pipeline', () => {
  const h = builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now, gate });
  assert.deepEqual(Object.keys(h).sort(), BUILTIN_NAMES.filter((n) => n !== 'percolator.seed').sort());
  for (const f of Object.values(h)) assert.equal(typeof f, 'function');
});

test('builtinHandlers adds seed in a fan-out pipeline', () => {
  const h = builtinHandlers({ deps, meta, v: v({ fan_out: { slices: { output: 'plan' } } }), dir: 'd', runId: 'r', now, gate });
  assert.deepEqual(Object.keys(h).sort(), [...BUILTIN_NAMES].sort());
});

test('builtinHandlers wires stack.init, stack.open, stack.rebase, stack.push and stack.promote in every run', () => {
  const h = builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now, gate });
  assert.equal(typeof h['stack.init'], 'function');
  assert.equal(typeof h['stack.open'], 'function');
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

test("stack.push pushes the layers with git from the run's worktree, not through gh stack", async () => {
  const fx = await stackFixture();
  const env = await makeRepo();
  try {
    for (const k of [1, 2, 3]) {
      await git(env.root, 'checkout', '-q', '-b', branchOf(k));
      await git(env.root, 'commit', '-q', '--allow-empty', '-m', `layer ${k}`);
    }
    const event = { ...meta, runId: EVENT, repo: REPO, worktree: env.root, inputs: { pr: urlOf(2) } };
    const h = builtinHandlers({
      deps: { ...deps, gh: fx.gh, ghStack: fx.ghStack, home: fx.home }, meta: event, v: v({}), dir: fx.eventDir, runId: EVENT, now, gate,
    });
    // stack.rebase ran in this run and saw no layer on origin yet
    await fx.writeRebaseFile({ number: 12, k: 2, before: {}, trunkBefore: 'main0', state: 'rebased', origin: {} });
    const r = await fx.run(h['stack.push'], 'push');
    assert.equal(r.outcome.reason, undefined);
    assert.deepEqual(fx.ghStack.calls, []);
    for (const k of [1, 2, 3]) assert.equal(await git(env.origin, 'rev-parse', branchOf(k)), await git(env.root, 'rev-parse', branchOf(k)));
  } finally {
    await env.cleanup();
    await fx.cleanup();
  }
});

test("stack.rebase of a run an updated stack event started restacks only above the run's PR", async () => {
  const fx = await stackFixture();
  const env = await makeRepo();
  try {
    for (const k of [1, 2, 3]) {
      await git(env.root, 'checkout', '-q', '-b', branchOf(k));
      await git(env.root, 'commit', '-q', '--allow-empty', '-m', `layer ${k}`);
    }
    const trigger = { kind: 'stack' as const, detail: 'PR #12 changed to x', event: 'updated' as const };
    const event = { ...meta, runId: EVENT, repo: REPO, worktree: env.root, inputs: { pr: urlOf(2) }, trigger };
    const h = builtinHandlers({
      deps: { ...deps, gh: fx.gh, ghStack: fx.ghStack, home: fx.home }, meta: event, v: v({}), dir: fx.eventDir, runId: EVENT, now, gate,
    });
    const r = await fx.run(h['stack.rebase'], 'rebase');
    assert.equal(r.outcome.reason, undefined);
    assert.deepEqual(fx.ghStack.calls.map((c) => [c.method, c.args]), [['rebase', [{ upstack: true, noTrunk: true, branch: branchOf(2) }]]]);
  } finally {
    await env.cleanup();
    await fx.cleanup();
  }
});

test('builtinHandlers has github.pr_reply', () => {
  const h = builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now, gate });
  assert.equal(typeof (h as Record<string, unknown>)['github.pr_reply'], 'function');
});
