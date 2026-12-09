import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { updateStack, updateStackPr } from '../../src/stack/file.ts';
import { cliStackGit } from '../../src/stack/git.ts';
import { carryForeign } from '../../src/stack/guard.ts';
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

/** stack.rebase ran in this run (it carries; stack.push then only guards), recording no heads. */
const restacked = (fx: StackFx, k: number) => fx.writeRebaseFile({ number: 10 + k, k, before: {}, trunkBefore: 'main0', state: 'rebased' });

test('pushes the stack once and records the head of every open layer, lower ones too', async () => {
  const fx = await stackFixture();
  try {
    for (const k of [1, 2, 3]) fx.git.refs.set(branchOf(k), `new${k}abcdef`);
    fx.ghStack.on('push', () => {
      for (const k of [1, 2, 3]) fx.git.refs.set(`origin/${branchOf(k)}`, `new${k}abcdef`);
    });
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(pushes(fx).map((c) => c.cwd), [fx.opts(2).worktree]);
    assert.equal(await r.read('pushed'), `${branchOf(1)} at new1abc\n${branchOf(2)} at new2abc\n${branchOf(3)} at new3abc\n`);
    assert.deepEqual((await fx.stack()).prs.map((p) => p.head), ['new1abcdef', 'new2abcdef', 'new3abcdef']);
  } finally {
    await fx.cleanup();
  }
});

test('a push that dropped commits on a layer below the PR escalates and records nothing', async () => {
  const fx = await stackFixture();
  try {
    fx.git.refs.set(`origin/${branchOf(1)}`, 'theirs1');
    fx.git.cherries.set(`origin/${branchOf(1)}..theirs1`, ['c1aaaaaaaa']);
    fx.git.cherries.set('origin/main..theirs1', ['c1aaaaaaaa']);
    await restacked(fx, 3);
    const before = await fx.stack();
    const r = await fx.run(stackPush(fx.opts(3)), 'push');
    assert.equal(r.outcome.reason, `stack.push: the push to ${branchOf(1)} (PR #11) dropped c1aaaaa that were on GitHub; restore them, then perc resume ${EVENT}`);
    assert.deepEqual(await fx.stack(), before);
  } finally {
    await fx.cleanup();
  }
});

test('checks the commits on GitHub since the recorded head, looking for their picks above the head the layer below had before the restack', async () => {
  const fx = await stackFixture();
  try {
    const [b2, b3] = [branchOf(2), branchOf(3)];
    // someone pushed to layers 2 and 3; the carry picked their commits with a resolution, so the patches differ
    fx.git.refs.set(`origin/${b2}`, 'theirs2');
    fx.git.refs.set(`origin/${b3}`, 'theirs3');
    pushMoves(fx);
    for (const [b, c] of [[b2, 'theirs2'], [b3, 'theirs3']] as const) {
      fx.git.cherries.set(`origin/${b}..${c}`, [c]);
      fx.git.cherries.set(`origin/main..${c}`, [c]);
    }
    fx.git.picked.set(`head1..origin/${b2}`, ['theirs2']);
    fx.git.picked.set(`carried2..origin/${b3}`, ['theirs3']);
    await fx.writeRebaseFile({ number: 12, k: 2, before: { [b2]: 'carried2', [b3]: 'carried3' }, trunkBefore: 'main0', state: 'rebased' });
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.reason, undefined);
    assert.deepEqual(calls(fx, 'cherry'), [
      [`origin/${branchOf(1)}`, 'head1', 'head1'],
      ['origin/main', 'head1', 'head1'],
      [`origin/${b2}`, 'theirs2', 'head2'],
      ['origin/main', 'theirs2', 'head2'],
      [`origin/${b3}`, 'theirs3', 'head3'],
      ['origin/main', 'theirs3', 'head3'],
    ]);
    assert.deepEqual(calls(fx, 'pickedFrom'), [[`head1..origin/${b2}`], [`carried2..origin/${b3}`]]);
  } finally {
    await fx.cleanup();
  }
});

