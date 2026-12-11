import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { updateStack, updateStackPr } from '../../src/stack/file.ts';
import { cliStackGit } from '../../src/stack/git.ts';
import { stackRebase } from '../../src/stack/rebase.ts';
import { git, makeRepo } from '../helpers/git-repo.ts';
import { EVENT, branchOf, stackFixture } from '../helpers/stack-fixture.ts';
import type { StackFx } from '../helpers/stack-fixture.ts';

const calls = (fx: StackFx, method: string): unknown[][] => fx.git.calls.filter((c) => c.method === method).map((c) => c.args.slice(1));
const rebases = (fx: StackFx): unknown[][] => fx.ghStack.calls.filter((c) => c.method === 'rebase').map((c) => c.args);

async function outputs(r: { read(key: string): Promise<string> }): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const k of ['conflicts', 'patch_changed', 'range_diff', 'new_base']) out[k] = await r.read(k);
  return out;
}

/** What gh stack rebase does in these tests: moves layers 2 and 3 and origin/main. */
function rebaseMoves(fx: StackFx): void {
  fx.ghStack.on('rebase', () => {
    fx.git.refs.set('origin/main', 'main1');
    fx.git.refs.set(branchOf(2), 'new2');
    fx.git.refs.set(branchOf(3), 'new3');
  });
}

test('a clean restack runs one full gh stack rebase and compares every open layer from the bottom up, whichever PR it is on', async () => {
  const fx = await stackFixture();
  try {
    rebaseMoves(fx);
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(rebases(fx), [[]]);
    assert.deepEqual(fx.ghStack.calls[0]!.cwd, fx.opts(2).worktree);
    assert.deepEqual(calls(fx, 'rangeDiff'), [
      ['main0..head1', 'main1..head1'],
      ['head1..head2', 'head1..new2'],
      ['head2..head3', 'new2..new3'],
    ]);
    assert.deepEqual(await outputs(r), {
      conflicts: 'none\n', patch_changed: 'false\n', range_diff: "No change to the PR's own patch.\n", new_base: 'main1\n',
    });
    assert.deepEqual(await fx.rebaseFile(), {
      number: 12, k: 2, before: { [branchOf(1)]: 'head1', [branchOf(2)]: 'head2', [branchOf(3)]: 'head3' }, trunkBefore: 'main0', state: 'rebased',
      // what the carry's fetch saw on origin: stack.push pushes only while origin still has it
      origin: { [branchOf(1)]: 'head1', [branchOf(2)]: 'head2', [branchOf(3)]: 'head3' },
    });
  } finally {
    await fx.cleanup();
  }
});

test('an updated run takes in the hand push and restacks only the layers above the pushed one, never onto the trunk', async () => {
  const fx = await stackFixture();
  try {
    // someone pushed hand2 on top of PR 2; main moved too, which only a merge or base_moved restack takes in
    fx.git.refs.set(`origin/${branchOf(2)}`, 'hand2');
    fx.git.ancestors.add('head2..hand2');
    fx.git.ancestors.add('head1..hand2');
    fx.ghStack.on('rebase', () => {
      fx.git.refs.set(branchOf(3), 'new3');
    });
    const r = await fx.run(stackRebase({ ...fx.opts(2), event: 'updated' }), 'rebase');
    assert.equal(r.outcome.reason, undefined);
    assert.deepEqual(calls(fx, 'setBranch'), [[branchOf(2), 'hand2']]);
    assert.deepEqual(rebases(fx), [[{ upstack: true, noTrunk: true, branch: branchOf(2) }]]);
    assert.deepEqual(calls(fx, 'checkout').at(-1), [branchOf(2)]);
    assert.deepEqual(calls(fx, 'rangeDiff'), [
      ['main0..head1', 'main0..head1'],
      ['head1..hand2', 'head1..hand2'],
      ['head2..head3', 'hand2..new3'],
    ]);
    assert.equal(await r.read('patch_changed'), 'false\n');
  } finally {
    await fx.cleanup();
  }
});

