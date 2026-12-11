// #103: perc's task text gives only facts and formats, never method (how to work); method comes from the config.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunContext } from '../../src/engine/runtime.ts';
import type { Step } from '../../src/graph/build.ts';
import { buildTask, type TaskInput } from '../../src/runtime/task.ts';

function step(over: Partial<Step> = {}): Step {
  return {
    id: 'review',
    name: 'review',
    stage: 'review',
    role: 'slot',
    def: { kind: 'agent', agent: 'claude' } as Step['def'],
    slotLast: true,
    source: 'core',
    layer: -1,
    locked: false,
    ...over,
  };
}

function ctx(over: Partial<RunContext> = {}): RunContext {
  return {
    state: {} as RunContext['state'],
    graph: {
      pipeline: 'feature',
      contracts: { intake: ['ticket'], groom: ['groomed_ticket'], plan: ['plan'], implement: ['summary'], review: ['findings'], deliver: ['pr_url'] },
      steps: [step({ id: 'plan', stage: 'plan' }), step({ id: 'implement', stage: 'implement' }), step()],
    } as unknown as RunContext['graph'],
    round: 1,
    maxRounds: 3,
    previousOutputs: {},
    ...over,
  };
}

function input(over: Partial<TaskInput> = {}): TaskInput {
  return {
    step: step(),
    ctx: ctx(),
    runId: 'r1',
    ticket: 'o/r#7',
    worktree: '/wt',
    branch: 'perc/7',
    base: 'main',
    runDir: '/run',
    outputsDir: '/run/steps/review/1/outputs',
    artifactsDir: '/run/steps/review/1/artifacts',
    doneFile: '/run/steps/review/1/done.json',
    mappings: [],
    skills: { native: [] },
    pipeline: 'feature',
    inputs: {},
    ...over,
  };
}

const METHOD = [
  'Use sub-agents inside your own session when they help',
  'Do not push, open pull requests or comment on the tracker',
  'against the plan',
  'git diff {{base}}...HEAD',
  'git diff main...HEAD',
  'this contract wins',
  'If the change is big, split it',
  'End each question with "Recommended:',
];

const tasks: Array<[string, string]> = [
  ['review', buildTask(input())],
  ['plan (stack layers)', buildTask(input({ step: step({ id: 'plan', stage: 'plan' }), stack: { layersStage: 'plan', maxPrs: 5 } }))],
  [
    'implement (stack build)',
    buildTask(input({ step: step({ id: 'implement', stage: 'implement' }), stack: { layersStage: 'implement', maxPrs: 5, build: { buildStage: 'implement', layers: [{ k: 1, title: 'A', branch: 'percolator/r1-l1' }, { k: 2, title: 'B', branch: 'percolator/r1-l2' }] } } })),
  ],
  ['review (one layer)', buildTask(input({ layer: { k: 2, n: 3, title: 'B', branch: 'percolator/r1-l2' } }))],
  ['review (granted round)', buildTask(input({ ctx: ctx({ verify: { edgeId: 'e', round: 4, maxRounds: 3 } }) }))],
  ['review (after a gate fix)', buildTask(input({ ctx: ctx({ gateVerify: { gate: 'approve', key: 'findings' } }) }))],
];

for (const [name, text] of tasks) {
  test(`the ${name} task carries no method sentence`, () => {
    const found = METHOD.filter((m) => text.includes(m));
    assert.deepEqual(found, []);
  });
}

test('{{reviewed_head}} is a template variable, empty in round 1', () => {
  const text = buildTask(input({ prompt: 'since [{{reviewed_head}}]' }));
  assert.ok(text.includes('since []'));
});