test('the bottom layer is checked from the trunk', async () => {
  const fx = await stackFixture();
  try {
    const b1 = branchOf(1);
    fx.git.refs.set(`origin/${b1}`, 'theirs1');
    fx.git.cherries.set(`origin/${b1}..theirs1`, ['theirs1']);
    fx.git.cherries.set('origin/main..theirs1', ['theirs1']);
    fx.git.picked.set(`origin/main..origin/${b1}`, ['theirs1']);
    await restacked(fx, 1);
    const r = await fx.run(stackPush(fx.opts(1)), 'push');
    assert.equal(r.outcome.reason, undefined);
    assert.deepEqual(calls(fx, 'pickedFrom')[0], [`origin/main..origin/${b1}`]);
  } finally {
    await fx.cleanup();
  }
});

test('a push that dropped commits that were on GitHub escalates and records nothing', async () => {
  const fx = await stackFixture();
  try {
    fx.git.refs.set(`origin/${branchOf(3)}`, 'theirs3');
    pushMoves(fx);
    fx.git.cherries.set(`origin/${branchOf(3)}..theirs3`, ['c1aaaaaaaa', 'c2bbbbbbbb']);
    fx.git.cherries.set('origin/main..theirs3', ['c1aaaaaaaa', 'c2bbbbbbbb']);
    await restacked(fx, 2);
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

/**
 * Layer 1 alone, which perc pushed at `head` (f.txt `mine`), with a second clone `other`; gh stack push force-pushes
 * the local layer branch. `push()` runs stack.push on PR 1 from `root`.
 */
async function oneLayer(t: { after(fn: () => Promise<void>): void }) {
  const fx = await stackFixture();
  const env = await makeRepo();
  t.after(async () => {
    await env.cleanup();
    await fx.cleanup();
  });
  const root = env.root;
  const l1 = branchOf(1);
  await git(root, 'checkout', '--quiet', '-b', l1);
  const head = await commitFile(root, 'f.txt', 'mine');
  await git(root, 'push', '--quiet', 'origin', l1);
  const other = path.join(path.dirname(root), 'other');
  await git(path.dirname(root), 'clone', '--quiet', env.origin, other);
  const s = await fx.stack();
  await updateStack(fx.parentDir, () => ({ ...s, prs: s.prs.filter((p) => p.k === 1).map((p) => ({ ...p, head })) }));
  fx.ghStack.on('push', async (cwd) => {
    await git(cwd, 'push', '--quiet', '--force', 'origin', l1);
  });
  const push = () => fx.run(stackPush({ ...fx.opts(1), git: cliStackGit, worktree: root }), 'push');
  return { fx, root, other, l1, head, push };
}

/** `other` pushes a commit on layer 1 that writes `file`. */
async function pushByHand(other: string, l1: string, file: string): Promise<string> {
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', l1);
  await fs.writeFile(path.join(other, file), 'theirs');
  await git(other, 'add', '.');
  await git(other, 'commit', '--quiet', '-m', 'by hand');
  await git(other, 'push', '--quiet', 'origin', l1);
  return git(other, 'rev-parse', 'HEAD');
}

test('a push after a rebase conflict resolved by hand loses nothing (real git)', async (t) => {
  const { root, other, push } = await oneLayer(t);
  await fs.writeFile(path.join(other, 'f.txt'), 'trunk');
  await git(other, 'add', '.');
  await git(other, 'commit', '--quiet', '-m', 'trunk moved');
  await git(other, 'push', '--quiet', 'origin', 'main');
  await git(root, 'fetch', '--quiet', 'origin');
  await assert.rejects(git(root, 'rebase', 'origin/main'));
  await fs.writeFile(path.join(root, 'f.txt'), 'resolved');
  await git(root, 'add', '.');
  await git(root, '-c', 'core.editor=true', 'rebase', '--continue');

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
});

test('a push of a commit pushed by hand and carried with a conflict resolved by hand loses nothing (real git)', async (t) => {
  const { root, other, l1, head, push } = await oneLayer(t);
  await pushByHand(other, l1, 'f.txt');
  await commitFile(root, 'f.txt', 'mine too');
  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: l1, head }, { trunk: 'main' }), { conflicts: ['f.txt'] });
  await fs.writeFile(path.join(root, 'f.txt'), 'resolved');
  await git(root, 'add', '.');
  await git(root, '-c', 'core.editor=true', 'cherry-pick', '--continue');

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
});