test('the bottom layer is compared from the trunk', async () => {
  const fx = await stackFixture();
  try {
    fx.ghStack.on('rebase', () => {
      fx.git.refs.set('origin/main', 'main1');
      fx.git.refs.set(branchOf(1), 'new1');
    });
    await fx.run(stackRebase(fx.opts(1)), 'rebase');
    assert.deepEqual(calls(fx, 'rangeDiff')[0], ['main0..head1', 'main1..new1']);
  } finally {
    await fx.cleanup();
  }
});

test('above a merged layer the PR is compared from the merged head before and the trunk after', async () => {
  const fx = await stackFixture();
  try {
    await updateStackPr(fx.parentDir, 1, { state: 'merged' });
    fx.gh.prs[0]!.state = 'MERGED';
    rebaseMoves(fx);
    await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.deepEqual(calls(fx, 'rangeDiff')[0], ['head1..head2', 'main1..new2']);
  } finally {
    await fx.cleanup();
  }
});

test('above a merged layer it no longer sits on (an earlier restack moved it onto the trunk), the PR is compared from the trunk', async () => {
  const fx = await stackFixture();
  try {
    await updateStackPr(fx.parentDir, 1, { state: 'merged' });
    await updateStackPr(fx.parentDir, 2, { head: 'onmain2' });
    fx.gh.prs[0]!.state = 'MERGED';
    fx.git.refs.set(branchOf(2), 'onmain2');
    fx.git.refs.set(`origin/${branchOf(2)}`, 'onmain2');
    rebaseMoves(fx);
    await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.deepEqual(calls(fx, 'rangeDiff')[0], ['main0..onmain2', 'main1..new2']);
  } finally {
    await fx.cleanup();
  }
});

test('a changed patch writes one section per changed layer', async () => {
  const fx = await stackFixture();
  try {
    rebaseMoves(fx);
    fx.git.changed = true;
    fx.git.rangeText = '1:  aaa ! 1:  bbb add the key';
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(await r.read('patch_changed'), 'true\n');
    assert.equal(
      await r.read('range_diff'),
      '## PR #11\n\n1:  aaa ! 1:  bbb add the key\n\n## PR #12\n\n1:  aaa ! 1:  bbb add the key\n\n## PR #13\n\n1:  aaa ! 1:  bbb add the key\n',
    );
  } finally {
    await fx.cleanup();
  }
});

test('a conflict is written as outputs, not escalated', async () => {
  const fx = await stackFixture();
  try {
    fx.ghStack.fail('rebase', 'conflict');
    fx.git.unmergedFiles = ['src/a.ts', 'src/b.ts'];
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(await outputs(r), {
      conflicts: 'src/a.ts\nsrc/b.ts\n', patch_changed: 'true\n', range_diff: 'conflicts in 2 files\n', new_base: 'main0\n',
    });
    assert.equal((await fx.rebaseFile() as { state: string }).state, 'conflicts');
  } finally {
    await fx.cleanup();
  }
});

test('a re-run in conflicts with a rebase in progress reports the same outputs without rebasing again', async () => {
  const fx = await stackFixture();
  try {
    fx.ghStack.fail('rebase', 'conflict');
    fx.git.unmergedFiles = ['src/a.ts'];
    const first = await outputs(await fx.run(stackRebase(fx.opts(2)), 'rebase'));
    fx.git.inProgressState = 'rebase';
    const again = await fx.run(stackRebase(fx.opts(2)), 'rebase2');
    assert.equal(again.outcome.status, 'pass');
    assert.deepEqual(await outputs(again), first);
    assert.equal(rebases(fx).length, 1);
  } finally {
    await fx.cleanup();
  }
});

test('a re-run with a rebase in progress after a crash at planned records the conflicts state', async () => {
  const fx = await stackFixture();
  try {
    await fx.writeRebaseFile({ number: 12, k: 2, before: { [branchOf(2)]: 'head2' }, trunkBefore: 'main0', state: 'planned' });
    fx.git.inProgressState = 'rebase';
    fx.git.unmergedFiles = ['src/a.ts'];
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(await r.read('conflicts'), 'src/a.ts\n');
    assert.deepEqual(await fx.rebaseFile(), { number: 12, k: 2, before: { [branchOf(2)]: 'head2' }, trunkBefore: 'main0', state: 'conflicts' });
    assert.deepEqual(rebases(fx), []);
  } finally {
    await fx.cleanup();
  }
});

