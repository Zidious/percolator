import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { updateStack, updateStackPr } from '../../src/stack/file.ts';
import { cliStackGit } from '../../src/stack/git.ts';
import { stackPush } from '../../src/stack/push.ts';
import { git, makeRepo } from '../helpers/git-repo.ts';
import { EVENT, branchOf, stackFixture } from '../helpers/stack-fixture.ts';
import type { StackFx } from '../helpers/stack-fixture.ts';

const calls = (fx: StackFx, method: string): unknown[][] => fx.git.calls.filter((c) => c.method === method).map((c) => c.args.slice(1));
const pushes = (fx: StackFx) => fx.ghStack.calls.filter((c) => c.method === 'push');

/** What gh stack push does in these tests: origin gets the local heads of layers 2 and 3. */
function pushMoves(fx: StackFx): void {
  fx.git.refs.set(branchOf(2), 'new2abcdef');
  fx.git.refs.set(branchOf(3), 'new3abcdef');
  fx.ghStack.on('push', () => {
    fx.git.refs.set(`origin/${branchOf(2)}`, 'new2abcdef');
    fx.git.refs.set(`origin/${branchOf(3)}`, 'new3abcdef');
  });
}

test('pushes the stack once and records the head of each layer from the PR up', async () => {
  const fx = await stackFixture();
  try {
    pushMoves(fx);
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(pushes(fx).map((c) => c.cwd), [fx.opts(2).worktree]);
    assert.equal(await r.read('pushed'), `${branchOf(2)} at new2abc\n${branchOf(3)} at new3abc\n`);
    assert.deepEqual((await fx.stack()).prs.map((p) => p.head), ['head1', 'new2abcdef', 'new3abcdef']);
  } finally {
    await fx.cleanup();
  }
});

test('checks each layer against what origin had, from the head the layer below had before the restack', async () => {
  const fx = await stackFixture();
  try {
    pushMoves(fx);
    await fx.writeRebaseFile({ number: 12, k: 2, before: { [branchOf(2)]: 'carried2', [branchOf(3)]: 'head3' }, trunkBefore: 'main0', state: 'rebased' });
    await fx.run(stackPush(fx.opts(2)), 'push');
    assert.deepEqual(calls(fx, 'cherry'), [
      [`origin/${branchOf(2)}`, 'head2', 'head1'],
      ['origin/main', 'head2', 'head1'],
      [`origin/${branchOf(3)}`, 'head3', 'carried2'],
      ['origin/main', 'head3', 'carried2'],
    ]);
  } finally {
    await fx.cleanup();
  }
});

test('the bottom layer is checked from the trunk', async () => {
  const fx = await stackFixture();
  try {
    await fx.run(stackPush(fx.opts(1)), 'push');
    assert.deepEqual(calls(fx, 'cherry').slice(0, 2), [
      [`origin/${branchOf(1)}`, 'head1', 'origin/main'],
      ['origin/main', 'head1', 'origin/main'],
    ]);
  } finally {
    await fx.cleanup();
  }
});

test('a push that dropped commits that were on GitHub escalates and records nothing', async () => {
  const fx = await stackFixture();
  try {
    pushMoves(fx);
    fx.git.cherries.set(`origin/${branchOf(3)}..head3`, ['c1aaaaaaaa', 'c2bbbbbbbb']);
    fx.git.cherries.set('origin/main..head3', ['c1aaaaaaaa', 'c2bbbbbbbb']);
    const before = await fx.stack();
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: `stack.push: the push to ${branchOf(3)} (PR #13) dropped c1aaaaa, c2bbbbb that were on GitHub; restore them, then perc resume ${EVENT}`,
    });
    assert.deepEqual(await fx.stack(), before);
  } finally {
    await fx.cleanup();
  }
});

