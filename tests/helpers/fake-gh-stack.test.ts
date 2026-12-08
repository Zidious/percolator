import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GhStackError } from '../../src/tracker/gh-stack.ts';
import { FakeGhStack } from './fake-gh-stack.ts';

test('FakeGhStack records calls in order', async () => {
  const s = new FakeGhStack();
  await s.init('/w', 'main', ['l1', 'l2']);
  await s.push('/w');
  await s.rebase('/w', { upstack: true });
  assert.deepEqual(s.calls.map((c) => c.method), ['init', 'push', 'rebase']);
  assert.deepEqual(s.calls[0], { method: 'init', cwd: '/w', args: ['main', ['l1', 'l2']] });
  assert.equal(await s.version(), '0.3.0');
});

test('fail makes the next call of that method reject with the kind, then recovers', async () => {
  const s = new FakeGhStack();
  s.fail('rebase', 'conflict');
  await assert.rejects(s.rebase('/w'), (e: unknown) => e instanceof GhStackError && e.kind === 'conflict' && e.code === 3);
  await s.rebase('/w');
  assert.equal(s.calls.length, 2);
});

test('fail with times rejects that many calls', async () => {
  const s = new FakeGhStack();
  s.fail('push', 'locked', 2);
  await assert.rejects(s.push('/w'), { kind: 'locked' });
  await assert.rejects(s.push('/w'), { kind: 'locked' });
  await s.push('/w');
});

test('a hook on init receives cwd and args', async () => {
  const s = new FakeGhStack();
  let seen: unknown;
  s.on('init', (cwd, args) => {
    seen = { cwd, args };
  });
  await s.init('/w', 'main', ['a']);
  assert.deepEqual(seen, { cwd: '/w', args: ['main', ['a']] });
});

test('view returns the stored view for a cwd and fails without one', async () => {
  const s = new FakeGhStack();
  await assert.rejects(s.view('/w'), { kind: 'failed' });
  const v = { trunk: 'main', branches: [] };
  s.views.set('/w', v);
  assert.equal(await s.view('/w'), v);
});

test('installed undefined means version is undefined', async () => {
  const s = new FakeGhStack();
  s.installed = undefined;
  assert.equal(await s.version(), undefined);
});
