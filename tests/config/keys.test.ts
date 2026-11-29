import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkConfigKey, isConfigKey, keyHelp, normalizeKey } from '../../src/config/keys.ts';
import { UsageError } from '../../src/util/errors.ts';

test('config keys that are paths in a profile are accepted', () => {
  for (const key of [
    'bindings.review.max_rounds',
    'bindings.deliver.0.builtin',
    'pipelines.bugfix.bindings.plan.model',
    'pipelines.bugfix.stages',
    'pipelines.bugfix.stages.0',
    'tracker.approvers',
    'runtime.base',
    'use.0.from',
    'grounds.company',
    'grounds.company.ref',
    'rules',
    'nodes.lint.command',
  ]) {
    assert.equal(isConfigKey(key), true, key);
  }
});

test('config keys that are not paths in a profile are refused', () => {
  for (const key of ['bindings.bogus', 'bogus', 'tracker.kind.x', 'use.x', 'runtime.base.x', 'pipelines.bugfix.nope', '', 'bindings..review']) {
    assert.equal(isConfigKey(key), false, key);
  }
});

test('checkConfigKey names an unknown key in a usage error', () => {
  assert.throws(() => checkConfigKey('bogus'), (e: unknown) => {
    assert.ok(e instanceof UsageError);
    assert.equal(
      e.message,
      'unknown config key "bogus"; keys are paths in a profile, such as bindings.review.max_rounds, pipelines.<name>.stages or tracker.approvers',
    );
    return true;
  });
  assert.throws(() => checkConfigKey('-x'), (e: unknown) => {
    assert.ok(e instanceof UsageError);
    assert.equal(e.message, 'config key "-x" must not start with "-"');
    return true;
  });
  checkConfigKey('bindings.review');
});

test("keyHelp is the schema's description of the key", () => {
  assert.equal(keyHelp('tracker.approvers'), 'GitHub logins whose approve/reject comments count at a gate; default the gh user running perc.');
  assert.equal(keyHelp('bindings.review'), 'The node that runs this stage, or a list of nodes run in order.');
  assert.equal(keyHelp('bogus'), undefined);
});

test('normalizeKey writes feature bindings and nodes in their top-level form', () => {
  assert.equal(normalizeKey('pipelines.feature.bindings.review'), 'bindings.review');
  assert.equal(normalizeKey('pipelines.feature.nodes.lint.command'), 'nodes.lint.command');
  assert.equal(normalizeKey('pipelines.feature.stages'), 'pipelines.feature.stages');
  assert.equal(normalizeKey('pipelines.feature.bindings.triage.model'), 'pipelines.feature.bindings.triage.model', 'a stage of its own');
  assert.equal(normalizeKey('pipelines.bugfix.bindings.review'), 'pipelines.bugfix.bindings.review');
});
