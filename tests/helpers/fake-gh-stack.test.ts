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

test('version honours fail and on like the other methods', async () => {
  const s = new FakeGhStack();
  let hooked = 0;
  s.on('version', () => {
    hooked++;
  });
  s.fail('version', 'failed');
  await assert.rejects(s.version(), { kind: 'failed', message: 'gh stack version failed (exit 1): fake failed' });
  assert.equal(hooked, 0);
  assert.equal(await s.version(), '0.3.0');
  assert.equal(hooked, 1);
  assert.deepEqual(s.calls, [{ method: 'version', args: [] }, { method: 'version', args: [] }]);
});

test('a second fail for a method with calls left throws instead of overwriting', () => {
  const s = new FakeGhStack();
  s.fail('push', 'locked', 2);
  assert.throws(() => s.fail('push', 'conflict'), {
    message: 'FakeGhStack: fail("push") is already set with 2 calls left; register it once, or after it is used up',
  });
});

test('a fail that is used up can be set again', async () => {
  const s = new FakeGhStack();
  s.fail('push', 'locked');
  await assert.rejects(s.push('/w'), { kind: 'locked' });
  s.fail('push', 'conflict');
  await assert.rejects(s.push('/w'), { kind: 'conflict' });
});

test('a second hook for a method throws instead of overwriting', () => {
  const s = new FakeGhStack();
  s.on('push', () => {});
  assert.throws(() => s.on('push', () => {}), { message: 'FakeGhStack: on("push") is already set; register one hook per method' });
});

test('a failing call does not run the hook', async () => {
  const s = new FakeGhStack();
  let hooked = 0;
  s.on('rebase', () => {
    hooked++;
  });
  s.fail('rebase', 'conflict');
  await assert.rejects(s.rebase('/w'), { kind: 'conflict' });
  assert.equal(hooked, 0);
  await s.rebase('/w');
  assert.equal(hooked, 1);
});

test('installed undefined means version is undefined', async () => {
  const s = new FakeGhStack();
  s.installed = undefined;
  assert.equal(await s.version(), undefined);
});
