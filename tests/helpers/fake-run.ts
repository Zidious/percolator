import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { newState, saveState } from '../../src/engine/state.ts';
import type { RunState } from '../../src/engine/state.ts';
import { driverName, writeRunMeta } from '../../src/run/meta.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { NOW } from './run-env.ts';

/** The id prepareRun gives a run of feature on #5 at `NOW`, with `abcd` for its random part. */
export const FAKE_RUN_ID = 't5-20260304-050607-abcd';

/**
 * A run dir as prepareRun leaves it (run.json and state.json, written by the real writers) for a run of feature
 * on `github.com/o/r#5`, with no worktree, branch or Herdr space behind it: for tests that only read run dirs.
 * `meta` overrides any field; `repoRoot` and `configFile` default to paths under `home`.
 */
export async function fakeRunDir(
  home: string,
  meta: Partial<RunMeta> = {},
  status: RunState['status'] = 'completed',
): Promise<RunMeta> {
  const runId = meta.runId ?? FAKE_RUN_ID;
  const repoRoot = meta.repoRoot ?? path.join(home, 'repo');
  const ticket = 'ticket' in meta ? meta.ticket : 'github.com/o/r#5';
  const m: RunMeta = {
    version: 2,
    runId,
    pipeline: 'feature',
    inputs: {},
    ...(ticket !== undefined ? { ticket, issue: 5 } : {}),
    repo: 'github.com/o/r',
    repoRoot,
    configFile: path.join(home, 'cfg', 'config.yaml'),
    profile: 'work',
    worktree: path.join(repoRoot, '.worktrees', runId),
    branch: `percolator/${runId}`,
    base: 'origin/main',
    keepTerminals: false,
    driver: driverName(runId, ticket ?? meta.pipeline ?? 'feature'),
    createdAt: NOW.toISOString(),
    ...meta,
  };
  const dir = runDir(home, runId);
  await fs.mkdir(dir, { recursive: true });
  await writeRunMeta(dir, m);
  const state = newState({ runId, ...(m.ticket !== undefined ? { ticket: m.ticket } : {}), profile: m.profile, groundVersions: {} });
  await saveState(dir, { ...state, status });
  return m;
}
