import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stackPush } from '../../src/stack/push.ts';
import { stackRebase } from '../../src/stack/rebase.ts';
import { EVENT, REPO, branchOf, stackFixture } from '../helpers/stack-fixture.ts';
import type { StackFx } from '../helpers/stack-fixture.ts';

const call = (fx: StackFx, method: string): unknown[] | undefined => fx.git.calls.find((c) => c.method === method)?.args.slice(1);
const ghCalls = (fx: StackFx, method: string): unknown[][] => fx.gh.calls.filter((c) => c.method === method).map((c) => c.args);

/** PR 1 merged; PR 2 was rebased by stack.rebase from head2 onto main0 and is now at new2abcdef. */
async function rebasedPr2(fx: StackFx): Promise<void> {
  fx.gh.prs[0]!.state = 'MERGED';
  await fx.writeRebaseFile({ number: 12, k: 2, from: 'head2', onto: 'head1', newBase: 'main0', baseBranch: 'main', state: 'rebased' });
  fx.git.refs.set('HEAD', 'new2abcdef');
}

test('pushes with the lease and records head and onto', async () => {
  const fx = await stackFixture();
  try {
    await rebasedPr2(fx);
    fx.gh.prs[1]!.base = 'main'; // GitHub retargeted it when PR 1's branch went away
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.equal(await r.read('pushed'), `${branchOf(2)} at new2abc\n`);
    assert.deepEqual(call(fx, 'pushLease'), [branchOf(2), 'head2']);
    assert.deepEqual(ghCalls(fx, 'retargetPr'), []);
    const pr = (await fx.stack()).prs[1]!;
    assert.deepEqual({ head: pr.head, onto: pr.onto, base: pr.base }, { head: 'new2abcdef', onto: 'main0', base: 'main' });
  } finally {
    await fx.cleanup();
  }
});

test('retargets PR 2 to the base when GitHub did not', async () => {
  const fx = await stackFixture();
  try {
    await rebasedPr2(fx);
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(ghCalls(fx, 'retargetPr'), [[REPO, 12, 'main']]);
    assert.equal(fx.gh.prs[1]!.base, 'main');
  } finally {
    await fx.cleanup();
  }
});

test('a PR with an open PR below keeps targeting its branch', async () => {
  const fx = await stackFixture();
  try {
    await fx.writeRebaseFile({ number: 13, k: 3, from: 'head3', onto: 'head2', newBase: 'head2new', baseBranch: branchOf(2), state: 'rebased' });
    fx.git.refs.set('HEAD', 'new3abcdef');
    const r = await fx.run(stackPush(fx.opts(3)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(ghCalls(fx, 'retargetPr'), []);
    const pr = (await fx.stack()).prs[2]!;
    assert.deepEqual({ head: pr.head, onto: pr.onto, base: pr.base }, { head: 'new3abcdef', onto: 'head2new', base: branchOf(2) });
  } finally {
    await fx.cleanup();
  }
});

test('a push without a restack keeps the recorded base, so a merged PR below still restacks it', async () => {
  const fx = await stackFixture();
  try {
    // PR 1 was squash-merged while a check-fix run on PR 2 waited; GitHub retargeted PR 2 to main
    fx.gh.prs[0]!.state = 'MERGED';
    fx.gh.prs[1]!.base = 'main';
    fx.git.mergeBases.set(`HEAD..origin/${branchOf(2)}`, 'head2');
    fx.git.refs.set('HEAD', 'fix2abcdef');
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(ghCalls(fx, 'retargetPr'), []);
    const pr = (await fx.stack()).prs[1]!;
    assert.deepEqual({ head: pr.head, onto: pr.onto, base: pr.base }, { head: 'fix2abcdef', onto: 'head1', base: branchOf(1) });
  } finally {
    await fx.cleanup();
  }
});

test('a failed lease escalates, saying a resume would fail again and a new run builds on their commits', async () => {
  const fx = await stackFixture();
  try {
    await rebasedPr2(fx);
    fx.git.lease = 'lease-failed';
    const before = await fx.stack();
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: `stack.push: someone pushed to ${branchOf(2)} (PR #12) since Percolator read it, so a resume would fail again; perc delete ${EVENT}, and the next run on PR #12 builds on their commits (perc watch starts it again for any event but a failed check)`,
    });
    assert.deepEqual(await fx.stack(), before);
    assert.deepEqual(ghCalls(fx, 'retargetPr'), []);
  } finally {
    await fx.cleanup();
  }
});

test('an unexpected git failure escalates with the run to resume', async () => {
  const fx = await stackFixture();
  try {
    await rebasedPr2(fx);
    fx.git.pushLease = async () => { throw new Error('git push failed: connection reset'); };
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.reason, `stack.push: git push failed: connection reset; fix the cause, then perc resume ${EVENT}`);
  } finally {
    await fx.cleanup();
  }
});

test('a rebase still in progress escalates and pushes nothing', async () => {
  const fx = await stackFixture();
  try {
    await rebasedPr2(fx);
    for (const what of ['rebase', 'cherry-pick'] as const) {
      fx.git.inProgressState = what;
      const r = await fx.run(stackPush(fx.opts(2)), `push-${what}`);
      assert.deepEqual(r.outcome, {
        status: 'escalate',
        outputs: {},
        reason: `stack.push: a ${what} is still in progress in ${fx.opts(2).worktree} (PR #12); finish it (git ${what} --continue) or abort it, then perc resume ${EVENT}`,
      });
    }
    assert.equal(call(fx, 'pushLease'), undefined);
  } finally {
    await fx.cleanup();
  }
});

