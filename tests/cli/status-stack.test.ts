import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../../src/cli.ts';
import { loadState, saveState } from '../../src/engine/state.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import { writeStack } from '../../src/stack/file.ts';
import type { StackFile } from '../../src/stack/file.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { setupRunEnv } from '../helpers/run-env.ts';

test("perc status <id> lists the stack's PRs", async () => {
  const e = await setupRunEnv({
    extra: ['    pipelines:', '      feature:', '        outputs: { plan: [layers] }', '        stack: { on: { merged: stack-restack } }', '      stack-restack:', '        stages: [intake, deliver]', '        exit: none', '        inputs: { pr: { required: true } }'].join('\n'),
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
