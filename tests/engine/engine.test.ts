import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { gateVerifyOf, graphFingerprint, runGraph, verifyRoundOf } from '../../src/engine/engine.ts';
import { answerFindings, answerQuestions, grantRound, newState } from '../../src/engine/state.ts';
import type { RunState } from '../../src/engine/state.ts';
import type { GraphFragment, Pipeline } from '../../src/config/schema.ts';
import { buildGraph } from '../../src/graph/build.ts';
import { mergeLayers, mergePipelines } from '../../src/graph/merge.ts';
import type { NodeOutcome } from '../../src/engine/runtime.ts';
import { ask, esc, fail, FakeRuntime, pass } from '../helpers/fake-runtime.ts';
import { gateItems } from '../../src/tracker/gate-items.ts';

const init = { runId: 'r1', ticket: 'T-1', profile: 'default', groundVersions: {} };

function graph(nodes: GraphFragment['nodes'] = {}, bindings: GraphFragment['bindings'] = {}) {
  return buildGraph(
    mergeLayers([
      {
        source: 'test',
        fragment: {
          bindings: {
            intake: { agent: 'claude' },
            groom: { agent: 'claude' },
            plan: [{ agent: 'claude' }, { agent: 'codex' }],
            implement: { agent: 'claude' },
            review: { agent: 'claude' },
            deliver: { builtin: 'github.open_pr' },
            ...bindings,
          },
          nodes,
        },
      },
    ]),
  );
}

/** save spy that keeps a snapshot of every saved state */
function saver() {
  const saved: RunState[] = [];
  const save = mock.fn(async (s: RunState) => {
    saved.push(structuredClone(s));
  });
  return { save, saved };
}

test('happy path completes and saves after every step', async () => {
  const g = graph();
  const before = structuredClone(g);
  const { save, saved } = saver();
  const rt = new FakeRuntime();
  const s = await runGraph(g, newState(init), { runtime: rt, save, now: () => 'T' });
  assert.equal(s.status, 'completed');
  assert.equal(save.mock.callCount(), g.steps.length);
  assert.equal(saved.at(-1)!.status, 'completed');
  assert.deepEqual(rt.calls, g.steps.map((x) => x.id));
  assert.deepEqual(saved.map((x) => x.cursor), g.steps.map((_, i) => i + 1));
  assert.deepEqual(s.history[0], { stepId: 'intake', attempt: 1, startedAt: 'T', endedAt: 'T', status: 'pass', outputs: { ticket: 'x' } });
  assert.equal(s.executed['implement'], 1);
  assert.deepEqual(g, before, 'graph is not mutated');
});

test('escalate pauses; resume re-runs that step and does not re-run completed ones', async () => {
  const g = graph();
  const { save, saved } = saver();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ 'plan.0': [esc('question')] }), save });
  assert.equal(s1.status, 'paused');
  assert.equal(s1.pausedReason, 'question');
  assert.equal(s1.cursor, g.steps.findIndex((x) => x.id === 'plan.0'));
  assert.equal(saved.at(-1)!.status, 'paused');
  assert.equal(s1.history.at(-1)!.status, 'escalate');
  const rt2 = new FakeRuntime();
  const s2 = await runGraph(g, { ...s1, status: 'running' }, { runtime: rt2, save });
  assert.equal(rt2.calls[0], 'plan.0');
  assert.ok(!rt2.calls.includes('intake'));
  assert.equal(s2.status, 'completed');
  assert.equal(s2.history.filter((h) => h.stepId === 'plan.0').at(-1)!.attempt, 2);
});

test('fail without a back-edge fails the run', async () => {
  const { save, saved } = saver();
  const s = await runGraph(graph(), newState(init), { runtime: new FakeRuntime({ 'plan.1': [{ status: 'fail', outputs: { plan: 'x' } }] }), save });
  assert.equal(s.status, 'failed');
  assert.equal(saved.at(-1)!.status, 'failed');
  assert.equal(s.history.at(-1)!.stepId, 'plan.1');
});

test('gate fail sends run back to groom', async () => {
  const rt = new FakeRuntime({ 'approve-groom': [{ status: 'fail', outputs: {}, reason: 'reject: tighten AC' }, pass()] });
  const s = await runGraph(graph(), newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.equal(rt.calls.filter((id) => id === 'groom').length, 2);
  assert.deepEqual(rt.calls.slice(0, 5), ['intake', 'groom', 'approve-groom', 'groom', 'approve-groom']);
  assert.equal(s.rounds['approve-groom'], 1);
});

test('qa on_fail back_to implement max 2 → pauses at cap', async () => {
  const g = graph({ qa: { before: 'deliver', kind: 'script', command: ['qa'], on_fail: { back_to: 'implement', max_rounds: 2 } } });
  const { save, saved } = saver();
  const rt = new FakeRuntime({ qa: [fail('q1'), fail('q2')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save });
  assert.equal(s.status, 'paused');
  assert.equal(s.pausedReason, 'cap: qa reached 2 rounds');
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 2);
  assert.ok(!rt.calls.includes('deliver'));
  assert.equal(s.cursor, g.steps.findIndex((x) => x.id === 'qa'));
  assert.equal(saved.at(-1)!.status, 'paused');
});

test('escalate with questions pauses and records them', async () => {
  const g = graph();
  const { save, saved } = saver();
  const s = await runGraph(g, newState(init), { runtime: new FakeRuntime({ 'plan.0': [ask('q1', 'q2')] }), save });
  assert.equal(s.status, 'paused');
  assert.equal(s.cursor, g.steps.findIndex((x) => x.id === 'plan.0'));
  assert.equal(s.pausedReason, 'questions: plan.0 asks 2');
  const asking = { kind: 'questions', stepId: 'plan.0', attempt: 1, items: ['q1', 'q2'] };
  assert.deepEqual(s.asking, asking);
  assert.deepEqual(saved.at(-1)!.asking, asking);
});

test('questions with a reason keep it in the paused reason', async () => {
  const outcome = { ...ask('q1'), reason: 'need the owner' };
  const s = await runGraph(graph(), newState(init), { runtime: new FakeRuntime({ 'plan.0': [outcome] }), save: saver().save });
  assert.equal(s.pausedReason, 'questions: plan.0 asks 1; need the owner');
});

test('answers reach only the re-run step', async () => {
  const g = graph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ 'plan.0': [ask('q1', 'q2')] }), save: saver().save });
  answerQuestions(s1, 'steps/plan.0/1/answers.md');
  s1.status = 'running';
  const rt = new FakeRuntime();
  const s2 = await runGraph(g, s1, { runtime: rt, save: saver().save });
  assert.equal(rt.calls[0], 'plan.0');
  assert.equal(rt.previous[0]!['plan.0']!['answers'], 'steps/plan.0/1/answers.md');
  assert.equal(rt.calls[1], 'plan.1');
  assert.ok(!('answers' in (rt.previous[1]!['plan.0'] ?? {})));
  assert.equal(s2.status, 'completed');
  assert.ok(!('answered' in s2));
  assert.ok(!('asking' in s2));
});

test('answers survive a contract retry of the answered step', async () => {
  const g = graph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ groom: [ask('q1')] }), save: saver().save });
  answerQuestions(s1, 'steps/groom/1/answers.md');
  s1.status = 'running';
  const rt = new FakeRuntime({ groom: [pass()] });
  const s2 = await runGraph(g, s1, { runtime: rt, save: saver().save });
  assert.deepEqual(rt.calls.slice(0, 2), ['groom', 'groom']);
  assert.equal(rt.previous[1]!['groom']!['answers'], 'steps/groom/1/answers.md');
  assert.equal(s2.status, 'completed');
  assert.ok(!('answered' in s2));
});

test('answers survive an escalate without questions until the step runs again', async () => {
  const g = graph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ groom: [ask('q1')] }), save: saver().save });
  answerQuestions(s1, 'steps/groom/1/answers.md');
  s1.status = 'running';
  const s2 = await runGraph(g, s1, { runtime: new FakeRuntime({ groom: [esc('timeout')] }), save: saver().save });
  assert.equal(s2.status, 'paused');
  assert.deepEqual(s2.answered, { groom: { answers: 'steps/groom/1/answers.md' } });
  const rt = new FakeRuntime();
  await runGraph(g, { ...s2, status: 'running' }, { runtime: rt, save: saver().save });
  assert.equal(rt.calls[0], 'groom');
  assert.equal(rt.previous[0]!['groom']!['answers'], 'steps/groom/1/answers.md');
});

test('new questions from the answered step keep its earlier answers until it finishes', async () => {
  const g = graph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ groom: [ask('q1')] }), save: saver().save });
  answerQuestions(s1, 'steps/groom/1/answers.md');
  s1.status = 'running';
  const s2 = await runGraph(g, s1, { runtime: new FakeRuntime({ groom: [ask('q2')] }), save: saver().save });
  assert.equal(s2.status, 'paused');
  assert.deepEqual(s2.answered, { groom: { answers: 'steps/groom/1/answers.md' } });
});

test('review fails at its cap → pauses asking about findings', async () => {
  const rt = new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3')] });
  const s = await runGraph(graph(), newState(init), { runtime: rt, save: saver().save });
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 3);
  assert.equal(s.status, 'paused');
  assert.equal(s.currentStep, 'review');
  assert.equal(s.pausedReason, 'findings: review reached 3 rounds');
  assert.deepEqual(s.asking, { kind: 'findings', stepId: 'review', attempt: 3, edgeId: 'review', findings: 'f3' });
  assert.ok(!rt.calls.includes('deliver'));
  assert.ok(!('unresolvedFindings' in s));
});

