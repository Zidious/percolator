import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { loadState, saveState } from '../../src/engine/state.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import { readStack, writeStack } from '../../src/stack/file.ts';
import type { StackFile } from '../../src/stack/file.ts';
import { cliStackGit } from '../../src/stack/git.ts';
import type { StackGit } from '../../src/stack/git.ts';
import { stackSeed } from '../../src/stack/seed.ts';
import { runDir, stepDir } from '../../src/workspace/run-dir.ts';
import { git } from '../helpers/git-repo.ts';
import { setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';

const STACKING = ['    pipelines:', '      feature:', '        stack: {}'].join('\n');
const STACK_MD = '## Add the key\n\nThe key.\ncommit: aaaaaaa\n\n## Cut the stack\n\nThe cut.\nline two\ncommit: bbbbbbb\n\n## Watch\n\nThe watch.\ncommit: ccccccc\n';

type Fx = {
  e: RunEnv;
  parent: RunMeta;
  dir: string;
  ends: string[];
  /** prepare PR k's run (its base: the stack base, or the local branch of the PR below) */
  child(k: number): Promise<RunMeta>;
  calls: string[];
  spy: StackGit;
};

async function write(dir: string, rel: string, text: string): Promise<void> {
  await fs.mkdir(path.join(dir, path.dirname(rel)), { recursive: true });
  await fs.writeFile(path.join(dir, rel), text);
}

/** A parent with five commits: PR 1 = c1 c2, PR 2 = c3, PR 3 = c4 c5. */
async function setup(): Promise<Fx> {
  const e = await setupRunEnv({ extra: STACKING });
  const parent = await prepareRun({ ticket: '#5', pipeline: 'feature', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
  const dir = runDir(e.home, parent.runId);
  const shas: string[] = [];
  for (const n of [1, 2, 3, 4, 5]) {
    await fs.writeFile(path.join(parent.worktree, `c${n}.txt`), `c${n}\n`);
    await git(parent.worktree, 'add', '.');
    await git(parent.worktree, 'commit', '--quiet', '-m', `c${n}`);
    shas.push(await git(parent.worktree, 'rev-parse', 'HEAD'));
  }
  const ends = [shas[1]!, shas[2]!, shas[4]!];
  const base = parent.base.replace(/^origin\//, '');
  const stack: StackFile = {
    version: 1,
    parent: parent.runId,
    pipeline: 'feature',
    ticket: parent.ticket!,
    issue: 5,
    repo: parent.repo,
    base,
    prs: [1, 2, 3].map((k) => ({
      k,
      title: ['Add the key', 'Cut the stack', 'Watch'][k - 1]!,
      runId: `${parent.runId}-p${k}`,
      branch: `percolator/${parent.runId}-p${k}`,
      base: k === 1 ? base : `percolator/${parent.runId}-p${k - 1}`,
      end: ends[k - 1]!,
      state: 'pending' as const,
    })),
    followed: true,
  };
  await writeStack(dir, stack);
  // the parent's outputs: ticket, stack and a findings file (an approve-plan reject) that must not be copied
  await write(dir, 'steps/intake/1/outputs/ticket.md', 'The ticket.\n');
  await write(dir, 'steps/implement/1/outputs/stack.md', STACK_MD);
  await write(dir, 'steps/plan/1/outputs/findings.md', 'rejected\n');
  await fs.writeFile(path.join(dir, 'issue.json'), '{"repo":"github.com/o/r","number":5}\n');
  const rec = (stepId: string, outputs: Record<string, string>) => ({ stepId, attempt: 1, startedAt: 'x', endedAt: 'x', status: 'pass' as const, outputs });
  await saveState(dir, {
    ...(await loadState(dir)),
    history: [
      rec('intake', { ticket: 'steps/intake/1/outputs/ticket.md' }),
      rec('plan', { findings: 'steps/plan/1/outputs/findings.md' }),
      rec('implement', { stack: 'steps/implement/1/outputs/stack.md' }),
    ],
  });
  const calls: string[] = [];
  const spy: StackGit = {
    ...cliStackGit,
    cherryPick: async (cwd, from, to) => {
      calls.push('cherryPick');
      return cliStackGit.cherryPick(cwd, from, to);
    },
    resetHard: async (cwd, ref) => {
      calls.push('resetHard');
      return cliStackGit.resetHard(cwd, ref);
    },
  };
  return {
    e,
    parent,
    dir,
    ends,
    calls,
    spy,
    child: async (k) => {
      const below = `percolator/${parent.runId}-p${k - 1}`;
      if (k > 1 && (await git(e.root, 'branch', '--list', below)) === '') await git(e.root, 'branch', below, ends[k - 2]!);
      return prepareRun(
        {
          ticket: '#5',
          pipeline: 'feature',
          repoDir: e.root,
          configFile: e.configFile,
          profile: 'work',
          parent: parent.runId,
          runId: `${parent.runId}-p${k}`,
          stack: { parent: parent.runId, k, n: 3, title: stack.prs[k - 1]!.title },
          base: k === 1 ? parent.base : `percolator/${parent.runId}-p${k - 1}`,
        },
        e.deps,
      );
    },
  };
}

async function seed(fx: Fx, child: RunMeta, git?: StackGit) {
  const cdir = runDir(fx.e.home, child.runId);
  const sd = stepDir(cdir, 'intake', 1);
  const outcome = await stackSeed({ runDir: cdir, meta: child, home: fx.e.home, ...(git !== undefined ? { git } : {}) })(
    {} as never,
    {} as never,
    { stepDir: sd, outputsDir: path.join(sd, 'outputs') },
  );
  return { outcome, cdir, read: (rel: string) => fs.readFile(path.join(cdir, rel), 'utf8') };
}

const subjects = async (cwd: string, range: string) => (await git(cwd, 'log', '--format=%s', '--reverse', range)).split('\n');

describe('stack seed', { concurrency: true }, () => {
  test("seed copies the parent's outputs but not findings, and writes slice.md", async () => {
    const fx = await setup();
    try {
      const child = await fx.child(1);
      const { outcome, cdir, read } = await seed(fx, child, fx.spy);
      assert.deepEqual(outcome, {
        status: 'pass',
        outputs: {
          slice: 'steps/intake/1/outputs/slice.md',
          stack: 'steps/intake/1/outputs/stack.md',
          ticket: 'steps/intake/1/outputs/ticket.md',
        },
      });
      assert.equal(await read('steps/intake/1/outputs/ticket.md'), 'The ticket.\n');
      assert.equal(await read('steps/intake/1/outputs/slice.md'), '# Add the key\n\nThe key.\ncommit: aaaaaaa\n');
      assert.equal(await read('issue.json'), '{"repo":"github.com/o/r","number":5}\n');
      await assert.rejects(fs.access(path.join(cdir, 'steps/intake/1/outputs/findings.md')));
    } finally {
      await fx.e.cleanup();
    }
  });

  test("seed cherry-picks only PR k's commits", async () => {
    const fx = await setup();
    try {
      const c1 = await fx.child(1);
      await seed(fx, c1, fx.spy);
      assert.deepEqual(await subjects(c1.worktree, `${c1.base}..HEAD`), ['c1', 'c2']);
      const c2 = await fx.child(2);
      const r = await seed(fx, c2, fx.spy);
      // PR 2's branch has PR 1's final commits (its base) plus PR 2's own, not PR 3's
      assert.deepEqual(await subjects(c2.worktree, 'main..HEAD'), ['c1', 'c2', 'c3']);
      assert.deepEqual(await subjects(c2.worktree, `${c2.base}..HEAD`), ['c3']);
      assert.equal(await r.read('steps/intake/1/outputs/slice.md'), '# Cut the stack\n\nThe cut.\nline two\ncommit: bbbbbbb\n');
      const c3 = await fx.child(3);
      await seed(fx, c3, fx.spy);
      assert.deepEqual(await subjects(c3.worktree, `${c3.base}..HEAD`), ['c4', 'c5']);
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a seeded branch is not picked again on resume', async () => {
    const fx = await setup();
    try {
      const child = await fx.child(1);
      await seed(fx, child, fx.spy);
      assert.deepEqual(fx.calls, ['cherryPick']);
      const head = await git(child.worktree, 'rev-parse', 'HEAD');
      const again = await seed(fx, child, fx.spy);
      assert.deepEqual(fx.calls, ['cherryPick']);
      assert.equal(await git(child.worktree, 'rev-parse', 'HEAD'), head);
      assert.equal(again.outcome.status, 'pass');
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a PR run deleted after seeding (its branch kept) is not picked again when it runs anew', async () => {
    const fx = await setup();
    try {
      const child = await fx.child(1);
      await seed(fx, child, fx.spy);
      // a review fix on the seeded branch, then the run failed and was deleted as the parent says: the branch stays
      await fs.writeFile(path.join(child.worktree, 'fix.txt'), 'fix\n');
      await git(child.worktree, 'add', '.');
      await git(child.worktree, 'commit', '--quiet', '-m', 'review fix');
      await git(fx.e.root, 'worktree', 'remove', '--force', child.worktree);
      await fs.rm(runDir(fx.e.home, child.runId), { recursive: true, force: true });
      const again = await fx.child(1);
      const r = await seed(fx, again, fx.spy);
      assert.equal(r.outcome.status, 'pass', r.outcome.reason);
      assert.deepEqual(fx.calls, ['cherryPick']);
      assert.deepEqual(await subjects(again.worktree, `${again.base}..HEAD`), ['c1', 'c2', 'review fix']);
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a seeded branch is not picked again when the base ref moved after the pick', async () => {
    const fx = await setup();
    try {
      const child = await fx.child(1);
      await seed(fx, child, fx.spy);
      assert.deepEqual(fx.calls, ['cherryPick']);
      const head = await git(child.worktree, 'rev-parse', 'HEAD');
      // a fetch moves origin/main to a commit that is not an ancestor of the seeded HEAD
      const old = await git(child.worktree, 'rev-parse', child.base);
      const moved = await git(child.worktree, 'commit-tree', `${old}^{tree}`, '-p', old, '-m', 'upstream');
      await git(child.worktree, 'update-ref', `refs/remotes/${child.base}`, moved);
      const again = await seed(fx, child, fx.spy);
      assert.deepEqual(fx.calls, ['cherryPick']);
      assert.equal(await git(child.worktree, 'rev-parse', 'HEAD'), head);
      assert.equal(again.outcome.status, 'pass');
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a clean seed writes no findings', async () => {
    const fx = await setup();
    try {
      const child = await fx.child(1);
      const { outcome, cdir } = await seed(fx, child, fx.spy);
      assert.equal(outcome.status, 'pass');
      assert.ok(!('findings' in (outcome as { outputs: object }).outputs));
      await assert.rejects(fs.access(path.join(cdir, 'steps/intake/1/outputs/findings.md')));
    } finally {
      await fx.e.cleanup();
    }
  });

  const BLOCK = (files: string) =>
    `## Cherry-pick conflict\n\nCherry-picking PR 1's commits onto origin/main stopped on a conflict in ${files}. Resolve the conflicts in the worktree and run git cherry-pick --continue until every commit is applied (each later commit may conflict again), then go on with the PR. If you cannot resolve them, escalate.\n`;

  /** main moves a.txt after the parent started; the parent's c1 is replayed to change it too, so PR 1 conflicts on a.txt. */
  async function parentWithConflict(): Promise<Fx> {
    const fx = await setup();
    await fs.writeFile(path.join(fx.e.root, 'a.txt'), 'main\n');
    await git(fx.e.root, 'commit', '--quiet', '-am', 'main moves a');
    await git(fx.e.root, 'push', '--quiet', 'origin', 'main');
    const wt = fx.parent.worktree;
    await git(wt, 'reset', '--quiet', '--hard', await git(wt, 'merge-base', 'main', 'HEAD'));
    await fs.writeFile(path.join(wt, 'a.txt'), 'parent\n');
    for (const n of [1, 2, 3, 4, 5]) {
      await fs.writeFile(path.join(wt, `c${n}.txt`), `c${n}\n`);
      await git(wt, 'add', '.');
      await git(wt, 'commit', '--quiet', '-m', `c${n}`);
      const sha = await git(wt, 'rev-parse', 'HEAD');
      if (n === 2) fx.ends[0] = sha;
      if (n === 3) fx.ends[1] = sha;
      if (n === 5) fx.ends[2] = sha;
    }
    const s = (await readStack(fx.dir))!;
    await writeStack(fx.dir, { ...s, prs: s.prs.map((p, i) => ({ ...p, end: fx.ends[i]! })) });
    return fx;
  }

  test('a conflict passes with findings naming the files and leaves the cherry-pick in progress', async () => {
    const fx = await parentWithConflict();
    try {
      const child = await fx.child(1);
      const { outcome, read } = await seed(fx, child, fx.spy);
      assert.deepEqual(outcome, {
        status: 'pass',
        outputs: {
          findings: 'steps/intake/1/outputs/findings.md',
          slice: 'steps/intake/1/outputs/slice.md',
          stack: 'steps/intake/1/outputs/stack.md',
          ticket: 'steps/intake/1/outputs/ticket.md',
        },
      });
      assert.equal(await read('steps/intake/1/outputs/findings.md'), BLOCK('a.txt'));
      assert.equal(await cliStackGit.inProgress(child.worktree), 'cherry-pick');
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a re-run with a cherry-pick in progress writes the findings again and changes nothing', async () => {
    const fx = await parentWithConflict();
    try {
      const child = await fx.child(1);
      await seed(fx, child, fx.spy);
      assert.deepEqual(fx.calls, ['cherryPick']);
      const before = await git(child.worktree, 'status', '--porcelain');
      const head = await git(child.worktree, 'rev-parse', 'HEAD');
      const again = await seed(fx, child, fx.spy);
      assert.deepEqual(fx.calls, ['cherryPick']);
      assert.equal(await git(child.worktree, 'status', '--porcelain'), before);
      assert.equal(await git(child.worktree, 'rev-parse', 'HEAD'), head);
      assert.equal(await cliStackGit.inProgress(child.worktree), 'cherry-pick');
      assert.equal(await again.read('steps/intake/1/outputs/findings.md'), BLOCK('a.txt'));
      assert.equal(again.outcome.status, 'pass');
    } finally {
      await fx.e.cleanup();
    }
  });

  /** PR 1's first commit resolved and committed by hand, its second not applied yet: the sequencer is all that is left of the cherry-pick. */
  async function halfApplied(fx: Fx, child: RunMeta): Promise<void> {
    await fs.writeFile(path.join(child.worktree, 'a.txt'), 'resolved\n');
    await git(child.worktree, 'add', '.');
    await git(child.worktree, 'commit', '--quiet', '--no-edit');
    assert.equal(await cliStackGit.inProgress(child.worktree), 'cherry-pick');
  }

  test('a partially applied cherry-pick is not taken for a seeded branch', async () => {
    const fx = await parentWithConflict();
    try {
      const child = await fx.child(1);
      await seed(fx, child, fx.spy);
      await halfApplied(fx, child);
      const head = await git(child.worktree, 'rev-parse', 'HEAD');
      const again = await seed(fx, child, fx.spy);
      assert.deepEqual(fx.calls, ['cherryPick']);
      assert.equal(await git(child.worktree, 'rev-parse', 'HEAD'), head);
      assert.equal(
        await again.read('steps/intake/1/outputs/findings.md'),
        "## Cherry-pick conflict\n\nCherry-picking PR 1's commits onto origin/main stopped before all commits were applied. Run git cherry-pick --continue until every commit is applied (each later commit may conflict again), then go on with the PR. If you cannot, escalate.\n",
      );
      assert.equal(again.outcome.status, 'pass');
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a finished cherry-pick drops the findings an earlier run left', async () => {
    const fx = await parentWithConflict();
    try {
      const child = await fx.child(1);
      await seed(fx, child, fx.spy);
      await halfApplied(fx, child);
      await git(child.worktree, 'cherry-pick', '--continue');
      assert.equal(await cliStackGit.inProgress(child.worktree), undefined);
      const again = await seed(fx, child, fx.spy);
      assert.ok(!('findings' in (again.outcome as { outputs: object }).outputs));
      await assert.rejects(fs.access(path.join(again.cdir, 'steps/intake/1/outputs/findings.md')));
    } finally {
      await fx.e.cleanup();
    }
  });

  test('an unexpected git failure escalates with the run to resume', async () => {
    const fx = await parentWithConflict();
    try {
      const child = await fx.child(1);
      fx.spy.inProgress = async () => { throw new Error('git rev-parse failed: not a repository'); };
      const { outcome } = await seed(fx, child, fx.spy);
      assert.equal(outcome.reason, `percolator.stack_seed: git rev-parse failed: not a repository; fix the cause, then perc resume ${child.runId}`);
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a run that is not a PR of a stack escalates', async () => {
    const fx = await setup();
    try {
      const { outcome } = await seed(fx, fx.parent, fx.spy);
      assert.deepEqual(outcome, {
        status: 'escalate',
        outputs: {},
        reason: `percolator.stack_seed: run ${fx.parent.runId} is not a PR of a stack; start it from its parent's stack step`,
      });
    } finally {
      await fx.e.cleanup();
    }
  });
});
