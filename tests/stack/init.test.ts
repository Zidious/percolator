import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { PipelineSpec } from '../../src/config/pipelines.ts';
import type { RunContext } from '../../src/engine/runtime.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { readStack } from '../../src/stack/file.ts';
import { stackInit } from '../../src/stack/init.ts';
import { layerBranch } from '../../src/stack/layers.ts';
import { runDir, stepDir } from '../../src/workspace/run-dir.ts';
import { concurrentTests } from '../helpers/concurrent.ts';
import { FakeGhStack } from '../helpers/fake-gh-stack.ts';
import { fakeRunDir } from '../helpers/fake-run.ts';
import { git, makeRepo } from '../helpers/git-repo.ts';
import { fakeRunEnv } from '../helpers/run-env.ts';

// Git-heavy: each test builds its own repo, so the tests run concurrently (AGENTS.md); end() closes the file.
const { test, end } = concurrentTests('stack.init');

const LAYERS_REL = 'steps/plan/1/outputs/layers.md';

const layersMd = (n: number): string =>
  Array.from({ length: n }, (_, i) => `## Layer ${i + 1}\n\nCriteria: ${i + 1}\n\nThe body of layer ${i + 1}.\n`).join('\n');

type Fx = {
  meta: RunMeta;
  dir: string;
  ghStack: FakeGhStack;
  run(o?: { spec?: Partial<PipelineSpec> }): ReturnType<ReturnType<typeof stackInit>>;
  branch(): Promise<string>;
  branches(): Promise<string[]>;
  cleanup(): Promise<void>;
};

/** A run of feature on #5 whose worktree is a real repo on main; `layers` null: the plan wrote no layers.md. */
async function setup(layers: string | null, meta: Partial<RunMeta> = {}): Promise<Fx> {
  const env = await fakeRunEnv();
  const repo = await makeRepo();
  const ghStack = new FakeGhStack();
  // as gh stack init does: adopts a layer branch that exists, unmoved, and creates a missing one at the LOCAL base
  ghStack.on('init', async (cwd, args) => {
    for (const b of args[1] as string[]) {
      if ((await git(cwd, 'branch', '--list', b)) === '') await git(cwd, 'branch', b, args[0] as string);
    }
  });
  const m = await fakeRunDir(env.home, { repoRoot: repo.root, worktree: repo.root, ...meta }, 'running');
  const dir = runDir(env.home, m.runId);
  if (layers !== null) {
    await fs.mkdir(path.join(dir, path.dirname(LAYERS_REL)), { recursive: true });
    await fs.writeFile(path.join(dir, LAYERS_REL), layers);
  }
  const deps = { ...env.deps, ghStack };
  return {
    meta: m,
    dir,
    ghStack,
    run: (o = {}) => {
      const spec = { name: 'feature', ticket: 'required', inputs: {}, default: true, stack: {}, ...o.spec } as PipelineSpec;
      const ctx = {
        graph: { steps: [{ id: 'plan' }, { id: 'stack-init' }] },
        previousOutputs: layers !== null ? { plan: { layers: LAYERS_REL } } : {},
        round: 1,
        maxRounds: 1,
      } as unknown as RunContext;
      const sd = stepDir(dir, 'stack-init', 1);
      return stackInit({ deps, meta: m, spec })({ id: 'stack-init' } as never, ctx, { stepDir: sd, outputsDir: path.join(sd, 'outputs') });
    },
    branch: () => git(repo.root, 'branch', '--show-current'),
    branches: async () => (await git(repo.root, 'branch', '--list', 'percolator/*', '--format=%(refname:short)')).split('\n').filter((b) => b !== ''),
    cleanup: async () => {
      await repo.cleanup();
      await env.cleanup();
    },
  };
}

const initCalls = (fx: Fx) => fx.ghStack.calls.filter((c) => c.method === 'init');

test('no layers.md: passes with no outputs and sets up no stack', async () => {
  const fx = await setup(null);
  try {
    assert.deepEqual(await fx.run(), { status: 'pass', outputs: {} });
    assert.deepEqual(initCalls(fx), []);
    assert.equal(await readStack(fx.dir), undefined);
  } finally {
    await fx.cleanup();
  }
});

test('one layer: passes with no outputs and sets up no stack', async () => {
  const fx = await setup(layersMd(1));
  try {
    assert.deepEqual(await fx.run(), { status: 'pass', outputs: {} });
    assert.deepEqual(initCalls(fx), []);
    assert.equal(await readStack(fx.dir), undefined);
    assert.equal(await fx.branch(), 'main');
  } finally {
    await fx.cleanup();
  }
});

