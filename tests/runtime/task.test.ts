import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import type { RunContext } from '../../src/engine/runtime.ts';
import type { Step } from '../../src/graph/build.ts';
import { buildTask, gateVerifyBrief, renderTemplate, STAGE_BRIEFS, TemplateError, verifyBrief, type TaskInput } from '../../src/runtime/task.ts';
import { gateVerifyOf } from '../../src/engine/engine.ts';
import type { MaterializedMapping } from '../../src/workspace/run-dir.ts';
import type { GraphFragment } from '../../src/config/schema.ts';
import { buildGraph } from '../../src/graph/build.ts';
import { mergeLayers } from '../../src/graph/merge.ts';
import { runGraph } from '../../src/engine/engine.ts';
import { newState } from '../../src/engine/state.ts';
import { fail, FakeRuntime } from '../helpers/fake-runtime.ts';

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
    round: 2,
    maxRounds: 3,
    previousOutputs: {
      implement: { summary: 'steps/implement/1/outputs/summary.md' },
      plan: { plan: 'steps/plan/1/outputs/plan.md' },
    },
    ...over,
  };
}

const worktree = 'C:\\Users\\a b\\wt';
const runDir = 'C:\\Users\\a b\\.percolator\\runs\\r1';

function input(over: Partial<TaskInput> = {}): TaskInput {
  return {
    step: step(),
    ctx: ctx(),
    runId: 'r1',
    ticket: 'o/r#7',
    worktree,
    branch: 'perc/7',
    base: 'main',
    runDir,
    outputsDir: `${runDir}\\steps\\review\\2\\outputs`,
    artifactsDir: `${runDir}\\steps\\review\\2\\artifacts`,
    doneFile: `${runDir}\\steps\\review\\2\\done.json`,
    mappings: [
      { as: 'policy', runPath: '/run/grounds/g/policy.md' } as MaterializedMapping,
      { as: 'context', runPath: '/run/grounds/g/ctx.md' } as MaterializedMapping,
    ],
    skills: { native: ['a', 'b'] },
    parentTerminal: 'herdr-1',
    pipeline: 'feature',
    inputs: {},
    ...over,
  };
}

test('renderTemplate substitutes vars and rejects unknown ones', () => {
  assert.equal(renderTemplate('a {{ x }} b {{y}}', { x: '1', y: '2' }), 'a 1 b 2');
  assert.throws(
    () => renderTemplate('{{ a }} {{b}}', {}),
    (e: unknown) => {
      assert.ok(e instanceof TemplateError);
      assert.equal((e as Error).message, 'unknown template variable(s): a, b');
      return true;
    },
  );
  assert.match(STAGE_BRIEFS.intake, /\{\{ticket\}\}/);
});

