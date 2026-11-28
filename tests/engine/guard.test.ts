import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeGuard, evaluateGuard, guardOf } from '../../src/engine/guard.ts';
import type { GuardFacts } from '../../src/engine/guard.ts';
import type { Guard, NodeDef } from '../../src/config/schema.ts';

function facts(outputs: Record<string, string> = {}, inputs: Record<string, string> = {}): GuardFacts {
  return { output: async (key) => outputs[key], outputFile: (key) => `steps/plan/1/outputs/${key}.md`, input: (name) => inputs[name] };
}
const run = (g: Guard, f: GuardFacts) => evaluateGuard(g, f, 'review');

test('exists holds when the output was recorded, even blank', async () => {
  assert.deepEqual(await run({ output: 'issues' }, facts({ issues: '' })), { holds: true, reason: 'output issues was written' });
  assert.deepEqual(await run({ output: 'issues' }, facts()), { holds: false, reason: 'output issues was not written' });
});

test('is compares the trimmed text exactly', async () => {
  const f = facts({ outcome: ' reproduced\n' });
  assert.equal((await run({ output: 'outcome', is: 'reproduced' }, f) as { holds: boolean }).holds, true);
  assert.deepEqual(await run({ output: 'outcome', is: 'Reproduced' }, facts({ outcome: 'not_reproduced' })), {
    holds: false,
    reason: 'outcome is "not_reproduced", needs "Reproduced"',
  });
  assert.deepEqual(await run({ output: 'outcome', is: 'reproduced' }, facts({ outcome: 'not_reproduced' })), {
    holds: false,
    reason: 'outcome is "not_reproduced", needs "reproduced"',
  });
  assert.equal((await run({ output: 'outcome', is: 'Reproduced' }, f) as { holds: boolean }).holds, false);
});

test('in holds for any listed value', async () => {
  const g: Guard = { output: 'severity', in: ['sev1', 'sev2'] };
  assert.equal((await run(g, facts({ severity: 'sev2\n' })) as { holds: boolean }).holds, true);
  assert.deepEqual(await run(g, facts({ severity: 'sev3' })), {
    holds: false,
    reason: 'severity is "sev3", needs one of sev1, sev2',
  });
});

test('number comparisons parse the trimmed text', async () => {
  const f = facts({ reviewers: '2\r\n' });
  assert.deepEqual(await run({ output: 'reviewers', lt: 2 }, f), { holds: false, reason: 'reviewers is 2, needs < 2' });
  assert.equal((await run({ output: 'reviewers', gte: 2 }, f) as { holds: boolean }).holds, true);
  assert.equal((await run({ output: 'reviewers', lte: 2 }, f) as { holds: boolean }).holds, true);
  assert.equal((await run({ output: 'reviewers', gt: 1 }, f) as { holds: boolean }).holds, true);
});

test('a number comparison on text that is not a number is an error', async () => {
  assert.deepEqual(await run({ output: 'reviewers', lt: 2 }, facts({ reviewers: 'two' })), {
    error:
      'review: when reads output "reviewers" as a number, but it is "two"; edit steps/plan/1/outputs/reviewers.md in the run dir and resume, or start a new run after fixing the step that writes it',
  });
  assert.deepEqual(await run({ output: 'reviewers', lt: 2 }, facts({ reviewers: ' \n' })), {
    error:
      'review: when reads output "reviewers" as a number, but it is ""; edit steps/plan/1/outputs/reviewers.md in the run dir and resume, or start a new run after fixing the step that writes it',
  });
  assert.deepEqual(await run({ input: 'depth', gt: 1 }, facts({}, { depth: 'deep' })), {
    error: 'review: when reads input "depth" as a number, but it is "deep"; start a new run with --input depth=<number>',
  });
});

test('a missing output makes every comparison false and not of it true', async () => {
  const f = facts();
  for (const g of [{ output: 'x', is: 'a' }, { output: 'x', in: ['a'] }, { output: 'x', lt: 1 }, { output: 'x', gte: 1 }] as Guard[]) {
    const r = await run(g, f);
    assert.deepEqual(r, { holds: false, reason: 'output x was not written' });
  }
  assert.equal((await run({ not: { output: 'x', lt: 1 } }, f) as { holds: boolean }).holds, true);
});

test('input guards read run inputs', async () => {
  assert.deepEqual(await run({ input: 'severity' }, facts()), { holds: false, reason: 'input severity was not given' });
  assert.equal((await run({ input: 'severity', in: ['sev1'] }, facts({}, { severity: 'sev1' })) as { holds: boolean }).holds, true);
});

test('not inverts and passes errors through', async () => {
  const f = facts({ outcome: 'reproduced', n: 'x' });
  assert.equal((await run({ not: { output: 'outcome', is: 'reproduced' } }, f) as { holds: boolean }).holds, false);
  assert.ok('error' in (await run({ not: { output: 'n', lt: 1 } }, f)));
});

test('guardOf maps when_output to an output guard and prefers when', () => {
  assert.deepEqual(guardOf({ when_output: 'issues' } as NodeDef), { output: 'issues' });
  assert.deepEqual(guardOf({ when: { input: 'a' }, when_output: 'issues' } as NodeDef), { input: 'a' });
  assert.equal(guardOf({} as NodeDef), undefined);
});

test('describeGuard names what is tested', () => {
  assert.equal(describeGuard({ output: 'reviewers', lt: 2 }), 'output reviewers < 2');
  assert.equal(describeGuard({ input: 'severity', in: ['sev1', 'sev2'] }), 'input severity in sev1, sev2');
  assert.equal(describeGuard({ not: { output: 'outcome', is: 'reproduced' } }), 'not (output outcome is reproduced)');
  assert.equal(describeGuard({ output: 'issues' }), 'output issues');
});