test('a re-run after a crash between planning and rebasing rebases again from the recorded heads', async () => {
  const fx = await stackFixture();
  try {
    const before = { [branchOf(2)]: 'old2', [branchOf(3)]: 'old3' };
    await fx.writeRebaseFile({ number: 12, k: 2, before, trunkBefore: 'main0', state: 'planned' });
    rebaseMoves(fx);
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(rebases(fx), [[]]);
    assert.deepEqual(calls(fx, 'cherryPick'), []);
    assert.deepEqual(await fx.rebaseFile(), { number: 12, k: 2, before, trunkBefore: 'main0', state: 'rebased' });
  } finally {
    await fx.cleanup();
  }
});

test('a re-run after the rebase finished recomputes the outputs without rebasing', async () => {
  const fx = await stackFixture();
  try {
    await fx.writeRebaseFile({ number: 12, k: 2, before: { [branchOf(2)]: 'old2' }, trunkBefore: 'main0', state: 'rebased' });
    fx.git.ancestors.add('head1..old2');
    fx.git.changed = true;
    fx.git.rangeText = 'changed';
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.deepEqual(rebases(fx), []);
    assert.deepEqual(calls(fx, 'rangeDiff'), [['head1..old2', 'head1..head2']]);
    assert.deepEqual(await outputs(r), { conflicts: 'none\n', patch_changed: 'true\n', range_diff: '## PR #12\n\nchanged\n', new_base: 'main0\n' });
  } finally {
    await fx.cleanup();
  }
});

/** origin's layer k was force-pushed to `theirs<k>` without the recorded head's commit `lost<k>`. */
function forcePushed(fx: StackFx, k: number): void {
  fx.git.refs.set(`origin/${branchOf(k)}`, `theirs${k}`);
  fx.git.cherries.set(`origin/${branchOf(k)}..head${k}`, [`lost${k}`]);
  fx.git.cherries.set(`origin/main..head${k}`, [`lost${k}`]);
}

test('a layer force-pushed on GitHub without a commit of its own escalates before anything is rebased, naming it', async () => {
  const fx = await stackFixture();
  try {
    forcePushed(fx, 3);
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: `stack.rebase: ${branchOf(3)} (PR #13) was force-pushed on GitHub without lost3 subject of lost3; restore them there, then perc resume ${EVENT}`,
    });
    assert.deepEqual(rebases(fx), []);
  } finally {
    await fx.cleanup();
  }
});

test('a lower layer force-pushed on GitHub escalates too, whichever PR the event fired on', async () => {
  const fx = await stackFixture();
  try {
    forcePushed(fx, 1);
    const r = await fx.run(stackRebase(fx.opts(3)), 'rebase');
    assert.equal(r.outcome.reason, `stack.rebase: ${branchOf(1)} (PR #11) was force-pushed on GitHub without lost1 subject of lost1; restore them there, then perc resume ${EVENT}`);
    assert.deepEqual(rebases(fx), []);
  } finally {
    await fx.cleanup();
  }
});

test('a layer rewritten on GitHub that kept every commit is taken as origin has it', async () => {
  const fx = await stackFixture();
  try {
    fx.git.refs.set(`origin/${branchOf(3)}`, 'theirs3');
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.reason, undefined);
    assert.deepEqual(calls(fx, 'setBranch'), [[branchOf(3), 'theirs3']]);
    assert.deepEqual(rebases(fx), [[]]);
  } finally {
    await fx.cleanup();
  }
});

