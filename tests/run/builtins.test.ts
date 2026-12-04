import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtinHandlers } from '../../src/run/builtins.ts';
import type { DriverDeps } from '../../src/run/prepare.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { BUILTIN_NAMES } from '../../src/tracker/index.ts';
import type { ValidateResult } from '../../src/validate.ts';

const meta = { runId: 'r', pipeline: 'feature', inputs: {}, worktree: 'w', branch: 'b', base: 'main', repo: 'o/r' } as unknown as RunMeta;
const deps = { home: 'h' } as unknown as DriverDeps;
const now = () => new Date('2026-01-01T00:00:00Z');

function v(pipeline: object): ValidateResult {
  return { pipeline: { inputs: {}, ...pipeline }, pipelines: {}, profile: 'p' } as unknown as ValidateResult;
}

// stack_seed only in a PR run; stack.promote and github.pr_comment get their handlers in later changes, a step running one escalates until then
const STACK_BUILTINS = ['percolator.stack_seed', 'stack.promote', 'github.pr_comment'];

test('builtinHandlers has a handler for every builtin but seed outside a fan-out pipeline', () => {
  const h = builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now });
  assert.deepEqual(Object.keys(h).sort(), BUILTIN_NAMES.filter((n) => n !== 'percolator.seed' && !STACK_BUILTINS.includes(n)).sort());
  for (const f of Object.values(h)) assert.equal(typeof f, 'function');
});

test('builtinHandlers adds seed in a fan-out pipeline', () => {
  const h = builtinHandlers({ deps, meta, v: v({ fan_out: { slices: { output: 'plan' } } }), dir: 'd', runId: 'r', now });
  assert.deepEqual(Object.keys(h).sort(), BUILTIN_NAMES.filter((n) => !STACK_BUILTINS.includes(n)).sort());
});

test('builtinHandlers adds stack_seed in a PR run of a stack', () => {
  const child = { ...meta, stack: { parent: 'p', k: 1, n: 2, title: 'One' } };
  const h = builtinHandlers({ deps, meta: child, v: v({}), dir: 'd', runId: 'r', now });
  assert.equal(typeof h['percolator.stack_seed'], 'function');
  assert.equal(builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now })['percolator.stack_seed'], undefined);
});

test('builtinHandlers wires stack.rebase and stack.push in every run', () => {
  const h = builtinHandlers({ deps, meta, v: v({}), dir: 'd', runId: 'r', now });
  assert.equal(typeof h['stack.rebase'], 'function');
  assert.equal(typeof h['stack.push'], 'function');
});
