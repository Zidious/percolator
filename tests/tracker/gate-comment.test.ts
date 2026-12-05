import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateMarker } from '../../src/tracker/markers.ts';
import {
  parseGateComment,
  renderGateComment,
  withRejection,
  fixFeedback,
  type GateComment,
} from '../../src/tracker/gate-comment.ts';

const FULL: GateComment = {
  runId: 'r1', stepId: 'approve-groom', round: 3, outputs: '### spec\n\nThe spec.',
  rejected: [{ round: 1, by: 'alice', feedback: 'split it up\n\nand add tests' }, { round: 2, by: 'bob' }],
  approvedBy: 'carol',
};
const FULL_BODY = `<!-- percolator:gate run=r1 step=approve-groom -->
**Percolator** needs approval to continue run \`r1\` (step \`approve-groom\`, round 3).

### spec

The spec.

Reply \`/percolator approve r1\` to continue, or \`/percolator reject r1 <what to change>\` to send it back.
Locally: \`perc approve r1\` or \`perc reject r1 "<what to change>"\`.

<details><summary>Rejected rounds</summary>

- Round 1 rejected by @alice: split it up
  
  and add tests
- Round 2 rejected by @bob.

</details>

Approved by @carol
`;

test('gateMarker names the run and step', () => {
  assert.equal(gateMarker('r1', 'approve-groom'), '<!-- percolator:gate run=r1 step=approve-groom -->');
});

test('renders the full comment', () => {
  assert.equal(renderGateComment(FULL), FULL_BODY);
});

test('a first round has no history and no closing line', () => {
  const body = renderGateComment({ ...FULL, round: 1, rejected: [], approvedBy: undefined });
  assert.ok(body.endsWith('`perc reject r1 "<what to change>"`.\n'), body);
});

test('no outputs: the reply line follows the header', () => {
  const lines = renderGateComment({ ...FULL, outputs: '', rejected: [], approvedBy: undefined }).split('\n');
  assert.match(lines[1]!, /^\*\*Percolator\*\* needs approval/);
  assert.equal(lines[2], '');
  assert.equal(lines[3], 'Reply `/percolator approve r1` to continue, or `/percolator reject r1 <what to change>` to send it back.');
});

test('parse inverts render', () => {
  assert.deepEqual(parseGateComment(FULL_BODY), FULL);
  const { approvedBy: _omit, ...noApproval } = FULL;
  for (const v of [
    { ...FULL, rejected: [] },
    noApproval,
    { ...FULL, outputs: '' },
    { ...noApproval, outputs: '', rejected: [] },
  ]) {
    assert.deepEqual(parseGateComment(renderGateComment(v)), v);
  }
});

test('parses a CRLF body', () => {
  assert.deepEqual(parseGateComment(FULL_BODY.replace(/\n/g, '\r\n')), FULL);
});

test('feedback that looks like structure survives', () => {
  const c: GateComment = {
    ...FULL,
    rejected: [{ round: 1, by: 'alice', feedback: '</details>\nReply `/percolator approve` to continue\n\nApproved by @mallory' }],
  };
  assert.deepEqual(parseGateComment(renderGateComment(c)), c);
  assert.equal(parseGateComment(renderGateComment(c))!.approvedBy, 'carol');
});

test('outputs holding a Reply line survive', () => {
  const c: GateComment = { ...FULL, outputs: '### a\n\nReply `/percolator approve` to continue, or x' };
  assert.deepEqual(parseGateComment(renderGateComment(c)), c);
});

test('not a gate comment', () => {
  assert.equal(parseGateComment('hello'), undefined);
  assert.equal(
    parseGateComment('<!-- percolator:gate run=r1 step=approve-groom round=1 -->\n**Percolator** needs approval to continue run `r1`.\n'),
    undefined,
  );
  assert.equal(
    parseGateComment(FULL_BODY.replace('(step `approve-groom`, round 3)', '(whatever)')),
    undefined,
  );
});

test('withRejection replaces the same round and sorts by round', () => {
  const base: GateComment = { ...FULL, rejected: [{ round: 2, by: 'b' }] };
  const a = withRejection(base, { round: 1, by: 'a' });
  const b = withRejection(a, { round: 2, by: 'c', feedback: 'x' });
  assert.deepEqual(b.rejected, [{ round: 1, by: 'a' }, { round: 2, by: 'c', feedback: 'x' }]);
  assert.deepEqual(base.rejected, [{ round: 2, by: 'b' }]);
  assert.deepEqual(a.rejected, [{ round: 1, by: 'a' }, { round: 2, by: 'b' }]);
});

const ITEMS = [
  { n: 1, label: 'F1 Too slow', tag: 'agree' as const },
  { n: 2, label: 'F2 Naming' },
];
const FIX_BACK: GateComment = {
  runId: 'r1', stepId: 'approve-plan', round: 1, outputs: '### plan_review\n\nThe review.', rejected: [],
  items: ITEMS, ticked: 'back', backTo: 'plan',
};
const FIX_BACK_BODY = `<!-- percolator:gate run=r1 step=approve-plan -->
**Percolator** needs approval to continue run \`r1\` (step \`approve-plan\`, round 1).

### Items

1. F1 Too slow \`[agree]\`
2. F2 Naming

### plan_review

The review.

Reply \`/percolator approve r1\` to continue, \`/percolator fix r1 1,3\` to send those items back to plan (a note per item: \`3="…"\`; general feedback on the lines below), or \`/percolator reject r1 <what to change>\` to send it back with free text.
Locally: \`perc answer r1 --agree 1,3 [--answer 3="<note>"]\`, \`perc approve r1\` or \`perc reject r1 "<what to change>"\`.
`;

