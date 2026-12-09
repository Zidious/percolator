import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cliStackGit } from '../../src/stack/git.ts';
import { carryForeign, lostCommits } from '../../src/stack/guard.ts';
import { concurrentTests } from '../helpers/concurrent.ts';
import { git, makeRepo } from '../helpers/git-repo.ts';

const { test, end } = concurrentTests('the push guard');

async function commitFile(cwd: string, file: string, content: string, msg: string): Promise<string> {
  await fs.writeFile(path.join(cwd, file), content);
  await git(cwd, 'add', '.');
  await git(cwd, 'commit', '--quiet', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** A bare origin and two clones: `root` is perc's worktree, `other` is someone else's. */
async function twoClones(t: { after(fn: () => Promise<void>): void }): Promise<{ root: string; other: string }> {
  const env = await makeRepo();
  t.after(() => env.cleanup());
  const other = path.join(path.dirname(env.root), 'other');
  await git(path.dirname(env.root), 'clone', '--quiet', env.origin, other);
  return { root: env.root, other };
}

/** perc's layer branch `l1` with one commit, pushed; returns its head. */
async function pushedLayer(root: string): Promise<string> {
  await git(root, 'checkout', '--quiet', '-b', 'l1');
  const head = await commitFile(root, 'l1.txt', 'mine', 'mine');
  await git(root, 'push', '--quiet', 'origin', 'l1');
  return head;
}

test('keeps a commit pushed by hand', async (t) => {
  const { root, other } = await twoClones(t);
  const head = await pushedLayer(root);
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', 'l1');
  const c1 = await commitFile(other, 'hand.txt', 'by hand', 'by hand');
  await git(other, 'push', '--quiet', 'origin', 'l1');
  await git(root, 'checkout', '--quiet', 'main');

  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1', head }), { carried: [c1] });
  assert.equal(await git(root, 'branch', '--show-current'), 'l1');
  assert.equal(await git(root, 'log', '--format=%s', 'main..l1'), 'by hand\nmine');
  assert.equal(await fs.readFile(path.join(root, 'hand.txt'), 'utf8'), 'by hand');
});

test('carrying twice picks nothing the second time', async (t) => {
  const { root, other } = await twoClones(t);
  const head = await pushedLayer(root);
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', 'l1');
  const c1 = await commitFile(other, 'hand.txt', 'by hand', 'by hand');
  const c2 = await commitFile(other, 'hand2.txt', 'by hand 2', 'by hand 2');
  await git(other, 'push', '--quiet', 'origin', 'l1');

  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1', head }), { carried: [c1, c2] });
  // stack.json still records the old head: a resume carries again
  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1', head }), { carried: [] });
  assert.equal(await git(root, 'log', '--format=%s', 'main..l1'), 'by hand 2\nby hand\nmine');
});

test('a resume after the owner resolved a conflicting carry carries nothing twice', async (t) => {
  const { root, other } = await twoClones(t);
  const head = await pushedLayer(root);
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', 'l1');
  await commitFile(other, 'f.txt', 'theirs', 'theirs');
  await commitFile(other, 'g.txt', 'later', 'later');
  await git(other, 'push', '--quiet', 'origin', 'l1');
  await commitFile(root, 'f.txt', 'mine', 'mine too');

  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1', head }), { conflicts: ['f.txt'] });
  // the resolution changes the commit's patch, so patch-ids alone would carry it again
  await fs.writeFile(path.join(root, 'f.txt'), 'resolved');
  await git(root, 'add', '.');
  await git(root, '-c', 'core.editor=true', 'cherry-pick', '--continue');

  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1', head }), { carried: [] });
  assert.equal(await git(root, 'log', '--format=%s', 'main..l1'), 'later\ntheirs\nmine too\nmine');
});

test('escalates a force-push', async (t) => {
  const { root, other } = await twoClones(t);
  const head = await pushedLayer(root);
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', '-b', 'l1', 'origin/main');
  const rewritten = await commitFile(other, 'l1.txt', 'theirs', 'theirs');
  await git(other, 'push', '--quiet', '--force', 'origin', 'l1');

  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1', head }), { rewritten });
  assert.equal(await git(root, 'rev-parse', 'l1'), head);
  assert.equal(await cliStackGit.inProgress(root), undefined);
});

test('no foreign commits on a layer never pushed', async (t) => {
  const { root } = await twoClones(t);
  await git(root, 'checkout', '--quiet', '-b', 'l1');
  await commitFile(root, 'l1.txt', 'mine', 'mine');
  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1' }), { carried: [] });
});

test('nothing to carry when origin still has the recorded head', async (t) => {
  const { root } = await twoClones(t);
  const head = await pushedLayer(root);
  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1', head }), { carried: [] });
  assert.equal(await git(root, 'rev-parse', 'l1'), head);
});

test('conflict goes to resolve', async (t) => {
  const { root, other } = await twoClones(t);
  const head = await pushedLayer(root);
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', 'l1');
  await commitFile(other, 'f.txt', 'theirs', 'theirs');
  await git(other, 'push', '--quiet', 'origin', 'l1');
  // perc committed on top of its recorded head meanwhile, touching the same file
  await commitFile(root, 'f.txt', 'mine', 'mine too');

  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1', head }), { conflicts: ['f.txt'] });
  assert.equal(await cliStackGit.inProgress(root), 'cherry-pick');
});

/** perc pushed `l1` at `head`; someone else pushed `hand.txt` on top (`theirs`, which is origin's head, `before`). */
async function handPushed(t: { after(fn: () => Promise<void>): void }, file = 'hand.txt'): Promise<{ root: string; other: string; head: string; theirs: string }> {
  const { root, other } = await twoClones(t);
  const head = await pushedLayer(root);
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', 'l1');
  const theirs = await commitFile(other, file, 'by hand', 'by hand');
  await git(other, 'push', '--quiet', 'origin', 'l1');
  await cliStackGit.fetch(root);
  return { root, other, head, theirs };
}

async function forcePush(root: string, branch: string): Promise<void> {
  await git(root, 'push', '--quiet', '--force', 'origin', branch);
  await cliStackGit.fetch(root);
}

test('lostCommits checks nothing for a layer perc never pushed', async (t) => {
  const { root, theirs } = await handPushed(t);
  await git(root, 'reset', '--quiet', '--hard', 'origin/main');
  await forcePush(root, 'l1');
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l1', before: theirs, trunk: 'main' }), []);
});

test("lostCommits leaves perc's own commits to the restack: a rebase conflict resolved by hand loses nothing", async (t) => {
  const { root, other } = await twoClones(t);
  await git(root, 'checkout', '--quiet', '-b', 'l1');
  const head = await commitFile(root, 'f.txt', 'mine', 'mine');
  await git(root, 'push', '--quiet', 'origin', 'l1');
  await commitFile(other, 'f.txt', 'trunk', 'trunk moved');
  await git(other, 'push', '--quiet', 'origin', 'main');
  await cliStackGit.fetch(root);
  await assert.rejects(git(root, 'rebase', 'origin/main'));
  await fs.writeFile(path.join(root, 'f.txt'), 'resolved');
  await git(root, 'add', '.');
  await git(root, '-c', 'core.editor=true', 'rebase', '--continue');
  await forcePush(root, 'l1');
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l1', before: head, trunk: 'main', head }), []);
});

test('lostCommits keeps a commit pushed by hand that a rebase rewrote with the same patch', async (t) => {
  const { root, other, head, theirs } = await handPushed(t);
  await commitFile(other, 'trunk.txt', 'trunk', 'trunk moved');
  await git(other, 'push', '--quiet', 'origin', 'main');
  await cliStackGit.fetch(root);
  await git(root, 'reset', '--quiet', '--hard', 'origin/l1');
  await git(root, 'rebase', '--quiet', 'origin/main');
  await forcePush(root, 'l1');
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l1', before: theirs, trunk: 'main', head }), []);
});

test('lostCommits keeps a commit pushed by hand that was carried with a conflict resolved by hand', async (t) => {
  const { root, head, theirs } = await handPushed(t, 'f.txt');
  await commitFile(root, 'f.txt', 'mine', 'mine too');
  assert.deepEqual(await carryForeign(cliStackGit, root, { branch: 'l1', head }), { conflicts: ['f.txt'] });
  await fs.writeFile(path.join(root, 'f.txt'), 'resolved');
  await git(root, 'add', '.');
  await git(root, '-c', 'core.editor=true', 'cherry-pick', '--continue');
  await forcePush(root, 'l1');
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l1', before: theirs, trunk: 'main', head }), []);
});

test('lostCommits keeps a commit pushed by hand that landed on trunk, though the layer no longer has it', async (t) => {
  const { root, other, head, theirs } = await handPushed(t);
  await git(other, 'checkout', '--quiet', 'main');
  await git(other, 'cherry-pick', theirs);
  await git(other, 'push', '--quiet', 'origin', 'main');
  // the layer is pushed back to perc's head, not rebased: only trunk has the commit
  await forcePush(root, 'l1');
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l1', before: theirs, trunk: 'main', head }), []);
});

test('lostCommits keeps a commit pushed by hand on a layer above a lower layer of several commits that was squash-merged', async (t) => {
  const { root, other } = await twoClones(t);
  await git(root, 'checkout', '--quiet', '-b', 'l1');
  await commitFile(root, 'a1.txt', 'a', 'a');
  const lowerHead = await commitFile(root, 'b1.txt', 'b', 'b');
  await git(root, 'checkout', '--quiet', '-b', 'l2');
  const head = await commitFile(root, 'c1.txt', 'c', 'c');
  await git(root, 'push', '--quiet', 'origin', 'l1', 'l2');
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'checkout', '--quiet', 'l2');
  const theirs = await commitFile(other, 'hand.txt', 'by hand', 'by hand');
  await git(other, 'push', '--quiet', 'origin', 'l2');
  await git(other, 'checkout', '--quiet', 'main');
  await git(other, 'merge', '--squash', 'origin/l1');
  await git(other, 'commit', '--quiet', '-m', 'squash l1');
  await git(other, 'push', '--quiet', 'origin', 'main');
  await cliStackGit.fetch(root);
  await git(root, 'reset', '--quiet', '--hard', 'origin/l2');
  await git(root, 'rebase', '--quiet', '--onto', 'origin/main', lowerHead, 'l2');
  await forcePush(root, 'l2');
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l2', before: theirs, trunk: 'main', head, since: lowerHead }), []);
});

test('lostCommits reports a commit pushed by hand that the push dropped', async (t) => {
  const { root, head, theirs } = await handPushed(t);
  await forcePush(root, 'l1');
  assert.equal(await git(root, 'rev-parse', 'origin/l1'), head);
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l1', before: theirs, trunk: 'main', head }), [theirs]);
});

end();