test('agreeing with some findings runs one more round with only those', async () => {
  const g = graph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3')] }), save: saver().save });
  answerFindings(s1, g, 'steps/review/3/agreed-findings.md');
  s1.status = 'running';
  const rt = new FakeRuntime({ review: [fail('f4')] });
  const s2 = await runGraph(g, structuredClone(s1), { runtime: rt, save: saver().save });
  assert.deepEqual(rt.calls, ['implement', 'review']);
  assert.equal(rt.previous[0]!['review']!['findings'], 'steps/review/3/agreed-findings.md');
  assert.equal(s2.status, 'paused');
  assert.deepEqual(s2.asking, { kind: 'findings', stepId: 'review', attempt: 4, edgeId: 'review', findings: 'f4' });
  const rt3 = new FakeRuntime();
  const s3 = await runGraph(g, structuredClone(s1), { runtime: rt3, save: saver().save });
  assert.deepEqual(rt3.calls, ['implement', 'review', 'deliver']);
  assert.equal(s3.status, 'completed');
});

test('agreeing with none moves past the stage', async () => {
  const g = graph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3')] }), save: saver().save });
  answerFindings(s1, g, undefined);
  s1.status = 'running';
  const rt = new FakeRuntime();
  const s2 = await runGraph(g, s1, { runtime: rt, save: saver().save });
  assert.deepEqual(rt.calls, ['deliver']);
  assert.equal(s2.unresolvedFindings, 'f3');
  assert.equal(s2.status, 'completed');
});

test('agreeing with none when the loop stage ends the graph completes the run', async () => {
  const full = graph();
  const end = full.steps.findIndex((x) => x.id === 'review') + 1;
  const g = { ...full, steps: full.steps.slice(0, end), exitSteps: [] };
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3')] }), save: saver().save });
  assert.equal(s1.status, 'paused');
  answerFindings(s1, g, undefined);
  s1.status = 'running';
  const rt = new FakeRuntime();
  const { save, saved } = saver();
  const s2 = await runGraph(g, s1, { runtime: rt, save });
  assert.deepEqual(rt.calls, []);
  assert.equal(s2.status, 'completed');
  assert.equal(saved.at(-1)!.status, 'completed');
});

test('review passes on round 2 → 2 implement runs, no unresolved findings', async () => {
  const st = newState(init);
  st.unresolvedFindings = 'stale';
  const rt = new FakeRuntime({ review: [fail('f1'), pass({ findings: '' })] });
  const s = await runGraph(graph(), st, { runtime: rt, save: saver().save });
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 2);
  assert.equal(s.unresolvedFindings, undefined);
  assert.ok(!('unresolvedFindings' in s));
  assert.equal(s.status, 'completed');
});