test('in a run without stack.rebase, a commit pushed by hand during the run is carried and kept on GitHub (real git)', async (t) => {
  const { fx, root, other, l1, push } = await oneLayer(t);
  // the stack-checks pipeline: a layer check commits a fix, and someone pushes to the PR meanwhile
  await commitFile(root, 'fix.txt', 'fixed');
  await pushByHand(other, l1, 'hand.txt');

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  await git(root, 'fetch', '--quiet', 'origin');
  assert.equal(await git(root, 'show', `origin/${l1}:hand.txt`), 'theirs');
  assert.equal(await git(root, 'show', `origin/${l1}:fix.txt`), 'fixed');
  assert.equal(await git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), l1);
  assert.equal((await fx.stack()).prs[0]!.head, await git(root, 'rev-parse', `origin/${l1}`));
});

test('in a run without stack.rebase, a carry that conflicts escalates with stack.rebase\'s text and pushes nothing (real git)', async (t) => {
  const { fx, root, other, l1, push } = await oneLayer(t);
  await pushByHand(other, l1, 'f.txt');
  await commitFile(root, 'f.txt', 'mine too');

  const r = await push();
  assert.equal(r.outcome.reason, `stack.push: carrying the commits pushed by hand to ${l1} (PR #11) conflicts in f.txt; resolve the cherry-pick in ${root} (git cherry-pick --continue), then perc resume ${EVENT}`);
  assert.deepEqual(pushes(fx), []);
});

test('in a run without stack.rebase, a layer force-pushed on GitHub escalates and pushes nothing', async () => {
  const fx = await stackFixture();
  try {
    fx.git.refs.set(`origin/${branchOf(1)}`, 'theirs1');
    fx.git.cherries.set(`origin/${branchOf(1)}..head1`, ['lost1']);
    fx.git.cherries.set('origin/main..head1', ['lost1']);
    const r = await fx.run(stackPush(fx.opts(2)), 'push');
    assert.equal(r.outcome.reason, `stack.push: ${branchOf(1)} (PR #11) was force-pushed on GitHub without lost1 subject of lost1; restore them there, then perc resume ${EVENT}`);
    assert.deepEqual(pushes(fx), []);
  } finally {
    await fx.cleanup();
  }
});

/**
 * Layers 1 and 2, which perc pushed at `head1` and `head2` (l2 on l1), with a second clone `other`. gh stack rebase
 * restacks l2 onto the local l1 (from `head1`), and gh stack push force-pushes both layers. `push()` runs stack.push on PR 2.
 */