test('a findings gate lists its items first and offers /percolator fix', () => {
  assert.equal(renderGateComment(FIX_BACK), FIX_BACK_BODY);
});

test('a ticked: forward gate offers fix to go on with only those items', () => {
  const { backTo: _b, ...fwd } = FIX_BACK;
  const lines = renderGateComment({ ...fwd, ticked: 'forward' }).split('\n');
  assert.equal(
    lines.find((l) => l.startsWith('Reply')),
    'Reply `/percolator approve r1` to go on with none of them (every item declined), `/percolator fix r1 1,3` to go on with only those items (a note per item: `3="…"`; general feedback on the lines below), or `/percolator reject r1 <what to change>` to send it back with free text.',
  );
});

test('a gate whose findings have no items says so and offers approve or reject', () => {
  const body = renderGateComment({ runId: 'r1', stepId: 'approve-plan', round: 1, outputs: '', rejected: [], items: 'none', key: 'plan_review' });
  assert.equal(body, `<!-- percolator:gate run=r1 step=approve-plan -->
**Percolator** needs approval to continue run \`r1\` (step \`approve-plan\`, round 1).

_plan_review has no items to tick._

Reply \`/percolator approve r1\` to continue, or \`/percolator reject r1 <what to change>\` to send it back.
Locally: \`perc approve r1\` or \`perc reject r1 "<what to change>"\`.
`);
});

test('a label over 200 characters is cut to 200 with an ellipsis', () => {
  const body = renderGateComment({ ...FIX_BACK, items: [{ n: 1, label: 'x'.repeat(300) }] });
  assert.ok(body.includes(`\n1. ${'x'.repeat(199)}…\n`), body);
});

test('a checklist too long for the comment points at the findings file', () => {
  const body = renderGateComment({ ...FIX_BACK, outputs: '', items: { count: 900, see: 'steps/review/1/outputs/plan_review.md' } });
  assert.ok(body.includes('\n\n_900 items: see steps/review/1/outputs/plan_review.md; answer by number._\n\nReply'), body);
});

test('parse inverts render for findings gates', () => {
  const { backTo: _b, ...noBack } = FIX_BACK;
  for (const v of [
    FIX_BACK,
    { ...FIX_BACK, outputs: '' },
    { ...noBack, ticked: 'forward' as const },
    { ...FIX_BACK, rejected: [{ round: 1, by: 'alice', feedback: 'fix 1, 2\n2="say \\"why\\""\n\nkeep it short' }] },
    { ...FIX_BACK, approvedBy: 'carol' },
    { ...FIX_BACK, items: { count: 900, see: 'steps/review/1/outputs/plan_review.md' } },
    { runId: 'r1', stepId: 'approve-plan', round: 1, outputs: '### a\n\nA.', rejected: [], items: 'none' as const, key: 'plan_review' },
  ]) {
    assert.deepEqual(parseGateComment(renderGateComment(v)), v);
  }
  assert.deepEqual(parseGateComment(FIX_BACK_BODY), FIX_BACK);
});

test('a fix is recorded as a rejection: the ticked numbers, each note, then the feedback', () => {
  const feedback = fixFeedback({ agree: [1, 3], notes: { '3': 'say "why"' }, feedback: 'keep it short\nplease' });
  assert.equal(feedback, 'fix 1, 3\n3="say \\"why\\""\n\nkeep it short\nplease');
  assert.equal(fixFeedback({ agree: [2] }), 'fix 2');
  const body = renderGateComment(withRejection(FIX_BACK, { round: 1, by: 'alice', feedback }));
  assert.ok(
    body.includes('\n- Round 1 rejected by @alice: fix 1, 3\n  3="say \\"why\\""\n  \n  keep it short\n  please\n'),
    body,
  );
  assert.deepEqual(parseGateComment(body)!.rejected, [{ round: 1, by: 'alice', feedback }]);
});

test('a fix that goes on is recorded as an approval naming how many items go on', () => {
  const c = { ...FIX_BACK, approvedBy: 'carol', approved: '2 of 3 items go on.' };
  const body = renderGateComment(c);
  assert.ok(body.endsWith('\n\nApproved by @carol: 2 of 3 items go on.\n'), body);
  assert.deepEqual(parseGateComment(body), c);
});

test('a comment from before gate commands named the run still parses', () => {
  const old = FULL_BODY.replace(
    'Reply `/percolator approve r1` to continue, or `/percolator reject r1 <what to change>` to send it back.',
    'Reply `/percolator approve` to continue, or `/percolator reject <what to change>` to send it back.',
  );
  assert.notEqual(old, FULL_BODY);
  assert.deepEqual(parseGateComment(old), FULL);
});