test('commits pushed by hand are taken onto every layer, lower ones too, and the worktree goes back to the PR branch before the rebase', async () => {
  const fx = await stackFixture();
  try {
    for (const k of [1, 3]) {
      fx.git.refs.set(`origin/${branchOf(k)}`, `theirs${k}`);
      fx.git.ancestors.add(`head${k}..theirs${k}`);
    }
    fx.ghStack.on('rebase', () => {
      assert.deepEqual(calls(fx, 'checkout').at(-1), [branchOf(2)]);
    });
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.reason, undefined);
    // origin is ahead of each local branch: fast-forwarded, so the pushers' shas stay
    assert.deepEqual(calls(fx, 'setBranch'), [[branchOf(1), 'theirs1'], [branchOf(3), 'theirs3']]);
    assert.deepEqual(calls(fx, 'cherryPick'), []);
    assert.deepEqual(rebases(fx), [[]]);
  } finally {
    await fx.cleanup();
  }
});

async function commitFile(cwd: string, file: string, content: string, msg: string): Promise<string> {
  await fs.writeFile(path.join(cwd, file), content);
  await git(cwd, 'add', '.');
  await git(cwd, 'commit', '--quiet', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

test('a conflict carrying commits pushed by hand escalates until the owner finishes the cherry-pick, then restacks once (real git)', async (t) => {
  const fx = await stackFixture();
  const env = await makeRepo();
  t.after(async () => {
    await env.cleanup();
    await fx.cleanup();
  });
  const root = env.root;
  const l1 = branchOf(1);
  // layer 1 alone: perc pushed `mine`; someone pushed `theirs` on top; perc committed `mine too` on the same file
  await git(root, 'checkout', '--quiet', '-b', l1);
  const head = await commitFile(root, 'l1.txt', 'mine', 'mine');
  await git(root, 'push', '--quiet', 'origin', l1);
  const other = path.join(path.dirname(root), 'other');
  await git(path.dirname(root), 'clone', '--quiet', env.origin, other);
  await git(other, 'checkout', '--quiet', l1);
  await commitFile(other, 'f.txt', 'theirs', 'theirs');
  await git(other, 'push', '--quiet', 'origin', l1);
  await commitFile(root, 'f.txt', 'mine', 'mine too');
  const s = await fx.stack();
  await updateStack(fx.parentDir, () => ({ ...s, prs: s.prs.filter((p) => p.k === 1).map((p) => ({ ...p, head })) }));
  const rebase = () => fx.run(stackRebase({ ...fx.opts(1), git: cliStackGit, worktree: root }), 'rebase');
  const escalation = `stack.rebase: carrying the commits pushed by hand to ${l1} (PR #11) conflicts in f.txt; resolve the cherry-pick in ${root} (git cherry-pick --continue), then perc resume ${EVENT}`;

  assert.deepEqual((await rebase()).outcome, { status: 'escalate', outputs: {}, reason: escalation });
  assert.equal(await cliStackGit.inProgress(root), 'cherry-pick');
  // a resume before the owner finished it
  assert.deepEqual((await rebase()).outcome, { status: 'escalate', outputs: {}, reason: escalation });
  assert.deepEqual(rebases(fx), []);

  await fs.writeFile(path.join(root, 'f.txt'), 'resolved');
  await git(root, 'add', '.');
  await git(root, '-c', 'core.editor=true', 'cherry-pick', '--continue');
  const r = await rebase();
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  assert.deepEqual(rebases(fx), [[]]);
  assert.equal(await git(root, 'log', '--format=%s', `main..${l1}`), 'theirs\nmine too\nmine');
});

test('a layer GitHub rebased by itself after the layer below was squash-merged is taken as origin has it, unchanged (real git)', async (t) => {
  const fx = await stackFixture();
  const env = await makeRepo();
  t.after(async () => {
    await env.cleanup();
    await fx.cleanup();
  });
  const root = env.root;
  const [l1, l2] = [branchOf(1), branchOf(2)];
  // l1 (a1, a2) and l2 (b, then a commit pushed by hand that perc carried and recorded)
  await git(root, 'checkout', '--quiet', '-b', l1);
  await commitFile(root, 'a1.txt', 'a1', 'a1');
  const head1 = await commitFile(root, 'a2.txt', 'a2', 'a2');
  await git(root, 'checkout', '--quiet', '-b', l2);
  await commitFile(root, 'b.txt', 'b', 'b');
  const head2 = await commitFile(root, 'hand.txt', 'by hand', 'by hand');
  await git(root, 'push', '--quiet', 'origin', l1, l2);
  // GitHub squash-merges l1 and rebases l2 onto main by itself: same patches, new shas
  const other = path.join(path.dirname(root), 'other');
  await git(path.dirname(root), 'clone', '--quiet', env.origin, other);
  await git(other, 'merge', '--squash', `origin/${l1}`);
  await git(other, 'commit', '--quiet', '-m', 'l1 (squashed)');
  await git(other, 'push', '--quiet', 'origin', 'main');
  await git(other, 'checkout', '--quiet', '-b', l2, `origin/${l2}`);
  await git(other, 'rebase', '--quiet', '--onto', 'main', `origin/${l1}`, l2);
  await git(other, 'push', '--quiet', '--force', 'origin', l2);
  const remote = await git(other, 'rev-parse', l2);
  const s = await fx.stack();
  await updateStack(fx.parentDir, () => ({
    ...s,
    prs: s.prs.filter((p) => p.k < 3).map((p) => (p.k === 1 ? { ...p, state: 'merged' as const, head: head1 } : { ...p, head: head2 })),
  }));
  fx.gh.prs[0]!.state = 'MERGED';

  const r = await fx.run(stackRebase({ ...fx.opts(2), git: cliStackGit, worktree: root }), 'rebase');
  assert.equal(r.outcome.reason, undefined);
  assert.equal(r.outcome.status, 'pass');
  assert.equal(await git(root, 'rev-parse', l2), remote);
  assert.equal(await r.read('patch_changed'), 'false\n');
});

test('a gh stack rebase already in progress before the run escalates', async () => {
  const fx = await stackFixture();
  try {
    fx.ghStack.fail('rebase', 'rebase-in-progress');
    const wt = fx.opts(2).worktree;
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: `stack.rebase: a gh stack rebase is already in progress in ${wt}; finish it (gh stack rebase --continue) or abort it (gh stack rebase --abort), then perc resume ${EVENT}`,
    });
  } finally {
    await fx.cleanup();
  }
});

