import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeStack } from '../../src/stack/file.ts';
import { stackRebase } from '../../src/stack/rebase.ts';
import { EVENT, branchOf, stackFixture } from '../helpers/stack-fixture.ts';
import type { StackFx } from '../helpers/stack-fixture.ts';

const methods = (fx: StackFx): string[] => fx.git.calls.map((c) => c.method);
const call = (fx: StackFx, method: string): unknown[] | undefined => fx.git.calls.find((c) => c.method === method)?.args.slice(1);

async function outputs(r: { read(key: string): Promise<string> }): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const k of ['conflicts', 'patch_changed', 'range_diff', 'new_base']) out[k] = await r.read(k);
  return out;
}

test("merged: PR 2 is rebased onto the base without PR 1's commits", async () => {
  const fx = await stackFixture();
  try {
    fx.gh.prs[0]!.state = 'MERGED';
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    // onto origin/main, cutting off everything up to PR 1's old head
    assert.deepEqual(call(fx, 'rebaseOnto'), ['main0', 'head1']);
    assert.deepEqual(call(fx, 'resetHard'), ['head2']);
    assert.deepEqual(await fx.rebaseFile(), { number: 12, k: 2, from: 'head2', onto: 'head1', newBase: 'main0', baseBranch: 'main', state: 'rebased' });
    assert.equal(await r.read('new_base'), 'main0\n');
  } finally {
    await fx.cleanup();
  }
});

test('updated: a draft is rebased onto the new head of the PR below', async () => {
  const fx = await stackFixture();
  try {
    fx.git.refs.set(`origin/${branchOf(1)}`, 'head1new');
    await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.deepEqual(call(fx, 'rebaseOnto'), ['head1new', 'head1']);
    assert.deepEqual(call(fx, 'rangeDiff'), ['head1..head2', 'head1new..HEAD']);
  } finally {
    await fx.cleanup();
  }
});

test('base moved: the bottom PR is rebased onto the moved base', async () => {
  const fx = await stackFixture();
  try {
    fx.git.refs.set('origin/main', 'main1');
    await fx.run(stackRebase(fx.opts(1)), 'rebase');
    assert.deepEqual(methods(fx), ['inProgress', 'fetch', 'revParse', 'revParse', 'resetHard', 'rebaseOnto', 'rangeDiff']);
    assert.deepEqual(call(fx, 'rebaseOnto'), ['main1', 'base0']);
  } finally {
    await fx.cleanup();
  }
});

test('rebase conflicts are written as outputs, not escalated', async () => {
  const fx = await stackFixture();
  try {
    fx.git.conflicts = [['src/a.ts', 'src/b.ts']];
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(await outputs(r), {
      conflicts: 'src/a.ts\nsrc/b.ts\n', patch_changed: 'true\n', range_diff: 'conflicts in 2 files\n', new_base: 'head1\n',
    });
    assert.equal(call(fx, 'rangeDiff'), undefined);
    assert.equal((await fx.rebaseFile() as { state: string }).state, 'conflicts');
  } finally {
    await fx.cleanup();
  }
});

test('an unchanged patch writes patch_changed false', async () => {
  const fx = await stackFixture();
  try {
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.deepEqual(await outputs(r), {
      conflicts: 'none\n', patch_changed: 'false\n', range_diff: "No change to the PR's own patch.\n", new_base: 'head1\n',
    });
  } finally {
    await fx.cleanup();
  }
});

test('a changed patch writes the range-diff', async () => {
  const fx = await stackFixture();
  try {
    fx.git.changed = true;
    fx.git.rangeText = '1:  aaa ! 1:  bbb add the key';
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(await r.read('patch_changed'), 'true\n');
    assert.equal(await r.read('range_diff'), '1:  aaa ! 1:  bbb add the key\n');
  } finally {
    await fx.cleanup();
  }
});

test('new_base is the commit the PR was rebased onto', async () => {
  const fx = await stackFixture();
  try {
    // PR 2 was pushed by Percolator (a restack before): its recorded head is the full sha origin has
    const sha = '0123456789abcdef0123456789abcdef01234567';
    fx.git.refs.set(`origin/${branchOf(2)}`, sha);
    const s = await fx.stack();
    s.prs[1]!.head = sha;
    await writeStack(fx.parentDir, s);
    const r = await fx.run(stackRebase(fx.opts(3)), 'rebase');
    assert.equal(await r.read('new_base'), `${sha}\n`);
    assert.deepEqual(call(fx, 'rangeDiff'), ['head2..head3', `${sha}..HEAD`]);
  } finally {
    await fx.cleanup();
  }
});

test('an unexpected git failure escalates with the run to resume', async () => {
  const fx = await stackFixture();
  try {
    fx.git.resetHard = async () => { throw new Error('git reset --hard head2 failed: locked'); };
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.reason, `stack.rebase: git reset --hard head2 failed: locked; fix the cause, then perc resume ${EVENT}`);
  } finally {
    await fx.cleanup();
  }
});

test('someone pushed to a draft: escalate, and a resume accepts their commits', async () => {
  const fx = await stackFixture();
  try {
    fx.git.refs.set(`origin/${branchOf(2)}`, 'abcdef0123456');
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: `stack.rebase: ${branchOf(2)} of PR #12 has commits Percolator did not push (at abcdef0, expected head2); check them, then perc resume ${EVENT} to restack on top of them`,
    });
    assert.equal(call(fx, 'resetHard'), undefined);
    assert.deepEqual(await fx.rebaseFile(), { number: 12, k: 2, accepted: 'abcdef0123456' });
    // the resume: HEAD is not origin's head, yet nothing ran, so the whole rebase runs on top of their commits
    fx.git.refs.set('HEAD', 'head2');
    fx.git.calls = [];
    const again = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(again.outcome.status, 'pass');
    assert.deepEqual(call(fx, 'resetHard'), ['abcdef0123456']);
    assert.deepEqual(call(fx, 'rebaseOnto'), ['head1', 'head1']);
    assert.deepEqual(await fx.rebaseFile(), {
      number: 12, k: 2, from: 'abcdef0123456', onto: 'head1', newBase: 'head1', baseBranch: branchOf(1), accepted: 'abcdef0123456', state: 'rebased',
    });
  } finally {
    await fx.cleanup();
  }
});

