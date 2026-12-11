import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { PipelineSpec } from '../../src/config/pipelines.ts';
import type { RunContext } from '../../src/engine/runtime.ts';
import type { StepRecord } from '../../src/engine/state.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { readStack, updateStackPr, writeStack } from '../../src/stack/file.ts';
import type { StackFile } from '../../src/stack/file.ts';
import { layerBranch } from '../../src/stack/layers.ts';
import { stackOpen } from '../../src/stack/open.ts';
import type { StackView } from '../../src/tracker/gh-stack.ts';
import { runDir, stepDir } from '../../src/workspace/run-dir.ts';
import { concurrentTests } from '../helpers/concurrent.ts';
import { FakeGh } from '../helpers/fake-gh.ts';
import { FakeGhStack } from '../helpers/fake-gh-stack.ts';
import { fakeRunDir } from '../helpers/fake-run.ts';
import { git, makeRepo } from '../helpers/git-repo.ts';
import { fakeRunEnv } from '../helpers/run-env.ts';

// Git-heavy: each test builds its own repo, so the tests run concurrently (AGENTS.md); end() closes the file.
const { test, end } = concurrentTests('stack.open');

const REPO = 'github.com/o/r';
const PR_BODY_REL = 'steps/pr-description/1/outputs/pr_body.md';
const TITLES = ['Add the key', 'Use the key', 'Turn it on'];
const CRITERIA = [[], [1, 3], [2]];
const PR_BODY = '## Add the key\n\nAdds the key.\n\n## Turn it on\n\nTurns it on.\n';

type Fx = {
  meta: RunMeta;
  dir: string;
  gh: FakeGh;
  ghStack: FakeGhStack;
  run(o?: { spec?: Partial<PipelineSpec> }): ReturnType<ReturnType<typeof stackOpen>>;
  cleanup(): Promise<void>;
};

/**
 * A run of feature on #5 whose worktree is a real repo on the top layer of a three-layer stack; gh stack submit opens
 * #201–#203 as drafts. `stack: null`: the run did not stack; `numbered`: an earlier attempt recorded the PRs.
 */