async function twoLayers(t: { after(fn: () => Promise<void>): void }) {
  const fx = await stackFixture();
  const env = await makeRepo();
  t.after(async () => {
    await env.cleanup();
    await fx.cleanup();
  });
  const root = env.root;
  const [l1, l2] = [branchOf(1), branchOf(2)];
  await git(root, 'checkout', '--quiet', '-b', l1);
  const head1 = await commitFile(root, 'l1.txt', 'l1');
  await git(root, 'checkout', '--quiet', '-b', l2);
  const head2 = await commitFile(root, 'l2.txt', 'l2');
  await git(root, 'push', '--quiet', 'origin', l1, l2);
  const other = path.join(path.dirname(root), 'other');
  await git(path.dirname(root), 'clone', '--quiet', env.origin, other);
  const s = await fx.stack();
  const heads = [head1, head2];
  await updateStack(fx.parentDir, () => ({ ...s, prs: s.prs.filter((p) => p.k < 3).map((p) => ({ ...p, head: heads[p.k - 1]! })) }));
  let crash: string[] | undefined;
  /** stack-push.json as it was during the last gh stack push */
  let marker = '';
  fx.ghStack.on('push', async (cwd) => {
    marker = await fs.readFile(path.join(fx.eventDir, 'stack-push.json'), 'utf8');
    await git(cwd, 'push', '--quiet', '--force', 'origin', ...(crash ?? [l1, l2]));
    if (crash !== undefined) {
      crash = undefined;
      throw new Error('perc died');
    }
  });
  /** the next gh stack push pushes `branches` (both layers by default), then perc dies before it records anything */
  const crashAfterPush = (branches: string[] = [l1, l2]) => {
    crash = branches;
  };
  /** perc died after recording the heads, before it cleared stack-push.json */
  const crashAfterRecording = () => fs.writeFile(path.join(fx.eventDir, 'stack-push.json'), marker);
  const restack = async (cwd: string) => {
    await git(cwd, 'rebase', '--quiet', '--onto', l1, head1, l2);
  };
  const push = () => fx.run(stackPush({ ...fx.opts(2), git: cliStackGit, worktree: root }), 'push');
  return { fx, root, other, l1, l2, head1, head2, restack, crashAfterPush, crashAfterRecording, push };
}

/** A fix on layer 1 that adds l2.txt, and layer 2 restacked onto it with the conflict resolved: layer 2's patch changes. */
async function fixAndRestackWithConflict(root: string, l1: string, l2: string): Promise<void> {
  await git(root, 'checkout', '--quiet', l1);
  await commitFile(root, 'l2.txt', 'base');
  await assert.rejects(git(root, 'rebase', '--quiet', l1, l2));
  await fs.writeFile(path.join(root, 'l2.txt'), 'l2');
  await git(root, 'add', '.');
  await git(root, '-c', 'core.editor=true', 'rebase', '--continue');
}

test('a resume after a crash between recording the heads and clearing stack-push.json passes, though a layer\'s patch changed (real git)', async (t) => {
  const { fx, root, l1, l2, crashAfterRecording, push } = await twoLayers(t);
  await fixAndRestackWithConflict(root, l1, l2);
  assert.equal((await push()).outcome.status, 'pass');
  await crashAfterRecording();

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  await assert.rejects(fs.access(path.join(fx.eventDir, 'stack-push.json')));
});

test('a later stack.push in the same run, after a layer\'s patch changed, passes (real git)', async (t) => {
  const { fx, root, l1, l2, push } = await twoLayers(t);
  await fixAndRestackWithConflict(root, l1, l2);
  assert.equal((await push()).outcome.status, 'pass');
  await assert.rejects(fs.access(path.join(fx.eventDir, 'stack-push.json')));

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
});

test('a resume after a push that landed checks what origin had before it too, though a hand push arrived on top since (real git)', async (t) => {
  const { fx, root, other, l1, l2, head1, crashAfterPush, push } = await twoLayers(t);
  await git(root, 'checkout', '--quiet', l1);
  await commitFile(root, 'fix.txt', 'fixed');
  // someone pushes x.txt to layer 1 during the restack, after the carry: the push that lands drops it, then perc dies
  let theirs = '';
  fx.ghStack.on('rebase', async (cwd) => {
    await git(cwd, 'rebase', '--quiet', '--onto', l1, head1, l2);
    if (theirs === '') theirs = await pushByHand(other, l1, 'x.txt');
  });
  crashAfterPush();
  assert.equal((await push()).outcome.status, 'escalate');
  // then a hand push on top of the push that landed
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', '-B', l1, `origin/${l1}`);
  await commitFile(other, 'y.txt', 'theirs');
  await git(other, 'push', '--quiet', 'origin', l1);

  const r = await push();
  assert.equal(r.outcome.reason, `stack.push: the push to ${l1} (PR #11) dropped ${theirs.slice(0, 7)} that were on GitHub; restore them, then perc resume ${EVENT}`);
});