test('someone pushed to a ready PR: no escalation, their head is the lease', async () => {
  const fx = await stackFixture();
  try {
    fx.git.refs.set(`origin/${branchOf(1)}`, 'theirs1');
    const r = await fx.run(stackRebase(fx.opts(1)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(call(fx, 'resetHard'), ['theirs1']);
    assert.equal((await fx.rebaseFile() as { from: string }).from, 'theirs1');
  } finally {
    await fx.cleanup();
  }
});

test('a re-run with a rebase in progress resets nothing and reports the unmerged files', async () => {
  const fx = await stackFixture();
  try {
    await fx.writeRebaseFile({ number: 12, k: 2, from: 'head2', onto: 'head1', newBase: 'main0', state: 'conflicts' });
    fx.git.inProgressState = 'rebase';
    fx.git.unmergedFiles = ['src/a.ts'];
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(await outputs(r), {
      conflicts: 'src/a.ts\n', patch_changed: 'true\n', range_diff: 'a rebase is in progress; conflicts in 1 files\n', new_base: 'main0\n',
    });
    assert.deepEqual(methods(fx), ['inProgress', 'unmerged']);
    fx.git.unmergedFiles = [];
    const staged = await fx.run(stackRebase(fx.opts(2)), 'rebase2');
    assert.equal(await staged.read('conflicts'), 'none\n');
    assert.equal(await staged.read('range_diff'), 'a rebase is in progress; conflicts in 0 files\n');
  } finally {
    await fx.cleanup();
  }
});

test('a re-run after the rebase finished recomputes the outputs without resetting', async () => {
  const fx = await stackFixture();
  try {
    for (const state of ['rebased', 'conflicts']) {
      await fx.writeRebaseFile({ number: 12, k: 2, from: 'head2', onto: 'head1', newBase: 'main0', state });
      fx.git.calls = [];
      fx.git.changed = true;
      fx.git.rangeText = 'changed';
      const r = await fx.run(stackRebase(fx.opts(2)), `rebase-${state}`);
      assert.deepEqual(methods(fx), ['inProgress', 'rangeDiff']);
      assert.deepEqual(call(fx, 'rangeDiff'), ['head1..head2', 'main0..HEAD']);
      assert.deepEqual(await outputs(r), { conflicts: 'none\n', patch_changed: 'true\n', range_diff: 'changed\n', new_base: 'main0\n' });
    }
  } finally {
    await fx.cleanup();
  }
});

test('a re-run after a crash between planning and rebasing rebases again', async () => {
  const fx = await stackFixture();
  try {
    await fx.writeRebaseFile({ number: 12, k: 2, from: 'head2', onto: 'head1', newBase: 'head1', state: 'planned' });
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(call(fx, 'resetHard'), ['head2']);
    assert.deepEqual(call(fx, 'rebaseOnto'), ['head1', 'head1']);
    assert.equal((await fx.rebaseFile() as { state: string }).state, 'rebased');
  } finally {
    await fx.cleanup();
  }
});

test('a merged PR is skipped', async () => {
  const fx = await stackFixture();
  try {
    fx.gh.prs[1]!.state = 'MERGED';
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(await outputs(r), {
      conflicts: 'none\n', patch_changed: 'false\n', range_diff: 'PR #12 is merged; nothing to restack\n', new_base: 'none\n',
    });
    assert.deepEqual(await fx.rebaseFile(), { number: 12, k: 2, skip: true });
    assert.deepEqual(methods(fx), ['inProgress']);
  } finally {
    await fx.cleanup();
  }
});

test('a PR no stack lists escalates', async () => {
  const fx = await stackFixture();
  try {
    const r = await fx.run(stackRebase({ ...fx.opts(2), inputs: { pr: 'https://github.com/o/r/pull/99' } }), 'rebase');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: 'stack.rebase: https://github.com/o/r/pull/99 is not a PR of any stack Percolator follows in github.com/o/r; pass a PR from the stack perc status shows',
    });
    assert.deepEqual(methods(fx), []);
  } finally {
    await fx.cleanup();
  }
});

test('a re-run with a rebase in progress after a crash at planned records the conflicts state', async () => {
  const fx = await stackFixture();
  try {
    await fx.writeRebaseFile({ number: 12, k: 2, from: 'head2', onto: 'head1', newBase: 'main0', state: 'planned' });
    fx.git.inProgressState = 'rebase';
    fx.git.unmergedFiles = ['src/a.ts'];
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(await fx.rebaseFile(), { number: 12, k: 2, from: 'head2', onto: 'head1', newBase: 'main0', state: 'conflicts' });
    assert.equal(call(fx, 'resetHard'), undefined);
  } finally {
    await fx.cleanup();
  }
});

test('a changed range-diff with no text does not say the patch is unchanged', async () => {
  const fx = await stackFixture();
  try {
    fx.git.changed = true;
    fx.git.rangeText = '';
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(await r.read('patch_changed'), 'true\n');
    assert.notEqual(await r.read('range_diff'), "No change to the PR's own patch.\n");
  } finally {
    await fx.cleanup();
  }
});
