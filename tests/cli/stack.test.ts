import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../../src/cli.ts';
import { loadState, saveState } from '../../src/engine/state.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import { readStack, writeStack } from '../../src/stack/file.ts';
import type { StackFile, StackPr } from '../../src/stack/file.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { setupRunEnv } from '../helpers/run-env.ts';

const STACKING = [
  '    pipelines:',
  '      feature:',
  '        stack: { on: { merged: stack-restack } }',
  '      stack-restack:',
  '        stages: [intake, deliver]',
  '        exit: none',
  '        inputs: { pr: { required: true } }',
].join('\n');

async function setup(withStack = true) {
  const e = await setupRunEnv({ extra: STACKING });
  const parent = await prepareRun({ ticket: '#5', pipeline: 'feature', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
  const dir = runDir(e.home, parent.runId);
  await saveState(dir, { ...(await loadState(dir)), status: 'completed' });
  const pr = (k: number, state: StackPr['state']): StackPr => ({
    k,
    title: `Part ${k}`,
    runId: `${parent.runId}-p${k}`,
    branch: `percolator/${parent.runId}-p${k}`,
    base: k === 1 ? 'main' : `percolator/${parent.runId}-p${k - 1}`,
    end: String(k).repeat(7),
    number: 10 + k,
    url: `https://github.com/o/r/pull/${10 + k}`,
    state,
  });
  const stack: StackFile = {
    version: 1,
    parent: parent.runId,
    pipeline: 'feature',
    ticket: parent.ticket!,
    issue: 5,
    repo: parent.repo,
    base: 'main',
    prs: [pr(1, 'closed'), pr(2, 'draft')],
    followed: true,
    closedAsk: { k: 1, number: 11, at: '2026-03-04T05:06:07.000Z' },
  };
  if (withStack) await writeStack(dir, stack);
  for (const p of stack.prs) {
    e.deps.gh.prs.push({
      number: p.number!, url: p.url!, repo: parent.repo, base: p.base, head: p.branch, title: p.title, body: '',
      state: p.state === 'closed' ? 'CLOSED' : 'OPEN',
    });
  }
  const perc = async (argv: string[]) => {
    let out = '';
    let err = '';
    const code = await main(argv, { stdout: (s) => (out += s), stderr: (s) => (err += s) }, e.deps);
    return { code, out, err };
  };
  return { e, parent, dir, perc };
}

test('perc stack with a bad answer is a usage error', async () => {
  const fx = await setup();
  try {
    const r = await fx.perc(['stack', fx.parent.runId, 'maybe']);
    assert.equal(r.code, 2);
    assert.ok(r.err.startsWith('answer must be onto-base, drop or replan\n\nusage:'), r.err);
    assert.ok(r.err.includes('stack <run-id> onto-base|drop|replan'), r.err);
  } finally {
    await fx.e.cleanup();
  }
});

test('perc stack on a run with no stack exits 1', async () => {
  const fx = await setup(false);
  try {
    const r = await fx.perc(['stack', fx.parent.runId, 'drop']);
    assert.equal(r.code, 1);
    assert.equal(r.err, `run ${fx.parent.runId} has no stack; perc status ${fx.parent.runId} shows what it opened\n`);
  } finally {
    await fx.e.cleanup();
  }
});

test('perc stack drop closes the PRs above and prints the result; answering again exits 1', async () => {
  const fx = await setup();
  try {
    const r = await fx.perc(['stack', fx.parent.runId, 'drop']);
    assert.equal(r.err, '');
    assert.equal(r.code, 0);
    assert.equal(r.out, `closed #12; the stack of run ${fx.parent.runId} is no longer followed\n`);
    assert.deepEqual(fx.e.deps.gh.calls.filter((c) => c.method === 'closePr').map((c) => c.args[1]), [12]);
    assert.equal((await readStack(fx.dir))!.followed, false);
    const again = await fx.perc(['stack', fx.parent.runId, 'drop']);
    assert.equal(again.code, 1);
    assert.equal(
      again.err,
      `the stack of run ${fx.parent.runId} is not waiting for an answer about a closed PR; perc status ${fx.parent.runId} shows it\n`,
    );
  } finally {
    await fx.e.cleanup();
  }
});