test('a rebase already stopped in the worktree before the run escalates before anything is carried or checked out (real git)', async (t) => {
  const fx = await stackFixture();
  const env = await makeRepo();
  t.after(async () => {
    await env.cleanup();
    await fx.cleanup();
  });
  const root = env.root;
  const l1 = branchOf(1);
  await git(root, 'checkout', '--quiet', '-b', l1);
  const head = await commitFile(root, 'f.txt', 'mine', 'mine');
  await git(root, 'push', '--quiet', 'origin', l1);
  await git(root, 'checkout', '--quiet', 'main');
  await commitFile(root, 'f.txt', 'trunk', 'trunk');
  await git(root, 'checkout', '--quiet', l1);
  await assert.rejects(git(root, 'rebase', 'main'));
  const s = await fx.stack();
  await updateStack(fx.parentDir, () => ({ ...s, prs: s.prs.filter((p) => p.k === 1).map((p) => ({ ...p, head })) }));

  const r = await fx.run(stackRebase({ ...fx.opts(1), git: cliStackGit, worktree: root }), 'rebase');
  assert.deepEqual(r.outcome, {
    status: 'escalate',
    outputs: {},
    reason: `stack.rebase: a gh stack rebase is already in progress in ${root}; finish it (gh stack rebase --continue) or abort it (gh stack rebase --abort), then perc resume ${EVENT}`,
  });
  assert.equal(await cliStackGit.inProgress(root), 'rebase');
  assert.deepEqual(rebases(fx), []);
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
    assert.deepEqual(rebases(fx), []);
  } finally {
    await fx.cleanup();
  }
});

test('an unexpected gh stack failure escalates with the run to resume', async () => {
  const fx = await stackFixture();
  try {
    fx.ghStack.fail('rebase', 'failed');
    const r = await fx.run(stackRebase(fx.opts(2)), 'rebase');
    assert.equal(r.outcome.reason, `stack.rebase: gh stack rebase failed (exit 1): fake failed; fix the cause, then perc resume ${EVENT}`);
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
    assert.deepEqual(fx.git.calls, []);
  } finally {
    await fx.cleanup();
  }
});
