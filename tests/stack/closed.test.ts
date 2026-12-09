import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { loadState, saveState } from '../../src/engine/state.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { answerClosed } from '../../src/stack/closed.ts';
import { readStack, writeStack, writeStackSeen } from '../../src/stack/file.ts';
import type { StackFile, StackPr } from '../../src/stack/file.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { fakeRunDir } from '../helpers/fake-run.ts';
import { fakeRunEnv, setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';
import { concurrentTests } from '../helpers/concurrent.ts';

// Git-heavy: each test builds its own run env, so the tests run concurrently (AGENTS.md); end() closes the file.
const { test, end } = concurrentTests('a closed stack PR');

const STACKING = [
  '    pipelines:',
  '      feature:',
  '        outputs: { plan: [layers] }',
  '        stack: { on: { merged: stack-restack } }',
  '      stack-restack:',
  '        stages: [intake, deliver]',
  '        exit: none',
  '        inputs: { pr: { required: true } }',
].join('\n');

type Fx = { e: RunEnv; parent: RunMeta; dir: string; stack: StackFile };

/**
 * A completed parent run whose stack of four PRs has PR 2 (#12) closed; #13 and #14 above it are open. No git behind
 * it, unless `repo`: a real repo, for replan, which starts a run.
 */
async function setup(o: { repo?: boolean } = {}): Promise<Fx> {
  const e = o.repo === true ? await setupRunEnv({ extra: STACKING }) : await fakeRunEnv({ extra: STACKING });
  const parent = await fakeRunDir(e.home, { repoRoot: e.root, configFile: e.configFile });
  const dir = runDir(e.home, parent.runId);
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
    prs: [pr(1, 'merged'), pr(2, 'closed'), pr(3, 'draft'), pr(4, 'draft')],
    followed: true,
    closedAsk: { k: 2, number: 12, at: '2026-03-04T05:06:07.000Z' },
  };
  await writeStack(dir, stack);
  for (const p of stack.prs) {
    e.deps.gh.prs.push({
      number: p.number!, url: p.url!, repo: parent.repo, base: p.base, head: p.branch, title: p.title, body: '',
      state: p.state === 'merged' ? 'MERGED' : p.state === 'closed' ? 'CLOSED' : 'OPEN',
    });
  }
  return { e, parent, dir, stack };
}

const closes = (fx: Fx) => fx.e.deps.gh.calls.filter((c) => c.method === 'closePr').map((c) => c.args[1]);

test('no closedAsk throws the not-waiting text', async () => {
  const fx = await setup();
  await writeStack(fx.dir, { ...fx.stack, closedAsk: undefined });
  await assert.rejects(
    answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: (await readStack(fx.dir))!, answer: 'drop' }),
    new Error(`the stack of run ${fx.parent.runId} is not waiting for an answer about a closed PR; perc status ${fx.parent.runId} shows it`),
  );
  assert.deepEqual(closes(fx), []);
  await fx.e.cleanup();
});

test('onto-base drops the closed PR and clears the ask', async () => {
  const fx = await setup();
  const msg = await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'onto-base' });
  assert.equal(
    msg,
    `PR #13 goes onto main on perc watch's next poll (or: perc run ${fx.parent.ticket} --pipeline stack-restack --input pr=https://github.com/o/r/pull/13)`,
  );
  const s = (await readStack(fx.dir))!;
  assert.equal(s.closedAsk, undefined);
  assert.equal(s.prs[1]!.dropped, true);
  assert.equal(s.followed, true);
  assert.deepEqual(closes(fx), []);
  await fx.e.cleanup();
});

test('drop closes the PRs above with the fixed comment and stops following', async () => {
  const fx = await setup();
  const msg = await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'drop' });
  assert.equal(msg, `closed #13, #14; the stack of run ${fx.parent.runId} is no longer followed`);
  assert.deepEqual(closes(fx), [13, 14]);
  for (const p of fx.e.deps.gh.prs.filter((x) => x.number >= 13)) {
    assert.equal(p.closeComment, 'Closed by Percolator: PR #12 below it was closed without merging (drop chosen on #5).');
  }
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, false);
  assert.equal(s.reason, 'dropped');
  assert.equal(s.closedAsk, undefined);
  assert.deepEqual(s.prs.map((p) => p.state), ['merged', 'closed', 'closed', 'closed']);
  await fx.e.cleanup();
});

