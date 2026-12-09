import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { cliStackGit, pushRefusal } from '../../src/stack/git.ts';
import { git, makeRepo } from '../helpers/git-repo.ts';

async function commitFile(cwd: string, file: string, content: string, msg: string): Promise<string> {
  await fs.writeFile(path.join(cwd, file), content);
  await git(cwd, 'add', '.');
  await git(cwd, 'commit', '--quiet', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

describe('cliStackGit', () => {
  let env: Awaited<ReturnType<typeof makeRepo>>;
  before(async () => {
    env = await makeRepo();
  });
  after(async () => {
    await env.cleanup();
  });

  let n = 0;
  async function stack(): Promise<{ cwd: string; heads: string[]; branch: string }> {
    const id = ++n;
    const branch = `feat${id}`;
    // reset to main, then build a branch of 3 commits touching distinct files
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'main', 'origin/main');
    await git(cwd, 'checkout', '--quiet', '-B', branch, 'origin/main');
    const heads = [
      await commitFile(cwd, `one${id}.txt`, '1', 'one'),
      await commitFile(cwd, `two${id}.txt`, '2', 'two'),
      await commitFile(cwd, `three${id}.txt`, '3', 'three'),
    ];
    return { cwd, heads, branch };
  }

  it('rebaseOnto drops the commits below upstream', async () => {
    const { cwd, heads, branch } = await stack();
    // squash-merge the first commit into main
    await git(cwd, 'checkout', '--quiet', 'main');
    await git(cwd, 'merge', '--squash', heads[0]!);
    await git(cwd, 'commit', '--quiet', '-m', 'squash one');
    await git(cwd, 'push', '--quiet', 'origin', 'main');
    await git(cwd, 'checkout', '--quiet', branch);
    await cliStackGit.fetch(cwd);
    const res = await cliStackGit.rebaseOnto(cwd, 'origin/main', heads[0]!);
    assert.deepEqual(res, { conflicts: [] });
    const log = await git(cwd, 'log', '--format=%s', 'origin/main..HEAD');
    assert.equal(log, 'three\ntwo');
    assert.equal(await cliStackGit.inProgress(cwd), undefined);
    await git(cwd, 'push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${branch}`);
  });

  it('rebaseOnto reports conflicting files and leaves the rebase in progress', async () => {
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'main', 'origin/main');
    await git(cwd, 'checkout', '--quiet', '-B', 'conf');
    const base = await git(cwd, 'rev-parse', 'HEAD');
    await commitFile(cwd, 'c.txt', 'mine', 'mine');
    await git(cwd, 'checkout', '--quiet', 'main');
    await commitFile(cwd, 'c.txt', 'theirs', 'theirs');
    await git(cwd, 'checkout', '--quiet', 'conf');
    const res = await cliStackGit.rebaseOnto(cwd, 'main', base);
    assert.deepEqual(res, { conflicts: ['c.txt'] });
    assert.equal(await cliStackGit.inProgress(cwd), 'rebase');
    await git(cwd, 'rebase', '--abort');
    await git(cwd, 'checkout', '--quiet', 'main');
    await git(cwd, 'reset', '--quiet', '--hard', 'origin/main');
  });

  it('cherryPick reports conflicting files and leaves the cherry-pick in progress', async () => {
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'main', 'origin/main');
    await git(cwd, 'checkout', '--quiet', '-B', 'src');
    const base = await git(cwd, 'rev-parse', 'HEAD');
    const tip = await commitFile(cwd, 'd.txt', 'mine', 'mine');
    await git(cwd, 'checkout', '--quiet', '-B', 'dst', 'main');
    await commitFile(cwd, 'd.txt', 'theirs', 'theirs');
    const res = await cliStackGit.cherryPick(cwd, base, tip);
    assert.deepEqual(res, { conflicts: ['d.txt'] });
    assert.equal(await cliStackGit.inProgress(cwd), 'cherry-pick');
    await git(cwd, 'cherry-pick', '--abort');
    await git(cwd, 'checkout', '--quiet', 'main');
  });

  it('inProgress reports a cherry-pick whose current commit was committed but whose range is not finished', async () => {
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'main', 'origin/main');
    await git(cwd, 'checkout', '--quiet', '-B', 'src2');
    const base = await git(cwd, 'rev-parse', 'HEAD');
    await commitFile(cwd, 'e.txt', 'mine', 'mine');
    await commitFile(cwd, 'f.txt', 'f', 'later');
    const tip = await git(cwd, 'rev-parse', 'HEAD');
    await git(cwd, 'checkout', '--quiet', '-B', 'dst2', 'main');
    await commitFile(cwd, 'e.txt', 'theirs', 'theirs');
    assert.deepEqual(await cliStackGit.cherryPick(cwd, base, tip), { conflicts: ['e.txt'] });
    // the first commit resolved and committed by hand: CHERRY_PICK_HEAD is gone, the sequencer still holds the second
    await fs.writeFile(path.join(cwd, 'e.txt'), 'resolved');
    await git(cwd, 'add', '.');
    await git(cwd, 'commit', '--quiet', '--no-edit');
    assert.equal(await cliStackGit.inProgress(cwd), 'cherry-pick');
    await git(cwd, 'cherry-pick', '--abort');
    assert.equal(await cliStackGit.inProgress(cwd), undefined);
    await git(cwd, 'checkout', '--quiet', 'main');
  });

  it('cherryPick applies a clean range', async () => {
    const { cwd, heads } = await stack();
    await git(cwd, 'checkout', '--quiet', '-B', 'pick', 'main');
    const res = await cliStackGit.cherryPick(cwd, heads[0]!, heads[2]!);
    assert.deepEqual(res, { conflicts: [] });
    assert.equal(await git(cwd, 'log', '--format=%s', 'main..HEAD'), 'three\ntwo');
  });

  it('rangeDiff of a pure rebase is unchanged, of an edited commit is changed', async () => {
    const { cwd, heads } = await stack();
    const old = heads[2]!;
    await git(cwd, 'checkout', '--quiet', 'main');
    const moved = await commitFile(cwd, 'm.txt', 'm', 'main moves');
    await git(cwd, 'checkout', '--quiet', '-B', 'rebased', old);
    await git(cwd, 'rebase', '--quiet', '--onto', moved, 'main');
    const same = await cliStackGit.rangeDiff(cwd, `main..${old}`, `${moved}..HEAD`);
    assert.equal(same.changed, false);
    await fs.writeFile(path.join(cwd, `three${n}.txt`), 'edited');
    await git(cwd, 'add', '.');
    await git(cwd, 'commit', '--quiet', '--amend', '--no-edit');
    const edited = await cliStackGit.rangeDiff(cwd, `main..${old}`, `${moved}..HEAD`);
    assert.equal(edited.changed, true);
    assert.match(edited.text, /three/);
    await git(cwd, 'checkout', '--quiet', 'main');
    await git(cwd, 'reset', '--quiet', '--hard', 'origin/main');
  });

  it('pushLease pushes when the remote did not move, and fails when it did', async () => {
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'lease', 'origin/main');
    const first = await commitFile(cwd, 'l.txt', '1', 'l1');
    assert.equal(await cliStackGit.pushLease(cwd, 'lease', ''), 'pushed');
    assert.equal(await cliStackGit.remoteHead(cwd, 'lease'), first);
    // someone else pushes
    const other = path.join(path.dirname(cwd), 'other');
    await git(path.dirname(cwd), 'clone', '--quiet', env.origin, other);
    try {
      await git(other, 'checkout', '--quiet', 'lease');
      await commitFile(other, 'o.txt', 'o', 'theirs');
      await git(other, 'push', '--quiet', 'origin', 'lease');
    } finally {
      await fs.rm(other, { recursive: true, force: true, maxRetries: 5 });
    }
    await fs.appendFile(path.join(cwd, 'l.txt'), '2');
    await git(cwd, 'commit', '--quiet', '-am', 'l2');
    assert.equal(await cliStackGit.pushLease(cwd, 'lease', first), 'lease-failed');
    await git(cwd, 'checkout', '--quiet', 'main');
  });

  it('pushLease throws on a failure that is not a stale lease, whatever the branch is called', async () => {
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'rejected-x', 'origin/main');
    await git(cwd, 'remote', 'add', 'dead', path.join(path.dirname(cwd), 'no-such-remote.git'));
    await git(cwd, 'remote', 'set-url', 'origin', path.join(path.dirname(cwd), 'no-such-remote.git'));
    try {
      await assert.rejects(cliStackGit.pushLease(cwd, 'rejected-x', ''), (err: Error) => {
        assert.match(err.message, /no-such-remote/);
        // git's stderr runs over several lines; the error is one
        assert.doesNotMatch(err.message, /\n/);
        return true;
      });
    } finally {
      await git(cwd, 'remote', 'set-url', 'origin', env.origin);
      await git(cwd, 'remote', 'remove', 'dead');
      await git(cwd, 'checkout', '--quiet', 'main');
    }
  });

  it("pushLease reports a push origin refused (a hook) with git's reason, not as a stale lease", async () => {
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'hooked', 'origin/main');
    await commitFile(cwd, 'h.txt', 'h', 'h1');
    const hook = path.join(env.origin, 'hooks', 'pre-receive');
    await fs.writeFile(hook, '#!/bin/sh\necho "pushes to this branch need a review"\nexit 1\n', { mode: 0o755 });
    try {
      const r = await cliStackGit.pushLease(cwd, 'hooked', '');
      assert.deepEqual(r, { refused: 'pushes to this branch need a review; HEAD -> hooked (pre-receive hook declined)' });
    } finally {
      await fs.rm(hook, { force: true });
      await git(cwd, 'checkout', '--quiet', 'main');
    }
  });

  it('isAncestor with a ref named like an error is not an ancestor, not a throw', async () => {
    const { cwd, heads } = await stack();
    await git(cwd, 'branch', 'error-fatal-x', heads[2]!);
    assert.equal(await cliStackGit.isAncestor(cwd, heads[2]!, 'error-fatal-x'), true);
    assert.equal(await cliStackGit.isAncestor(cwd, 'error-fatal-x', heads[0]!), false);
  });

  it('a failure that is not a conflict is rethrown by rebaseOnto and cherryPick', async () => {
    const cwd = env.root;
    await assert.rejects(cliStackGit.rebaseOnto(cwd, 'main', 'no-such-ref'), /no-such-ref/);
    await assert.rejects(cliStackGit.cherryPick(cwd, 'no-such-ref', 'main'), /no-such-ref/);
  });

  it('remoteHead of a missing branch is undefined', async () => {
    assert.equal(await cliStackGit.remoteHead(env.root, 'nope'), undefined);
  });

  it('revParse and isAncestor and mergeBase', async () => {
    const { cwd, heads, branch } = await stack();
    assert.equal(await cliStackGit.revParse(cwd, branch), heads[2]);
    assert.equal(await cliStackGit.revParse(cwd, 'nonexistent'), undefined);
    assert.equal(await cliStackGit.isAncestor(cwd, heads[0]!, heads[2]!), true);
    assert.equal(await cliStackGit.isAncestor(cwd, heads[2]!, heads[0]!), false);
    assert.equal(await cliStackGit.mergeBase(cwd, 'main', heads[2]!), await git(cwd, 'rev-parse', 'main'));
  });

  it('a ref starting with - is refused', async () => {
    await assert.rejects(cliStackGit.revParse(env.root, '--output=x'), { message: 'git: ref must not start with "-": --output=x' });
    await assert.rejects(cliStackGit.remoteHead(env.root, '-b'), { message: 'git: ref must not start with "-": -b' });
    await assert.rejects(cliStackGit.rebaseOnto(env.root, 'main', '-x'), { message: 'git: ref must not start with "-": -x' });
    await assert.rejects(cliStackGit.cherry(env.root, 'main', 'main', '-x'), { message: 'git: ref must not start with "-": -x' });
    await assert.rejects(cliStackGit.checkout(env.root, '-b'), { message: 'git: ref must not start with "-": -b' });
  });

  it('cherry lists the commits of limit..head not in upstream by patch-id, oldest first', async () => {
    const { cwd, heads, branch } = await stack();
    // main gets a copy of the second commit's patch
    await git(cwd, 'checkout', '--quiet', 'main');
    await git(cwd, 'cherry-pick', heads[1]!);
    assert.deepEqual(await cliStackGit.cherry(cwd, 'main', branch), [heads[0], heads[2]]);
    assert.deepEqual(await cliStackGit.cherry(cwd, 'main', branch, heads[0]!), [heads[2]]);
    await git(cwd, 'reset', '--quiet', '--hard', 'origin/main');
  });

  it('checkout switches to a branch', async () => {
    const { cwd, branch } = await stack();
    await git(cwd, 'checkout', '--quiet', 'main');
    await cliStackGit.checkout(cwd, branch);
    assert.equal(await git(cwd, 'branch', '--show-current'), branch);
    await git(cwd, 'checkout', '--quiet', 'main');
  });
});

