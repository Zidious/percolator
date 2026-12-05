import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DECISION_MARKER, exitMarker, GATE_MARKER, gateMarker, issueMarker, releaseMarker, reviewMarker, stackClosedMarker, stackMarker } from '../../src/tracker/markers.ts';

test('the comment markers keep their exact text, so a resume finds what an earlier attempt posted', () => {
  assert.equal(GATE_MARKER, '<!-- percolator:gate');
  assert.equal(DECISION_MARKER, '<!-- percolator:decision');
  assert.equal(gateMarker('r1', 'approve-groom'), '<!-- percolator:gate run=r1 step=approve-groom -->');
  assert.equal(exitMarker('r1', 'deliver'), '<!-- percolator:exit run=r1 step=deliver -->');
  assert.equal(issueMarker('r1', '2'), '<!-- percolator:issue run=r1 n=2 -->');
  assert.equal(releaseMarker('r1'), '<!-- percolator:release run=r1 -->');
  assert.equal(reviewMarker('r1'), '<!-- percolator:review run=r1 -->');
});

test('the refusal and reply markers name what they answer', async () => {
  const { refusedMarker, replyMarker } = await import('../../src/tracker/markers.ts');
  assert.equal(refusedMarker(42), '<!-- percolator:refused comment=42 -->');
  assert.equal(replyMarker('r1', 'F3'), '<!-- percolator:reply run=r1 item=F3 -->');
});

test('the stack markers keep their exact text', () => {
  assert.equal(stackMarker('r1', 2, 3), '<!-- percolator:stack run=r1 k=2 n=3 -->');
  assert.equal(stackClosedMarker('r1', 2), '<!-- percolator:stack-closed run=r1 pr=2 -->');
  assert.equal(stackClosedMarker('r1', 2, 1), '<!-- percolator:stack-closed run=r1 pr=2 round=1 -->');
});
