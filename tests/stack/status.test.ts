import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadState, saveState } from '../../src/engine/state.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { writeStack, writeStackSeen } from '../../src/stack/file.ts';
import type { StackFile, StackPr, StackSeen } from '../../src/stack/file.ts';
import { pendingCommand, pendingText, stackJson } from '../../src/stack/status.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { FakeStackGit } from '../helpers/fake-stack-git.ts';
import { setupRunEnv } from '../helpers/run-env.ts';

const PARENT = 'p';
const pr = (k: number, o: Partial<StackPr> = {}): StackPr => ({
  k, title: `Part ${k}`, runId: `${PARENT}-p${k}`, branch: `percolator/${PARENT}-p${k}`,
  base: k === 1 ? 'main' : `percolator/${PARENT}-p${k - 1}`, end: `e${k}`, number: 10 + k, url: `https://github.com/o/r/pull/${10 + k}`,
  state: k === 1 ? 'ready' : 'draft', onto: `o${k}`, head: `h${k}`, ...o,
});
const stack = (o: Partial<StackFile> = {}): StackFile => ({
  version: 1, parent: PARENT, pipeline: 'feature', ticket: 'github.com/o/r#5', issue: 5, repo: 'github.com/o/r', base: 'main',
  prs: [pr(1), pr(2), pr(3, { number: undefined, url: undefined, state: 'pending' })], followed: true, ...o,
});
const tmp = (): Promise<string> => fs.mkdtemp(path.join(os.tmpdir(), 'perc-stack-status-'));

test('stackJson lists each PR with its base and state', async () => {
  const d = await tmp();
  await writeStack(d, stack());
  assert.deepEqual(await stackJson(d), {
    base: 'main', followed: true, reason: null, seenAt: null, pending: [], asking: null,
    prs: [
      { k: 1, title: 'Part 1', run: 'p-p1', branch: 'percolator/p-p1', base: 'main', number: 11, url: 'https://github.com/o/r/pull/11', state: 'ready' },
      { k: 2, title: 'Part 2', run: 'p-p2', branch: 'percolator/p-p2', base: 'percolator/p-p1', number: 12, url: 'https://github.com/o/r/pull/12', state: 'draft' },
      { k: 3, title: 'Part 3', run: 'p-p3', branch: 'percolator/p-p3', base: 'percolator/p-p2', number: null, url: null, state: 'pending' },
    ],
  });
  await fs.rm(d, { recursive: true, force: true });
});

test('stackJson is null without a stack and for a broken stack.json', async () => {
  const d = await tmp();
  assert.equal(await stackJson(d), null);
  await fs.writeFile(path.join(d, 'stack.json'), '{ "version": 1, "prs": [');
  assert.equal(await stackJson(d), null);
  await fs.rm(d, { recursive: true, force: true });
});

test('stackJson takes a PR state, the pending events and the ask from a newer observation', async () => {
  const d = await tmp();
  await writeStack(d, stack({ closedAsk: { k: 2, number: 12, commentUrl: 'https://github.com/o/r/issues/5#issuecomment-9', at: 'x' } }));
  const seen: StackSeen = {
    version: 1, at: new Date(Date.now() + 60_000).toISOString(), issueState: 'OPEN',
    prs: { 11: { number: 11, url: 'u', state: 'MERGED', isDraft: false, baseRefName: 'main', headRefName: 'b', headRefOid: 'h1', mergeable: 'UNKNOWN' } },
    pending: [{ event: 'merged', number: 12, pipeline: 'stack-restack', command: 'perc run x' }],
  };
  await writeStackSeen(d, seen);
  const j = (await stackJson(d))!;
  assert.deepEqual(j.prs.map((p) => p.state), ['merged', 'draft', 'pending']);
  assert.deepEqual(j.pending, seen.pending);
  assert.equal(j.seenAt, seen.at);
  assert.deepEqual(j.asking, { k: 2, commentUrl: 'https://github.com/o/r/issues/5#issuecomment-9' });
  // an observation older than stack.json does not override it
  await writeStackSeen(d, { ...seen, at: '2020-01-01T00:00:00.000Z' });
  assert.deepEqual((await stackJson(d))!.prs.map((p) => p.state), ['ready', 'draft', 'pending']);
  await fs.rm(d, { recursive: true, force: true });
});

const CONFIG = [
  '    pipelines:',
  '      feature:',
  '        stack: { on: { merged: stack-restack } }',
  '      stack-restack:',
  '        stages: [intake, deliver]',
  '        exit: none',
  '        inputs: { pr: { required: true } }',
].join('\n');