test('buildTask for review lists policies with the compliance instruction, inputs with absolute paths, and the done protocol', () => {
  const t = buildTask(input());
  assert.match(t, /^# Percolator task: review \(review, attempt 1, round 2\/3\)\n/);
  assert.match(t, /Percolator pushes the branch, opens the pull requests and posts its own comments on the tracker\./);
  assert.match(t, /## Stage contract\n\nWrite your findings to findings\.md/);
  assert.match(t, /## Task\n\nCarry out the stage contract above\./);
  assert.match(t, /Use these skills: a, b\./);
  assert.match(
    t,
    /## Policies \(binding\)\n\nFollow every policy below\. Each breach is a finding, its own "## " section naming the policy; write nothing about the policies the change keeps\.\n\n- \/run\/grounds\/g\/policy\.md/,
  );
  assert.match(t, /## Context \(reference\)\n\n- \/run\/grounds\/g\/ctx\.md/);
  const planLine = `- plan (from plan): ${path.join(runDir, 'steps/plan/1/outputs/plan.md')}`;
  const summaryLine = `- summary (from implement): ${path.join(runDir, 'steps/implement/1/outputs/summary.md')}`;
  assert.ok(t.includes(planLine));
  assert.ok(t.indexOf(planLine) < t.indexOf(summaryLine));
  assert.ok(t.includes(`Worktree: ${worktree} (branch perc/7, base main).`));
  assert.ok(t.includes(`Write each output as a Markdown file in ${runDir}\\steps\\review\\2\\outputs, named <key>.md.`));
  assert.match(t, /Required: findings\.md/);
  assert.ok(
    t.includes(
      `Write ${runDir}\\steps\\review\\2\\done.json last, as one JSON object: {"status":"pass"}, {"status":"fail"} (review findings, or the step failed) or {"status":"escalate","reason":"…"} when a person is needed. Questions only the owner can answer go in an escalation, {"status":"escalate","questions":["…","…"]}, and the answers come back to you in this terminal (if it has closed, this step runs again with them as input answers); the panel's Agree answers a question with the text after its last "Recommended:". Write done.json and every output with your file-writing tool, never through a shell command (echo, Set-Content, a heredoc): a shell can turn backslashes in Windows paths into other characters. Give paths in them relative to the run dir, with /, where you can.`,
    ),
  );
  assert.ok(t.includes('Then run: hc send herdr-1 "review done"'));
});

test('buildTask lists skill files for non-native adapters and omits empty sections', () => {
  const t = buildTask(
    input({
      step: step({ id: 'hook1', stage: 'implement', role: 'hook', slotLast: false }),
      skills: { files: ['/s/one/SKILL.md'] },
      mappings: [],
      ctx: ctx({ previousOutputs: {} }),
    }),
  );
  assert.match(t, /Read and follow these skill files before you start:\n\n- \/s\/one\/SKILL\.md/);
  assert.match(t, /Carry out the node's purpose\./);
  assert.doesNotMatch(t, /## Stage contract/);
  assert.doesNotMatch(t, /## Policies/);
  assert.doesNotMatch(t, /## Context/);
  assert.doesNotMatch(t, /Required:/);
  const none = buildTask(input({ skills: { native: [] }, mappings: [] }));
  assert.doesNotMatch(none, /## Skills/);
});

test('buildTask renders a prompt with template vars', () => {
  const t = buildTask(input({ prompt: 'Look at {{ticket}} on {{branch}}' }));
  assert.match(t, /## Task\n\nLook at o\/r#7 on perc\/7/);
});

test('#103: {{reviewed_head}} renders the HEAD the previous round started from', () => {
  const t = buildTask(input({ prompt: 'git diff {{reviewed_head}}...HEAD', reviewedHead: 'abc1234' }));
  assert.ok(t.includes('## Task\n\ngit diff abc1234...HEAD\n'), t);
});

test('buildTask omits the hc send line without a parent terminal', () => {
  const t = buildTask(input({ parentTerminal: undefined }));
  assert.doesNotMatch(t, /hc send/);
});

// #103: the briefs hold facts and formats only; how to groom, plan or review comes from the config's prompt
test('the groom brief: its output, that Percolator posts it, what its inputs are; no method', () => {
  const t = buildTask(input({ step: step({ id: 'groom', name: 'groom', stage: 'groom' }) }));
  assert.ok(
    t.includes(
      '## Stage contract\n\nGroom the ticket in the inputs into a ready-to-plan ticket and write it to groomed_ticket.md. Percolator posts it on the issue for approval. If the inputs include findings from an approval gate, revise the groomed ticket to address them. A previous groomed ticket (previous_groom) in the inputs is one an earlier run wrote that was not approved. The next step sees only your outputs, not this conversation.\n\n## Task',
    ),
    t,
  );
});

test('the plan brief: its output and that the next step sees only outputs; no method', () => {
  const t = buildTask(input({ step: step({ id: 'plan', name: 'plan', stage: 'plan' }) }));
  assert.ok(
    t.includes(
      '## Stage contract\n\nWrite an implementation plan for the approved groomed ticket to plan.md. The next step sees only your outputs, not this conversation.\n\n## Task',
    ),
    t,
  );
});

test('the review brief is only the findings format: not what to review or against what', () => {
  const t = buildTask(input());
  assert.ok(
    t.includes(
      '## Stage contract\n\nWrite your findings to findings.md, one "## <title>" section per finding, with its detail under it; keep this format even when a skill suggests another, so Percolator can number the findings. If there are none, write "No findings." and finish with status pass; otherwise finish with status fail.\n\n## Task',
    ),
    t,
  );
});

/** A run of pipeline hotfix whose reproduce stage must write failing_test and fix writes nothing. */
function hotfixInput(stage: string, over: Partial<TaskInput> = {}): TaskInput {
  const graph = { ...ctx().graph, pipeline: 'hotfix', contracts: { intake: ['ticket'], reproduce: ['failing_test'], fix: [] } };
  return input({ step: step({ id: stage, name: stage, stage }), ctx: ctx({ graph }), pipeline: 'hotfix', ...over });
}

test('task for a custom stage uses the generic brief', () => {
  const t = buildTask(hotfixInput('reproduce'));
  assert.ok(t.includes('## Stage contract\n\nCarry out the "reproduce" stage of pipeline hotfix. Write failing_test.md to the outputs directory.'));
  assert.ok(t.includes('Required: failing_test.md'));
});

test('a custom stage with no required outputs gets a short brief and no Required line', () => {
  const t = buildTask(hotfixInput('fix'));
  assert.ok(t.includes('## Stage contract\n\nCarry out the "fix" stage of pipeline hotfix.\n\n## Task'));
  assert.doesNotMatch(t, /Required:/);
});

test('a feature stage name in another pipeline uses the generic brief', () => {
  const t = buildTask(hotfixInput('intake'));
  assert.ok(t.includes('## Stage contract\n\nCarry out the "intake" stage of pipeline hotfix. Write ticket.md to the outputs directory.'));
});

test('{{input_alert_url}} and {{pipeline}} render', () => {
  const t = buildTask(
    input({ prompt: 'Look at {{input_alert_url}} for {{pipeline}}', inputs: { alert_url: 'https://x' }, pipeline: 'dd-alert' }),
  );
  assert.ok(t.includes('## Task\n\nLook at https://x for dd-alert'));
});

test('a declared input the run was not given renders empty; an undeclared one is still unknown', () => {
  const t = buildTask(input({ prompt: 'n={{input_note}} u={{input_url}}', inputs: { url: 'https://x' }, declaredInputs: ['note', 'url'] }));
  assert.ok(t.includes('## Task\n\nn= u=https://x\n'));
  assert.throws(() => buildTask(input({ prompt: '{{input_other}}', declaredInputs: ['note'] })), {
    message: 'unknown template variable(s): input_other',
  });
});

const header = (over: Partial<RunContext>, s: Step = step()) => buildTask(input({ step: s, ctx: ctx(over) })).split('\n')[0];
const loop = (from: string, round: number, maxRounds: number, granted = 0) => ({ from, round, maxRounds, granted });

test('the header reads round 1/1 outside any loop', () => {
  assert.equal(header({ round: 1, maxRounds: 1 }), '# Percolator task: review (review, attempt 1, round 1/1)');
});

test('the header reads the round of the one loop around the step', () => {
  assert.equal(header({ loops: [loop('review', 2, 3)] }), '# Percolator task: review (review, attempt 1, round 2/3)');
});

test('the header counts rounds granted past the cap', () => {
  assert.equal(header({ round: 3, loops: [loop('review', 4, 3, 1)] }), '# Percolator task: review (review, attempt 1, round 4 (1 granted after cap 3))');
  assert.equal(header({ round: 3, loops: [loop('review', 5, 3, 2)] }), '# Percolator task: review (review, attempt 1, round 5 (2 granted after cap 3))');
});

test('the header names the outer loop of nested loops, and an inner one only past round 1', () => {
  const implement = step({ id: 'implement', name: 'implement', stage: 'implement' });
  assert.equal(
    header({ round: 1, maxRounds: 2, loops: [loop('review', 2, 3), loop('check', 1, 2)] }, implement),
    '# Percolator task: implement (implement, attempt 1, review round 2/3)',
  );
  assert.equal(
    header({ round: 2, maxRounds: 2, loops: [loop('review', 2, 3), loop('check', 2, 2)] }, implement),
    '# Percolator task: implement (implement, attempt 1, review round 2/3, check round 2/2)',
  );
});

test('{{round}} still renders the innermost clamped round', () => {
  const t = buildTask(input({ prompt: 'Round {{round}} of {{max_rounds}}', ctx: ctx({ round: 3, maxRounds: 3, loops: [loop('review', 4, 3, 1)] }) }));
  assert.match(t, /## Task\n\nRound 3 of 3/);
});

/** A built feature graph with the given extra nodes, and the step of it with `id`. */
function built(nodes: GraphFragment['nodes'], bindings: GraphFragment['bindings'] = {}) {
  return buildGraph(
    mergeLayers([
      {
        source: 'test',
        fragment: {
          bindings: {
            intake: { builtin: 'github.intake' },
            groom: { agent: 'claude' },
            plan: { agent: 'claude' },
            implement: { agent: 'claude' },
            review: { agent: 'claude' },
            deliver: { builtin: 'github.open_pr' },
            ...bindings,
          },
          nodes: { 'approve-groom': { kind: 'gate', after: 'groom', required: true, on_fail: { back_to: 'groom', max_rounds: 3 } }, ...nodes },
        },
      },
    ]),
  );
}
const taskOf = (g: ReturnType<typeof buildGraph>, id: string, previousOutputs: RunContext['previousOutputs']) =>
  buildTask(input({ step: g.steps.find((s) => s.id === id)!, ctx: ctx({ graph: g, previousOutputs }) }));

test('a stage a rejected gate sends back to is told to address its feedback', () => {
  const g = built({ 'approve-plan': { kind: 'gate', after: 'plan' } });
  const task = taskOf(g, 'plan', { 'approve-plan': { findings: 'steps/approve-plan/1/outputs/findings.md' } });
  const feedback = '## Feedback\n\nGate approve-plan rejected the last round. Address its feedback: findings (from approve-plan) in the inputs.';
  assert.ok(task.includes(feedback), task);
  assert.ok(task.indexOf('## Inputs') < task.indexOf(feedback));
  assert.ok(task.indexOf(feedback) < task.indexOf('## Workspace'));
});

test("no feedback section when the gate's latest output is its approval", () => {
  const g = built({ 'approve-plan': { kind: 'gate', after: 'plan' } });
  const task = taskOf(g, 'plan', { 'approve-plan': { approval: 'steps/approve-plan/2/outputs/approval.md' } });
  assert.ok(!task.includes('## Feedback'));
});

test("a gate in review's loop sends its feedback to implement", () => {
  const g = built({ 'approve-x': { kind: 'gate', after: 'review' } });
  const outs = { 'approve-x': { findings: 'steps/approve-x/1/outputs/findings.md' } };
  assert.ok(taskOf(g, 'implement', outs).includes('## Feedback\n\nGate approve-x rejected the last round.'));
  assert.ok(!taskOf(g, 'plan', outs).includes('## Feedback'));
});

test('in a run, a reject after a script-only stage reaches the agent of the stage it goes back to', async () => {
  const g = built({ check: { kind: 'gate', after: 'plan' } }, { plan: { command: ['pnpm', 'test'] } });
  const rt = new FakeRuntime({ check: [fail('steps/check/1/outputs/findings.md')] });
  const s = await runGraph(g, newState({ runId: 'r1', ticket: 'T-1', profile: 'default', groundVersions: {} }), { runtime: rt, save: async () => {} });
  assert.equal(s.status, 'completed');
  assert.deepEqual(rt.calls.slice(0, 7), ['intake', 'groom', 'approve-groom', 'plan', 'check', 'groom', 'approve-groom']);
  const tasks = rt.calls.map((id, i) => (g.steps.find((x) => x.id === id)!.role === 'slot' ? taskOf(g, id, rt.previous[i]!) : ''));
  const feedback = '## Feedback\n\nGate check rejected the last round. Address its feedback: findings (from check) in the inputs.';
  assert.ok(tasks[5]!.includes(feedback), tasks[5]);
  assert.deepEqual(tasks.map((t, i) => (t.includes('## Feedback') ? i : -1)).filter((i) => i >= 0), [5]);
});

const verify = { edgeId: 'review', round: 4, maxRounds: 3 };

test('verifyBrief text', () => {
  assert.equal(
    verifyBrief('review', verify),
    'This round was granted by the owner at the cap of review (round 4, after cap 3). The findings the owner ticked are the findings inputs from the review stage (an empty findings file means none of that step\'s findings were ticked). Only they count in this round: write to findings.md only a ticked finding that is not fixed or a regression its fix caused, one "## <title>" section per finding, with its detail under it. If there are none, write "No findings." and finish with status pass; otherwise finish with status fail. Any other problem you notice goes to notes.md, never to findings.md: notes are not ticked and do not start another round. notes.md holds only problems you noticed and neither fixed nor reported as findings, never what you verified. Leave it out if there are none.',
  );
});

test('the verify brief keeps notes.md to problems neither fixed nor reported, not what was verified (#57)', () => {
  assert.ok(
    verifyBrief('review', verify).includes(
      'notes.md holds only problems you noticed and neither fixed nor reported as findings, never what you verified. Leave it out if there are none.',
    ),
  );
});

test('a verify round replaces the review brief with the verify brief', () => {
  const out = buildTask(input({ ctx: ctx({ verify }) }));
  assert.ok(out.includes(`## Stage contract\n\n${verifyBrief('review', verify)}`));
  assert.ok(!out.includes(STAGE_BRIEFS.review));
});

test('a round before the cap keeps the review brief', () => {
  const out = buildTask(input());
  assert.ok(out.includes(`## Stage contract\n\n${STAGE_BRIEFS.review}`));
  assert.ok(!out.includes('granted by the owner'));
});

test('a custom max_rounds stage gets the same verify brief', () => {
  const v = { edgeId: 'audit', round: 4, maxRounds: 3 };
  const out = buildTask(input({ step: step({ id: 'audit', stage: 'audit' }), pipeline: 'secaudit', ctx: ctx({ verify: v }) }));
  assert.ok(out.includes(`## Stage contract\n\n${verifyBrief('audit', v)}`));
  assert.ok(!out.includes('Carry out the "audit" stage'));
});

test('a verify round asks for notes.md as an optional output', () => {
  const out = buildTask(input({ ctx: ctx({ verify }) }));
  assert.ok(out.includes('Required: findings.md\n\nOptional: notes.md (problems you noticed that are neither fixed nor findings; leave it out if there are none)'));
  assert.ok(!buildTask(input()).includes('notes.md'));
});

test("a verify round's policy check makes only breaches the fix caused findings", () => {
  const out = buildTask(input({ ctx: ctx({ verify }) }));
  assert.ok(out.includes('Follow every policy below. A breach the fix caused is a finding, its own "## " section naming the policy; write any other breach to notes.md.\n\n'));
  assert.ok(!out.includes('each breach is a finding'));
});

test('#58: a verify round does not tell the agent to use the stage review skills unqualified', () => {
  const v = { edgeId: 'review', round: 4, maxRounds: 3 };
  const native = buildTask(input({ ctx: ctx({ verify: v }), skills: { native: ['code-review'] } }));
  assert.ok(!native.includes('Use these skills: code-review.'), native);
  const files = buildTask(input({ ctx: ctx({ verify: v }), skills: { files: ['/skills/review/SKILL.md'] } }));
  assert.ok(!files.includes('Read and follow these skill files before you start:'), files);
});

test("#58: the task header shows the step's attempt next to the loop round", () => {
  const state = { executed: { review: 4 } } as unknown as RunContext['state'];
  const out = buildTask(input({ ctx: ctx({ state, round: 3, maxRounds: 3 }) }));
  const header = out.split('\n')[0]!;
  assert.match(header, /^# Percolator task: review \(review, .*\battempt 5\b/, header);
  assert.match(header, /round 3\/3\)$/, header);
});

test('#58: the task tells the agent to save supplementary files in the step artifacts dir', () => {
  const out = buildTask(input());
  assert.ok(out.includes(`${runDir}\\steps\\review\\2\\artifacts`), out);
});

test('the task header says what perc owns as facts, with no advice on tools', () => {
  const t = buildTask(input());
  const body = t.split('\n\n')[1];
  assert.equal(
    body,
    'You are one node in a Percolator run. Work only on this task; do not start Percolator runs, open terminals or start agents outside your session. Percolator pushes the branch, opens the pull requests and posts its own comments on the tracker.',
  );
  assert.ok(!t.includes('Do not start other agents.'));
});

test('a stage a gate fix sends back to is told to address exactly the ticked items', () => {
  const g = built({ 'approve-plan': { kind: 'gate', after: 'plan' } });
  const outs = {
    'approve-plan': { findings: 'steps/approve-plan/1/outputs/findings.md', ticked: 'steps/approve-plan/1/outputs/ticked.md' },
  };
  const task = taskOf(g, 'plan', outs);
  assert.ok(
    task.includes(
      '## Feedback\n\nGate approve-plan sent back the items the owner ticked. Address exactly these, nothing else: findings (from approve-plan) in the inputs.',
    ),
    task,
  );
  assert.ok(!task.includes('rejected the last round'));
});

test('a stage a noted-back gate sends its answer back to redoes the noted items and keeps the others', () => {
  const g = built({ 'approve-plan': { kind: 'gate', after: 'plan', findings: 'plan_review', ticked: 'forward' } });
  const outs = {
    'approve-plan': { findings: 'steps/approve-plan/1/outputs/findings.md', ticked: 'steps/approve-plan/1/outputs/ticked.md' },
  };
  const task = taskOf(g, 'plan', outs);
  assert.ok(
    task.includes(
      '## Feedback\n\nGate approve-plan sent its answer back. Redo the items under "# Redo" in findings (from approve-plan) in the inputs as the owner\'s notes ask, then write plan_review.md again in full: keep the items under "# Approved" and "# Declined" unchanged, with the same "## " headings.',
    ),
    task,
  );
  assert.ok(!task.includes('Address exactly these'));
});

test('gateVerifyBrief text', () => {
  assert.equal(
    gateVerifyBrief('approve-plan', 'plan_review'),
    'This round follows the owner\'s fix at gate approve-plan. The items the owner ticked are findings (from approve-plan) in the inputs. Only they count in this round: write to plan_review.md only a ticked item that is not addressed or a regression its fix caused, one "## <title>" section per item. If there are none, write "No findings.". Any other problem you notice goes to notes.md, never to plan_review.md: notes are not ticked and do not start another round. Leave notes.md out if there are none.',
  );
});

/** plan → plan-advice (a hook writing plan_review) → approve-plan (findings: plan_review); the gate's latest record given */
function adviceGraph(gate: Partial<NonNullable<GraphFragment['nodes']>[string]> = {}) {
  return built({
    'plan-advice': { agent: 'claude', after: 'plan', skills: ['triage'] },
    'approve-plan': { kind: 'gate', after: 'plan', findings: 'plan_review', verify_only: true, ...gate },
  });
}
const adviceOuts = (gate: Record<string, string>): RunContext['previousOutputs'] => ({
  plan: { plan: 'steps/plan/1/outputs/plan.md' },
  'plan-advice': { plan_review: 'steps/plan-advice/1/outputs/plan_review.md' },
  'approve-plan': gate,
});
const fixed = { findings: 'steps/approve-plan/1/outputs/findings.md', ticked: 'steps/approve-plan/1/outputs/ticked.md' };
const adviceTask = (g: ReturnType<typeof buildGraph>, id: string, outs: RunContext['previousOutputs']) =>
  buildTask(input({ step: g.steps.find((s) => s.id === id)!, ctx: ctx({ graph: g, previousOutputs: outs }), mappings: [] }));

test('after a fix at a verify_only gate, its findings hook verifies only the ticked items', () => {
  const g = adviceGraph();
  assert.deepEqual(gateVerifyOf(g.steps.find((s) => s.id === 'plan-advice')!, ctx({ graph: g, previousOutputs: adviceOuts(fixed) })), {
    gate: 'approve-plan',
    key: 'plan_review',
  });
  const task = adviceTask(g, 'plan-advice', adviceOuts(fixed));
  const verifyAt = task.indexOf(`## Verify\n\n${gateVerifyBrief('approve-plan', 'plan_review')}`);
  assert.ok(verifyAt > 0, task);
  assert.ok(verifyAt < task.indexOf('## Task'));
  assert.ok(!task.includes('## Skills'), task);
  assert.ok(task.includes('Optional: notes.md (problems you noticed that are neither fixed nor findings; leave it out if there are none)'), task);
  const plan = adviceTask(g, 'plan', adviceOuts(fixed));
  assert.ok(!plan.includes("owner's fix"), plan);
  assert.ok(!plan.includes('notes.md'), plan);
  assert.equal(gateVerifyOf(g.steps.find((s) => s.id === 'plan')!, ctx({ graph: g, previousOutputs: adviceOuts(fixed) })), undefined);
});

test('a verify round the engine carries over an escalated attempt (ctx.gateVerify) gets the verify brief though no findings are found', () => {
  const g = adviceGraph();
  // the escalated attempt recorded no plan_review: the outputs alone no longer name the findings writer
  const outs = { ...adviceOuts(fixed), 'plan-advice': {} };
  const step = g.steps.find((s) => s.id === 'plan-advice')!;
  assert.equal(gateVerifyOf(step, ctx({ graph: g, previousOutputs: outs })), undefined);
  const task = buildTask(
    input({ step, ctx: ctx({ graph: g, previousOutputs: outs, gateVerify: { gate: 'approve-plan', key: 'plan_review' } }), mappings: [] }),
  );
  assert.ok(task.includes(`## Verify\n\n${gateVerifyBrief('approve-plan', 'plan_review')}`), task);
  assert.ok(!task.includes('## Skills'), task);
});

test('no verify-only round after a reject or without verify_only', () => {
  const rejected = adviceOuts({ findings: 'steps/approve-plan/1/outputs/findings.md' });
  const after = adviceTask(adviceGraph(), 'plan-advice', rejected);
  assert.ok(!after.includes('## Verify') && after.includes('## Skills'), after);
  const g = adviceGraph({ verify_only: undefined });
  const off = adviceTask(g, 'plan-advice', adviceOuts(fixed));
  assert.ok(!off.includes('## Verify') && !off.includes('notes.md'), off);
  assert.equal(gateVerifyOf(g.steps.find((s) => s.id === 'plan-advice')!, ctx({ graph: g, previousOutputs: adviceOuts(fixed) })), undefined);
});

test('a slot that writes the findings of a verify_only gate gets the verify brief as its stage contract', () => {
  const g = built({ 'approve-review': { kind: 'gate', after: 'review', findings: 'findings', verify_only: true } });
  const outs = {
    implement: { summary: 'steps/implement/2/outputs/summary.md' },
    review: { findings: 'steps/review/1/outputs/findings.md' },
    'approve-review': fixed,
  };
  const task = buildTask(input({ step: g.steps.find((s) => s.id === 'review')!, ctx: ctx({ graph: g, previousOutputs: outs }) }));
  assert.ok(task.includes(`## Stage contract\n\n${gateVerifyBrief('approve-review', 'findings')}`), task);
  assert.ok(!task.includes(STAGE_BRIEFS.review));
  assert.ok(!task.includes('## Skills'));
  assert.ok(task.includes('Required: findings.md\n\nOptional: notes.md'));
});

test("a gate's verify round makes only policy breaches the fix caused findings", () => {
  const g = built({ 'approve-review': { kind: 'gate', after: 'review', findings: 'findings', verify_only: true } });
  const outs = { review: { findings: 'steps/review/1/outputs/findings.md' }, 'approve-review': fixed };
  const task = buildTask(input({ step: g.steps.find((s) => s.id === 'review')!, ctx: ctx({ graph: g, previousOutputs: outs }) }));
  assert.ok(task.includes('Follow every policy below. A breach the fix caused is a finding, its own "## " section naming the policy; write any other breach to notes.md.\n\n'), task);
  assert.ok(!task.includes('each breach is a finding'));
});

const implementStep = () => step({ id: 'implement', stage: 'implement' });
const planStep = () => step({ id: 'plan', stage: 'plan' });
const LAYERS_STAGE = { layersStage: 'plan', maxPrs: 5 };
const LAYERS = [
  { k: 1, title: 'Schema', branch: 'percolator/r1-l1' },
  { k: 2, title: 'Parser', branch: 'percolator/r1-l2' },
];
const BUILD_STAGE = { layersStage: 'plan', maxPrs: 5, build: { buildStage: 'implement', layers: LAYERS } };
const SET_UP = 'The stack is set up with 2 layers; stack.init refuses a layers.md that changes their number, titles or criteria.';

test('the layers stage gets the layers.md format, the cap, the size rule and the order rule', () => {
  const text = buildTask(input({ step: planStep(), stack: LAYERS_STAGE }));
  const contract = text.slice(text.indexOf('## Stage contract'), text.indexOf('## Task'));
  assert.ok(contract.startsWith(`## Stage contract\n\n${STAGE_BRIEFS.plan}\n\n`), contract);
  assert.ok(contract.includes('layers.md'), contract);
  assert.ok(contract.includes('"## <title>"'), contract);
  assert.ok(contract.includes('"Criteria: 1, 3"'), contract);
  assert.ok(contract.includes('"Criteria: none"'), contract);
  assert.ok(contract.includes('each criterion is named by one layer, the one where it starts to hold'), contract);
  assert.ok(contract.includes('at most 5 layers'), contract);
  assert.ok(contract.includes('under about 600 changed lines writes one layer or none'), contract);
  assert.ok(contract.endsWith('Each layer merges on its own without changing existing behaviour.\n\n'), contract);
  assert.ok(!contract.includes('new code arrives'), contract);
  assert.ok(!contract.includes('stack.init refuses'), contract);
});

test('a loop back to the layers stage after the stack is set up still gets the layers brief, and the layer count', () => {
  const text = buildTask(input({ step: planStep(), stack: BUILD_STAGE }));
  const contract = text.slice(text.indexOf('## Stage contract'), text.indexOf('## Task'));
  assert.ok(contract.includes('layers.md'), contract);
  assert.ok(contract.includes('at most 5 layers'), contract);
  assert.ok(contract.includes(SET_UP), contract);
  assert.ok(!contract.includes('gh stack'), contract);
});

test('a stage that both writes and builds the layers gets the layers text, then the build text', () => {
  const stack = { layersStage: 'implement', maxPrs: 5, build: { buildStage: 'implement', layers: LAYERS } };
  const text = buildTask(input({ step: implementStep(), stack }));
  const contract = text.slice(text.indexOf('## Stage contract'), text.indexOf('## Task'));
  const layers = contract.indexOf('at most 5 layers');
  const build = contract.indexOf('- 1 "Schema": percolator/r1-l1');
  assert.ok(layers > 0 && build > layers, contract);
  assert.ok(contract.includes(SET_UP), contract);
  assert.ok(contract.includes('Never run gh stack modify'), contract);
});

test('the layers stage\'s cap is the pipeline\'s max_prs', () => {
  const text = buildTask(input({ step: planStep(), stack: { layersStage: 'plan', maxPrs: 3 } }));
  assert.ok(text.includes('at most 3 layers'));
  assert.ok(!text.includes('at most 5 layers'));
});

test('a custom pipeline\'s layers stage gets the layers text too', () => {
  const text = buildTask(input({ step: step({ id: 'diagnose', stage: 'diagnose' }), pipeline: 'bugfix', stack: { layersStage: 'diagnose', maxPrs: 5 } }));
  assert.ok(text.includes('Carry out the "diagnose" stage of pipeline bugfix.'));
  assert.ok(text.includes('at most 5 layers'));
});

test('the build stage gets each layer\'s branch, bottom-up, and the gh stack commands it may run', () => {
  const text = buildTask(input({ step: implementStep(), stack: BUILD_STAGE }));
  const contract = text.slice(text.indexOf('## Stage contract'), text.indexOf('## Task'));
  assert.ok(contract.startsWith(`## Stage contract\n\n${STAGE_BRIEFS.implement}\n\n`), contract);
  assert.ok(contract.includes('- 1 "Schema": percolator/r1-l1\n- 2 "Parser": percolator/r1-l2'), contract);
  assert.ok(contract.includes('bottom-up'), contract);
  assert.ok(contract.includes('gh stack rebase --upstack'), contract);
  assert.ok(contract.includes('GIT_EDITOR=true gh stack rebase --continue'), contract);
  assert.ok(contract.includes('GIT_EDITOR=true gh stack rebase --abort'), contract);
  assert.ok(contract.includes('git checkout <branch>'), contract);
  assert.ok(contract.includes('Never run gh stack modify, gh stack switch or gh stack submit.'), contract);
  assert.ok(!text.includes('stack.md'));
  assert.ok(!text.includes('cherry-pick'));
});

test('the stack text reaches only its own stage, and a verify round gets none', () => {
  assert.ok(!buildTask(input({ step: implementStep(), stack: LAYERS_STAGE })).includes('layers.md'));
  assert.ok(!buildTask(input({ step: planStep(), stack: BUILD_STAGE })).includes('gh stack'));
  const review = buildTask(input({ stack: BUILD_STAGE }));
  assert.ok(!review.includes('gh stack') && !review.includes('layers.md'));
  const verifying = buildTask(input({ step: implementStep(), stack: BUILD_STAGE, ctx: ctx({ verify: { edgeId: 'review', round: 4, maxRounds: 3 } }) }));
  assert.ok(!verifying.includes('gh stack'));
});

const PR_BODY_SENTENCE =
  'This change opens as a stack of 2 pull requests; pr_body.md has one "## <title>" section per layer, in layer order, with these exact titles: "Schema", "Parser". Each section is the description of that layer\'s pull request.';

test('once the stack is set up, an agent step whose prompt writes pr_body gets one section per layer, by exact title', () => {
  const hook = step({ id: 'pr-description', stage: 'deliver', role: 'hook', slotLast: false });
  const text = buildTask(input({ step: hook, prompt: 'Write the description to {{outputs_dir}}/pr_body.md.', stack: BUILD_STAGE }));
  assert.ok(text.includes(`## Stack\n\n${PR_BODY_SENTENCE}\n\n## Task`), text);
});

test('a stage whose contract includes pr_body gets the pr_body sentence too', () => {
  const describe = step({ id: 'describe', stage: 'describe' });
  const c = ctx({ graph: { ...ctx().graph, contracts: { describe: ['pr_body'] } } as RunContext['graph'] });
  assert.ok(buildTask(input({ step: describe, ctx: c, pipeline: 'bugfix', stack: BUILD_STAGE })).includes(PR_BODY_SENTENCE));
});

test('the pr_body sentence needs the stack set up, and a step that writes pr_body', () => {
  const hook = step({ id: 'pr-description', stage: 'deliver', role: 'hook', slotLast: false });
  const prompt = 'Write {{outputs_dir}}/pr_body.md.';
  assert.ok(!buildTask(input({ step: hook, prompt, stack: LAYERS_STAGE })).includes('## Stack'));
  assert.ok(!buildTask(input({ step: hook, prompt: 'Write notes.', stack: BUILD_STAGE })).includes('## Stack'));
  assert.ok(!buildTask(input({ step: hook, prompt })).includes('## Stack'));
});

test('a per-layer run names its layer and branch, on any step', () => {
  const layer = { k: 2, n: 3, title: 'Parser', branch: 'percolator/r1-l2' };
  const sentence = 'This run checks layer 2 of 3, "Parser", on branch percolator/r1-l2, which is checked out.';
  assert.ok(buildTask(input({ layer })).includes(`## Layer\n\n${sentence}\n\n## Task`));
  const hook = step({ id: 'test', stage: 'implement', role: 'hook', slotLast: false });
  assert.ok(buildTask(input({ step: hook, layer })).includes(sentence));
  assert.ok(!buildTask(input()).includes('## Layer'));
});

test('a non-stacking run\'s task is unchanged', () => {
  const rd = 'C:\\Users\\a b\\.percolator\\runs\\r1';
  const expected =
    '# Percolator task: implement (implement, attempt 1, round 2/3)\n\nYou are one node in a Percolator run. Work only on this task; do not start Percolator runs, open terminals or start agents outside your session. Percolator pushes the branch, opens the pull requests and posts its own comments on the tracker.\n\n' +
    '## Stage contract\n\nImplement the plan in the worktree and commit on the current branch. If the inputs include review findings, address them. Write a short summary of your changes to summary.md.\n\n' +
    '## Task\n\nCarry out the stage contract above.\n\n## Skills\n\nUse these skills: a, b.\n\n## Policies (binding)\n\nFollow every policy below.\n\n- /run/grounds/g/policy.md\n\n## Context (reference)\n\n- /run/grounds/g/ctx.md\n\n' +
    `## Inputs\n\n- plan (from plan): ${path.join(rd, 'steps/plan/1/outputs/plan.md')}\n- summary (from implement): ${path.join(rd, 'steps/implement/1/outputs/summary.md')}\n\n` +
    '## Workspace\n\nWorktree: C:\\Users\\a b\\wt (branch perc/7, base main).\n\n' +
    `## Outputs\n\nWrite each output as a Markdown file in ${rd}\\steps\\review\\2\\outputs, named <key>.md.\n\nSave supplementary files (full reports, logs) in ${rd}\\steps\\review\\2\\artifacts and link them from your outputs, never in a temp or scratch folder: that may be cleared.\n\nRequired: summary.md\n\n` +
    `## When you finish\n\nWrite ${rd}\\steps\\review\\2\\done.json last, as one JSON object: {"status":"pass"}, {"status":"fail"} (review findings, or the step failed) or {"status":"escalate","reason":"…"} when a person is needed. Questions only the owner can answer go in an escalation, {"status":"escalate","questions":["…","…"]}, and the answers come back to you in this terminal (if it has closed, this step runs again with them as input answers); the panel's Agree answers a question with the text after its last "Recommended:". Write done.json and every output with your file-writing tool, never through a shell command (echo, Set-Content, a heredoc): a shell can turn backslashes in Windows paths into other characters. Give paths in them relative to the run dir, with /, where you can. Then run: hc send herdr-1 "implement done"\n`;
  assert.equal(buildTask(input({ step: implementStep() })), expected);
});
