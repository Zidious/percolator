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

test('lostCommits is empty after a rebase that rewrote the shas but kept the patches', async (t) => {
  const { root, other } = await twoClones(t);
  const before = await pushedLayer(root);
  await commitFile(other, 'trunk.txt', 'trunk', 'trunk moved');
  await git(other, 'push', '--quiet', 'origin', 'main');
  await cliStackGit.fetch(root);
  await git(root, 'rebase', '--quiet', 'origin/main');
  await git(root, 'push', '--quiet', '--force', 'origin', 'l1');
  await cliStackGit.fetch(root);

  assert.notEqual(await git(root, 'rev-parse', 'l1'), before);
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l1', before, trunk: 'main' }), []);
});

test('lostCommits is empty for a commit squash-merged into trunk', async (t) => {
  const { root, other } = await twoClones(t);
  const before = await pushedLayer(root);
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'merge', '--squash', 'origin/l1');
  await git(other, 'commit', '--quiet', '-m', 'squash l1');
  await git(other, 'push', '--quiet', 'origin', 'main');
  await cliStackGit.fetch(root);
  // the restack leaves the layer on trunk with nothing of its own
  await git(root, 'reset', '--quiet', '--hard', 'origin/main');
  await git(root, 'push', '--quiet', '--force', 'origin', 'l1');
  await cliStackGit.fetch(root);

  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l1', before, trunk: 'main' }), []);
});

/** l1 (two commits) squash-merged into main, l2 (one commit) rebased onto main the way `gh stack rebase` does, and pushed. */
async function squashedLowerLayer(t: { after(fn: () => Promise<void>): void }): Promise<{ root: string; lowerHead: string; before: string; ab: string[] }> {
  const { root, other } = await twoClones(t);
  await git(root, 'checkout', '--quiet', '-b', 'l1');
  const a = await commitFile(root, 'a1.txt', 'a', 'a');
  const lowerHead = await commitFile(root, 'b1.txt', 'b', 'b');
  await git(root, 'checkout', '--quiet', '-b', 'l2');
  const before = await commitFile(root, 'c1.txt', 'c', 'c');
  await git(root, 'push', '--quiet', 'origin', 'l1', 'l2');
  await git(other, 'fetch', '--quiet', 'origin');
  await git(other, 'merge', '--squash', 'origin/l1');
  await git(other, 'commit', '--quiet', '-m', 'squash l1');
  await git(other, 'push', '--quiet', 'origin', 'main');
  await cliStackGit.fetch(root);
  await git(root, 'rebase', '--quiet', '--onto', 'origin/main', lowerHead, 'l2');
  await git(root, 'push', '--quiet', '--force', 'origin', 'l2');
  await cliStackGit.fetch(root);
  return { root, lowerHead, before, ab: [a, lowerHead] };
}

test("lostCommits since the lower layer's head is empty when that layer of several commits was squash-merged", async (t) => {
  const { root, lowerHead, before } = await squashedLowerLayer(t);
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l2', before, trunk: 'main', since: lowerHead }), []);
});

test("lostCommits without since reports a squash-merged lower layer's commits as lost (why since exists)", async (t) => {
  const { root, before, ab } = await squashedLowerLayer(t);
  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l2', before, trunk: 'main' }), ab);
});

test('lostCommits reports a commit a push dropped', async (t) => {
  const { root } = await twoClones(t);
  await git(root, 'checkout', '--quiet', '-b', 'l1');
  const c0 = await commitFile(root, 'c0.txt', '0', 'c0');
  const c1 = await commitFile(root, 'c1.txt', '1', 'c1');
  await git(root, 'push', '--quiet', 'origin', `${c0}:refs/heads/l1`);
  await cliStackGit.fetch(root);

  assert.deepEqual(await lostCommits(cliStackGit, root, { branch: 'l1', before: c1, trunk: 'main' }), [c1]);
});

end();
