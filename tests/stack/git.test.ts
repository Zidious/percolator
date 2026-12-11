import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { cliStackGit } from '../../src/stack/git.ts';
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

  it('inProgress reports a rebase stopped on a conflict, and unmerged lists its files', async () => {
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'main', 'origin/main');
    await git(cwd, 'checkout', '--quiet', '-B', 'conf');
    await commitFile(cwd, 'c.txt', 'mine', 'mine');
    await git(cwd, 'checkout', '--quiet', 'main');
    await commitFile(cwd, 'c.txt', 'theirs', 'theirs');
    await git(cwd, 'checkout', '--quiet', 'conf');
    await assert.rejects(git(cwd, 'rebase', 'main'));
    assert.equal(await cliStackGit.inProgress(cwd), 'rebase');
    assert.deepEqual(await cliStackGit.unmerged(cwd), ['c.txt']);
    await git(cwd, 'rebase', '--abort');
    await git(cwd, 'checkout', '--quiet', 'main');
    await git(cwd, 'reset', '--quiet', '--hard', 'origin/main');
  });

  it('cherryPick reports conflicting files and leaves the cherry-pick in progress', async () => {
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'main', 'origin/main');
    await git(cwd, 'checkout', '--quiet', '-B', 'src');
    const tip = await commitFile(cwd, 'd.txt', 'mine', 'mine');
    await git(cwd, 'checkout', '--quiet', '-B', 'dst', 'main');
    await commitFile(cwd, 'd.txt', 'theirs', 'theirs');
    const res = await cliStackGit.cherryPick(cwd, [tip]);
    assert.deepEqual(res, { conflicts: ['d.txt'] });
    assert.equal(await cliStackGit.inProgress(cwd), 'cherry-pick');
    await git(cwd, 'cherry-pick', '--abort');
    await git(cwd, 'checkout', '--quiet', 'main');
  });

  it('inProgress reports a cherry-pick whose current commit was committed but whose range is not finished', async () => {
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', 'main', 'origin/main');
    await git(cwd, 'checkout', '--quiet', '-B', 'src2');
    const first = await commitFile(cwd, 'e.txt', 'mine', 'mine');
    const tip = await commitFile(cwd, 'f.txt', 'f', 'later');
    await git(cwd, 'checkout', '--quiet', '-B', 'dst2', 'main');
    await commitFile(cwd, 'e.txt', 'theirs', 'theirs');
    assert.deepEqual(await cliStackGit.cherryPick(cwd, [first, tip]), { conflicts: ['e.txt'] });
    // the first commit resolved and committed by hand: CHERRY_PICK_HEAD is gone, the sequencer still holds the second
    await fs.writeFile(path.join(cwd, 'e.txt'), 'resolved');
    await git(cwd, 'add', '.');
    await git(cwd, 'commit', '--quiet', '--no-edit');
    assert.equal(await cliStackGit.inProgress(cwd), 'cherry-pick');
    await git(cwd, 'cherry-pick', '--abort');
    assert.equal(await cliStackGit.inProgress(cwd), undefined);
    await git(cwd, 'checkout', '--quiet', 'main');
  });

  it('cherryPick applies the commits in order, and pickedFrom names the commits they were picked from', async () => {
    const { cwd, heads } = await stack();
    await git(cwd, 'checkout', '--quiet', '-B', 'pick', 'main');
    const res = await cliStackGit.cherryPick(cwd, [heads[1]!, heads[2]!]);
    assert.deepEqual(res, { conflicts: [] });
    assert.equal(await git(cwd, 'log', '--format=%s', 'main..HEAD'), 'three\ntwo');
    assert.deepEqual(await cliStackGit.pickedFrom(cwd, 'main..HEAD'), [heads[2], heads[1]]);
    assert.deepEqual(await cliStackGit.pickedFrom(cwd, `origin/main..${heads[2]}`), []);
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

  it('isAncestor with a ref named like an error is not an ancestor, not a throw', async () => {
    const { cwd, heads } = await stack();
    await git(cwd, 'branch', 'error-fatal-x', heads[2]!);
    assert.equal(await cliStackGit.isAncestor(cwd, heads[2]!, 'error-fatal-x'), true);
    assert.equal(await cliStackGit.isAncestor(cwd, 'error-fatal-x', heads[0]!), false);
  });

  it('a failure that is not a conflict is rethrown by cherryPick', async () => {
    const cwd = env.root;
    await assert.rejects(cliStackGit.cherryPick(cwd, ['no-such-ref']), /no-such-ref/);
  });

  it('remoteHead of a missing branch is undefined', async () => {
    assert.equal(await cliStackGit.remoteHead(env.root, 'nope'), undefined);
  });

  it('revParse and isAncestor', async () => {
    const { cwd, heads, branch } = await stack();
    assert.equal(await cliStackGit.revParse(cwd, branch), heads[2]);
    assert.equal(await cliStackGit.revParse(cwd, 'nonexistent'), undefined);
    assert.equal(await cliStackGit.isAncestor(cwd, heads[0]!, heads[2]!), true);
    assert.equal(await cliStackGit.isAncestor(cwd, heads[2]!, heads[0]!), false);
  });

  it('a ref starting with - is refused', async () => {
    await assert.rejects(cliStackGit.revParse(env.root, '--output=x'), { message: 'git: ref must not start with "-": --output=x' });
    await assert.rejects(cliStackGit.remoteHead(env.root, '-b'), { message: 'git: ref must not start with "-": -b' });
    await assert.rejects(cliStackGit.cherry(env.root, 'main', 'main', '-x'), { message: 'git: ref must not start with "-": -x' });
    await assert.rejects(cliStackGit.checkout(env.root, '-b'), { message: 'git: ref must not start with "-": -b' });
    await assert.rejects(cliStackGit.cherryPick(env.root, ['main', '-n']), { message: 'git: ref must not start with "-": -n' });
    await assert.rejects(cliStackGit.pickedFrom(env.root, '-p'), { message: 'git: ref must not start with "-": -p' });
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

  it('pushLeased pushes every branch in one atomic push, each only while origin has the head it expects', async () => {
    const { cwd, heads, branch } = await stack();
    const second = `${branch}-b`;
    await git(cwd, 'push', '--quiet', 'origin', `${heads[0]}:refs/heads/${branch}`);
    await git(cwd, 'branch', second, heads[1]!);
    // the branch on origin at heads[0]; the second not on origin yet
    assert.equal(await cliStackGit.pushLeased(cwd, [{ branch, expected: heads[0]! }, { branch: second }]), 'pushed');
    assert.equal(await git(cwd, 'ls-remote', 'origin', `refs/heads/${branch}`).then((l) => l.split(/\s+/)[0]), heads[2]);
    assert.equal(await git(cwd, 'ls-remote', 'origin', `refs/heads/${second}`).then((l) => l.split(/\s+/)[0]), heads[1]);
  });

  it('pushLeased pushes nothing when origin moved off one expected head', async () => {
    const { cwd, heads, branch } = await stack();
    const second = `${branch}-b`;
    await git(cwd, 'push', '--quiet', 'origin', `${heads[0]}:refs/heads/${branch}`, `${heads[0]}:refs/heads/${second}`);
    await git(cwd, 'branch', second, heads[2]!);
    // someone pushed heads[1] to the first branch after perc looked
    await git(cwd, 'push', '--quiet', 'origin', `${heads[1]}:refs/heads/${branch}`);
    assert.equal(await cliStackGit.pushLeased(cwd, [{ branch, expected: heads[0]! }, { branch: second, expected: heads[0]! }]), 'stale');
    assert.equal(await git(cwd, 'ls-remote', 'origin', `refs/heads/${branch}`).then((l) => l.split(/\s+/)[0]), heads[1]);
    assert.equal(await git(cwd, 'ls-remote', 'origin', `refs/heads/${second}`).then((l) => l.split(/\s+/)[0]), heads[0]);
  });

  it('pushLeased throws a one-line error when the push fails for another reason', async () => {
    const { cwd, branch } = await stack();
    await assert.rejects(cliStackGit.pushLeased(cwd, [{ branch: `${branch}-missing` }]), (e: Error) => {
      assert.match(e.message, /^git push to origin failed: /);
      assert.ok(!e.message.includes('\n'), e.message);
      return true;
    });
    await assert.rejects(cliStackGit.pushLeased(cwd, [{ branch: '-x' }]), { message: 'git: ref must not start with "-": -x' });
  });

  it('authored gives each commit of a range by sha its author name, email, author date and subject', async () => {
    const { cwd, heads, branch } = await stack();
    const a = await cliStackGit.authored(cwd, `${heads[0]}..${branch}`);
    assert.deepEqual([...a.keys()], [heads[2], heads[1]]);
    const [name, email, date] = (await git(cwd, 'log', '-1', '--format=%an|%ae|%ad', '--date=raw', heads[1]!)).split('|');
    assert.equal(a.get(heads[1]!), [name, email, date, 'two'].join('\x1f'));
    await assert.rejects(cliStackGit.authored(cwd, '-x'), { message: 'git: ref must not start with "-": -x' });
  });

  it('pushLeased redacts credentials in the push URL from its error', async () => {
    const { cwd, branch } = await stack();
    await git(cwd, 'config', 'remote.origin.pushurl', 'https://perc:s3cret@127.0.0.1:1/o/r.git');
    try {
      await assert.rejects(cliStackGit.pushLeased(cwd, [{ branch }]), (e: Error) => {
        assert.ok(!e.message.includes('s3cret'), e.message);
        assert.match(e.message, /^git push to origin failed: /);
        return true;
      });
    } finally {
      await git(cwd, 'config', '--unset', 'remote.origin.pushurl');
    }
  });
});