test('three layers: gh stack init creates the layer branches, stack.json records them, and the worktree is on layer 1', async () => {
  const fx = await setup(layersMd(3));
  try {
    const r = await fx.run();
    const id = fx.meta.runId;
    const want = [1, 2, 3].map((k) => layerBranch(id, k));
    assert.deepEqual(want, [`percolator/${id}-l1`, `percolator/${id}-l2`, `percolator/${id}-l3`]);
    assert.deepEqual(initCalls(fx), [{ method: 'init', cwd: fx.meta.worktree, args: ['main', want] }]);
    assert.equal(r.status, 'pass');
    assert.deepEqual(Object.keys(r.outputs), ['layers_count']);
    assert.equal(await fs.readFile(path.join(fx.dir, r.outputs.layers_count!), 'utf8'), '3\n');
    assert.deepEqual(await readStack(fx.dir), {
      version: 2,
      parent: id,
      pipeline: 'feature',
      ticket: 'github.com/o/r#5',
      issue: 5,
      repo: 'github.com/o/r',
      base: 'main',
      prs: [1, 2, 3].map((k) => ({ k, title: `Layer ${k}`, branch: want[k - 1], criteria: [k], state: 'local' })),
      followed: true,
    });
    assert.equal(await fx.branch(), want[0]);
  } finally {
    await fx.cleanup();
  }
});

test("the layer branches start at origin's base even when the local base is stale, which stays where it was", async () => {
  const fx = await setup(layersMd(2));
  try {
    const root = fx.meta.worktree;
    const stale = await git(root, 'rev-parse', 'main');
    // main moved on GitHub; the local main was never updated
    await git(root, 'commit', '-q', '--allow-empty', '-m', 'moved on GitHub');
    await git(root, 'push', '-q', 'origin', 'main');
    await git(root, 'reset', '-q', '--hard', stale);
    const current = await git(root, 'rev-parse', 'origin/main');
    assert.notEqual(current, stale);
    const r = await fx.run();
    assert.equal(r.status, 'pass', r.reason);
    for (const b of await fx.branches()) assert.equal(await git(root, 'rev-parse', b), current, b);
    assert.equal(await git(root, 'rev-parse', 'main'), stale);
    assert.equal(await git(root, 'status', '--porcelain'), '');
  } finally {
    await fx.cleanup();
  }
});

test('more layers than the default max_prs escalates naming the limit, and sets up no stack', async () => {
  const fx = await setup(layersMd(6));
  try {
    assert.deepEqual(await fx.run(), {
      status: 'escalate',
      outputs: {},
      reason: `stack.init: layers.md lists 6 layers, more than stack.max_prs (5) on pipeline "feature"; replan within 5 layers or split the ticket, then perc resume ${fx.meta.runId}`,
    });
    assert.deepEqual(initCalls(fx), []);
    assert.equal(await readStack(fx.dir), undefined);
  } finally {
    await fx.cleanup();
  }
});

test('max_prs on the pipeline raises the limit', async () => {
  const fx = await setup(layersMd(6));
  try {
    const r = await fx.run({ spec: { stack: { max_prs: 6 } } });
    assert.equal(r.status, 'pass');
    assert.equal(initCalls(fx).length, 1);
  } finally {
    await fx.cleanup();
  }
});

test('a run without a ticket escalates', async () => {
  const fx = await setup(layersMd(2), { ticket: undefined });
  try {
    assert.deepEqual(await fx.run(), {
      status: 'escalate',
      outputs: {},
      reason: `stack.init: run ${fx.meta.runId} has no ticket, but each PR of a stack refers to its ticket; start it with a ticket or set ticket: required on pipeline "feature"`,
    });
    assert.deepEqual(initCalls(fx), []);
  } finally {
    await fx.cleanup();
  }
});

test('a resume with stack.json present does not init again, and checks out layer 1', async () => {
  const fx = await setup(layersMd(3));
  try {
    assert.equal((await fx.run()).status, 'pass');
    await git(fx.meta.worktree, 'checkout', 'main');
    const r = await fx.run();
    assert.equal(r.status, 'pass');
    assert.equal(initCalls(fx).length, 1);
    assert.equal(await fx.branch(), layerBranch(fx.meta.runId, 1));
  } finally {
    await fx.cleanup();
  }
});

test('a loop back that changes the number of layers escalates instead of re-initializing', async () => {
  const fx = await setup(layersMd(3));
  try {
    assert.equal((await fx.run()).status, 'pass');
    await fs.writeFile(path.join(fx.dir, LAYERS_REL), layersMd(2));
    const id = fx.meta.runId;
    assert.deepEqual(await fx.run(), {
      status: 'escalate',
      outputs: {},
      reason: `stack.init: layers.md now differs from the stack set up in stack.json (count); finish or delete this run's stack by hand, then perc resume ${id}`,
    });
    assert.equal(initCalls(fx).length, 1);
  } finally {
    await fx.cleanup();
  }
});

test('a loop back that renames a layer escalates and keeps stack.json', async () => {
  const fx = await setup(layersMd(3));
  try {
    assert.equal((await fx.run()).status, 'pass');
    const before = await readStack(fx.dir);
    await fs.writeFile(path.join(fx.dir, LAYERS_REL), layersMd(3).replace('## Layer 2', '## The parser'));
    assert.deepEqual(await fx.run(), {
      status: 'escalate',
      outputs: {},
      reason: `stack.init: layers.md now differs from the stack set up in stack.json (titles); finish or delete this run's stack by hand, then perc resume ${fx.meta.runId}`,
    });
    assert.deepEqual(await readStack(fx.dir), before);
  } finally {
    await fx.cleanup();
  }
});

