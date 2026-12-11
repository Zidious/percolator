import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { writeRunMeta } from '../../src/run/meta.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { layersFor } from '../../src/stack/each.ts';
import { readStack, writeStack } from '../../src/stack/file.ts';
import type { StackFile } from '../../src/stack/file.ts';
import { layerBranch } from '../../src/stack/layers.ts';
import { runDir } from '../../src/workspace/run-dir.ts';

const REPO = 'github.com/o/r';
const PARENT = 't5-20261201-000000-abcd';
const EVENT = 't5-stack-checks-20261202-000000-ef01';

const made: string[] = [];
after(async () => {
  for (const d of made) await fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
});

const meta = (home: string, runId: string, inputs: Record<string, string> = {}): RunMeta => ({
  version: 2, runId, pipeline: 'feature', inputs, ticket: `${REPO}#5`, issue: 5, repo: REPO, repoRoot: home, configFile: 'c.yaml',
  profile: 'work', worktree: path.join(home, `wt-${runId}`), branch: `percolator/${runId}`, base: 'origin/main', keepTerminals: false,
  driver: 'd', createdAt: '2026-12-01T00:00:00.000Z',
});

/** A home with a parent run whose stack has three layers, PRs #11..#13. */
async function home(): Promise<string> {
  const h = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-each-'));
  made.push(h);
  const dir = runDir(h, PARENT);
  await fs.mkdir(dir, { recursive: true });
  await writeRunMeta(dir, meta(h, PARENT));
  const stack: StackFile = {
    version: 2, parent: PARENT, pipeline: 'feature', ticket: `${REPO}#5`, issue: 5, repo: REPO, base: 'main', followed: true,
    prs: [1, 2, 3].map((k) => ({
      k, title: `Part ${k}`, branch: layerBranch(PARENT, k), criteria: [], number: 10 + k, url: `https://github.com/o/r/pull/${10 + k}`, state: 'draft' as const,
    })),
  };
  await writeStack(dir, stack);
  return h;
}

const layer = (k: number) => ({ k, title: `Part ${k}`, branch: layerBranch(PARENT, k) });

test('a parent with a stack runs every layer and restores the top one', async () => {
  const h = await home();
  assert.deepEqual(await layersFor({ home: h, meta: meta(h, PARENT) }), {
    layers: [layer(1), layer(2), layer(3)],
    restore: layerBranch(PARENT, 3),
    stackDir: runDir(h, PARENT),
  });
});

test("an event run on PR 2 of 3 runs every open layer and restores its own PR's branch", async () => {
  const h = await home();
  // gh stack rebase and push touch every layer, whichever PR the event fired on
  assert.deepEqual(await layersFor({ home: h, meta: meta(h, EVENT, { pr: 'https://github.com/o/r/pull/12' }) }), {
    layers: [layer(1), layer(2), layer(3)],
    restore: layerBranch(PARENT, 2),
    stackDir: runDir(h, PARENT),
  });
});

test('an event run skips the merged and closed layers', async () => {
  const h = await home();
  const dir = runDir(h, PARENT);
  const s = (await readStack(dir))!;
  await writeStack(dir, { ...s, prs: s.prs.map((p) => (p.k === 1 ? { ...p, state: 'merged' as const } : p.k === 3 ? { ...p, state: 'closed' as const } : p)) });
  assert.deepEqual(await layersFor({ home: h, meta: meta(h, EVENT, { pr: 'https://github.com/o/r/pull/12' }) }), {
    layers: [layer(2)],
    restore: layerBranch(PARENT, 2),
    stackDir: runDir(h, PARENT),
  });
});

test('a stack.json that lists no layers has no layers', async () => {
  const h = await home();
  const dir = runDir(h, 'empty-run');
  await fs.mkdir(dir, { recursive: true });
  await writeStack(dir, {
    version: 2, parent: 'empty-run', pipeline: 'feature', ticket: `${REPO}#5`, issue: 5, repo: REPO, base: 'main', followed: true, prs: [],
  });
  assert.equal(await layersFor({ home: h, meta: meta(h, 'empty-run') }), undefined);
});

test('a run with neither a stack nor a stacked PR has no layers', async () => {
  const h = await home();
  assert.equal(await layersFor({ home: h, meta: meta(h, 'other-run') }), undefined);
  assert.equal(await layersFor({ home: h, meta: meta(h, EVENT, { pr: 'https://github.com/o/r/pull/99' }) }), undefined);
});