describe('pushRefusal', () => {
  it('reads a stale lease as lease-failed', () => {
    const stderr = [
      'To github.com:o/r.git',
      ' ! [rejected]        HEAD -> percolator/t5-p2 (stale info)',
      "error: failed to push some refs to 'github.com:o/r.git'",
    ].join('\n');
    assert.deepEqual(pushRefusal(stderr), { lease: true });
  });

  it("reads a protected branch as refused, with GitHub's reason", () => {
    const stderr = [
      'remote: error: GH006: Protected branch update failed for refs/heads/percolator/t5-p2.',
      'remote: error: Cannot force-push to this branch',
      'To github.com:o/r.git',
      ' ! [remote rejected] HEAD -> percolator/t5-p2 (protected branch hook declined)',
      "error: failed to push some refs to 'github.com:o/r.git'",
    ].join('\n');
    assert.deepEqual(pushRefusal(stderr), {
      refused: 'error: GH006: Protected branch update failed for refs/heads/percolator/t5-p2.; error: Cannot force-push to this branch; HEAD -> percolator/t5-p2 (protected branch hook declined)',
    });
  });

  it('reads a rejection that is not a stale lease as refused', () => {
    const stderr = [' ! [rejected]        HEAD -> percolator/t5-p2 (fetch first)', "error: failed to push some refs to 'o'"].join('\n');
    assert.deepEqual(pushRefusal(stderr), { refused: 'HEAD -> percolator/t5-p2 (fetch first)' });
  });

  it('is undefined for a failure that is not a refusal', () => {
    assert.equal(pushRefusal("fatal: 'origin' does not appear to be a git repository"), undefined);
  });
});
