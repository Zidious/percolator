import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { test } from 'node:test';
import { main } from '../../src/cli.ts';
import { loadState, saveState } from '../../src/engine/state.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import { writeStack } from '../../src/stack/file.ts';
import type { StackFile } from '../../src/stack/file.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { setupRunEnv } from '../helpers/run-env.ts';

test('perc status <id> prints board lines', async () => {
  const e = await setupRunEnv();
  try {
    const m = await prepareRun({ ticket: '#5', pipeline: 'feature', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
    const board = (title: string, column: string | null) => ({ title, url: `https://github.com/orgs/o/projects/${title}`, column, at: 'x' });
    await fs.writeFile(
      path.join(runDir(e.home, m.runId), 'board.json'),
      JSON.stringify({ version: 1, boards: { a: board('Roadmap', 'In Progress'), b: board('Sprint', null) }, warnings: { started: ['no column for pr_opened'] } }),
    );
    const lines: string[] = [];
    assert.equal(await main(['status', m.runId], { stdout: (s) => lines.push(...s.split('\n')), stderr: () => {} }, e.deps), 0);
    assert.ok(lines.includes('  board In Progress on "Roadmap"'), lines.join('\n'));
    assert.ok(lines.includes('  board (no column) on "Sprint"'), lines.join('\n'));
    assert.ok(lines.includes('  board warning: started: no column for pr_opened'), lines.join('\n'));
  } finally {
    await e.cleanup();
  }
});

test("perc status <id> lists the stack's PRs", async () => {
  const e = await setupRunEnv({
    extra: ['    pipelines:', '      feature:', '        stack: { on: { merged: stack-restack } }', '      stack-restack:', '        stages: [intake, deliver]', '        exit: none', '        inputs: { pr: { required: true } }'].join('\n'),
  });
  try {
    const parent = await prepareRun({ ticket: '#5', pipeline: 'feature', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
    const dir = runDir(e.home, parent.runId);
    await saveState(dir, { ...(await loadState(dir)), status: 'completed' });
    const stack: StackFile = {
      version: 1, parent: parent.runId, pipeline: 'feature', ticket: parent.ticket!, issue: 5, repo: parent.repo, base: 'main', followed: true,
      closedAsk: { k: 1, number: 11, at: 'x' },
      prs: [{ k: 1, title: 'One', runId: `${parent.runId}-p1`, branch: 'b1', base: 'main', end: 'e1', number: 11, url: 'https://github.com/o/r/pull/11', state: 'closed' }],
    };
    await writeStack(dir, stack);
    const lines: string[] = [];
    const code = await main(['status', parent.runId], { stdout: (s) => lines.push(...s.split('\n')), stderr: () => {} }, e.deps);
    assert.equal(code, 0);
    assert.ok(lines.includes('stack (base main):'));
    assert.ok(lines.includes(`  1. One: #11 closed (${parent.runId}-p1, onto main)`));
    assert.ok(lines.includes(`  waiting for your answer on #5: perc stack ${parent.runId} onto-base|drop|replan`));
  } finally {
    await e.cleanup();
  }
});