test('after two pushes that landed and two crashes, a commit origin had before the first push and that push dropped is still reported (real git)', async (t) => {
  const { fx, root, other, l1, l2, crashAfterPush, push } = await twoLayers(t);
  await git(root, 'checkout', '--quiet', l1);
  await commitFile(root, 'fix.txt', 'fixed');
  // someone pushes x.txt to layer 1 during the first restack, after the carry: the first push drops it, then perc dies
  let theirs = '';
  fx.ghStack.on('rebase', async (cwd) => {
    await git(cwd, 'rebase', '--quiet', l1, l2);
    if (theirs === '') theirs = await pushByHand(other, l1, 'x.txt');
  });
  crashAfterPush();
  assert.equal((await push()).outcome.status, 'escalate');
  // a hand push on top of the first push; the resume carries it, its push lands, and perc dies again
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', '-B', l1, `origin/${l1}`);
  await commitFile(other, 'y.txt', 'theirs');
  await git(other, 'push', '--quiet', 'origin', l1);
  crashAfterPush();
  assert.equal((await push()).outcome.status, 'escalate');
  await git(root, 'fetch', '--quiet', 'origin');
  assert.equal(await git(root, 'show', `origin/${l1}:y.txt`), 'theirs');

  const r = await push();
  assert.equal(r.outcome.reason, `stack.push: the push to ${l1} (PR #11) dropped ${theirs.slice(0, 7)} that were on GitHub; restore them, then perc resume ${EVENT}`);
});

test('a resume after a push that reached only layer 1 carries a hand push to layer 2 instead of taking it for a force-push (real git)', async (t) => {
  const { root, other, l1, l2, crashAfterPush, push } = await twoLayers(t);
  await git(root, 'checkout', '--quiet', l1);
  await commitFile(root, 'fix.txt', 'fixed');
  await git(root, 'rebase', '--quiet', l1, l2);
  crashAfterPush([l1]);
  assert.equal((await push()).outcome.status, 'escalate');
  await pushByHand(other, l2, 'hand.txt');

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  await git(root, 'fetch', '--quiet', 'origin');
  assert.equal(await git(root, 'show', `origin/${l2}:hand.txt`), 'theirs');
  assert.equal(await git(root, 'show', `origin/${l2}:fix.txt`), 'fixed');
});

test('a restack before the push goes back to the PR\'s branch (real git)', async (t) => {
  const { fx, root, l1, l2, restack, push } = await twoLayers(t);
  await git(root, 'checkout', '--quiet', l1);
  await commitFile(root, 'fix.txt', 'fixed');
  fx.ghStack.on('rebase', async (cwd) => {
    await restack(cwd);
    await git(cwd, 'checkout', '--quiet', l1);
  });

  const r = await push();
  assert.equal(r.outcome.status, 'pass');
  assert.equal(await git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), l2);
});

test('in a run without stack.rebase, a resume after a crash between gh stack push and recording the heads passes and records them (real git)', async (t) => {
  const { fx, root, l1, l2, crashAfterPush, push } = await twoLayers(t);
  // the stack-checks fix stage: a fix on layer 1, and layer 2 restacked onto it
  await git(root, 'checkout', '--quiet', l1);
  await commitFile(root, 'fix.txt', 'fixed');
  await git(root, 'rebase', '--quiet', l1, l2);
  crashAfterPush();
  const crashed = await push();
  assert.equal(crashed.outcome.status, 'escalate');
  const recorded = { [l1]: (await fx.stack()).prs[0]!.head, [l2]: (await fx.stack()).prs[1]!.head };
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(fx.eventDir, 'stack-push.json'), 'utf8')), { before: recorded, heads: recorded });

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  assert.deepEqual((await fx.stack()).prs.map((p) => p.head), [await git(root, 'rev-parse', l1), await git(root, 'rev-parse', l2)]);
});

