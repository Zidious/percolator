import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultWorktreeDir, excludeWorktreesDir, ensureWorktree, removeWorktree, worktreeDirty } from '../../src/workspace/worktree.ts';
import { concurrentTests } from '../helpers/concurrent.ts';

// Git-heavy: each test builds its own repo, so the tests run concurrently (AGENTS.md); end() closes the file.
const { test, end } = concurrentTests('worktrees');

const run = promisify(execFile);
const G = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'advice.detachedHead=false'];

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await run('git', [...G, ...args], { cwd })).stdout.trim();
}

async function setup(): Promise<{ root: string; repo: string; cleanup: () => Promise<void> }> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'perc-wt-')));
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  await git(repo, 'init', '--quiet', '-b', 'main');
  await fs.writeFile(path.join(repo, 'a.txt'), 'a');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '--quiet', '-m', 'init');
  return { root, repo, cleanup: () => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }) };
}

test('defaultWorktreeDir nests under <repo>/.worktrees', () => {
  assert.equal(defaultWorktreeDir(path.join('/h', 'repo'), 'r1'), path.join('/h', 'repo', '.worktrees', 'r1'));
});

test('creates a worktree on a new branch from base', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    const r = await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    assert.deepEqual(r, { created: true });
    assert.equal(await git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'perc/t1');
    assert.equal(await git(dir, 'rev-parse', 'HEAD'), await git(repo, 'rev-parse', 'main'));
  } finally {
    await cleanup();
  }
});

test('is idempotent on resume', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    assert.deepEqual(await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' }), {
      created: false,
    });
  } finally {
    await cleanup();
  }
});

test('reuses an existing branch', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    await fs.writeFile(path.join(dir, 'b.txt'), 'b');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '--quiet', '-m', 'work');
    const head = await git(dir, 'rev-parse', 'HEAD');
    await git(repo, 'worktree', 'remove', '--', dir);
    const r = await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    assert.deepEqual(r, { created: true });
    assert.equal(await git(dir, 'rev-parse', 'HEAD'), head);
  } finally {
    await cleanup();
  }
});

test('refuses a dir that is a different worktree or a plain folder', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/other', base: 'main' });
    await assert.rejects(
      ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' }),
      (e: Error) => e.message === `worktree ${dir} is on perc/other, expected perc/t1`,
    );
    const plain = path.join(root, 'plain');
    await fs.mkdir(plain);
    await assert.rejects(
      ensureWorktree({ repoRoot: repo, dir: plain, branch: 'perc/t2', base: 'main' }),
      (e: Error) => e.message === `${plain} exists and is not a worktree of ${repo}`,
    );
  } finally {
    await cleanup();
  }
});

test("a stacked run's worktree may be on one of its layer branches or detached, never on another branch", async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    await git(dir, 'branch', 'perc/t1-l1');
    await git(dir, 'branch', 'perc/t1-l2');
    const layers = ['perc/t1-l1', 'perc/t1-l2'];
    await git(dir, 'checkout', '--quiet', 'perc/t1-l2');
    assert.deepEqual(await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main', layers }), { created: false });
    await git(dir, 'checkout', '--quiet', '--detach');
    assert.deepEqual(await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main', layers }), { created: false });
    // without layers, a detached worktree is still refused
    await assert.rejects(
      ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' }),
      (e: Error) => e.message === `worktree ${dir} is on (detached), expected perc/t1`,
    );
    await git(dir, 'checkout', '--quiet', '-b', 'perc/other');
    await assert.rejects(
      ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main', layers }),
      (e: Error) => e.message === `worktree ${dir} is on perc/other, expected perc/t1 or one of its layer branches`,
    );
  } finally {
    await cleanup();
  }
});

test('rejects option-like or invalid branch names', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    for (const b of ['-x', 'a..b']) {
      await assert.rejects(
        ensureWorktree({ repoRoot: repo, dir, branch: b, base: 'main' }),
        (e: Error) => e.message === `invalid branch name "${b}"`,
      );
    }
    await assert.rejects(ensureWorktree({ repoRoot: repo, dir, branch: 'ok', base: '-x' }));
  } finally {
    await cleanup();
  }
});

test('works with a path containing spaces', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'with space', 'r 1');
    assert.deepEqual(await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' }), {
      created: true,
    });
    assert.deepEqual(await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' }), {
      created: false,
    });
  } finally {
    await cleanup();
  }
});

test('is idempotent when dir is reached through a symlinked parent', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const real = path.join(root, 'wt');
    const dir = path.join(real, 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    const link = path.join(root, 'link');
    await fs.symlink(real, link, 'junction');
    assert.deepEqual(
      await ensureWorktree({ repoRoot: repo, dir: path.join(link, 'r1'), branch: 'perc/t1', base: 'main' }),
      { created: false },
    );
  } finally {
    await cleanup();
  }
});

test('re-creates a worktree whose dir was deleted by hand, on its branch', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    assert.deepEqual(await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' }), { created: true });
    assert.equal(await git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'perc/t1');
  } finally {
    await cleanup();
  }
});

test('removeWorktree removes a clean worktree', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    assert.equal(await removeWorktree({ repoRoot: repo, dir, force: false }), true);
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
  } finally {
    await cleanup();
  }
});

test('removeWorktree refuses a dirty worktree unless forced', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    await fs.writeFile(path.join(dir, 'new.txt'), 'x');
    await assert.rejects(removeWorktree({ repoRoot: repo, dir, force: false }), {
      message: `worktree ${dir} has uncommitted changes; commit them or use --force`,
    });
    assert.equal(await removeWorktree({ repoRoot: repo, dir, force: true }), true);
  } finally {
    await cleanup();
  }
});

test('removeWorktree returns false for a dir that is not a worktree', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    assert.equal(await removeWorktree({ repoRoot: repo, dir: path.join(root, 'nope'), force: false }), false);
  } finally {
    await cleanup();
  }
});

test('excludeWorktreesDir adds /.worktrees/ to info/exclude once, keeping what is there', async () => {
  const { repo, cleanup } = await setup();
  try {
    const file = path.join(repo, '.git', 'info', 'exclude');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '*.log');
    await excludeWorktreesDir(repo);
    await excludeWorktreesDir(repo);
    assert.equal(await fs.readFile(file, 'utf8'), '*.log\n/.worktrees/\n');
  } finally {
    await cleanup();
  }
});

test('worktreeDirty is false for a clean worktree, true after an untracked file, undefined when the dir is gone', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const dir = path.join(root, 'wt', 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    assert.equal(await worktreeDirty(dir), false);
    await fs.writeFile(path.join(dir, 'x.txt'), 'x');
    assert.equal(await worktreeDirty(dir), true);
    await removeWorktree({ repoRoot: repo, dir, force: true });
    assert.equal(await worktreeDirty(dir), undefined);
  } finally {
    await cleanup();
  }
});

test('worktreeDirty refuses to answer for a worktree whose .git is gone, instead of reporting the enclosing repo', async () => {
  const { repo, cleanup } = await setup();
  try {
    const dir = path.join(repo, '.worktrees', 'r1');
    await ensureWorktree({ repoRoot: repo, dir, branch: 'perc/t1', base: 'main' });
    await fs.rm(path.join(dir, '.git'));
    await assert.rejects(worktreeDirty(dir), { message: `${dir} is not a git worktree; check it by hand` });
  } finally {
    await cleanup();
  }
});

end();
