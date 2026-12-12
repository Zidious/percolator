import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunContext } from '../../src/engine/runtime.ts';
import { contractsFor } from '../../src/graph/build.ts';
import type { Step } from '../../src/graph/build.ts';
import { buildGraph } from '../../src/graph/build.ts';
import type { Graph } from '../../src/graph/build.ts';
import { FEATURE } from '../../src/graph/core.ts';
import { mergeLayers, mergePipelines } from '../../src/graph/merge.ts';
import { groomGates, reusePriorGroom } from '../../src/run/reuse-groom.ts';
import { priorGroomFile } from '../../src/tracker/intake.ts';
import { FakeRuntime } from '../helpers/fake-runtime.ts';

const rm = (d: string) => fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
const mk = (id: string, stage: Step['stage'], role: Step['role'], slotLast = false) =>
  ({ id, name: id, stage, role, slotLast, def: {} }) as unknown as Step;
const ctx = (executed: Record<string, number> = {}) =>
  ({ state: { executed }, graph: { contracts: contractsFor(FEATURE, 'feature') } }) as unknown as RunContext;

const BINDINGS = {
  intake: { builtin: 'github.intake' },
  groom: { agent: 'claude' },
  plan: { agent: 'claude' },
  deliver: { builtin: 'github.open_pr' },
} as const;
// the feature pipeline, with its approve-groom gate declared
const featureGraph = (): Graph =>
  buildGraph(
    mergeLayers([
      {
        source: 'test',
        fragment: {
          bindings: { ...BINDINGS, implement: { agent: 'claude' }, review: { agent: 'claude' } },
          nodes: { 'approve-groom': { kind: 'gate', after: 'groom', required: true, on_fail: { back_to: 'groom', max_rounds: 3 } } },
        },
      },
    ]),
  );
const named = (nodes: Record<string, unknown>, stages = ['intake', 'groom', 'plan', 'deliver']): Graph =>
  buildGraph(
    mergePipelines([
      { source: 'test', fragment: { pipelines: { groomed: { stages, exit: 'pr', nodes, bindings: BINDINGS } } as never } },
    ]).groomed!,
  );

const PRIOR = {
  text: '# The ticket\n\nbody',
  gateUrl: 'https://github.com/o/r/issues/2#issuecomment-1',
  decision: { decision: 'approve', by: 'alice', url: 'https://github.com/o/r/issues/2#issuecomment-2' },
};

async function withRun(fn: (runDir: string) => Promise<void>): Promise<void> {
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-reuse-'));
  try {
    await fn(runDir);
  } finally {
    await rm(runDir);
  }
}

test('without prior-groom.json every step goes to the inner runtime', () =>
  withRun(async (runDir) => {
    const inner = new FakeRuntime();
    const rt = reusePriorGroom(inner, runDir, featureGraph());
    await rt.executeStep(mk('groom', 'groom', 'slot', true), ctx());
    await rt.executeStep(mk('approve-groom', 'groom', 'hook'), ctx());
    assert.deepEqual(inner.calls, ['groom', 'approve-groom']);
  }));

test('groomGates: a gate after groom and a gate with on_fail back_to groom, not one going back to plan', () => {
  const g = named({
    'groom-ok': { kind: 'gate', after: 'groom' },
    recheck: { kind: 'gate', after: 'plan', on_fail: { back_to: 'groom', max_rounds: 2 } },
    'sign-off': { kind: 'gate', after: 'plan' },
  });
  assert.deepEqual([...groomGates(g)].sort(), ['groom-ok', 'recheck']);
});

test('groomGates: a gate after a script-bound plan, whose implicit edge lands on groom, is not a groom gate', () => {
  const g = buildGraph(
    mergePipelines([
      {
        source: 'test',
        fragment: {
          pipelines: {
            groomed: {
              stages: ['intake', 'groom', 'plan', 'deliver'],
              exit: 'pr',
              nodes: { 'groom-ok': { kind: 'gate', after: 'groom' }, 'sign-off': { kind: 'gate', after: 'plan' } },
              bindings: { ...BINDINGS, plan: { command: ['true'] } },
            },
          } as never,
        },
      },
    ]).groomed!,
  );
  assert.equal(g.backEdges['sign-off']?.toStepIndex, g.regionStart.groom, 'premise: the implicit edge lands on groom');
  assert.deepEqual([...groomGates(g)], ['groom-ok']);
});

test('groomGates: none without a groom stage', () => {
  const g = named({ ok: { kind: 'gate', after: 'plan' } }, ['intake', 'plan', 'deliver']);
  assert.deepEqual([...groomGates(g)], []);
});

test('an approved prior groom: the last groom slot passes with it as groomed_ticket, without an agent', () =>
  withRun(async (runDir) => {
    await fs.writeFile(priorGroomFile(runDir), JSON.stringify(PRIOR));
    const inner = new FakeRuntime();
    const rt = reusePriorGroom(inner, runDir, featureGraph());
    const first = await rt.executeStep(mk('groom.0', 'groom', 'slot'), ctx());
    assert.deepEqual(first, { status: 'pass', outputs: {} });
    const out = await rt.executeStep(mk('groom', 'groom', 'slot', true), ctx({ groom: 2 }));
    assert.deepEqual(out, { status: 'pass', outputs: { groomed_ticket: 'steps/groom/3/outputs/groomed_ticket.md' } });
    assert.equal(await fs.readFile(path.join(runDir, 'steps', 'groom', '3', 'outputs', 'groomed_ticket.md'), 'utf8'), '# The ticket\n\nbody\n');
    assert.deepEqual(inner.calls, []);
  }));

test('an approved prior groom: approve-groom passes with the earlier approval and posts nothing', () =>
  withRun(async (runDir) => {
    await fs.writeFile(priorGroomFile(runDir), JSON.stringify(PRIOR));
    const inner = new FakeRuntime();
    const out = await reusePriorGroom(inner, runDir, featureGraph()).executeStep(mk('approve-groom', 'groom', 'hook'), ctx());
    assert.deepEqual(out, { status: 'pass', outputs: { approval: 'steps/approve-groom/1/outputs/approval.md' } });
    assert.equal(
      await fs.readFile(path.join(runDir, 'steps', 'approve-groom', '1', 'outputs', 'approval.md'), 'utf8'),
      `Approved earlier by @alice: ${PRIOR.decision.url} (groomed ticket ${PRIOR.gateUrl}).\n`,
    );
    assert.deepEqual(inner.calls, []);
  }));

test('an approved prior groom: other steps, groom hooks included, still run', () =>
  withRun(async (runDir) => {
    await fs.writeFile(priorGroomFile(runDir), JSON.stringify(PRIOR));
    const inner = new FakeRuntime();
    const rt = reusePriorGroom(inner, runDir, featureGraph());
    await rt.executeStep(mk('lint-ticket', 'groom', 'hook'), ctx());
    await rt.executeStep(mk('plan', 'plan', 'slot', true), ctx());
    assert.deepEqual(inner.calls, ['lint-ticket', 'plan']);
  }));