test('drop twice closes nothing twice', async () => {
  const fx = await setup();
  await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'drop' });
  await assert.rejects(
    answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: (await readStack(fx.dir))!, answer: 'drop' }),
    /is not waiting for an answer about a closed PR/,
  );
  assert.deepEqual(closes(fx), [13, 14]);
  await fx.e.cleanup();
});

test('a PR above that is already closed is not closed again', async () => {
  const fx = await setup();
  fx.e.deps.gh.prs.find((p) => p.number === 13)!.state = 'CLOSED';
  const s0 = { ...fx.stack, prs: fx.stack.prs.map((p) => (p.k === 3 ? { ...p, state: 'closed' as const } : p)) };
  await writeStack(fx.dir, s0);
  const msg = await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: s0, answer: 'drop' });
  assert.equal(msg, `closed #14; the stack of run ${fx.parent.runId} is no longer followed`);
  assert.deepEqual(closes(fx), [14]);
  await fx.e.cleanup();
});

const launches = (fx: Fx, id: string) =>
  fx.e.deps.hc.calls.filter((c) => c[0] === 'run' && (c[1] as { argv: string[] }).argv.at(-1) === id);

test('replan starts a run of the parent\'s pipeline on the ticket', async () => {
  const fx = await setup({ repo: true });
  const msg = await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'replan' });
  assert.match(msg, /^started run \S+$/);
  const id = msg.slice('started run '.length);
  assert.notEqual(id, fx.parent.runId);
  assert.ok(fx.e.deps.hc.calls.some((c) => c[0] === 'run' && (c[1] as { argv: string[] }).argv.at(-1) === id));
  assert.deepEqual(closes(fx), [13, 14]);
  assert.match(fx.e.deps.gh.prs.find((p) => p.number === 13)!.closeComment!, /\(replan chosen on #5\)\.$/);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, false);
  assert.equal(s.reason, 'replanned');
  assert.equal(s.closedAsk, undefined);
  await fx.e.cleanup();
});

test('replan with a live run on the ticket throws the live-run text and closes nothing twice when answered again', async () => {
  const fx = await setup({ repo: true });
  await saveState(fx.dir, { ...(await loadState(fx.dir)), status: 'paused' });
  await assert.rejects(
    answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'replan' }),
    new Error(
      `ticket ${fx.parent.ticket} already has a live run ${fx.parent.runId} (pipeline feature, paused); finish or delete it first (perc delete ${fx.parent.runId})`,
    ),
  );
  assert.deepEqual(closes(fx), [13, 14]);
  const s = (await readStack(fx.dir))!;
  // nothing started: the stack is still followed and still asks
  assert.equal(s.followed, true);
  assert.equal(s.reason, undefined);
  assert.notEqual(s.closedAsk, undefined);
  await assert.rejects(answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: s, answer: 'replan' }), /already has a live run/);
  assert.deepEqual(closes(fx), [13, 14]);
  await saveState(fx.dir, { ...(await loadState(fx.dir)), status: 'completed' });
  const msg = await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: (await readStack(fx.dir))!, answer: 'replan' });
  assert.match(msg, /^started run /);
  assert.deepEqual(closes(fx), [13, 14]);
  assert.equal((await readStack(fx.dir))!.closedAsk, undefined);
  await fx.e.cleanup();
});

test('onto-base that cannot read its config leaves the ask in place', async () => {
  const fx = await setup();
  await fs.rm(fx.e.configFile);
  await assert.rejects(answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'onto-base' }));
  const s = (await readStack(fx.dir))!;
  assert.notEqual(s.closedAsk, undefined);
  assert.equal(s.prs[1]!.dropped, undefined);
  await fx.e.cleanup();
});

test('onto-base without stack.on.merged names no command', async () => {
  const fx = await setup();
  await fx.e.writeConfig(['    pipelines:', '      feature:', '        outputs: { plan: [layers] }', '        stack: {}'].join('\n'));
  const msg = await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'onto-base' });
  assert.equal(msg, "PR #13 goes onto main on perc watch's next poll");
  await fx.e.cleanup();
});

