import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXITS } from '../../src/tracker/index.ts';

test('each exit declares what it needs from its pipeline, with what an input is for its error and the output it reads', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(EXITS).filter(([, e]) => e.needs !== undefined).map(([k, e]) => [k, e.needs])),
    {
      comment: { ticket: true, output: 'comment' },
      release: { tag: true },
      pr_review: { input: { name: 'pr', is: 'the pull request to review' }, output: 'review' },
      private_fork_pr: { input: { name: 'advisory', is: 'the GHSA id' } },
    },
  );
});