test('a rebase or cherry-pick still in progress escalates and pushes nothing', async () => {
  const fx = await stackFixture();
  try {
    const wt = fx.opts(2).worktree;
    for (const [what, how] of [['rebase', 'gh stack rebase --continue'], ['cherry-pick', 'git cherry-pick --continue']] as const) {
      fx.git.inProgressState = what;
      const r = await fx.run(stackPush(fx.opts(2)), `push-${what}`);
      assert.deepEqual(r.outcome, {
        status: 'escalate',
        outputs: {},
        reason: `stack.push: a ${what} is still in progress in ${wt} (PR #12); finish it (${how}) or abort it, then perc resume ${EVENT}`,
      });
    }
    assert.deepEqual(pushes(fx), []);
  } finally {
    await fx.cleanup();
  }
});

test('a skipped restack pushes nothing', async () => {
  const fx = await stackFixture();
  try {
    await fx.writeRebaseFile({ number: 12, k: 2, skip: true });
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.equal(await r.read('pushed'), 'nothing to push\n');
    assert.deepEqual(pushes(fx), []);
  } finally {
    await fx.cleanup();
  }
});

test('an unexpected gh stack failure escalates with the run to resume', async () => {
  const fx = await stackFixture();
  try {
    fx.ghStack.fail('push', 'failed');
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.reason, `stack.push: gh stack push failed (exit 1): fake failed; fix the cause, then perc resume ${EVENT}`);
  } finally {
    await fx.cleanup();
  }
});

test('a PR no stack lists escalates', async () => {
  const fx = await stackFixture();
  try {
    const r = await fx.run(stackPush({ ...fx.opts(2), inputs: { pr: 'https://github.com/o/r/pull/99' } }), 'push');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: 'stack.push: https://github.com/o/r/pull/99 is not a PR of any stack Percolator follows in github.com/o/r; pass a PR from the stack perc status shows',
    });
    assert.deepEqual(pushes(fx), []);
  } finally {
    await fx.cleanup();
  }
});

async function commitFile(cwd: string, file: string, content: string): Promise<string> {
  await fs.writeFile(path.join(cwd, file), content);
  await git(cwd, 'add', '.');
  await git(cwd, 'commit', '--quiet', '-m', file);
  return git(cwd, 'rev-parse', 'HEAD');
}

test('a layer above a lower layer of several commits that was squash-merged loses nothing (real git)', async (t) => {
  const fx = await stackFixture();
  const env = await makeRepo();
  t.after(async () => {
    await env.cleanup();
    await fx.cleanup();
  });
  const root = env.root;
  const [l1, l2] = [branchOf(1), branchOf(2)];
  await git(root, 'checkout', '--quiet', '-b', l1);
  await commitFile(root, 'a1.txt', 'a1');
  const head1 = await commitFile(root, 'a2.txt', 'a2');
  await git(root, 'checkout', '--quiet', '-b', l2);
  const head2 = await commitFile(root, 'b1.txt', 'b1');
  await git(root, 'push', '--quiet', 'origin', l1, l2);
  // layer 1 is squash-merged into main, and layer 2 restacked onto it without layer 1's commits
  await git(root, 'checkout', '--quiet', 'main');
  await git(root, 'merge', '--quiet', '--squash', l1);
  await git(root, 'commit', '--quiet', '-m', 'layer 1 (squashed)');
  await git(root, 'push', '--quiet', 'origin', 'main');
  await git(root, 'rebase', '--quiet', '--onto', 'main', head1, l2);
  await updateStackPr(fx.parentDir, 1, { state: 'merged', head: head1 });
  await updateStackPr(fx.parentDir, 2, { head: head2 });
  const s = await fx.stack();
  await updateStack(fx.parentDir, () => ({ ...s, prs: s.prs.filter((p) => p.k < 3) }));
  fx.ghStack.on('push', async (cwd) => {
    await git(cwd, 'push', '--quiet', '--force', 'origin', l2);
  });

  const r = await fx.run(stackPush({ ...fx.opts(2), git: cliStackGit, worktree: root }), 'push');
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  assert.equal((await fx.stack()).prs[1]!.head, await git(root, 'rev-parse', l2));
});