test('onto-base names the branch of the open PR below the closed one', async () => {
  const fx = await setup();
  const s0 = { ...fx.stack, prs: fx.stack.prs.map((p) => (p.k === 1 ? { ...p, state: 'ready' as const } : p)) };
  await writeStack(fx.dir, s0);
  const msg = await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: s0, answer: 'onto-base' });
  assert.ok(msg.startsWith(`PR #13 goes onto percolator/${fx.parent.runId}-p1 on perc watch's next poll (or: `), msg);
  await fx.e.cleanup();
});

test('onto-base with no open PR above throws and keeps the ask', async () => {
  const fx = await setup();
  const s0 = { ...fx.stack, prs: fx.stack.prs.map((p) => (p.k > 2 ? { ...p, state: 'merged' as const } : p)) };
  await writeStack(fx.dir, s0);
  await assert.rejects(
    answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: s0, answer: 'onto-base' }),
    new Error(`the stack of run ${fx.parent.runId} has no open PR above #12 to move; perc status ${fx.parent.runId} shows it`),
  );
  assert.notEqual((await readStack(fx.dir))!.closedAsk, undefined);
  await fx.e.cleanup();
});

test('drop with every PR above already closed closes no PR and still stops following', async () => {
  const fx = await setup();
  const s0 = { ...fx.stack, prs: fx.stack.prs.map((p) => (p.k > 2 ? { ...p, state: 'closed' as const } : p)) };
  await writeStack(fx.dir, s0);
  const msg = await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: s0, answer: 'drop' });
  assert.equal(msg, `closed no PR; the stack of run ${fx.parent.runId} is no longer followed`);
  assert.equal((await readStack(fx.dir))!.followed, false);
  await fx.e.cleanup();
});

test('replan whose driver fails to launch keeps the stack followed and the ask in place', async () => {
  const fx = await setup({ repo: true });
  const run = fx.e.deps.hc.run.bind(fx.e.deps.hc);
  fx.e.deps.hc.run = async () => {
    throw new Error('hc is not running');
  };
  await assert.rejects(answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'replan' }), new Error('hc is not running'));
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, true);
  assert.equal(s.reason, undefined);
  const id = s.closedAsk?.replan;
  assert.ok(id !== undefined && id !== fx.parent.runId);
  // answered again: the run prepared the first time is launched, not refused as a live run on the ticket
  fx.e.deps.hc.run = run;
  assert.equal(await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: s, answer: 'replan' }), `started run ${id}`);
  assert.equal(launches(fx, id).length, 1);
  assert.equal((await readStack(fx.dir))!.closedAsk, undefined);
  await fx.e.cleanup();
});

test('replan answered again after its run launched clears the ask and launches nothing more', async () => {
  const fx = await setup({ repo: true });
  const run = fx.e.deps.hc.run.bind(fx.e.deps.hc);
  // the launch went through, then perc stopped before clearing the ask
  fx.e.deps.hc.run = async (o) => {
    await run(o);
    throw new Error('killed');
  };
  await assert.rejects(answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'replan' }), new Error('killed'));
  fx.e.deps.hc.run = run;
  const id = (await readStack(fx.dir))!.closedAsk!.replan!;
  assert.equal(await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: (await readStack(fx.dir))!, answer: 'replan' }), `started run ${id}`);
  assert.equal(launches(fx, id).length, 1);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.closedAsk, undefined);
  assert.equal(s.reason, 'replanned');
  await fx.e.cleanup();
});

test('drop skips a PR above that the watcher saw closed, even if stack.json still lists it open', async () => {
  const fx = await setup();
  const view = (state: string) => ({ state, isDraft: true, baseRefName: 'x', headRefName: 'b', headRefOid: 'h', mergeable: 'MERGEABLE', url: 'u' });
  await writeStackSeen(fx.dir, { version: 1, at: new Date().toISOString(), issueState: 'OPEN', pending: [], prs: { 13: view('CLOSED') } as never });
  await answerClosed({ deps: fx.e.deps, runDir: fx.dir, stack: fx.stack, answer: 'drop' });
  assert.deepEqual(closes(fx), [14]);
  await fx.e.cleanup();
});

end();