async function setup(prs: StackPr[], o: Partial<StackFile> = {}, extra = CONFIG) {
  const e = await setupRunEnv({ extra });
  const parent: RunMeta = await prepareRun({ ticket: '#5', pipeline: 'feature', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
  const dir = runDir(e.home, parent.runId);
  await saveState(dir, { ...(await loadState(dir)), status: 'completed' });
  const s = stack({
    parent: parent.runId, ticket: parent.ticket!, repo: parent.repo,
    prs: prs.map((p) => ({ ...p, runId: p.runId.replace(PARENT, parent.runId), branch: p.branch.replace(PARENT, parent.runId), base: p.base.replace(PARENT, parent.runId) })),
    ...o,
  });
  await writeStack(dir, s);
  e.deps.gh.addIssue(parent.repo, 5, { state: 'OPEN' });
  for (const p of s.prs) {
    if (p.number === undefined) continue;
    e.deps.gh.prs.push({ number: p.number, url: p.url!, repo: parent.repo, base: p.base, head: p.branch, title: p.title, body: '', state: p.k === 1 ? 'MERGED' : 'OPEN', draft: p.k !== 1, headSha: p.head });
  }
  return { e, parent, dir, s };
}

test('without a watcher pendingText lists pending events and their commands', async () => {
  const fx = await setup([pr(1), pr(2)]);
  const git = new FakeStackGit();
  git.refs.set('origin/main', 'base1');
  const lines = await pendingText({ deps: fx.e.deps, runDir: fx.dir, stack: fx.s, watcherAlive: false, git });
  assert.deepEqual(lines, [
    `pending: merged #12 → perc run ${fx.s.ticket} --pipeline stack-restack --input pr=https://github.com/o/r/pull/12`,
  ]);
  await fx.e.cleanup();
});

test('with a watcher pendingText reads the last poll and does not call gh', async () => {
  const fx = await setup([pr(1), pr(2)]);
  await writeStackSeen(fx.dir, {
    version: 1, at: '2026-12-04T00:00:00.000Z', issueState: 'OPEN', prs: {},
    pending: [{ event: 'updated', number: 12, pipeline: 'stack-restack', command: 'perc run T --pipeline stack-restack --input pr=U' }],
  });
  const before = fx.e.deps.gh.calls.length;
  const lines = await pendingText({ deps: fx.e.deps, runDir: fx.dir, stack: fx.s, watcherAlive: true });
  assert.deepEqual(lines, ['pending: updated #12 → perc run T --pipeline stack-restack --input pr=U']);
  assert.equal(fx.e.deps.gh.calls.length, before);
  await fx.e.cleanup();
});

test('pendingText says who must answer a closed PR and a promote', async () => {
  const fx = await setup([pr(1), pr(2, { promote: 'asked', promoteRun: 'p-promote' })], { closedAsk: { k: 1, number: 11, at: 'x' } });
  const promoteRun = fx.s.prs[1]!.promoteRun!;
  await fs.mkdir(runDir(fx.e.home, promoteRun), { recursive: true });
  const lines = await pendingText({ deps: fx.e.deps, runDir: fx.dir, stack: fx.s, watcherAlive: true });
  assert.deepEqual(lines, [
    `waiting for your answer on #5: perc stack ${fx.parent.runId} onto-base|drop|replan`,
    `waiting for your answer on #5 (run ${promoteRun}): perc approve ${promoteRun}`,
  ]);
  await fx.e.cleanup();
});

test('pendingText for a stack no longer followed observes nothing and calls no gh', async () => {
  const fx = await setup([pr(1), pr(2)], { followed: false, reason: 'dropped' });
  const git = new FakeStackGit();
  git.refs.set('origin/main', 'base1');
  const before = fx.e.deps.gh.calls.length;
  const lines = await pendingText({ deps: fx.e.deps, runDir: fx.dir, stack: fx.s, watcherAlive: false, git });
  assert.deepEqual(lines, []);
  assert.equal(fx.e.deps.gh.calls.length, before);
  await fx.e.cleanup();
});

test('pendingCommand is the perc run line that handles a PR event', () => {
  assert.equal(
    pendingCommand('github.com/o/r#5', 'stack-restack', pr(2)),
    'perc run github.com/o/r#5 --pipeline stack-restack --input pr=https://github.com/o/r/pull/12',
  );
});

test('without a watcher pendingText lists only the latest failed run per workflow on the PR head', async () => {
  const config = CONFIG.replace('stack: { on: { merged: stack-restack } }', 'stack: { on: { merged: stack-restack, checks_failed: stack-checks } }') + [
    '',
    '      stack-checks:',
    '        stages: [intake, deliver]',
    '        exit: none',
    '        inputs: { pr: { required: true } }',
  ].join('\n');
  const fx = await setup([pr(1), pr(2, { base: 'main' })], {}, config);
  const branch = fx.s.prs[1]!.branch;
  const run = (databaseId: number, workflowName: string, headSha?: string) => fx.e.deps.gh.runs.push({
    databaseId, attempt: 1, url: `https://github.com/o/r/actions/runs/${databaseId}`, workflowName, repo: fx.s.repo, branch, ...(headSha !== undefined ? { headSha } : {}),
  });
  // gh lists newest first: 92 is CI's latest on h2, 91 an older CI failure on h2, 90 on a head the PR no longer has
  run(92, 'CI', 'h2');
  run(93, 'Lint', 'h2');
  run(91, 'CI', 'h2');
  run(90, 'Docs', 'h-old');
  const git = new FakeStackGit();
  git.refs.set('origin/main', 'base1');
  const lines = await pendingText({ deps: fx.e.deps, runDir: fx.dir, stack: fx.s, watcherAlive: false, git });
  const cmd = `perc run ${fx.s.ticket} --pipeline stack-checks --input pr=https://github.com/o/r/pull/12`;
  assert.deepEqual(lines.filter((l) => l.startsWith('pending: checks_failed')), [
    `pending: checks_failed #12 → ${cmd}`,
    `pending: checks_failed #12 → ${cmd}`,
  ]);
  await fx.e.cleanup();
});
