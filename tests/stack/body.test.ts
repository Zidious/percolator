import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedAskBody, parseStackCommand, splitBodies, stackPrBody } from '../../src/stack/body.ts';

test('stackPrBody of a layer that delivers criteria is the exact block', () => {
  assert.equal(
    stackPrBody({ issue: 95, k: 2, n: 3, parent: 't95-20261204-042211-d6f4', criteria: [1, 3], rest: 'The description.\n\nMore of it.' }),
    [
      'Part 2 of 3 · delivers criteria 1, 3 · Ref #95',
      '',
      'The description.',
      '',
      'More of it.',
      '',
      '<!-- percolator:stack run=t95-20261204-042211-d6f4 k=2 n=3 -->',
      '',
    ].join('\n'),
  );
});

test('stackPrBody of a groundwork layer says it changes no behaviour', () => {
  assert.match(stackPrBody({ issue: 95, k: 1, n: 3, parent: 'r', criteria: [], rest: 'x' }), /^Part 1 of 3 · groundwork, no behaviour change · Ref #95\n\nx\n\n/);
});

test('stackPrBody of the last layer completes and closes the issue, whatever its criteria', () => {
  assert.match(stackPrBody({ issue: 95, k: 3, n: 3, parent: 'r', criteria: [2], rest: 'x' }), /^Part 3 of 3 · completes #95 · Closes #95\n/);
  assert.match(stackPrBody({ issue: 95, k: 3, n: 3, parent: 'r', criteria: [], rest: 'x' }), /^Part 3 of 3 · completes #95 · Closes #95\n/);
});

test('an empty rest leaves no blank block', () => {
  assert.equal(
    stackPrBody({ issue: 1, k: 1, n: 2, parent: 'r', criteria: [1], rest: '  \n' }),
    'Part 1 of 2 · delivers criteria 1 · Ref #1\n\n<!-- percolator:stack run=r k=1 n=2 -->\n',
  );
});

test('splitBodies gives each layer its section of pr_body.md in layer order, and an empty text for a layer without one', () => {
  const md = 'An intro nobody gets.\n\n## Watch it\n\nWatches.\n\n## Add the key\n\nAdds the key.\n\n## Something else\n\nIgnored.\n';
  assert.deepEqual(splitBodies(md, ['Add the key', 'Cut it', 'Watch it']), ['Adds the key.', '', 'Watches.']);
  assert.deepEqual(splitBodies('', ['A', 'B']), ['', '']);
});

test('splitBodies puts the whole pr_body.md on the top layer when no section matches a layer title', () => {
  const md = 'What changed.\n\n## Testing\n\nRan it.\n';
  assert.deepEqual(splitBodies(md, ['A', 'B', 'C']), ['', '', 'What changed.\n\n## Testing\n\nRan it.']);
});

test('closedAskBody is the exact question, offering drop and replan only', () => {
  const body = closedAskBody({ parent: 'run1', k: 2, n: 4, closed: 12, above: [13, 14], issue: 95 });
  assert.equal(
    body,
    [
      '<!-- percolator:stack-closed run=run1 pr=12 -->',
      'PR #12 (part 2 of 4) was closed without merging. What should happen to the PRs above it (#13, #14)?',
      '',
      '- `/percolator stack run1 drop`: close #13, #14 and stop following the stack',
      '- `/percolator stack run1 replan`: close #13, #14 and start a new run on this issue',
      '',
      'Or locally: `perc stack run1 drop|replan`.',
      '',
    ].join('\n'),
  );
  assert.ok(!body.includes('onto-base'));
});

test('parseStackCommand reads the first line only', () => {
  assert.deepEqual(parseStackCommand('/percolator stack drop\nthanks'), { answer: 'drop' });
  assert.deepEqual(parseStackCommand('/percolator  stack replan  '), { answer: 'replan' });
  assert.equal(parseStackCommand('/percolator stack later'), undefined);
  assert.equal(parseStackCommand('thanks\n/percolator stack drop'), undefined);
});

test('parseStackCommand ignores onto-base like any other text', () => {
  assert.equal(parseStackCommand('/percolator stack onto-base'), undefined);
  assert.equal(parseStackCommand('/percolator stack run1 onto-base'), undefined);
});

test('parseStackCommand reads the run an answer names', () => {
  assert.deepEqual(parseStackCommand('/percolator stack t95-20261204-042211-d6f4 drop'), { answer: 'drop', runId: 't95-20261204-042211-d6f4' });
  assert.deepEqual(parseStackCommand('/percolator stack  run1  replan'), { answer: 'replan', runId: 'run1' });
  assert.equal(parseStackCommand('/percolator stack run1 later'), undefined);
  assert.equal(parseStackCommand('/percolator stack run1 run2 drop'), undefined);
});
