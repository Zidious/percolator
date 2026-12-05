import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import type { RunContext } from '../../src/engine/runtime.ts';
import { loadState, saveState } from '../../src/engine/state.ts';
import type { RunState } from '../../src/engine/state.ts';
import { startLinkedRun } from '../../src/run/child.ts';
import { deleteRun, planDelete } from '../../src/run/delete.ts';
import { readRunMeta } from '../../src/run/meta.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { readStack, updateStackPr, writePrDescription } from '../../src/stack/file.ts';
import { percolatorStack } from '../../src/stack/step.ts';
import { stackMarker } from '../../src/tracker/markers.ts';
import { validate } from '../../src/validate.ts';
import type { ValidateResult } from '../../src/validate.ts';
import { runDir, stepDir } from '../../src/workspace/run-dir.ts';
import { FakeGh } from '../helpers/fake-gh.ts';
import { fakeRunDir } from '../helpers/fake-run.ts';
import { FakeStackGit } from '../helpers/fake-stack-git.ts';
import { git } from '../helpers/git-repo.ts';
import { setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';

const STACKING = ['    pipelines:', '      feature:', '        stack: {}'].join('\n');
const STACK_REL = 'steps/implement/1/outputs/stack.md';
const THREE = [
  '## Add the config key',
  '',
  'The key.',
  'commit: aaaaaaa',
  '',
  '## Cut the stack',
  '',
  'The cut.',
  'commit: bbbbbbb',
  '',
  '## Watch the stack',
  '',
  'The watch.',
  'commit: ccccccc',
  '',
].join('\n');
const SHA = { a: 'a'.repeat(40), b: 'b'.repeat(40), c: 'c'.repeat(40) };
const TITLES = ['Add the config key', 'Cut the stack', 'Watch the stack'];

type Fx = {
  e: RunEnv;
  parent: RunMeta;
  dir: string;
  v: ValidateResult;
  ctx: RunContext;
  io: { stepDir: string; outputsDir: string };
  git: FakeStackGit;
  drivers(): string[];
  setStatus(id: string, status: RunState['status']): Promise<void>;
  sleeps: (() => Promise<void>)[];
  slept: number[];
};

/** `stackMd` null: implement wrote no stack.md. */
async function setup(stackMd: string | null = THREE): Promise<Fx> {
  const gh = new FakeGh({ readFile: (f) => readFileSync(f, 'utf8') });
  const e = await setupRunEnv({ extra: STACKING, gh });
  // the parent's run dir only: its PR runs are prepared for real, in the repo
  const parent = await fakeRunDir(e.home, { repoRoot: e.root, configFile: e.configFile }, 'running');
  const dir = runDir(e.home, parent.runId);
  if (stackMd !== null) {
    await fs.mkdir(path.join(dir, path.dirname(STACK_REL)), { recursive: true });
    await fs.writeFile(path.join(dir, STACK_REL), stackMd);
  }
  const v = await validate({ configFile: e.configFile, cwd: e.root, home: e.home, profile: 'work', pipeline: 'feature' });
  const ctx: RunContext = {
    state: await loadState(dir),
    graph: v.graph,
    round: 1,
    maxRounds: 1,
    previousOutputs: stackMd !== null ? { implement: { stack: STACK_REL } } : {},
  };
  // implement's branch: three commits after the merge base, the last at HEAD
  const g = new FakeStackGit();
  g.refs.set('aaaaaaa', SHA.a).set('bbbbbbb', SHA.b).set('ccccccc', SHA.c).set(parent.branch, SHA.c);
  for (const s of [SHA.a, SHA.b, SHA.c]) g.ancestors.add(`${s}..${parent.branch}`);
  g.ancestors.add(`mergebase..${SHA.a}`).add(`${SHA.a}..${SHA.b}`).add(`${SHA.b}..${SHA.c}`);
  const sd = stepDir(dir, 'stack', 1);
  return {
    e,
    parent,
    dir,
    v,
    ctx,
    io: { stepDir: sd, outputsDir: path.join(sd, 'outputs') },
    git: g,
    drivers: () =>
      e.deps.hc.calls
        .filter((c) => c[0] === 'run' && (c[1] as { labels: Record<string, string> }).labels['percolator.role'] === 'driver')
        .map((c) => (c[1] as { argv: string[] }).argv.at(-1)!),
    setStatus: async (id, status) => {
      const d = runDir(e.home, id);
      await saveState(d, { ...(await loadState(d)), status });
    },
    sleeps: [],
    slept: [],
  };
}

const run = (fx: Fx) => {
  const step = fx.v.graph.steps.find((s) => s.id === 'stack')!;
  return percolatorStack({
    deps: fx.e.deps,
    meta: fx.parent,
    spec: fx.v.pipeline,
    git: fx.git,
    pollMs: 10,
    sleep: async (ms) => {
      fx.slept.push(ms);
      const next = fx.sleeps.shift();
      if (next === undefined) throw new Error('unexpected poll');
      await next();
    },
  })(step, fx.ctx, fx.io);
};
const pid = (fx: Fx, k: number) => `${fx.parent.runId}-p${k}`;
const url = (k: number) => `https://github.com/o/r/pull/${10 + k}`;

/** What PR k's run leaves when it delivered: its PR in stack.json, its description in the parent, run completed. */
async function deliver(fx: Fx, k: number): Promise<void> {
  const number = 10 + k;
  fx.e.deps.gh.prs.push({ number, url: url(k), repo: fx.parent.repo, base: 'x', head: `percolator/${pid(fx, k)}`, title: TITLES[k - 1]!, body: 'old' });
  await updateStackPr(fx.dir, k, { number, url: url(k), state: k === 1 ? 'ready' : 'draft' });
  await writePrDescription(fx.dir, number, `Description of part ${k}.\n`);
  await fx.setStatus(pid(fx, k), 'completed');
}

describe('percolator.stack', { concurrency: true }, () => {
  test('no stack.md passes and the run goes on', async () => {
    const fx = await setup(null);
    try {
      assert.deepEqual(await run(fx), { status: 'pass', outputs: {} });
      assert.equal(await readStack(fx.dir), undefined);
      assert.deepEqual(fx.drivers(), []);
    } finally {
      await fx.e.cleanup();
    }
  });

  test('one section passes with no stack.json written', async () => {
    const fx = await setup('## Only part\n\nAll of it.\ncommit: ccccccc\n');
    try {
      assert.deepEqual(await run(fx), { status: 'pass', outputs: {} });
      assert.equal(await readStack(fx.dir), undefined);
      assert.deepEqual(fx.drivers(), []);
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a run without a ticket escalates and writes no stack.json', async () => {
    const fx = await setup();
    try {
      const { ticket: _t, issue: _i, ...noTicket } = fx.parent;
      fx.parent = noTicket;
      assert.deepEqual(await run(fx), {
        status: 'escalate',
        outputs: {},
        reason: `percolator.stack: run ${fx.parent.runId} has no ticket, but each PR of a stack refers to its ticket; start it with a ticket or set ticket: required on pipeline "feature"`,
      });
      assert.equal(await readStack(fx.dir), undefined);
      assert.deepEqual(fx.drivers(), []);
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a pipeline without stack escalates', async () => {
    const fx = await setup();
    try {
      const { stack: _, ...spec } = fx.v.pipeline;
      const step = fx.v.graph.steps.find((s) => s.id === 'stack')!;
      const outcome = await percolatorStack({ deps: fx.e.deps, meta: fx.parent, spec, git: fx.git })(step, fx.ctx, fx.io);
      assert.deepEqual(outcome, {
        status: 'escalate',
        outputs: {},
        reason: 'percolator.stack: pipeline "feature" has no stack; set stack or bind implement to another node',
      });
    } finally {
      await fx.e.cleanup();
    }
  });

  test('three sections write stack.json and start only PR 1', async () => {
    const fx = await setup();
    try {
      let seen: string[] = [];
      fx.sleeps.push(async () => {
        seen = fx.drivers();
        await fx.setStatus(pid(fx, 1), 'paused');
      });
      assert.equal((await run(fx)).status, 'escalate');
      assert.deepEqual(seen, [pid(fx, 1)]);
      assert.deepEqual(fx.slept, [10]);
      const base = fx.parent.base.replace(/^origin\//, '');
      const id = fx.parent.runId;
      assert.deepEqual(await readStack(fx.dir), {
        version: 1,
        parent: id,
        pipeline: 'feature',
        ticket: fx.parent.ticket,
        issue: 5,
        repo: fx.parent.repo,
        base,
        prs: [
          { k: 1, title: TITLES[0], runId: `${id}-p1`, branch: `percolator/${id}-p1`, base, end: SHA.a, state: 'pending' },
          { k: 2, title: TITLES[1], runId: `${id}-p2`, branch: `percolator/${id}-p2`, base: `percolator/${id}-p1`, end: SHA.b, state: 'pending' },
          { k: 3, title: TITLES[2], runId: `${id}-p3`, branch: `percolator/${id}-p3`, base: `percolator/${id}-p2`, end: SHA.c, state: 'pending' },
        ],
        followed: true,
        // when it was cut (the run's clock), kept by every later write
        cutAt: '2026-03-04T05:06:07.000Z',
      });
      const p1 = await readRunMeta(runDir(fx.e.home, pid(fx, 1)));
      assert.deepEqual(
        { parent: p1.parent, stack: p1.stack, base: p1.base, branch: p1.branch, ticket: p1.ticket, pipeline: p1.pipeline },
        {
          parent: id,
          stack: { parent: id, k: 1, n: 3, title: TITLES[0] },
          base: fx.parent.base,
          branch: `percolator/${id}-p1`,
          ticket: fx.parent.ticket,
          pipeline: 'feature',
        },
      );
    } finally {
      await fx.e.cleanup();
    }
  });

  test("PR 2 starts only after PR 1 completed, based on PR 1's branch", async () => {
    const fx = await setup();
    try {
      const seen: string[][] = [];
      fx.sleeps.push(
        async () => {
          seen.push(fx.drivers());
        },
        async () => {
          seen.push(fx.drivers());
          await fx.setStatus(pid(fx, 1), 'completed');
        },
        async () => {
          seen.push(fx.drivers());
          await fx.setStatus(pid(fx, 2), 'paused');
        },
      );
      assert.equal((await run(fx)).status, 'escalate');
      assert.deepEqual(seen, [[pid(fx, 1)], [pid(fx, 1)], [pid(fx, 1), pid(fx, 2)]]);
      const p2 = await readRunMeta(runDir(fx.e.home, pid(fx, 2)));
      assert.equal(p2.base, `percolator/${pid(fx, 1)}`);
      assert.deepEqual(p2.stack, { parent: fx.parent.runId, k: 2, n: 3, title: TITLES[1] });
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a paused PR run escalates naming it', async () => {
    const fx = await setup();
    try {
      fx.sleeps.push(async () => {
        await fx.setStatus(pid(fx, 1), 'paused');
      });
      assert.deepEqual(await run(fx), {
        status: 'escalate',
        outputs: {},
        reason: `percolator.stack: PR run ${pid(fx, 1)} paused; answer it (perc status ${pid(fx, 1)}), then perc resume ${fx.parent.runId}`,
      });
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a failed PR run escalates naming it', async () => {
    const fx = await setup();
    try {
      fx.sleeps.push(async () => {
        await fx.setStatus(pid(fx, 1), 'failed');
      });
      assert.deepEqual(await run(fx), {
        status: 'escalate',
        outputs: {},
        reason: `percolator.stack: PR run ${pid(fx, 1)} failed; perc delete ${pid(fx, 1)} (its branch stays), then perc resume ${fx.parent.runId} to run it again`,
      });
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a PR run deleted while running escalates naming it', async () => {
    const fx = await setup();
    try {
      fx.sleeps.push(async () => {
        await fs.rm(runDir(fx.e.home, pid(fx, 1)), { recursive: true, force: true });
      });
      assert.deepEqual(await run(fx), {
        status: 'escalate',
        outputs: {},
        reason: `percolator.stack: PR run ${pid(fx, 1)} deleted while running; perc resume ${fx.parent.runId} to start it again`,
      });
      assert.deepEqual(fx.drivers(), [pid(fx, 1)]);
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a resume reuses stack.json and starts no PR run twice', async () => {
    const fx = await setup();
    try {
      fx.sleeps.push(async () => {
        await deliver(fx, 1);
      }, async () => {
        // PR 2's driver dies with the parent's
        for (const t of fx.e.deps.hc.terminals.values()) t.state = 'finished';
        throw new Error('driver killed');
      });
      assert.equal((await run(fx)).reason, `percolator.stack: driver killed; fix the cause, then perc resume ${fx.parent.runId}`);
      assert.deepEqual(fx.drivers(), [pid(fx, 1), pid(fx, 2)]);
      const before = await fs.readFile(path.join(fx.dir, 'stack.json'), 'utf8');
      // never re-cut: stack.md now has one section
      await fs.writeFile(path.join(fx.dir, STACK_REL), '## Only\n\ncommit: ccccccc\n');
      fx.e.deps.hc.calls.length = 0;
      fx.sleeps.push(async () => {
        await deliver(fx, 2);
      }, async () => {
        await deliver(fx, 3);
      });
      assert.equal((await run(fx)).status, 'pass');
      assert.deepEqual(fx.drivers(), [pid(fx, 2), pid(fx, 3)]);
      const after = JSON.parse(await fs.readFile(path.join(fx.dir, 'stack.json'), 'utf8')) as { prs: { end: string }[]; cutAt?: string };
      assert.deepEqual(after.prs.map((p) => p.end), (JSON.parse(before) as { prs: { end: string }[] }).prs.map((p) => p.end));
      assert.equal(after.cutAt, '2026-03-04T05:06:07.000Z');
    } finally {
      await fx.e.cleanup();
    }
  });

  test('two output files that produce the same key escalate with the run to resume', async () => {
    const fx = await setup();
    try {
      fx.sleeps.push(async () => deliver(fx, 1), async () => deliver(fx, 2), async () => deliver(fx, 3));
      await fs.mkdir(fx.io.outputsDir, { recursive: true });
      await fs.writeFile(path.join(fx.io.outputsDir, 'stack_prs.txt'), 'stray' + String.fromCharCode(10));
      assert.equal(
        (await run(fx)).reason,
        `percolator.stack: outputs/stack_prs.md and outputs/stack_prs.txt both produce "stack_prs"; remove one of them, then perc resume ${fx.parent.runId}`,
      );
    } finally {
      await fx.e.cleanup();
    }
  });

  function expectedBody(fx: Fx, k: number): string {
    return [
      `Part ${k} of 3 · ${k === 3 ? 'Closes' : 'Ref'} #5`,
      '',
      '**Stack**',
      ...TITLES.map((t, i) => (i + 1 === k ? `${i + 1}. **${t} (this PR)**` : `${i + 1}. ${t} (${url(i + 1)})`)),
      '',
      `Description of part ${k}.`,
      '',
      stackMarker(fx.parent.runId, k, 3),
      '',
    ].join('\n');
  }

  test('when every PR run completed, each PR body lists the whole stack and the run skips review and deliver', async () => {
    const fx = await setup();
    try {
      fx.sleeps.push(
        async () => deliver(fx, 1),
        async () => deliver(fx, 2),
        async () => deliver(fx, 3),
      );
      const outcome = await run(fx);
      assert.deepEqual(outcome, {
        status: 'pass',
        outputs: { stack_prs: 'steps/stack/1/outputs/stack_prs.md' },
        skipRest: 'stack: each PR opened by its own run',
      });
      assert.equal(
        await fs.readFile(path.join(fx.io.outputsDir, 'stack_prs.md'), 'utf8'),
        TITLES.map((t, i) => `${i + 1}. ${t} → ${url(i + 1)}`).join('\n') + '\n',
      );
      const edits = fx.e.deps.gh.calls.filter((c) => c.method === 'editPr').map((c) => c.args[1]);
      assert.deepEqual(edits, [11, 12, 13]);
      assert.deepEqual(
        fx.e.deps.gh.prs.map((p) => p.body),
        [1, 2, 3].map((k) => expectedBody(fx, k)),
      );
    } finally {
      await fx.e.cleanup();
    }
  });

  test('the bodies are re-rendered even when the child run dirs are gone', async () => {
    const fx = await setup();
    try {
      fx.sleeps.push(
        async () => deliver(fx, 1),
        async () => deliver(fx, 2),
        async () => {
          await deliver(fx, 3);
          for (const k of [1, 2, 3]) await fs.rm(runDir(fx.e.home, pid(fx, k)), { recursive: true, force: true });
        },
      );
      const outcome = await run(fx);
      assert.equal(outcome.status, 'pass', outcome.reason);
      assert.equal(outcome.skipRest, 'stack: each PR opened by its own run');
      assert.deepEqual(
        fx.e.deps.gh.prs.map((p) => p.body),
        [1, 2, 3].map((k) => expectedBody(fx, k)),
      );
      assert.deepEqual(fx.drivers(), [pid(fx, 1), pid(fx, 2), pid(fx, 3)]);
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a broken stack.md escalates before anything starts', async () => {
    const fx = await setup();
    try {
      // PR 2 ends before PR 1
      fx.git.ancestors.delete(`${SHA.a}..${SHA.b}`);
      assert.deepEqual(await run(fx), {
        status: 'escalate',
        outputs: {},
        reason: `percolator.stack: PR 2 ends at ${SHA.b}, which is not after PR 1's ${SHA.a}; list the PRs in order and resume`,
      });
      assert.equal(await readStack(fx.dir), undefined);
      assert.deepEqual(fx.drivers(), []);
    } finally {
      await fx.e.cleanup();
    }
  });

  test('a failed PR run deleted and started again by a resume reuses its branch', async () => {
    const fx = await setup();
    try {
      let worked = '';
      fx.sleeps.push(async () => {
        // PR 1's run committed on its branch, then failed
        const m = await readRunMeta(runDir(fx.e.home, pid(fx, 1)));
        await fs.writeFile(path.join(m.worktree, 'part1.txt'), 'part 1\n');
        await git(m.worktree, 'add', 'part1.txt');
        await git(m.worktree, 'commit', '-q', '-m', 'part 1');
        worked = await git(m.worktree, 'rev-parse', 'HEAD');
        await fx.setStatus(pid(fx, 1), 'failed');
      });
      assert.equal((await run(fx)).status, 'escalate');
      // perc delete <p1>: terminals, worktree and run dir go; the branch stays
      for (const t of fx.e.deps.hc.terminals.values()) t.state = 'finished';
      await deleteRun(await planDelete(pid(fx, 1), fx.e.deps), fx.e.deps);
      assert.equal(await git(fx.e.root, 'rev-parse', `percolator/${pid(fx, 1)}`), worked);
      fx.sleeps.push(async () => {
        await fx.setStatus(pid(fx, 1), 'paused');
      });
      assert.equal((await run(fx)).status, 'escalate');
      assert.deepEqual(fx.drivers(), [pid(fx, 1), pid(fx, 1)]);
      const again = await readRunMeta(runDir(fx.e.home, pid(fx, 1)));
      assert.equal(again.branch, `percolator/${pid(fx, 1)}`);
      assert.equal(await git(again.worktree, 'rev-parse', 'HEAD'), worked);
    } finally {
      await fx.e.cleanup();
    }
  });
});