test('a resume after a successful push pushes nothing', async () => {
  const fx = await stackFixture();
  try {
    await rebasedPr2(fx);
    fx.git.refs.set(`origin/${branchOf(2)}`, 'new2abcdef');
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.equal(call(fx, 'pushLease'), undefined);
    assert.equal(await r.read('pushed'), `${branchOf(2)} at new2abc\n`);
    assert.equal((await fx.stack()).prs[1]!.head, 'new2abcdef');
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
    assert.equal(call(fx, 'pushLease'), undefined);
  } finally {
    await fx.cleanup();
  }
});

test('push without a rebase file on a ready PR that a human pushed to leases on their head', async () => {
  const fx = await stackFixture();
  try {
    // the run started from origin/<branch> after a human pushed theirs1; the run's fix is on top of it
    fx.git.mergeBases.set(`HEAD..origin/${branchOf(1)}`, 'theirs1');
    fx.git.refs.set(`origin/${branchOf(1)}`, 'theirs1');
    fx.git.refs.set('HEAD', 'fix1abcdef');
    const r = await fx.run(stackPush(fx.opts(1)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(call(fx, 'pushLease'), [branchOf(1), 'theirs1']);
    const pr = (await fx.stack()).prs[0]!;
    assert.deepEqual({ head: pr.head, onto: pr.onto, base: pr.base }, { head: 'fix1abcdef', onto: 'base0', base: 'main' });
  } finally {
    await fx.cleanup();
  }
});

test('push without a rebase file on a draft that someone pushed to escalates, and a resume accepts their commits', async () => {
  const fx = await stackFixture();
  try {
    fx.git.mergeBases.set(`HEAD..origin/${branchOf(2)}`, 'theirs2abc');
    fx.git.refs.set(`origin/${branchOf(2)}`, 'theirs2abc');
    fx.git.refs.set('HEAD', 'fix2abcdef');
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: `stack.push: ${branchOf(2)} of PR #12 has commits Percolator did not push (at theirs2, expected head2); check them, then perc resume ${EVENT} to push on top of them`,
    });
    assert.equal(call(fx, 'pushLease'), undefined);
    assert.deepEqual(await fx.rebaseFile(), { number: 12, k: 2, accepted: 'theirs2abc' });
    const again = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(again.outcome.status, 'pass');
    assert.deepEqual(call(fx, 'pushLease'), [branchOf(2), 'theirs2abc']);
  } finally {
    await fx.cleanup();
  }
});

test('a PR no stack lists escalates', async () => {
  const fx = await stackFixture();
  try {
    const r = await fx.run(stackPush({ ...fx.opts(2), inputs: { pr: '#99' } }), 'push');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: 'stack.push: #99 is not a PR of any stack Percolator follows in github.com/o/r; pass a PR from the stack perc status shows',
    });
  } finally {
    await fx.cleanup();
  }
});

test('a push after a crash mid-rebase leases on the rebase file once the rebase is finished', async () => {
  const fx = await stackFixture();
  try {
    fx.gh.prs[0]!.state = 'MERGED';
    await fx.writeRebaseFile({ number: 12, k: 2, from: 'head2', onto: 'head1', newBase: 'main0', baseBranch: 'main', state: 'planned' });
    fx.git.inProgressState = 'rebase';
    fx.git.unmergedFiles = ['src/a.ts'];
    await fx.run(stackRebase(fx.opts(2)), 'rebase');
    // the resolve stage finished the rebase
    fx.git.inProgressState = undefined;
    fx.git.refs.set('HEAD', 'new2abcdef');
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(call(fx, 'pushLease'), [branchOf(2), 'head2']);
    assert.equal(call(fx, 'mergeBase'), undefined);
    const pr = (await fx.stack()).prs[1]!;
    assert.deepEqual({ head: pr.head, onto: pr.onto, base: pr.base }, { head: 'new2abcdef', onto: 'main0', base: 'main' });
  } finally {
    await fx.cleanup();
  }
});

test('a resume after a push without a rebase file to a draft pushes nothing and does not escalate', async () => {
  const fx = await stackFixture();
  try {
    // the push went through (origin and its tracking ref are at HEAD), then the run stopped before recording it
    fx.git.refs.set('HEAD', 'fix2abcdef');
    fx.git.refs.set(`origin/${branchOf(2)}`, 'fix2abcdef');
    fx.git.mergeBases.set(`HEAD..origin/${branchOf(2)}`, 'fix2abcdef');
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.equal(call(fx, 'pushLease'), undefined);
    assert.equal(await r.read('pushed'), `${branchOf(2)} at fix2abc\n`);
    const pr = (await fx.stack()).prs[1]!;
    assert.deepEqual({ head: pr.head, onto: pr.onto, base: pr.base }, { head: 'fix2abcdef', onto: 'head1', base: branchOf(1) });
  } finally {
    await fx.cleanup();
  }
});

test('a push origin refuses (a protected branch, a hook) escalates with its reason, not as someone pushing', async () => {
  const fx = await stackFixture();
  try {
    await rebasedPr2(fx);
    fx.git.lease = { refused: 'error: GH006: Protected branch update failed; HEAD -> x (protected branch hook declined)' };
    const before = await fx.stack();
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: `stack.push: origin refused the push to ${branchOf(2)} (PR #12): error: GH006: Protected branch update failed; HEAD -> x (protected branch hook declined); let Percolator push to that branch (branch protection or a hook), then perc resume ${EVENT}`,
    });
    assert.deepEqual(await fx.stack(), before);
  } finally {
    await fx.cleanup();
  }
});