test('a loop back that only reorders a layer\'s criteria passes', async () => {
  const md = '## One\n\nCriteria: 1, 3\n\n## Two\n\nCriteria: 2\n';
  const fx = await setup(md);
  try {
    assert.equal((await fx.run()).status, 'pass');
    await fs.writeFile(path.join(fx.dir, LAYERS_REL), md.replace('Criteria: 1, 3', 'Criteria: 3, 1'));
    const r = await fx.run();
    assert.equal((r as { reason?: string }).reason, undefined);
    assert.equal(r.status, 'pass');
  } finally {
    await fx.cleanup();
  }
});

test('a loop back that moves a criterion to another layer escalates and keeps stack.json', async () => {
  const fx = await setup(layersMd(3));
  try {
    assert.equal((await fx.run()).status, 'pass');
    const before = await readStack(fx.dir);
    await fs.writeFile(path.join(fx.dir, LAYERS_REL), layersMd(3).replace('Criteria: 2', 'Criteria: none').replace('Criteria: 3', 'Criteria: 2, 3'));
    assert.deepEqual(await fx.run(), {
      status: 'escalate',
      outputs: {},
      reason: `stack.init: layers.md now differs from the stack set up in stack.json (criteria); finish or delete this run's stack by hand, then perc resume ${fx.meta.runId}`,
    });
    assert.deepEqual(await readStack(fx.dir), before);
  } finally {
    await fx.cleanup();
  }
});

test('a loop back down to one layer escalates too, since the stack is already set up', async () => {
  const fx = await setup(layersMd(3));
  try {
    assert.equal((await fx.run()).status, 'pass');
    await fs.writeFile(path.join(fx.dir, LAYERS_REL), layersMd(1));
    const r = await fx.run();
    assert.equal(r.status, 'escalate');
    assert.match((r as { reason: string }).reason, /^stack\.init: layers\.md now differs from the stack set up in stack\.json \(count\);/);
  } finally {
    await fx.cleanup();
  }
});

test('init failing with "invalid-args" (exit 5) passes when gh stack view lists exactly the layer branches', async () => {
  const fx = await setup(layersMd(2));
  try {
    const want = [1, 2].map((k) => layerBranch(fx.meta.runId, k));
    // an earlier init created the stack but crashed before stack.json was written
    for (const b of want) await git(fx.meta.worktree, 'branch', b);
    fx.ghStack.fail('init', 'invalid-args');
    fx.ghStack.views.set(fx.meta.worktree, {
      trunk: 'main',
      branches: want.map((name) => ({ name, base: 'abc', isCurrent: false, isMerged: false, isQueued: false, needsRebase: false })),
    });
    const r = await fx.run();
    assert.equal(r.status, 'pass');
    assert.equal((await readStack(fx.dir))?.prs.length, 2);
    assert.equal(await fx.branch(), want[0]);
  } finally {
    await fx.cleanup();
  }
});

test('init failing with "invalid-args" (exit 5) escalates when gh stack view lists other branches', async () => {
  const fx = await setup(layersMd(2));
  try {
    fx.ghStack.fail('init', 'invalid-args');
    fx.ghStack.views.set(fx.meta.worktree, {
      trunk: 'main',
      branches: [{ name: 'other', base: 'abc', isCurrent: true, isMerged: false, isQueued: false, needsRebase: false }],
    });
    const id = fx.meta.runId;
    assert.deepEqual(await fx.run(), {
      status: 'escalate',
      outputs: {},
      reason: `stack.init: ${fx.meta.worktree} is already in a gh stack of other, not ${layerBranch(id, 1)}, ${layerBranch(id, 2)}; finish or delete that stack by hand, then perc resume ${id}`,
    });
    assert.equal(await readStack(fx.dir), undefined);
  } finally {
    await fx.cleanup();
  }
});

test('init failing otherwise escalates and writes no stack.json, so a resume runs init again', async () => {
  const fx = await setup(layersMd(2));
  try {
    fx.ghStack.fail('init', 'locked');
    const id = fx.meta.runId;
    const r = await fx.run();
    assert.deepEqual(r, {
      status: 'escalate',
      outputs: {},
      reason: `stack.init: gh stack init failed (exit 8): fake locked; fix the cause, then perc resume ${id}`,
    });
    assert.equal(await readStack(fx.dir), undefined);
    assert.equal((await fx.run()).status, 'pass');
    assert.equal(initCalls(fx).length, 2);
    assert.deepEqual(await fx.branches(), [1, 2].map((k) => layerBranch(id, k)));
  } finally {
    await fx.cleanup();
  }
});

test('a layers.md that does not parse escalates with its error', async () => {
  const fx = await setup('## First\n\nno criteria here\n');
  try {
    assert.deepEqual(await fx.run(), {
      status: 'escalate',
      outputs: {},
      reason: 'stack.init: layer 1 "First" in layers.md has no "Criteria:" line; add the acceptance criteria it delivers (or none) and resume',
    });
  } finally {
    await fx.cleanup();
  }
});

end();
