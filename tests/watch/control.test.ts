import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Terminal } from '../../src/herdr/hc.ts';
import { isWatcherTerminal, reposText } from '../../src/watch/control.ts';

const terminal = (labels: Record<string, string>): Terminal => ({
  address: 't1',
  name: 'percolator-watch',
  state: 'live',
  status: null,
  exitCode: null,
  turn: 0,
  labels,
});

test('isWatcherTerminal: only a terminal labelled percolator.role=watcher, whatever its name', () => {
  assert.equal(isWatcherTerminal(terminal({ 'percolator.role': 'watcher' })), true);
  assert.equal(isWatcherTerminal(terminal({ 'percolator.role': 'driver' })), false);
  assert.equal(isWatcherTerminal(terminal({})), false);
});

test('reposText names each repo with its picked pipelines, and a repo without a pick alone', () => {
  assert.equal(reposText(['/a', '/b'], { '/a': ['triage', 'nightly'] }), '/a (triage, nightly), /b');
  assert.equal(reposText(['/a', '/b'], {}), '/a, /b');
  assert.equal(reposText(['/a'], undefined), '/a');
});
