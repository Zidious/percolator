import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedAskBody, parseStackCommand, stackPrBody } from '../../src/stack/body.ts';

const prs = [
  { title: 'Add the config key', url: 'https://github.com/o/r/pull/11' },
  { title: 'Cut the stack' },
  { title: 'Watch the stack' },
];

test('stackPrBody for part 2 of 3 is the exact block', () => {
  assert.equal(
    stackPrBody({ issue: 95, k: 2, n: 3, parent: 't95-20261204-042211-d6f4', prs, rest: 'The description.\n\nThe notes.' }),
    [
      'Part 2 of 3 · Ref #95',
      '',
      '**Stack**',
      '1. Add the config key (https://github.com/o/r/pull/11)',
      '2. **Cut the stack (this PR)**',
      '3. Watch the stack',
      '',
      'The description.',
      '',
      'The notes.',
      '',
      '<!-- percolator:stack run=t95-20261204-042211-d6f4 k=2 n=3 -->',
      '',
    ].join('\n'),
  );
});

test('the last part closes the issue', () => {
  assert.match(stackPrBody({ issue: 95, k: 3, n: 3, parent: 'r', prs, rest: 'x' }), /^Part 3 of 3 · Closes #95\n/);
});

test('an empty rest leaves no blank block', () => {
  assert.equal(
    stackPrBody({ issue: 1, k: 1, n: 2, parent: 'r', prs: [{ title: 'A' }, { title: 'B' }], rest: '  \n' }),
    'Part 1 of 2 · Ref #1\n\n**Stack**\n1. **A (this PR)**\n2. B\n\n<!-- percolator:stack run=r k=1 n=2 -->\n',
  );
});

test('closedAskBody is the exact question', () => {
  assert.equal(
    closedAskBody({ parent: 'run1', k: 2, n: 4, closed: 12, above: [13, 14], base: 'main', issue: 95 }),
    [
      '<!-- percolator:stack-closed run=run1 pr=12 -->',
      'PR #12 (part 2 of 4) was closed without merging. What should happen to the PRs above it (#13, #14)?',
      '',
      "- `/percolator stack run1 onto-base`: move #13 onto main without #12's commits, and carry on",
      '- `/percolator stack run1 drop`: close #13, #14 and stop following the stack',
      '- `/percolator stack run1 replan`: close #13, #14 and start a new run on this issue',
      '',
      'Or locally: `perc stack run1 onto-base|drop|replan`.',
      '',
    ].join('\n'),
  );
});

test('parseStackCommand reads the first line only', () => {
  assert.deepEqual(parseStackCommand('/percolator stack drop\nthanks'), { answer: 'drop' });
  assert.deepEqual(parseStackCommand('/percolator  stack onto-base  '), { answer: 'onto-base' });
  assert.deepEqual(parseStackCommand('/percolator stack replan'), { answer: 'replan' });
  assert.equal(parseStackCommand('/percolator stack later'), undefined);
  assert.equal(parseStackCommand('thanks\n/percolator stack drop'), undefined);
});

test('parseStackCommand reads the run an answer names', () => {
  assert.deepEqual(parseStackCommand('/percolator stack t95-20261204-042211-d6f4 drop'), { answer: 'drop', runId: 't95-20261204-042211-d6f4' });
  assert.deepEqual(parseStackCommand('/percolator stack  run1  onto-base'), { answer: 'onto-base', runId: 'run1' });
  assert.equal(parseStackCommand('/percolator stack run1 later'), undefined);
  assert.equal(parseStackCommand('/percolator stack run1 run2 drop'), undefined);
});
