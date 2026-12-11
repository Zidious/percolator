import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireGhStack } from '../../src/stack/require.ts';
import { FakeGhStack } from '../helpers/fake-gh-stack.ts';

test('requireGhStack names the install command when gh stack is missing', async () => {
  const g = new FakeGhStack();
  g.installed = undefined;
  await assert.rejects(requireGhStack('feature', g), {
    message: 'pipeline "feature" opens stacked PRs, which needs gh stack 0.3.0 or later, but it is not installed; run: gh extension install github/gh-stack',
  });
});

test('requireGhStack names the upgrade command when gh stack is too old', async () => {
  const g = new FakeGhStack();
  g.installed = '0.2.0';
  await assert.rejects(requireGhStack('feature', g), {
    message: 'pipeline "feature" opens stacked PRs, which needs gh stack 0.3.0 or later, but 0.2.0 is installed; run: gh extension upgrade stack',
  });
});

test('requireGhStack accepts the minimum version', async () => {
  await requireGhStack('feature', new FakeGhStack());
});