test('a resume after a gh stack push that pushed nothing carries what was pushed by hand meanwhile (real git)', async (t) => {
  const { fx, root, other, l1, head, push } = await oneLayer(t);
  // gh stack push failed before it pushed anything, and someone pushed to the PR before the resume
  await fs.writeFile(path.join(fx.eventDir, 'stack-push.json'), JSON.stringify({ before: { [l1]: head }, heads: { [l1]: head } }));
  await pushByHand(other, l1, 'hand.txt');

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  await git(root, 'fetch', '--quiet', 'origin');
  assert.equal(await git(root, 'show', `origin/${l1}:hand.txt`), 'theirs');
});

test('in a run without stack.rebase, a commit pushed by hand to a lower layer is carried and the layers above it restacked onto it (real git)', async (t) => {
  const { fx, root, other, l1, l2, restack, push } = await twoLayers(t);
  fx.ghStack.on('rebase', restack);
  await pushByHand(other, l1, 'hand.txt');

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  assert.deepEqual(fx.ghStack.calls.filter((c) => c.method === 'rebase').map((c) => [c.cwd, c.args]), [[root, [{ upstack: true, branch: l1, noTrunk: true }]]]);
  await git(root, 'fetch', '--quiet', 'origin');
  assert.equal(await git(root, 'show', `origin/${l1}:hand.txt`), 'theirs');
  assert.equal(await git(root, 'rev-parse', `origin/${l2}~1`), await git(root, 'rev-parse', `origin/${l1}`));
});

test('in a run without stack.rebase, a resume after the restack of a carry was aborted restacks before the push (real git)', async (t) => {
  const { fx, root, other, l1, l2, restack, push } = await twoLayers(t);
  // the restack conflicts; the owner aborts it, so layer 1 keeps the carried commit and layer 2 its old base
  fx.ghStack.fail('rebase', 'conflict');
  fx.ghStack.on('rebase', restack);
  await pushByHand(other, l1, 'hand.txt');
  assert.equal((await push()).outcome.status, 'escalate');
  assert.deepEqual(pushes(fx), []);

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  assert.deepEqual(
    fx.ghStack.calls.filter((c) => c.method === 'rebase').map((c) => c.args),
    [[{ upstack: true, branch: l1, noTrunk: true }], [{ upstack: true, branch: l1, noTrunk: true }]],
  );
  await git(root, 'fetch', '--quiet', 'origin');
  assert.equal(await git(root, 'show', `origin/${l1}:hand.txt`), 'theirs');
  assert.equal(await git(root, 'rev-parse', `origin/${l2}~1`), await git(root, 'rev-parse', `origin/${l1}`));
});

test('in a run without stack.rebase, a hand push after our push landed and before the resume is carried and kept on GitHub (real git)', async (t) => {
  const { fx, root, other, l1, l2, crashAfterPush, push } = await twoLayers(t);
  await git(root, 'checkout', '--quiet', l1);
  await commitFile(root, 'fix.txt', 'fixed');
  await git(root, 'rebase', '--quiet', l1, l2);
  crashAfterPush();
  assert.equal((await push()).outcome.status, 'escalate');
  // perc died after gh stack push; someone pushes to layer 2 before the resume
  await pushByHand(other, l2, 'hand.txt');

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  await git(root, 'fetch', '--quiet', 'origin');
  assert.equal(await git(root, 'show', `origin/${l2}:hand.txt`), 'theirs');
  assert.equal(await git(root, 'show', `origin/${l2}:fix.txt`), 'fixed');
  assert.equal((await fx.stack()).prs[1]!.head, await git(root, 'rev-parse', `origin/${l2}`));
});