async function setup(o: { stack?: null; numbered?: boolean; notes?: string; crashAfterSubmit?: boolean; prBody?: string; empty?: number } = {}): Promise<Fx> {
  const gh = new FakeGh({ readFile: (f) => readFileSync(f, 'utf8') });
  const env = await fakeRunEnv({ gh });
  const repo = await makeRepo();
  const ghStack = new FakeGhStack();
  const m = await fakeRunDir(env.home, { repoRoot: repo.root, worktree: repo.root }, 'running');
  const dir = runDir(env.home, m.runId);
  const branches = [1, 2, 3].map((k) => layerBranch(m.runId, k));
  if (o.stack !== null) {
    // each layer with a commit of its own, but layer `empty`
    for (const [i, b] of branches.entries()) {
      await git(repo.root, 'checkout', '-q', '-b', b);
      if (o.empty !== i + 1) await git(repo.root, 'commit', '-q', '--allow-empty', '-m', `layer ${i + 1}`);
    }
    const stack: StackFile = {
      version: 2, parent: m.runId, pipeline: 'feature', ticket: `${REPO}#5`, issue: 5, repo: REPO, base: 'main', followed: true,
      prs: TITLES.map((title, i) => ({
        k: i + 1, title, branch: branches[i]!, criteria: CRITERIA[i]!, state: 'local' as const,
        ...(o.numbered ? { number: 201 + i, url: `https://${REPO}/pull/${201 + i}`, state: 'draft' as const } : {}),
      })),
    };
    await writeStack(dir, stack);
    const head = (await git(repo.root, 'rev-parse', 'HEAD')).trim();
    // gh stack view lists a branch's PR once submit opened it
    const view: StackView = {
      trunk: 'main',
      currentBranch: branches[2]!,
      branches: branches.map((name, i) => ({ name, base: head, head, isCurrent: i === 2, isMerged: false, isQueued: false, needsRebase: false })),
    };
    ghStack.views.set(repo.root, view);
    const openPrs = (): void => {
      for (const [i, b] of branches.entries()) {
        gh.prs.push({ number: 201 + i, url: `https://${REPO}/pull/${201 + i}`, repo: REPO, base: i === 0 ? 'main' : branches[i - 1]!, head: b, title: b, body: '', draft: true });
        view.branches[i]!.pr = { number: 201 + i, url: `https://${REPO}/pull/${201 + i}`, state: 'OPEN' };
      }
    };
    if (o.numbered) openPrs();
    else {
      ghStack.on('submit', () => {
        openPrs();
        // the process dies before stack.json records the PRs: here, the view right after submit fails
        if (o.crashAfterSubmit) ghStack.fail('view', 'failed');
      });
    }
  }
  await fs.mkdir(path.join(dir, path.dirname(PR_BODY_REL)), { recursive: true });
  await fs.writeFile(path.join(dir, PR_BODY_REL), o.prBody ?? PR_BODY);
  // a verify round of review that wrote notes it did not fix
  const history: StepRecord[] = [];
  if (o.notes !== undefined) {
    const rel = 'steps/review/1/outputs/notes.md';
    await fs.mkdir(path.join(dir, path.dirname(rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), o.notes);
    history.push({ stepId: 'review', attempt: 1, startedAt: '', endedAt: '', status: 'pass', verifyRound: 1, outputs: { notes: rel } });
  }
  const deps = { ...env.deps, ghStack };
  return {
    meta: m,
    dir,
    gh,
    ghStack,
    run: (r = {}) => {
      const spec = { name: 'feature', ticket: 'required', inputs: {}, default: true, stack: {}, ...r.spec } as PipelineSpec;
      const ctx = {
        graph: { steps: [{ id: 'review', stage: 'review' }, { id: 'pr-description', stage: 'deliver' }, { id: 'stack-open', stage: 'deliver' }] },
        state: { history },
        previousOutputs: { 'pr-description': { pr_body: PR_BODY_REL } },
        round: 1,
        maxRounds: 1,
      } as unknown as RunContext;
      const sd = stepDir(dir, 'stack-open', 1);
      return stackOpen({ deps, meta: m, spec })({ id: 'stack-open' } as never, ctx, { stepDir: sd, outputsDir: path.join(sd, 'outputs') });
    },
    cleanup: async () => {
      await repo.cleanup();
      await env.cleanup();
    },
  };
}

const ghCalls = (fx: Fx, method: string) => fx.gh.calls.filter((c) => c.method === method).map((c) => c.args);
const stackCalls = (fx: Fx, method: string) => fx.ghStack.calls.filter((c) => c.method === method);

test('no stack.json: passes with no outputs and calls nothing', async () => {
  const fx = await setup({ stack: null });
  try {
    assert.deepEqual(await fx.run(), { status: 'pass', outputs: {} });
    assert.deepEqual(fx.ghStack.calls, []);
    assert.deepEqual(fx.gh.calls, []);
  } finally {
    await fx.cleanup();
  }
});

test('three layers: one submit, the PRs recorded, each PR titled and described, PR 1 readied, HEAD detached, the rest skipped', async () => {
  const fx = await setup();
  try {
    const r = await fx.run();
    const id = fx.meta.runId;
    assert.equal(r.status, 'pass');
    // the steps after it (deliver) are done by stack-open, not skipped by a guard
    assert.deepEqual([r.skipRest, r.skipRestDone], ['3 stacked PRs', true]);
    assert.deepEqual(stackCalls(fx, 'submit'), [{ method: 'submit', cwd: fx.meta.worktree, args: [] }]);

    const stack = (await readStack(fx.dir))!;
    assert.deepEqual(stack.prs.map((p) => [p.number, p.url, p.state]), [
      [201, `https://${REPO}/pull/201`, 'ready'],
      [202, `https://${REPO}/pull/202`, 'draft'],
      [203, `https://${REPO}/pull/203`, 'draft'],
    ]);
    const heads = await Promise.all(stack.prs.map(async (p) => (await git(fx.meta.worktree, 'rev-parse', p.branch)).trim()));
    assert.deepEqual(stack.prs.map((p) => p.head), heads);
    assert.ok(stack.openedAt !== undefined && !Number.isNaN(Date.parse(stack.openedAt)), stack.openedAt);

    assert.deepEqual(ghCalls(fx, 'editPr').map((a) => [a[0], a[1], a[3]]), [[REPO, 201, TITLES[0]], [REPO, 202, TITLES[1]], [REPO, 203, TITLES[2]]]);
    assert.deepEqual(fx.gh.prs.map((p) => p.title), TITLES);
    assert.deepEqual(fx.gh.prs.map((p) => p.body), [
      `Part 1 of 3 · groundwork, no behaviour change · Ref #5\n\nAdds the key.\n\n<!-- percolator:stack run=${id} k=1 n=3 -->\n`,
      `Part 2 of 3 · delivers criteria 1, 3 · Ref #5\n\n<!-- percolator:stack run=${id} k=2 n=3 -->\n`,
      `Part 3 of 3 · completes #5 · Closes #5\n\nTurns it on.\n\n<!-- percolator:stack run=${id} k=3 n=3 -->\n`,
    ]);
    assert.deepEqual(ghCalls(fx, 'readyPr'), [[REPO, 201]]);

    assert.equal(await git(fx.meta.worktree, 'branch', '--show-current'), '');
    assert.equal(r.outputs.stack_prs, 'steps/stack-open/1/outputs/stack_prs.md');
    assert.equal(
      await fs.readFile(path.join(fx.dir, r.outputs.stack_prs!), 'utf8'),
      TITLES.map((t, i) => `${i + 1}. ${t} → https://${REPO}/pull/${201 + i}`).join('\n') + '\n',
    );
  } finally {
    await fx.cleanup();
  }
});

test('first_pr: draft leaves PR 1 a draft', async () => {
  const fx = await setup();
  try {
    assert.equal((await fx.run({ spec: { stack: { first_pr: 'draft' } } })).status, 'pass');
    assert.deepEqual(ghCalls(fx, 'readyPr'), []);
    assert.deepEqual((await readStack(fx.dir))!.prs.map((p) => p.state), ['draft', 'draft', 'draft']);
  } finally {
    await fx.cleanup();
  }
});

test('a resume with every PR recorded submits nothing again and still sets the bodies, even after HEAD was detached', async () => {
  const fx = await setup({ numbered: true });
  try {
    await git(fx.meta.worktree, 'checkout', '--detach');
    const r = await fx.run();
    assert.equal(r.status, 'pass', r.reason);
    assert.deepEqual(stackCalls(fx, 'submit'), []);
    assert.deepEqual(ghCalls(fx, 'editPr').map((a) => a[1]), [201, 202, 203]);
    assert.match(fx.gh.prs[2]!.body, /^Part 3 of 3 · completes #5 · Closes #5\n/);
    assert.equal(await git(fx.meta.worktree, 'branch', '--show-current'), '');
  } finally {
    await fx.cleanup();
  }
});

test('a resume after PR 1 was readied does not ready it again', async () => {
  const fx = await setup();
  try {
    await fx.run();
    const r = await fx.run();
    assert.equal(r.status, 'pass', r.reason);
    assert.equal(stackCalls(fx, 'submit').length, 1);
    assert.deepEqual(ghCalls(fx, 'readyPr'), [[REPO, 201]]);
    assert.equal((await readStack(fx.dir))!.prs[0]!.state, 'ready');
  } finally {
    await fx.cleanup();
  }
});

test('stacked pull requests off for the repo: escalates with what to turn on', async () => {
  const fx = await setup();
  try {
    fx.ghStack.fail('submit', 'disabled');
    assert.deepEqual(await fx.run(), {
      status: 'escalate',
      outputs: {},
      reason: `stack.open: stacked pull requests are off for ${REPO}; turn them on in the repository's settings, then perc resume ${fx.meta.runId}`,
    });
    assert.deepEqual(fx.gh.calls, []);
  } finally {
    await fx.cleanup();
  }
});

test('a rebase in progress in the worktree escalates before anything is submitted', async () => {
  const fx = await setup();
  try {
    await fs.mkdir(path.join(fx.meta.worktree, '.git', 'rebase-merge'));
    const r = await fx.run();
    assert.equal(r.status, 'escalate');
    assert.equal(
      r.reason,
      `stack.open: a rebase is still in progress in ${fx.meta.worktree}; finish it (gh stack rebase --continue) or abort it, then perc resume ${fx.meta.runId}`,
    );
    assert.deepEqual(fx.ghStack.calls, []);
  } finally {
    await fx.cleanup();
  }
});

for (const k of [1, 2]) {
  test(`a layer ${k} with no commits of its own escalates before anything is submitted`, async () => {
    const fx = await setup({ empty: k });
    try {
      const r = await fx.run();
      assert.equal(r.status, 'escalate');
      assert.equal(
        r.reason,
        `stack.open: layer ${k} (${layerBranch(fx.meta.runId, k)}) has no commits of its own; GitHub won't open a PR for it. Move its change in, or merge it into a neighbour in layers.md, then perc resume ${fx.meta.runId}`,
      );
      assert.deepEqual(stackCalls(fx, 'submit'), []);
    } finally {
      await fx.cleanup();
    }
  });
}

test('a layer gh stack view still lists without a PR after submit escalates, naming the branch', async () => {
  const fx = await setup({ numbered: true });
  try {
    const view = fx.ghStack.views.get(fx.meta.worktree)!;
    delete view.branches[1]!.pr;
    const r = await fx.run();
    assert.equal(stackCalls(fx, 'submit').length, 1);
    assert.equal(r.status, 'escalate');
    assert.equal(
      r.reason,
      `stack.open: gh stack view lists no pull request for ${layerBranch(fx.meta.runId, 2)}; check the stack with gh stack view, then perc resume ${fx.meta.runId}`,
    );
    assert.deepEqual(ghCalls(fx, 'editPr'), []);
  } finally {
    await fx.cleanup();
  }
});

test('a resume after a crash between submit and recording the PRs submits nothing again', async () => {
  const fx = await setup({ crashAfterSubmit: true });
  try {
    const crashed = await fx.run();
    assert.equal(crashed.status, 'escalate');
    assert.equal(crashed.reason, `stack.open: gh stack view failed (exit 1): fake failed; fix the cause, then perc resume ${fx.meta.runId}`);
    assert.equal((await readStack(fx.dir))!.prs.some((p) => p.number !== undefined), false);
    const r = await fx.run();
    assert.equal(r.status, 'pass', r.reason);
    assert.equal(stackCalls(fx, 'submit').length, 1);
    assert.deepEqual((await readStack(fx.dir))!.prs.map((p) => p.number), [201, 202, 203]);
    assert.equal(fx.gh.prs.length, 3);
  } finally {
    await fx.cleanup();
  }
});

test('a PR gh stack view lists without a url is recorded by its number alone', async () => {
  const fx = await setup();
  try {
    // gh stack omits an empty pr.url (omitempty)
    fx.ghStack.on('view', (cwd) => {
      for (const b of fx.ghStack.views.get(cwd)!.branches) if (b.pr !== undefined) delete b.pr.url;
    });
    assert.equal((await fx.run()).status, 'pass');
    const prs = (await readStack(fx.dir))!.prs;
    assert.deepEqual(prs.map((p) => p.number), [201, 202, 203]);
    assert.deepEqual(prs.map((p) => 'url' in p), [false, false, false]);
  } finally {
    await fx.cleanup();
  }
});

test("each layer's head is recorded from git, not from gh stack view", async () => {
  const fx = await setup();
  try {
    const wt = fx.meta.worktree;
    const [b1, b2, b3] = [1, 2, 3].map((k) => layerBranch(fx.meta.runId, k));
    // each layer has its own commit (setup)
    for (const b of fx.ghStack.views.get(wt)!.branches) b.head = 'f'.repeat(40);
    assert.equal((await fx.run()).status, 'pass');
    const heads = await Promise.all([b1!, b2!, b3!].map(async (b) => (await git(wt, 'rev-parse', b)).trim()));
    assert.equal(new Set(heads).size, 3);
    assert.deepEqual((await readStack(fx.dir))!.prs.map((p) => p.head), heads);
  } finally {
    await fx.cleanup();
  }
});

test('a pr_body with no section matching a layer title goes whole on the top PR', async () => {
  const fx = await setup({ prBody: 'What changed and why.\n\n## Testing\n\nRan it.\n' });
  try {
    assert.equal((await fx.run()).status, 'pass');
    const id = fx.meta.runId;
    assert.deepEqual(fx.gh.prs.map((p) => p.body), [
      `Part 1 of 3 · groundwork, no behaviour change · Ref #5\n\n<!-- percolator:stack run=${id} k=1 n=3 -->\n`,
      `Part 2 of 3 · delivers criteria 1, 3 · Ref #5\n\n<!-- percolator:stack run=${id} k=2 n=3 -->\n`,
      `Part 3 of 3 · completes #5 · Closes #5\n\nWhat changed and why.\n\n## Testing\n\nRan it.\n\n<!-- percolator:stack run=${id} k=3 n=3 -->\n`,
    ]);
  } finally {
    await fx.cleanup();
  }
});

test("the review's unfixed notes go on the top PR only", async () => {
  const fx = await setup({ notes: 'The cache is never cleared.\n' });
  try {
    assert.equal((await fx.run()).status, 'pass');
    const id = fx.meta.runId;
    assert.equal(
      fx.gh.prs[2]!.body,
      `Part 3 of 3 · completes #5 · Closes #5\n\nTurns it on.\n\n## Noticed in review, not fixed\n\nThe cache is never cleared.\n\n<!-- percolator:stack run=${id} k=3 n=3 -->\n`,
    );
    assert.ok(!fx.gh.prs[0]!.body.includes('Noticed in'), fx.gh.prs[0]!.body);
    assert.ok(!fx.gh.prs[1]!.body.includes('Noticed in'), fx.gh.prs[1]!.body);
  } finally {
    await fx.cleanup();
  }
});

test('a resume after PR 1 was readied but before stack.json said so records it ready without readying it again', async () => {
  const fx = await setup({ numbered: true });
  try {
    fx.gh.prs[0]!.draft = false;
    assert.equal((await fx.run()).status, 'pass');
    assert.deepEqual(ghCalls(fx, 'readyPr'), []);
    assert.equal((await readStack(fx.dir))!.prs[0]!.state, 'ready');
  } finally {
    await fx.cleanup();
  }
});

test('a resume keeps a state stack.json already holds past draft', async () => {
  const fx = await setup({ numbered: true });
  try {
    await updateStackPr(fx.dir, 3, { state: 'merged' });
    assert.equal((await fx.run()).status, 'pass');
    assert.deepEqual((await readStack(fx.dir))!.prs.map((p) => p.state), ['ready', 'draft', 'merged']);
  } finally {
    await fx.cleanup();
  }
});

test('a top layer that cannot be checked out escalates naming the run, the branch and the worktree', async () => {
  const fx = await setup({ numbered: true });
  try {
    const wt = fx.meta.worktree;
    const top = layerBranch(fx.meta.runId, 3);
    await fs.writeFile(path.join(wt, 'x.txt'), 'top\n');
    await git(wt, 'add', 'x.txt');
    await git(wt, 'commit', '-q', '-m', 'top');
    await git(wt, 'checkout', '-q', layerBranch(fx.meta.runId, 1));
    await fs.writeFile(path.join(wt, 'x.txt'), 'mine\n');
    const r = await fx.run();
    assert.equal(r.status, 'escalate');
    assert.match(
      r.reason!,
      new RegExp(`^stack\\.open: git checkout ${top} in ${wt.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')} failed for run ${fx.meta.runId}: .*untracked working tree files would be overwritten.*; commit or discard the changes there, then perc resume ${fx.meta.runId}$`),
    );
    assert.deepEqual(fx.ghStack.calls.filter((c) => c.method === 'view'), []);
  } finally {
    await fx.cleanup();
  }
});

end();