test('before:implement hook re-runs each round; once:true runs once', async () => {
  const g = graph({
    setup: { before: 'implement', kind: 'script', command: ['setup'], once: true },
    lint: { before: 'implement', kind: 'script', command: ['lint'] },
  });
  const rt = new FakeRuntime({ review: [fail('f1'), fail('f2'), pass({ findings: '' })] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.equal(rt.calls.filter((id) => id === 'lint').length, 3);
  assert.equal(rt.calls.filter((id) => id === 'setup').length, 1);
  assert.equal(s.executed['setup'], 1);
});

test('missing contract output retries once then pauses', async () => {
  const g = graph();
  const { save, saved } = saver();
  const rt = new FakeRuntime({ groom: [pass(), pass()] });
  const s = await runGraph(g, newState(init), { runtime: rt, save });
  assert.equal(s.status, 'paused');
  assert.equal(s.pausedReason, 'contract: groom missing groomed_ticket');
  assert.deepEqual(rt.calls, ['intake', 'groom', 'groom']);
  assert.deepEqual(
    s.history.filter((h) => h.stepId === 'groom').map((h) => [h.status, h.attempt]),
    [['contract_error', 1], ['contract_error', 2]],
  );
  assert.equal(s.cursor, g.steps.findIndex((x) => x.id === 'groom'));
  assert.equal(save.mock.callCount(), 3, 'contract_error records are saved too');
  assert.equal(saved.at(-1)!.status, 'paused');
});

test('contract retry that satisfies the contract continues', async () => {
  const rt = new FakeRuntime({ deliver: [pass({ url: 'nope' })] });
  const s = await runGraph(graph(), newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.deepEqual(
    s.history.filter((h) => h.stepId === 'deliver').map((h) => [h.status, h.attempt]),
    [['contract_error', 1], ['pass', 2]],
  );
});

test('only the last node of a slot carries the contract', async () => {
  const rt = new FakeRuntime({ 'plan.0': [pass()] });
  const s = await runGraph(graph(), newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.equal(rt.calls.filter((id) => id === 'plan.0').length, 1);
});

test('review fail without findings is a contract error, not a review round', async () => {
  const rt = new FakeRuntime({ review: [{ status: 'fail', outputs: {} }, pass({ findings: '' })] });
  const s = await runGraph(graph(), newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 1);
  assert.equal(s.rounds['review'], undefined);
  assert.deepEqual(s.history.filter((h) => h.stepId === 'review').map((h) => h.status), ['contract_error', 'pass']);
});

test('a failing slot step is not contract-checked (except review)', async () => {
  const g = graph({}, { implement: { agent: 'claude', on_fail: { back_to: 'plan', max_rounds: 2 } } });
  const rt = new FakeRuntime({ implement: [{ status: 'fail', outputs: {} }] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.equal(s.rounds['implement'], 1);
});

test('after:review hook runs every round, including failing ones', async () => {
  const g = graph({ audit: { after: 'review', agent: 'claude' } });
  const { save, saved } = saver();
  const rt = new FakeRuntime({ review: [fail('f1'), fail('f2'), pass({ findings: '' })] });
  const s = await runGraph(g, newState(init), { runtime: rt, save });
  assert.deepEqual(rt.calls.slice(rt.calls.indexOf('implement')), [
    'implement', 'review', 'audit',
    'implement', 'review', 'audit',
    'implement', 'review', 'audit',
    'deliver',
  ]);
  assert.equal(s.status, 'completed');
  assert.equal(s.pendingJump, undefined);
  // the save right after review's first fail records the pending jump
  const firstFail = saved.find((x) => x.history.at(-1)!.stepId === 'review')!;
  assert.deepEqual(firstFail.pendingJump, { edgeId: 'review', stepId: 'review', findings: 'f1' });
});

test('review cap with an after:review hook pauses on the hook with the last findings', async () => {
  const g = graph({ audit: { after: 'review', agent: 'claude' } });
  const rt = new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(rt.calls.filter((id) => id === 'audit').length, 3);
  assert.ok(!rt.calls.includes('deliver'));
  assert.equal(s.status, 'paused');
  assert.equal(s.currentStep, 'audit');
  assert.deepEqual(s.asking, { kind: 'findings', stepId: 'review', attempt: 3, edgeId: 'review', findings: 'f3' });
  assert.equal(s.pendingJump, undefined);
});

test('pause while a jump is pending: resume applies the jump', async () => {
  const g = graph({ audit: { after: 'review', agent: 'claude' } });
  const { save, saved } = saver();
  const rt1 = new FakeRuntime({ review: [fail('f1'), fail('f2')], audit: [pass(), esc('hold')] });
  const s1 = await runGraph(g, newState(init), { runtime: rt1, save });
  assert.equal(s1.status, 'paused');
  assert.equal(s1.pausedReason, 'hold');
  assert.deepEqual(saved.at(-1)!.pendingJump, { edgeId: 'review', stepId: 'review', findings: 'f2' });
  assert.equal(saved.at(-1)!.rounds['review'], 1);

  const rt2 = new FakeRuntime();
  const s2 = await runGraph(g, { ...structuredClone(saved.at(-1)!), status: 'running' }, { runtime: rt2, save });
  assert.deepEqual(rt2.calls, ['audit', 'implement', 'review', 'audit', 'deliver']);
  assert.equal(s2.rounds['review'], 2);
  assert.equal(s2.pendingJump, undefined);
  assert.equal(s2.status, 'completed');
});

test('a failing hook between trigger and jump takes precedence and clears the pending jump', async () => {
  const g = graph({ audit: { after: 'review', agent: 'claude', on_fail: { back_to: 'implement', max_rounds: 3 } } });
  const rt = new FakeRuntime({ review: [fail('f1')], audit: [fail('a1')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 2);
  assert.equal(s.rounds['audit'], 1);
  assert.equal(s.rounds['review'], undefined, 'review round was not counted');
  assert.equal(s.pendingJump, undefined);
});

test('a failing hook without an edge between trigger and jump fails the run', async () => {
  const g = graph({ audit: { after: 'review', agent: 'claude' } });
  const rt = new FakeRuntime({ review: [fail('f1')], audit: [{ status: 'fail', outputs: {} }] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'failed');
  assert.equal(s.history.at(-1)!.stepId, 'audit');
});

test('an outer qa round gives review a fresh loop', async () => {
  const g = graph({ qa: { before: 'deliver', kind: 'script', command: ['qa'], on_fail: { back_to: 'implement', max_rounds: 2 } } });
  const findings = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'];
  const rt = new FakeRuntime({ review: findings.map(fail), qa: [fail('q1'), pass()] });
  let s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.asking?.kind === 'findings' && s.asking.findings, 'f3');
  answerFindings(s, g, undefined);
  s.status = 'running';
  s = await runGraph(g, s, { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.asking?.kind === 'findings' && s.asking.findings, 'f6');
  assert.ok(!rt.calls.includes('deliver'));
  answerFindings(s, g, undefined);
  s.status = 'running';
  s = await runGraph(g, s, { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.equal(rt.calls.filter((id) => id === 'review').length, 6, 'review capped at 3 in each qa round');
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 6);
  assert.equal(s.unresolvedFindings, 'f6');
  assert.equal(s.rounds['qa'], 1);
  assert.equal(s.rounds['review'], 3);
});

test('ctx.round is the round of the innermost loop containing the step', async () => {
  const g = graph({
    audit: { after: 'review', agent: 'claude' },
    qa: { before: 'deliver', kind: 'script', command: ['qa'], on_fail: { back_to: 'implement', max_rounds: 2 } },
  });
  const rt = new FakeRuntime({ review: [fail('f1'), fail('f2'), pass({ findings: '' })], qa: [fail('q1')] });
  await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.deepEqual(rt.roundsOf('implement'), [1, 2, 3, 1]);
  assert.deepEqual(rt.roundsOf('audit'), [1, 2, 3, 1]);
  assert.deepEqual(rt.roundsOf('qa'), [1, 2]);
  assert.deepEqual(rt.roundsOf('groom'), [1]);
  assert.deepEqual(rt.roundsOf('deliver'), [1]);
});

test('ctx.loops lists the enclosing loops outermost first', async () => {
  const g = graph({ check: { after: 'implement', kind: 'script', command: ['check'], on_fail: { back_to: 'implement', max_rounds: 2 } } });
  const rt = new FakeRuntime({ review: [fail('f1'), pass({ findings: '' })], check: [pass(), fail('c1'), pass()] });
  await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  const review = (round: number) => ({ from: 'review', round, maxRounds: 3, granted: 0 });
  const check = (round: number) => ({ from: 'check', round, maxRounds: 2, granted: 0 });
  assert.deepEqual(rt.loopsOf('implement'), [
    [review(1), check(1)],
    [review(2), check(1)],
    [review(2), check(2)],
  ]);
  assert.deepEqual(rt.loopsOf('intake'), [[]]);
});

test('a granted round past the cap counts as round 4, then 5', async () => {
  const g = graph();
  const rt = new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3'), fail('f4'), fail('f5')] });
  let s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  for (let i = 0; i < 2; i++) {
    answerFindings(s, g, 'f');
    s.status = 'running';
    s = await runGraph(g, s, { runtime: rt, save: saver().save });
  }
  assert.equal(s.status, 'paused');
  const loops = rt.loopsOf('review').map((l) => l.map(({ round, granted }) => ({ round, granted })));
  assert.deepEqual(loops, [1, 2, 3, 4, 5].map((round) => [{ round, granted: Math.max(round - 3, 0) }]));
  assert.deepEqual(rt.roundsOf('review'), [1, 2, 3, 3, 3]);
});

test('a granted round saves the step it jumps back to before running it', async () => {
  const g = graph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3')] }), save: saver().save });
  answerFindings(s1, g, 'f');
  s1.status = 'running';
  const { save, saved } = saver();
  const seen: { stepId: string; currentStep: string | undefined }[] = [];
  const rt = new FakeRuntime();
  const execute = rt.executeStep.bind(rt);
  rt.executeStep = async (step, ctx) => {
    seen.push({ stepId: step.id, currentStep: saved.at(-1)?.currentStep });
    return execute(step, ctx);
  };
  await runGraph(g, s1, { runtime: rt, save });
  assert.deepEqual(seen[0], { stepId: 'implement', currentStep: 'implement' });
});

test('ctx.previousOutputs holds the latest outputs per step', async () => {
  const rt = new FakeRuntime({
    implement: [pass({ summary: 's1' }), pass({ summary: 's2' })],
    review: [fail('f1'), { status: 'fail', outputs: {} }, pass({ findings: '' })],
  });
  await runGraph(graph(), newState(init), { runtime: rt, save: saver().save });
  assert.deepEqual(rt.previous[0], {});
  const implementCalls = rt.calls.flatMap((id, i) => (id === 'implement' ? [i] : []));
  assert.deepEqual(rt.previous[implementCalls[0]!]!['plan.1'], { plan: 'x' });
  const lastReviewCall = rt.calls.lastIndexOf('review');
  // the contract_error record does not replace the last valid review outputs
  assert.deepEqual(rt.previous[lastReviewCall]!['review'], { findings: 'f1' });
  assert.deepEqual(rt.previous[lastReviewCall]!['implement'], { summary: 's2' });
});

test('escalate without a reason names the step', async () => {
  const s = await runGraph(graph(), newState(init), { runtime: new FakeRuntime({ groom: [{ status: 'escalate', outputs: {} }] }), save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.pausedReason, 'escalate: groom');
});

test('a skipped once:true hook at the jump point still applies the pending jump', async () => {
  const g = graph({ audit: { after: 'review', agent: 'claude', once: true } });
  const rt = new FakeRuntime({ review: [fail('f1'), fail('f2'), pass({ findings: '' })] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 3);
  assert.equal(rt.calls.filter((id) => id === 'audit').length, 1);
  assert.equal(s.pendingJump, undefined);
  assert.equal(s.status, 'completed');
});

test('once hook escalate → resume re-runs it', async () => {
  const g = graph({ chk: { before: 'deliver', kind: 'script', command: ['chk'], once: true } });
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ chk: [esc('hold')] }), save: saver().save });
  assert.equal(s1.status, 'paused');
  const rt2 = new FakeRuntime();
  const s2 = await runGraph(g, { ...s1, status: 'running' }, { runtime: rt2, save: saver().save });
  assert.deepEqual(rt2.calls, ['chk', 'deliver']);
  assert.equal(s2.status, 'completed');
});

test('once hook with on_fail is re-run until it passes or hits its cap', async () => {
  const g = graph({ chk: { before: 'deliver', kind: 'script', command: ['chk'], once: true, on_fail: { back_to: 'implement', max_rounds: 3 } } });
  const rt1 = new FakeRuntime({ chk: [fail('c1'), pass()] });
  const s1 = await runGraph(g, newState(init), { runtime: rt1, save: saver().save });
  assert.equal(rt1.calls.filter((id) => id === 'chk').length, 2);
  assert.equal(s1.status, 'completed');

  const rt2 = new FakeRuntime({ chk: [fail('c1'), fail('c2'), fail('c3')] });
  const s2 = await runGraph(g, newState(init), { runtime: rt2, save: saver().save });
  assert.equal(rt2.calls.filter((id) => id === 'chk').length, 3);
  assert.equal(s2.status, 'paused');
  assert.match(s2.pausedReason!, /^cap: chk /);
});

test('review escalating without findings pauses with its reason, not a contract error', async () => {
  const rt = new FakeRuntime({ review: [esc('need the owner')] });
  const s = await runGraph(graph(), newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.pausedReason, 'need the owner');
  assert.equal(rt.calls.filter((id) => id === 'review').length, 1);
  assert.equal(s.history.at(-1)!.status, 'escalate');
});

test('resuming at a qa cap and failing again keeps the counter and message at the cap', async () => {
  const g = graph({ qa: { before: 'deliver', kind: 'script', command: ['qa'], on_fail: { back_to: 'implement', max_rounds: 2 } } });
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ qa: [fail('q1'), fail('q2')] }), save: saver().save });
  assert.equal(s1.pausedReason, 'cap: qa reached 2 rounds');
  const rt2 = new FakeRuntime({ qa: [fail('q3')] });
  const s2 = await runGraph(g, { ...s1, status: 'running' }, { runtime: rt2, save: saver().save });
  assert.deepEqual(rt2.calls, ['qa']);
  assert.equal(s2.status, 'paused');
  assert.equal(s2.pausedReason, 'cap: qa reached 2 rounds');
  assert.equal(s2.rounds['qa'], 2);
});

test('a resumed run that completes has no pausedReason', async () => {
  const s1 = await runGraph(graph(), newState(init), { runtime: new FakeRuntime({ groom: [esc('question')] }), save: saver().save });
  assert.equal(s1.pausedReason, 'question');
  const s2 = await runGraph(graph(), { ...s1, status: 'running' }, { runtime: new FakeRuntime(), save: saver().save });
  assert.equal(s2.status, 'completed');
  assert.ok(!('pausedReason' in s2));
});

test('a contract key that is present but not a string is a contract error', async () => {
  const bad = { status: 'fail', outputs: { findings: undefined as unknown as string } } as const;
  const rt = new FakeRuntime({ review: [bad, bad] });
  const s = await runGraph(graph(), newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.pausedReason, 'contract: review missing findings');
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 1);
});

test('a runtime mutating previousOutputs cannot change history', async () => {
  const inner = new FakeRuntime();
  const runtime = {
    async executeStep(step: Parameters<FakeRuntime['executeStep']>[0], ctx: Parameters<FakeRuntime['executeStep']>[1]) {
      const prev = ctx.previousOutputs['intake'];
      if (prev) prev['ticket'] = 'tampered';
      return inner.executeStep(step, ctx);
    },
  };
  const s = await runGraph(graph(), newState(init), { runtime, save: saver().save });
  assert.equal(s.history[0]!.outputs['ticket'], 'x');
});

test('a new run records the graph fingerprint, and resuming against the same graph works', async () => {
  const { save, saved } = saver();
  const rt = new FakeRuntime({ implement: [esc('stuck')] });
  const s = await runGraph(graph(), newState(init), { runtime: rt, save });
  assert.match(s.graphFingerprint!, /^[0-9a-f]{64}$/);
  assert.equal(saved[0]!.graphFingerprint, s.graphFingerprint);
  s.status = 'running';
  const done = await runGraph(graph(), s, { runtime: new FakeRuntime(), save });
  assert.equal(done.status, 'completed');
});

test('resuming against a changed graph throws before running anything', async () => {
  const { save } = saver();
  const s = await runGraph(graph(), newState(init), { runtime: new FakeRuntime({ implement: [esc('stuck')] }), save });
  s.status = 'running';
  const before = structuredClone(s);
  const changed = graph({ lint: { before: 'implement', kind: 'script', command: ['lint'] } });
  const rt = new FakeRuntime();
  const save2 = mock.fn(async () => {});
  await assert.rejects(
    runGraph(changed, s, { runtime: rt, save: save2 }),
    (e: Error) => {
      assert.equal(
        e.message,
        'run state was recorded against a different graph (its config or the Percolator version changed since this run started); start a new run',
      );
      return true;
    },
  );
  assert.deepEqual(rt.calls, []);
  assert.equal(save2.mock.callCount(), 0);
  assert.deepEqual(s, before);
});

test('a pending jump for a back-edge not in the graph is a clear error', async () => {
  const s = newState(init);
  s.cursor = 3;
  s.pendingJump = { edgeId: 'nope', stepId: 'nope' };
  const rt = new FakeRuntime();
  await assert.rejects(runGraph(graph(), s, { runtime: rt, save: async () => {} }), (e: Error) => {
    assert.ok(!(e instanceof TypeError));
    assert.equal(e.message, 'run state has a pending jump on back-edge "nope", which is not in this graph');
    return true;
  });
  assert.deepEqual(rt.calls, []);
});

const twoReviewers = { review: [{ agent: 'claude' }, { agent: 'codex' }] };

test('a fail on a non-last review node loops back to implement after the rest of review runs', async () => {
  const g = graph({}, twoReviewers);
  const { save, saved } = saver();
  const rt = new FakeRuntime({ 'review.0': [fail('f1'), pass()] });
  const s = await runGraph(g, newState(init), { runtime: rt, save });
  assert.deepEqual(rt.calls.slice(rt.calls.indexOf('review.0')), ['review.0', 'review.1', 'implement', 'review.0', 'review.1', 'deliver']);
  assert.equal(s.status, 'completed');
  assert.equal(s.rounds['review.1'], 1);
  assert.equal(s.pendingJump, undefined);
  assert.equal(s.unresolvedFindings, undefined);
  const firstFail = saved.find((x) => x.history.at(-1)!.stepId === 'review.0')!;
  assert.deepEqual(firstFail.pendingJump, { edgeId: 'review.1', stepId: 'review.0', findings: 'f1' });
});

test('non-last review fails every round → pauses asking about its findings', async () => {
  const g = graph({}, twoReviewers);
  const rt = new FakeRuntime({ 'review.0': [fail('f'), fail('f'), fail('f')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.deepEqual(s.asking, { kind: 'findings', stepId: 'review.0', attempt: 3, edgeId: 'review.1', findings: 'f' });
  assert.equal(s.currentStep, 'review.1');
  assert.equal(s.rounds['review.1'], 3);
  assert.equal(rt.calls.filter((id) => id === 'review.1').length, 3);
  assert.ok(!rt.calls.includes('deliver'));
});

test('findings from a pending jump name the step that failed', async () => {
  const g = graph({}, twoReviewers);
  const rt = new FakeRuntime({ 'review.1': [fail('b1'), fail('b2')], 'review.0': [pass(), pass(), fail('a3')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.asking?.stepId, 'review.0');
  assert.equal(s.asking?.kind === 'findings' && s.asking.findings, 'a3');
});

test('both review nodes failing count one round, and the last findings win', async () => {
  const g = graph({}, twoReviewers);
  const rt = new FakeRuntime({ 'review.0': [fail('a1'), fail('a2'), fail('a3')], 'review.1': [fail('b1'), fail('b2'), fail('b3')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.rounds['review.1'], 3);
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 3);
  assert.ok(!rt.calls.includes('deliver'));
  assert.deepEqual(s.asking, {
    kind: 'findings',
    stepId: 'review.1',
    attempt: 3,
    edgeId: 'review.1',
    findings: 'b3',
    also: [{ stepId: 'review.0', attempt: 3, findings: 'a3' }],
  });
  assert.equal(s.pendingJump, undefined);
});

test('at the cap, a review slot that passed in the last round is not asked about', async () => {
  const g = graph({}, twoReviewers);
  const rt = new FakeRuntime({ 'review.0': [fail('a1'), fail('a2'), pass({ findings: '' })], 'review.1': [fail('b1'), fail('b2'), fail('b3')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.deepEqual(s.asking, { kind: 'findings', stepId: 'review.1', attempt: 3, edgeId: 'review.1', findings: 'b3' });
});

test('agreeing with findings of two failing reviewers overrides both in the extra round', async () => {
  const g = graph({}, twoReviewers);
  const rt = new FakeRuntime({ 'review.0': [fail('a1'), fail('a2'), fail('a3')], 'review.1': [fail('b1'), fail('b2'), fail('b3')] });
  const s1 = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  answerFindings(s1, g, { 'review.0': 'steps/review.0/3/agreed-findings.md', 'review.1': 'steps/review.1/3/agreed-findings.md' });
  s1.status = 'running';
  const rt2 = new FakeRuntime();
  await runGraph(g, s1, { runtime: rt2, save: saver().save });
  assert.equal(rt2.calls[0], 'implement');
  assert.equal(rt2.previous[0]!['review.0']!['findings'], 'steps/review.0/3/agreed-findings.md');
  assert.equal(rt2.previous[0]!['review.1']!['findings'], 'steps/review.1/3/agreed-findings.md');
});

test('a later non-last review fail overwrites the pending findings', async () => {
  const g = graph({}, { review: [{ agent: 'claude' }, { agent: 'codex' }, { agent: 'claude' }] });
  const { save, saved } = saver();
  const rt = new FakeRuntime({ 'review.0': [fail('a1')], 'review.1': [fail('b1')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save });
  const second = saved.find((x) => x.history.at(-1)!.stepId === 'review.1')!;
  assert.deepEqual(second.pendingJump, { edgeId: 'review.2', stepId: 'review.1', findings: 'b1' });
  assert.equal(s.rounds['review.2'], 1);
  assert.equal(s.status, 'completed');
});

test('ctx.round is clamped at a cap on resume', async () => {
  const g = graph({ qa: { before: 'deliver', kind: 'script', command: ['qa'], on_fail: { back_to: 'implement', max_rounds: 2 } } });
  const rt1 = new FakeRuntime({ qa: [fail('q1'), fail('q2')] });
  const s1 = await runGraph(g, newState(init), { runtime: rt1, save: saver().save });
  assert.equal(s1.pausedReason, 'cap: qa reached 2 rounds');
  const rt2 = new FakeRuntime({ qa: [fail('q3')] });
  await runGraph(g, { ...s1, status: 'running' }, { runtime: rt2, save: saver().save });
  assert.deepEqual(rt1.roundsOf('qa'), [1, 2]);
  assert.deepEqual(rt2.roundsOf('qa'), [2]);
  assert.deepEqual(rt1.maxRoundsOf('qa'), [2, 2]);
  assert.deepEqual(rt2.maxRoundsOf('qa'), [2]);
});

test('ctx.maxRounds is 1 outside any loop and the review cap inside review', async () => {
  const rt = new FakeRuntime();
  await runGraph(graph({}, { review: { agent: 'claude', max_rounds: 4 } }), newState(init), { runtime: rt, save: saver().save });
  assert.deepEqual(rt.maxRoundsOf('intake'), [1]);
  assert.deepEqual(rt.maxRoundsOf('review'), [4]);
  assert.deepEqual(rt.maxRoundsOf('deliver'), [1]);
});

test('a pending jump without stepId (older state) is triggered by its edge step', async () => {
  const g = graph({ audit: { after: 'review', agent: 'claude' } });
  const s = newState(init);
  s.cursor = g.steps.findIndex((x) => x.id === 'audit');
  s.pendingJump = { edgeId: 'review', findings: 'f1' } as RunState['pendingJump'];
  const rt = new FakeRuntime();
  const out = await runGraph(g, s, { runtime: rt, save: saver().save });
  assert.deepEqual(rt.calls, ['audit', 'implement', 'review', 'audit', 'deliver']);
  assert.equal(out.rounds['review'], 1);
  assert.equal(out.status, 'completed');
});

const qaGraph = () =>
  graph({ qa: { before: 'deliver', kind: 'script', command: ['qa'], on_fail: { back_to: 'implement', max_rounds: 2 } } });

test('a cap pause records pausedCap and currentStep', async () => {
  const s = await runGraph(qaGraph(), newState(init), { runtime: new FakeRuntime({ qa: [fail('q1'), fail('q2')] }), save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.pausedCap, 'qa');
  assert.equal(s.currentStep, 'qa');
});

test('currentStep follows the cursor and is absent on a completed run', async () => {
  const { save, saved } = saver();
  const s = await runGraph(graph(), newState(init), { runtime: new FakeRuntime({}), save });
  assert.equal(s.status, 'completed');
  assert.ok(!('currentStep' in s));
  assert.ok(!('currentStep' in saved.at(-1)!));
  assert.equal(saved[0]!.currentStep, 'groom');
});

test('grantRound lets exactly one more round run', async () => {
  const g = qaGraph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ qa: [fail('q1'), fail('q2')] }), save: saver().save });
  assert.equal(grantRound(s1), 'qa');
  assert.equal(s1.rounds['qa'], 1);
  assert.ok(!('pausedCap' in s1));
  assert.equal(s1.grantedRound, 'qa');
  s1.status = 'running';
  const rt2 = new FakeRuntime({ qa: [fail('q3'), fail('q4')] });
  const s2 = await runGraph(g, s1, { runtime: rt2, save: saver().save });
  assert.deepEqual(rt2.calls, ['implement', 'review', 'qa']);
  assert.ok(!('grantedRound' in s2));
  assert.equal(s2.status, 'paused');
  assert.equal(s2.pausedCap, 'qa');
  assert.equal(s2.pausedReason, 'cap: qa reached 2 rounds');
});

test('grantRound is a no-op without a cap pause', async () => {
  const s = await runGraph(graph(), newState(init), { runtime: new FakeRuntime({ groom: [esc('question')] }), save: saver().save });
  const before = structuredClone(s);
  assert.equal(grantRound(s), undefined);
  assert.deepEqual(s, before);
});

test('resuming a cap pause without a grant re-runs the cap step and clears pausedCap', async () => {
  const g = qaGraph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ qa: [fail('q1'), fail('q2')] }), save: saver().save });
  s1.status = 'running';
  const s2 = await runGraph(g, s1, { runtime: new FakeRuntime({}), save: saver().save });
  assert.equal(s2.status, 'completed');
  assert.ok(!('pausedCap' in s2));
});

test('graphFingerprint is exported and stable', () => {
  assert.equal(graphFingerprint(qaGraph()), graphFingerprint(qaGraph()));
});

test('a granted jump voids a pending jump it overtakes', async () => {
  const g = graph({ audit: { after: 'review', agent: 'claude', on_fail: { back_to: 'review', max_rounds: 1 } } });
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ review: [fail('f')], audit: [fail('a')] }), save: saver().save });
  assert.equal(s1.pausedCap, 'audit');
  assert.ok(s1.pendingJump, 'the review fail is still pending');
  grantRound(s1);
  s1.status = 'running';
  const rt2 = new FakeRuntime();
  const s2 = await runGraph(g, s1, { runtime: rt2, save: saver().save });
  assert.deepEqual(rt2.calls, ['review', 'audit', 'deliver']);
  assert.equal(s2.status, 'completed');
  assert.ok(!s2.pendingJump);
  assert.equal(s2.rounds['review'] ?? 0, 0, 'no review round consumed');
});

test('a granted round on a back-edge not in the graph is a clear error', async () => {
  const s = newState(init);
  s.grantedRound = 'nope';
  await assert.rejects(runGraph(graph(), s, { runtime: new FakeRuntime(), save: async () => {} }), (e: Error) => {
    assert.equal(e.message, 'run state has a granted round on back-edge "nope", which is not in this graph');
    return true;
  });
});

// ---- pipelines ----

/** A hotfix pipeline graph; `over` replaces header keys and adds bindings. */
function hotfix(over: Partial<Pipeline> = {}) {
  const p: Pipeline = {
    stages: ['intake', 'reproduce', 'fix', 'review', 'deliver'],
    outputs: { reproduce: ['failing_test'] },
    exit: 'pr',
    ...over,
    bindings: { reproduce: { agent: 'claude' }, fix: { agent: 'claude' }, review: { agent: 'claude' }, ...over.bindings },
  };
  return buildGraph(mergePipelines([{ source: 'test', fragment: { pipelines: { hotfix: p } } }]).hotfix!);
}

test("engine checks a custom stage's required outputs", async () => {
  const g = hotfix();
  assert.deepEqual(g.contracts['reproduce'], ['failing_test']);
  const rt = new FakeRuntime({ reproduce: [pass(), pass()] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.pausedReason, 'contract: reproduce missing failing_test');
  assert.deepEqual(s.history.filter((h) => h.stepId === 'reproduce').map((h) => h.status), ['contract_error', 'contract_error']);
});

test('a looped custom stage is checked on fail too', async () => {
  const g = hotfix({ outputs: { reproduce: ['failing_test'], fix: ['patch'] }, bindings: { fix: { agent: 'claude', max_rounds: 2 } } });
  assert.ok(g.loopStages.includes('fix'));
  const rt = new FakeRuntime({ fix: [{ status: 'fail', outputs: {} }, pass({ patch: 'x' })] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.deepEqual(s.history.filter((h) => h.stepId === 'fix').map((h) => h.status), ['contract_error', 'pass']);
  assert.equal(s.rounds['fix'], undefined);
});

test('a looped custom stage that passes clears unresolved findings', async () => {
  const g = hotfix({ stages: ['intake', 'reproduce', 'fix', 'deliver'], bindings: { fix: { agent: 'claude', max_rounds: 2 } } });
  const st = newState(init);
  st.unresolvedFindings = 'stale';
  const s = await runGraph(g, st, { runtime: new FakeRuntime(), save: saver().save });
  assert.equal(s.status, 'completed');
  assert.ok(!('unresolvedFindings' in s));
});

test("a failed step's reason is kept in failedReason", async () => {
  const s = await runGraph(graph(), newState(init), {
    runtime: new FakeRuntime({ 'plan.1': [{ status: 'fail', outputs: {}, reason: 'exit code 1' }] }),
    save: saver().save,
  });
  assert.equal(s.status, 'failed');
  assert.equal(s.failedReason, 'exit code 1');
  const t = await runGraph(graph(), newState(init), { runtime: new FakeRuntime({ 'plan.1': [{ status: 'fail', outputs: {} }] }), save: saver().save });
  assert.equal(t.status, 'failed');
  assert.ok(!('failedReason' in t));
});

test('a rejected gate before review goes back to implement without running review that round', async () => {
  const g = graph({ 'approve-x': { kind: 'gate', before: 'review' } });
  const rejected = { status: 'fail' as const, outputs: { findings: 'f' } };
  const rt = new FakeRuntime({ 'approve-x': [rejected] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  const review = g.steps.find((x) => x.role === 'slot' && x.stage === 'review')!.id;
  const implement = g.steps.find((x) => x.role === 'slot' && x.stage === 'implement')!.id;
  assert.deepEqual(
    rt.calls.filter((id) => [implement, 'approve-x', review].includes(id)),
    [implement, 'approve-x', implement, 'approve-x', review],
  );
});

test('implicit gate edge escalates at its cap', async () => {
  const g = graph({ 'approve-plan': { kind: 'gate', after: 'plan' } });
  const rejected = { status: 'fail' as const, outputs: { findings: 'f' } };
  const rt = new FakeRuntime({ 'approve-plan': [rejected, rejected, rejected] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.pausedReason, 'cap: approve-plan reached 3 rounds');
  assert.equal(s.pausedCap, 'approve-plan');
  assert.equal(rt.calls.filter((id) => id === 'plan.0').length, 3);
  assert.equal(s.cursor, g.steps.findIndex((x) => x.id === 'approve-plan'));
  assert.ok(!('failedReason' in s));
});

test('a round granted at a findings cap is a verify round for the stage steps', async () => {
  const g = graph();
  const rt = new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3'), fail('f4'), fail('f5')] });
  let s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  for (let i = 0; i < 2; i++) {
    answerFindings(s, g, 'f');
    s.status = 'running';
    s = await runGraph(g, s, { runtime: rt, save: saver().save });
  }
  assert.deepEqual(rt.verifyOf('review'), [undefined, undefined, undefined, { edgeId: 'review', round: 4, maxRounds: 3 }, { edgeId: 'review', round: 5, maxRounds: 3 }]);
  assert.deepEqual(rt.verifyOf('implement'), [undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual(
    s.history.filter((h) => h.stepId === 'review').map((h) => h.verifyRound),
    [undefined, undefined, undefined, 4, 5],
  );
  assert.ok(!s.history.filter((h) => h.stepId === 'review').slice(0, 3).some((h) => 'verifyRound' in h));
});

test('a round granted on an on_fail cap is not a verify round', async () => {
  const g = qaGraph();
  const s1 = await runGraph(g, newState(init), { runtime: new FakeRuntime({ qa: [fail('q1'), fail('q2')] }), save: saver().save });
  grantRound(s1);
  s1.status = 'running';
  const rt = new FakeRuntime({ qa: [fail('q3')] });
  const s2 = await runGraph(g, s1, { runtime: rt, save: saver().save });
  assert.deepEqual(rt.calls, ['implement', 'review', 'qa']);
  assert.deepEqual(rt.verifyOf('qa'), [undefined]);
  assert.deepEqual(rt.verifyOf('review'), [undefined]);
  assert.ok(!s2.history.some((h) => 'verifyRound' in h));
});

test('verifyRoundOf ignores a slot step whose fail routes to an escalating edge with granted rounds', () => {
  const g = qaGraph();
  const routed = { ...g, failRoutes: { ...g.failRoutes, review: 'qa' } };
  const s = newState(init);
  s.granted = { qa: 1 };
  const review = g.steps.find((x) => x.id === 'review')!;
  assert.equal(verifyRoundOf(routed, s, review), undefined);
  s.granted = { review: 1 };
  assert.deepEqual(verifyRoundOf(g, s, review), { edgeId: 'review', round: 4, maxRounds: 3 });
});

test('notes from a verify round are not offered as findings at the cap', async () => {
  const g = graph();
  let s = await runGraph(g, newState(init), { runtime: new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3')] }), save: saver().save });
  answerFindings(s, g, 'f');
  s.status = 'running';
  const rt = new FakeRuntime({ review: [{ status: 'fail', outputs: { findings: 'f4', notes: 'n4' } }] });
  s = await runGraph(g, s, { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.asking?.kind === 'findings' && s.asking.findings, 'f4');
  assert.ok(!JSON.stringify(s.asking).includes('n4'));
});

test('a verify round ends when an enclosing loop jumps back', async () => {
  const g = qaGraph();
  const rt = new FakeRuntime({ review: [fail('f1'), fail('f2'), fail('f3'), pass({ findings: '' }), pass({ findings: '' })], qa: [fail('q1')] });
  let s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  answerFindings(s, g, 'f');
  s.status = 'running';
  s = await runGraph(g, s, { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.deepEqual(rt.verifyOf('review'), [undefined, undefined, undefined, { edgeId: 'review', round: 4, maxRounds: 3 }, undefined]);
});

// ---- when guards ----

/** reads run-dir-relative outputs from `files`; a path not in it is gone */
const reader = (files: Record<string, string>) => async (rel: string) => {
  const text = files[rel];
  if (text === undefined) throw new Error(`ENOENT: ${rel}`);
  return text;
};

test('a hook whose guard is false is recorded skipped and not run', async () => {
  const g = graph({ audit: { command: ['x'], after: 'plan', when: { output: 'never' } } });
  const rt = new FakeRuntime();
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save, now: () => 'T' });
  assert.equal(s.status, 'completed');
  assert.ok(!rt.calls.includes('audit'));
  assert.deepEqual(s.history.find((h) => h.stepId === 'audit'), {
    stepId: 'audit',
    attempt: 1,
    status: 'skipped',
    outputs: {},
    skipReason: 'output never was not written',
    startedAt: 'T',
    endedAt: 'T',
  });
});

test('a guard reads the latest output of a step that ran', async () => {
  const g = graph({ audit: { command: ['x'], after: 'plan', when: { output: 'outcome', is: 'reproduced' } } });
  const rt = new FakeRuntime({ 'plan.1': [pass({ plan: 'p/plan.md', outcome: 'p/outcome.md' })] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save, readOutput: reader({ 'p/outcome.md': 'reproduced\n' }) });
  assert.equal(s.status, 'completed');
  assert.ok(rt.calls.includes('audit'));
  const other = new FakeRuntime({ 'plan.1': [pass({ plan: 'p/plan.md', outcome: 'p/outcome.md' })] });
  const s2 = await runGraph(g, newState(init), { runtime: other, save: saver().save, readOutput: reader({ 'p/outcome.md': 'flaky' }) });
  assert.ok(!other.calls.includes('audit'));
  assert.equal(s2.history.find((h) => h.stepId === 'audit')!.skipReason, 'outcome is "flaky", needs "reproduced"');
  // an output whose file is gone reads as ''
  const gone = new FakeRuntime({ 'plan.1': [pass({ plan: 'p/plan.md', outcome: 'p/outcome.md' })] });
  const s3 = await runGraph(g, newState(init), { runtime: gone, save: saver().save, readOutput: reader({}) });
  assert.equal(s3.history.find((h) => h.stepId === 'audit')!.skipReason, 'outcome is "", needs "reproduced"');
});

test('a guard reads the latest step to write the key, and the owner answers override it', async () => {
  const g = graph({ audit: { command: ['x'], after: 'plan', when: { output: 'verdict', is: 'go' } } });
  const files = { 'a/v.md': 'go', 'b/v.md': 'stop', 'ans/v.md': 'go' };
  // plan.1 wrote it after plan.0: the later one decides
  const later = new FakeRuntime({ 'plan.0': [pass({ verdict: 'a/v.md' })], 'plan.1': [pass({ plan: 'p', verdict: 'b/v.md' })] });
  await runGraph(g, newState(init), { runtime: later, save: saver().save, readOutput: reader(files) });
  assert.ok(!later.calls.includes('audit'));
  // the owner's answer to plan.1 (as a findings answer stays until the step runs again) overrides what it wrote
  const st = newState(init);
  st.history.push({ stepId: 'plan.1', attempt: 1, startedAt: 'T', endedAt: 'T', status: 'pass', outputs: { plan: 'p', verdict: 'b/v.md' } });
  st.answered = { 'plan.1': { verdict: 'ans/v.md' } };
  st.cursor = g.steps.findIndex((x) => x.id === 'audit');
  const rt = new FakeRuntime();
  await runGraph(g, st, { runtime: rt, save: saver().save, readOutput: reader(files) });
  assert.equal(rt.calls[0], 'audit');
});

test('a guarded step that escalated runs again on resume, without its guard decided again', async () => {
  const g = graph({ audit: { command: ['x'], after: 'plan', when: { output: 'outcome', is: 'reproduced' } } });
  const files: Record<string, string> = { 'p/outcome.md': 'reproduced' };
  const rt = new FakeRuntime({ 'plan.1': [pass({ plan: 'p/plan.md', outcome: 'p/outcome.md' })], audit: [esc('flaky network')] });
  const s1 = await runGraph(g, newState(init), { runtime: rt, save: saver().save, readOutput: reader(files) });
  assert.equal(s1.status, 'paused');
  assert.equal(s1.history.at(-1)!.stepId, 'audit');
  // the output its guard reads changes: deciding again would skip it
  files['p/outcome.md'] = 'flaky';
  const rt2 = new FakeRuntime();
  const s2 = await runGraph(g, { ...s1, status: 'running' }, { runtime: rt2, save: saver().save, readOutput: reader(files) });
  assert.equal(rt2.calls[0], 'audit');
  assert.ok(!s2.history.some((h) => h.stepId === 'audit' && h.status === 'skipped'));
  assert.equal(s2.status, 'completed');
});

test('a guarded step retried for its contract is not decided again', async () => {
  const g = graph({}, { deliver: { builtin: 'github.open_pr', when: { output: 'outcome', is: 'reproduced' } } });
  const files: Record<string, string> = { 'p/outcome.md': 'reproduced' };
  let reads = 0;
  const readOutput = async (rel: string) => {
    reads++;
    return reader(files)(rel);
  };
  const rt = new FakeRuntime({ 'plan.1': [pass({ plan: 'p/plan.md', outcome: 'p/outcome.md' })], deliver: [pass({ url: 'nope' })] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save, readOutput });
  assert.equal(s.status, 'completed');
  assert.deepEqual(s.history.filter((h) => h.stepId === 'deliver').map((h) => h.status), ['contract_error', 'pass']);
  assert.equal(reads, 1);
});

test('a guard on inputs reads deps.inputs', async () => {
  // a guard may read only an input its pipeline declares
  const g = hotfix({ inputs: { mode: { required: false } }, nodes: { audit: { command: ['x'], after: 'reproduce', when: { input: 'mode', is: 'deep' } } } });
  const deep = new FakeRuntime();
  await runGraph(g, newState(init), { runtime: deep, save: saver().save, inputs: { mode: 'deep' } });
  assert.ok(deep.calls.includes('audit'));
  const quick = new FakeRuntime();
  const s = await runGraph(g, newState(init), { runtime: quick, save: saver().save, inputs: { mode: 'quick' } });
  assert.ok(!quick.calls.includes('audit'));
  assert.equal(s.history.find((h) => h.stepId === 'audit')!.skipReason, 'mode is "quick", needs "deep"');
});

test("a skipped record does not hide the step's earlier outputs", async () => {
  const g = graph({ audit: { agent: 'claude', after: 'implement', when: { output: 'flag' } } });
  const rt = new FakeRuntime({
    implement: [pass({ summary: 'x', flag: 'i/flag.md' }), pass({ summary: 'x' })],
    audit: [pass({ note: 'a/note.md' })],
    review: [fail('f1'), pass({ findings: '' })],
  });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save, readOutput: reader({ 'i/flag.md': 'yes' }) });
  assert.equal(s.status, 'completed');
  assert.deepEqual(s.history.filter((h) => h.stepId === 'audit').map((h) => h.status), ['pass', 'skipped']);
  const secondReview = rt.calls.lastIndexOf('review');
  assert.deepEqual(rt.previous[secondReview]!['audit'], { note: 'a/note.md' });
});

test('a guard that errors pauses the run on that step', async () => {
  const g = graph({ audit: { command: ['x'], after: 'plan', when: { output: 'count', lt: 3 } } });
  const files: Record<string, string> = { 'p/count.md': 'two' };
  const rt = new FakeRuntime({ 'plan.1': [pass({ plan: 'p/plan.md', count: 'p/count.md' })] });
  const s1 = await runGraph(g, newState(init), { runtime: rt, save: saver().save, readOutput: reader(files) });
  assert.equal(s1.status, 'paused');
  assert.equal(s1.pausedReason, 'audit: when reads output "count" as a number, but it is "two"; edit p/count.md in the run dir and resume, or start a new run after fixing the step that writes it');
  assert.equal(s1.cursor, g.steps.findIndex((x) => x.id === 'audit'));
  assert.equal(s1.currentStep, 'audit');
  assert.ok(!rt.calls.includes('audit'));
  assert.ok(!s1.history.some((h) => h.stepId === 'audit'));
  files['p/count.md'] = '1';
  s1.status = 'running';
  const rt2 = new FakeRuntime();
  const s2 = await runGraph(g, s1, { runtime: rt2, save: saver().save, readOutput: reader(files) });
  assert.equal(rt2.calls[0], 'audit');
  assert.equal(s2.status, 'completed');
});

test("a skipped stage's contract is waived", async () => {
  const p: Pipeline = {
    stages: ['intake', 'implement', 'deliver'],
    outputs: { implement: ['summary'] },
    exit: 'pr',
    bindings: { implement: { agent: 'claude', when: { output: 'never' } } },
  };
  const g = buildGraph(mergePipelines([{ source: 'test', fragment: { pipelines: { quick: p } } }]).quick!);
  const rt = new FakeRuntime({ implement: [pass(), pass()] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.ok(!rt.calls.includes('implement'));
  assert.ok(!s.history.some((h) => h.status === 'contract_error'));
});

test('guarding a stage leaves a locked hook running', async () => {
  const g = buildGraph(
    mergePipelines([
      { source: 'ground:co', fragment: { pipelines: { quick: { nodes: { audit: { command: ['pnpm', 'audit'], after: 'implement', required: true } } } } } },
      {
        source: 'test',
        fragment: { pipelines: { quick: { stages: ['intake', 'implement', 'deliver'], exit: 'pr', bindings: { implement: { agent: 'claude', when: { output: 'never' } } } } } },
      },
    ]).quick!,
  );
  const rt = new FakeRuntime();
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  assert.deepEqual(rt.calls, ['intake', 'audit', 'deliver']);
  assert.equal(s.history.find((h) => h.stepId === 'implement')!.status, 'skipped');
});

test("a skip at a loop's jump point still decides a pending jump", async () => {
  const g = graph({}, { review: [{ agent: 'claude' }, { agent: 'codex', when: { output: 'never' } }] });
  const rt = new FakeRuntime({ 'review.0': [fail('f1'), pass()] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.deepEqual(rt.calls.slice(rt.calls.indexOf('implement')), ['implement', 'review.0', 'implement', 'review.0', 'deliver']);
  assert.equal(s.rounds['review.1'], 1);
  assert.equal(s.pendingJump, undefined);
  assert.equal(s.status, 'completed');
});

test('resume never re-decides a skipped step', async () => {
  const g = graph({ audit: { command: ['x'], after: 'plan', when: { output: 'plan', is: 'go' } } });
  const files: Record<string, string> = { 'p/plan.md': 'no' };
  const rt = new FakeRuntime({ 'plan.1': [pass({ plan: 'p/plan.md' })] });
  const { save, saved } = saver();
  await runGraph(g, newState(init), { runtime: rt, save, readOutput: reader(files) });
  const afterSkip = structuredClone(saved.find((x) => x.history.at(-1)?.stepId === 'audit')!);
  assert.equal(afterSkip.history.at(-1)!.status, 'skipped');
  files['p/plan.md'] = 'go';
  const rt2 = new FakeRuntime();
  const s = await runGraph(g, afterSkip, { runtime: rt2, save: saver().save, readOutput: reader(files) });
  assert.ok(!rt2.calls.includes('audit'));
  assert.equal(s.status, 'completed');
});

test('a graph without when keeps its fingerprint', () => {
  // recorded on main before guards existed: in-flight runs must resume against it
  assert.equal(graphFingerprint(graph()), 'e14d09ee21e5947c65d8c93a5ef904643922b027629e71c868b77663890ddc5d');
});

// ---- the exit tail ----

/** A pipeline ending in post (a review while reviewers < 2) then `last`; check writes the outputs the guards read. */
function tailGraph(last: Pipeline['bindings'] = { reply: { when: { output: 'comment' }, builtin: 'github.comment' } }) {
  const p: Pipeline = {
    stages: ['intake', 'check', 'post', ...Object.keys(last ?? {})],
    inputs: { pr: { required: true } },
    bindings: { check: { agent: 'claude' }, post: { when: { output: 'reviewers', lt: 2 }, builtin: 'github.pr_review' }, ...last },
  };
  return buildGraph(mergePipelines([{ source: 'test', fragment: { pipelines: { x: p } } }]).x!);
}
const checkWrote = (outputs: Record<string, string>) => new FakeRuntime({ check: [pass(outputs)] });

test('the first exit whose guard holds runs and the rest are skipped', async () => {
  const rt = checkWrote({ reviewers: 'c/reviewers.md', comment: 'c/comment.md' });
  const files = { 'c/reviewers.md': '1', 'c/comment.md': 'hi' };
  const s = await runGraph(tailGraph(), newState(init), { runtime: rt, save: saver().save, readOutput: reader(files), now: () => 'T' });
  assert.equal(s.status, 'completed');
  assert.deepEqual(rt.calls, ['intake', 'check', 'post']);
  assert.deepEqual(s.history.at(-1), { stepId: 'reply', attempt: 1, startedAt: 'T', endedAt: 'T', status: 'skipped', outputs: {}, skipReason: 'exit post ran' });
});

test('an unguarded last exit runs when the earlier ones are skipped', async () => {
  const rt = checkWrote({ reviewers: 'c/reviewers.md' });
  const g = tailGraph({ done: { builtin: 'percolator.report' } });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save, readOutput: reader({ 'c/reviewers.md': '3' }) });
  assert.equal(s.status, 'completed');
  assert.deepEqual(rt.calls, ['intake', 'check', 'done']);
  assert.equal(s.history.find((h) => h.stepId === 'post')!.status, 'skipped');
});

test('a run where no exit ran fails', async () => {
  const { save, saved } = saver();
  const rt = checkWrote({ reviewers: 'c/reviewers.md' });
  const s = await runGraph(tailGraph(), newState(init), { runtime: rt, save, readOutput: reader({ 'c/reviewers.md': '3' }) });
  assert.equal(s.status, 'failed');
  assert.equal(
    s.failedReason,
    'no exit ran: post (output reviewers < 2), reply (output comment) were all false; fix the guards or add an unguarded exit last',
  );
  assert.ok(!saved.some((x) => x.status === 'completed'), 'the run is never saved completed');
  assert.equal(saved.at(-1)!.status, 'failed');
});

test('a run whose only exit is skipped by its guard fails', async () => {
  const { save, saved } = saver();
  const rt = checkWrote({ reviewers: 'c/reviewers.md' });
  const s = await runGraph(tailGraph({}), newState(init), { runtime: rt, save, readOutput: reader({ 'c/reviewers.md': '3' }) });
  assert.equal(s.status, 'failed');
  assert.equal(s.failedReason, 'no exit ran: post (output reviewers < 2) was false; fix the guard or remove it');
  assert.ok(!saved.some((x) => x.status === 'completed'), 'the run is never saved completed');
  assert.equal(saved.at(-1)!.currentStep, 'post');
});

test('a single unguarded exit still completes', async () => {
  const p: Pipeline = {
    stages: ['intake', 'check', 'done'],
    inputs: { pr: { required: true } },
    bindings: { check: { agent: 'claude' }, done: { builtin: 'percolator.report' } },
  };
  const g = buildGraph(mergePipelines([{ source: 'test', fragment: { pipelines: { x: p } } }]).x!);
  const rt = checkWrote({});
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save, readOutput: reader({}) });
  assert.equal(s.status, 'completed');
  assert.deepEqual(rt.calls, ['intake', 'check', 'done']);
});

test('a run paused on its second exit resumes there and never runs the first', async () => {
  const files: Record<string, string> = { 'c/reviewers.md': '3', 'c/comment.md': 'hi' };
  const rt = new FakeRuntime({ check: [pass({ reviewers: 'c/reviewers.md', comment: 'c/comment.md' })], reply: [esc('gh is down')] });
  const s1 = await runGraph(tailGraph(), newState(init), { runtime: rt, save: saver().save, readOutput: reader(files) });
  assert.equal(s1.status, 'paused');
  assert.equal(s1.currentStep, 'reply');
  // the first exit's guard would hold now; resume does not decide it again
  files['c/reviewers.md'] = '1';
  s1.status = 'running';
  const rt2 = new FakeRuntime();
  const s2 = await runGraph(tailGraph(), s1, { runtime: rt2, save: saver().save, readOutput: reader(files) });
  assert.deepEqual(rt2.calls, ['reply']);
  assert.equal(s2.status, 'completed');
});

test('#41 a cap of one round says "1 round"', async () => {
  const g = graph({ qa: { before: 'deliver', kind: 'script', command: ['qa'], on_fail: { back_to: 'implement', max_rounds: 1 } } });
  const rt = new FakeRuntime({ qa: [fail('q1')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.match(s.pausedReason ?? '', /reached 1 round$/);
});

/** plan → plan-advice (writes plan_review) → approve-plan (ticks plan_review, verify_only) */
function adviceGraph() {
  return graph({
    'plan-advice': { agent: 'claude', after: 'plan' },
    'approve-plan': { kind: 'gate', after: 'plan', findings: 'plan_review', verify_only: true },
  });
}
const gateFix = (n: number): NodeOutcome => ({
  status: 'fail',
  outputs: { findings: `steps/approve-plan/${n}/outputs/findings.md`, ticked: `steps/approve-plan/${n}/outputs/ticked.md` },
});
const advice = (n: number) => pass({ plan_review: `steps/plan-advice/${n}/outputs/plan_review.md` });

test('a gate fix goes back to plan; the findings step then verifies only the ticked items and the gate asks again', async () => {
  const g = adviceGraph();
  const rt = new FakeRuntime({ 'approve-plan': [gateFix(1)], 'plan-advice': [advice(1), advice(2)] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  const at = rt.calls.indexOf('approve-plan');
  assert.deepEqual(rt.calls.slice(at, at + 5), ['approve-plan', 'plan.0', 'plan.1', 'plan-advice', 'approve-plan']);
  const step = (id: string) => g.steps.find((x) => x.id === id)!;
  const ctxAt = (i: number) => ({ state: s, graph: g, round: 1, maxRounds: 3, previousOutputs: rt.previous[i]! });
  const advices = rt.calls.flatMap((id, i) => (id === 'plan-advice' ? [i] : []));
  assert.equal(gateVerifyOf(step('plan-advice'), ctxAt(advices[0]!)), undefined);
  assert.deepEqual(gateVerifyOf(step('plan-advice'), ctxAt(advices[1]!)), { gate: 'approve-plan', key: 'plan_review' });
  assert.equal(gateVerifyOf(step('plan.0'), ctxAt(at + 1)), undefined);
  // the verify round is marked, so its notes reach the deliverables
  assert.deepEqual(s.history.filter((h) => h.stepId === 'plan-advice').map((h) => h.gateVerify), [undefined, 'approve-plan']);
  // the verify round wrote "No findings.": the gate, run again, has no items to tick but still asks
  assert.deepEqual(gateItems('No findings.\n'), []);
  assert.equal(rt.calls.filter((id) => id === 'approve-plan').length, 2);
});

test('a verify round after a gate fix that escalates (a question) verifies the ticked items again on resume', async () => {
  const g = adviceGraph();
  const rt = new FakeRuntime({ 'approve-plan': [gateFix(1)], 'plan-advice': [advice(1), esc('question')] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  s.status = 'running';
  const rt2 = new FakeRuntime({ 'plan-advice': [advice(3)] });
  const s2 = await runGraph(g, s, { runtime: rt2, save: saver().save });
  assert.equal(s2.status, 'completed');
  // the escalated attempt wrote no plan_review, yet the resumed one is still the verify round
  assert.deepEqual(s2.history.filter((h) => h.stepId === 'plan-advice').map((h) => h.gateVerify), [undefined, 'approve-plan', 'approve-plan']);
  assert.deepEqual(rt2.gateVerify[rt2.calls.indexOf('plan-advice')], { gate: 'approve-plan', key: 'plan_review' });
});

test("a gate fix at the gate's cap pauses as today, and a granted round sends the ticked items back", async () => {
  const g = adviceGraph();
  const rt = new FakeRuntime({ 'approve-plan': [gateFix(1), gateFix(2), gateFix(3)], 'plan-advice': [advice(1), advice(2), advice(3)] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'paused');
  assert.equal(s.pausedReason, 'cap: approve-plan reached 3 rounds');
  assert.equal(s.pausedCap, 'approve-plan');
  assert.deepEqual(s.history.findLast((h) => h.stepId === 'approve-plan')!.outputs, gateFix(3).outputs);
  assert.equal(grantRound(s), 'approve-plan');
  s.status = 'running';
  const rt2 = new FakeRuntime({ 'plan-advice': [advice(4)] });
  const s2 = await runGraph(g, s, { runtime: rt2, save: saver().save });
  assert.equal(s2.status, 'completed');
  assert.deepEqual(rt2.calls.slice(0, 4), ['plan.0', 'plan.1', 'plan-advice', 'approve-plan']);
  assert.deepEqual(rt2.previous[0]!['approve-plan'], gateFix(3).outputs);
  const i = rt2.calls.indexOf('plan-advice');
  const ctx = { state: s2, graph: g, round: 1, maxRounds: 3, previousOutputs: rt2.previous[i]! };
  assert.deepEqual(gateVerifyOf(g.steps.find((x) => x.id === 'plan-advice')!, ctx), { gate: 'approve-plan', key: 'plan_review' });
});

const SKIP_REST = 'stack: each PR opened by its own run';
const skipRest = (): NodeOutcome => ({ status: 'pass', outputs: {}, skipRest: SKIP_REST });

test('a pass with skipRest skips every later step and completes', async () => {
  const g = graph({ stack: { after: 'implement', builtin: 'percolator.stack' } });
  const rt = new FakeRuntime({ stack: [skipRest()] });
  const { save, saved } = saver();
  const s = await runGraph(g, newState(init), { runtime: rt, save, now: () => 'T' });
  assert.equal(s.status, 'completed');
  assert.equal(s.failedReason, undefined);
  assert.deepEqual(rt.calls, ['intake', 'groom', 'approve-groom', 'plan.0', 'plan.1', 'implement', 'stack']);
  for (const id of ['review', 'deliver']) {
    const records = s.history.filter((h) => h.stepId === id);
    assert.equal(records.length, 1, `${id} has one record`);
    assert.equal(records[0]!.status, 'skipped');
    assert.equal(records[0]!.skipReason, SKIP_REST);
  }
  assert.equal(s.cursor, g.steps.length);
  assert.equal(saved.at(-1)!.status, 'completed');
});

test('skipRest on a fail is ignored', async () => {
  const g = graph({ stack: { after: 'implement', builtin: 'percolator.stack' } });
  const rt = new FakeRuntime({ stack: [{ status: 'fail', outputs: {}, skipRest: SKIP_REST }] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'failed');
  assert.ok(!s.history.some((h) => h.status === 'skipped'));
  assert.ok(!rt.calls.includes('review'));
});

test('skipRest never swallows a pending jump', async () => {
  // review fails (trigger), s passes with skipRest, the jump is decided after audit2 (jumpAfterIndex)
  const g = graph({ s: { after: 'review', agent: 'claude' }, audit2: { after: 'review', agent: 'claude' } });
  const edge = g.backEdges['review']!;
  assert.ok(edge.jumpAfterIndex > g.steps.findIndex((x) => x.id === 's'), 'the jump is decided after s');
  const rt = new FakeRuntime({ review: [fail('f1')], s: [skipRest()] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.ok(!s.history.some((h) => h.skipReason === SKIP_REST), 'nothing skipped for skipRest');
  assert.equal(s.rounds['review'], 1);
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 2, 'the jump went back to implement');
  assert.equal(rt.calls.filter((id) => id === 'audit2').length, 2, 'the step at jumpAfterIndex ran');
  assert.equal(s.status, 'completed');
});

test('a guarded step is decided again in a later round', async () => {
  // set on the built graph: the build refuses a guard on a stage a loop returns to
  const g = graph();
  g.steps.find((x) => x.id === 'implement')!.def.when = { output: 'findings' };
  const rt = new FakeRuntime({ review: [fail('f1'), pass({ findings: '' })] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save, readOutput: async () => 'f' });
  assert.equal(s.status, 'completed');
  const records = s.history.filter((h) => h.stepId === 'implement');
  assert.deepEqual(records.map((h) => h.status), ['skipped', 'pass']);
  assert.equal(records[0]!.skipReason, 'output findings was not written');
  assert.equal(rt.calls.filter((id) => id === 'implement').length, 1);
});

test('in a stack child, a failing after-implement hook that loops back to implement runs the guarded implement next round', async () => {
  const p: Pipeline = {
    stages: ['intake', 'plan', 'implement', 'review', 'deliver'],
    outputs: { plan: ['plan'] },
    exit: 'pr',
    stack: {},
    bindings: { plan: { agent: 'claude' }, implement: { agent: 'claude' }, review: { agent: 'claude' } },
    nodes: { lint: { kind: 'script', command: ['lint'], after: 'implement', on_fail: { back_to: 'implement', max_rounds: 2 } } },
  };
  const g = buildGraph(mergePipelines([{ source: 'test', fragment: { pipelines: { x: p } } }]).x!, undefined, { part: { stackChild: true } });
  assert.equal(g.backEdges.lint!.toStepIndex, g.steps.findIndex((s) => s.id === 'implement'));
  const rt = new FakeRuntime({ lint: [fail('lint: 2 errors'), pass()] });
  const s = await runGraph(g, newState(init), { runtime: rt, save: saver().save });
  assert.equal(s.status, 'completed');
  // round 1: no findings yet, so implement is skipped; lint's findings make it run in round 2
  assert.deepEqual(rt.calls, ['intake', 'lint', 'implement', 'lint', 'review', 'deliver']);
  assert.equal(s.history.find((h) => h.stepId === 'implement')!.status, 'skipped');
});