test('in a run without stack.rebase, a resume after our push landed escalates when a layer was force-pushed since (real git)', async (t) => {
  const { fx, root, other, l1, l2, crashAfterPush, push } = await twoLayers(t);
  await git(root, 'checkout', '--quiet', l1);
  await commitFile(root, 'fix.txt', 'fixed');
  await git(root, 'rebase', '--quiet', l1, l2);
  crashAfterPush();
  assert.equal((await push()).outcome.status, 'escalate');
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', '-B', l2, `origin/${l1}`);
  await commitFile(other, 'other.txt', 'rewritten');
  await git(other, 'push', '--quiet', '--force', 'origin', l2);

  const r = await push();
  assert.match(r.outcome.reason ?? '', new RegExp(`^stack\\.push: ${l2} \\(PR #12\\) was force-pushed on GitHub without [0-9a-f]{7} l2\\.txt; restore them there, then perc resume ${EVENT}$`));
  assert.equal(pushes(fx).length, 1);
});

test('in a run without stack.rebase, nothing carried restacks nothing (real git)', async (t) => {
  const { fx, push } = await twoLayers(t);

  const r = await push();
  assert.equal(r.outcome.status, 'pass');
  assert.deepEqual(fx.ghStack.calls.filter((c) => c.method === 'rebase'), []);
});

test('in a run without stack.rebase, a restack after a carry that conflicts escalates and pushes nothing (real git)', async (t) => {
  const { fx, root, other, l1, push } = await twoLayers(t);
  fx.ghStack.fail('rebase', 'conflict');
  await pushByHand(other, l1, 'hand.txt');

  const r = await push();
  assert.equal(
    r.outcome.reason,
    `stack.push: restacking the layers above ${l1} onto it conflicts in ${root}; finish it with GIT_EDITOR=true gh stack rebase --continue or abort it (gh stack rebase --abort), then perc resume ${EVENT}`,
  );
  assert.deepEqual(pushes(fx), []);
});

test('a resume after a crash between gh stack push and recording the heads passes and records them (real git)', async (t) => {
  const { fx, root, other, l1, head, push } = await oneLayer(t);
  // the trunk moved; stack.rebase restacked layer 1 onto it
  const trunkBefore = await git(root, 'rev-parse', 'origin/main');
  await fs.writeFile(path.join(other, 'trunk.txt'), 'trunk');
  await git(other, 'add', '.');
  await git(other, 'commit', '--quiet', '-m', 'trunk moved');
  await git(other, 'push', '--quiet', 'origin', 'main');
  await git(root, 'fetch', '--quiet', 'origin');
  await git(root, 'rebase', '--quiet', 'origin/main');
  await fx.writeRebaseFile({ number: 11, k: 1, before: { [l1]: head }, trunkBefore, state: 'rebased' });
  // gh stack push ran, then perc died before stack.json took the new head
  await git(root, 'push', '--quiet', '--force', 'origin', l1);
  assert.equal((await fx.stack()).prs[0]!.head, head);

  const r = await push();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  assert.equal((await fx.stack()).prs[0]!.head, await git(root, 'rev-parse', l1));
});

test('a push that drops a commit pushed by hand after the restack escalates (real git)', async (t) => {
  const { fx, other, l1, head, push } = await oneLayer(t);
  // stack.rebase ran (and carried) before the commit was pushed by hand: stack.push does not carry it
  await fx.writeRebaseFile({ number: 11, k: 1, before: { [l1]: head }, trunkBefore: head, state: 'rebased' });
  const theirs = await pushByHand(other, l1, 'hand.txt');
  const before = await fx.stack();

  const r = await push();
  assert.deepEqual(r.outcome, {
    status: 'escalate',
    outputs: {},
    reason: `stack.push: the push to ${l1} (PR #11) dropped ${theirs.slice(0, 7)} that were on GitHub; restore them, then perc resume ${EVENT}`,
  });
  assert.deepEqual(await fx.stack(), before);
});
