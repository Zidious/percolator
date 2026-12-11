import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunState } from '../../src/engine/state.ts';
import type { RunListing, RunMeta } from '../../src/run/meta.ts';
import { writeStack, writeStackSeen } from '../../src/stack/file.ts';
import type { StackFile, StackPr, StackSeen } from '../../src/stack/file.ts';
import { pendingCommand, pendingText, stackJson } from '../../src/stack/status.ts';
import { saveLedger } from '../../src/watch/ledger.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { FakeStackGit } from '../helpers/fake-stack-git.ts';
import { fakeRunDir } from '../helpers/fake-run.ts';
import { fakeRunEnv } from '../helpers/run-env.ts';

const PARENT = 'p';
const pr = (k: number, o: Partial<StackPr> = {}): StackPr => ({
  k, title: `Part ${k}`, branch: `percolator/${PARENT}-l${k}`, criteria: [], number: 10 + k, url: `https://github.com/o/r/pull/${10 + k}`,
  state: k === 1 ? 'ready' : 'draft', head: `h${k}`, ...o,
});
const stack = (o: Partial<StackFile> = {}): StackFile => ({
  version: 2, parent: PARENT, pipeline: 'feature', ticket: 'github.com/o/r#5', issue: 5, repo: 'github.com/o/r', base: 'main',
  prs: [pr(1), pr(2), pr(3, { number: undefined, url: undefined, state: 'local' })], followed: true, ...o,
});
const tmp = (): Promise<string> => fs.mkdtemp(path.join(os.tmpdir(), 'perc-stack-status-'));

/** A feature graph's steps with the stack's own two, as status reads them from graph.json. */
const STEPS = [
  { id: 'intake', stage: 'intake' },
  { id: 'plan', stage: 'plan' },
  { id: 'stack-init', stage: 'plan' },
  { id: 'implement', stage: 'implement' },
  { id: 'layer-checks', stage: 'implement' },
  { id: 'review', stage: 'review' },
  { id: 'stack-open', stage: 'deliver' },
  { id: 'deliver', stage: 'deliver' },
];

/** A listed run on the stack's ticket with input `pr` and state `status`. */
const listing = (runId: string, pr: string | undefined, status: RunState['status'], ticket = 'github.com/o/r#5'): RunListing =>
  ({
    dir: path.join(os.tmpdir(), runId),
    meta: { runId, ticket, pipeline: 'stack-restack', inputs: pr === undefined ? {} : { pr } },
    state: { status },
  }) as unknown as RunListing;

test('stackJson of a stack not opened yet anchors at the layers stage and gives each layer its checks', async () => {
  const d = await tmp();
  const local = (k: number, checks?: 'pass' | 'fail'): StackPr => pr(k, { number: undefined, url: undefined, state: 'local', head: undefined, ...(checks ? { checks } : {}) });
  await writeStack(d, stack({ prs: [local(1, 'pass'), local(2, 'fail'), local(3)] }));
  assert.deepEqual(await stackJson(d, { steps: STEPS, listed: [] }), {
    base: 'main', followed: true, reason: null, anchorStage: 'plan', seenAt: null, pending: [], asking: null,
    prs: [
      { k: 1, title: 'Part 1', branch: 'percolator/p-l1', number: null, url: null, state: 'local', checks: 'pass', ready: false, restackDue: false, run: null },
      { k: 2, title: 'Part 2', branch: 'percolator/p-l2', number: null, url: null, state: 'local', checks: 'fail', ready: false, restackDue: false, run: null },
      { k: 3, title: 'Part 3', branch: 'percolator/p-l3', number: null, url: null, state: 'local', checks: null, ready: false, restackDue: false, run: null },
    ],
  });
  await fs.rm(d, { recursive: true, force: true });
});

test('stackJson of an opened stack anchors at the exit stage, marks the PR that can merge, a due restack and the live run on a PR', async () => {
  const d = await tmp();
  await writeStack(d, stack({ openedAt: '2026-12-01T00:00:00.000Z', prs: [pr(1, { checks: 'pass' }), pr(2), pr(3)] }));
  await writeStackSeen(d, {
    version: 1, at: '2020-01-01T00:00:00.000Z', issueState: 'OPEN', prs: {},
    pending: [
      { event: 'updated', number: 12, command: 'perc run x' },
      { event: 'checks_failed', number: 11, command: 'perc run y' },
    ],
  });
  const listed = [
    listing('ended', 'https://github.com/o/r/pull/13', 'completed'),
    listing('other-ticket', 'https://github.com/o/r/pull/13', 'running', 'github.com/o/r#6'),
    listing('restack', '#13', 'paused'),
    listing('plain', undefined, 'running'),
  ];
  const j = (await stackJson(d, { steps: STEPS, listed }))!;
  assert.equal(j.anchorStage, 'deliver');
  assert.deepEqual(
    j.prs.map((p) => [p.k, p.state, p.checks, p.ready, p.restackDue, p.run]),
    [
      [1, 'ready', 'pass', true, false, null],
      [2, 'draft', null, false, true, null],
      [3, 'draft', null, false, false, 'restack'],
    ],
  );
  await fs.rm(d, { recursive: true, force: true });
});

test('stackJson marks ready only the lowest PR still open, and a merged or base_moved event as a due restack', async () => {
  const d = await tmp();
  await writeStack(d, stack({ openedAt: 'x', prs: [pr(1, { state: 'merged' }), pr(2, { state: 'ready' }), pr(3, { state: 'ready' })] }));
  await writeStackSeen(d, {
    version: 1, at: '2020-01-01T00:00:00.000Z', issueState: 'OPEN', prs: {},
    pending: [{ event: 'merged', number: 12, command: 'a' }, { event: 'base_moved', number: 13, command: 'b' }],
  });
  const j = (await stackJson(d, { steps: STEPS, listed: [] }))!;
  assert.deepEqual(j.prs.map((p) => [p.ready, p.restackDue]), [[false, false], [true, true], [false, true]]);
  await fs.rm(d, { recursive: true, force: true });
});

test('stackJson of a stack nobody follows shows no restack due, whatever the last poll left pending', async () => {
  const d = await tmp();
  await writeStack(d, stack({ openedAt: 'x', followed: false, reason: 'dropped', prs: [pr(1, { state: 'merged' }), pr(2, { state: 'ready' }), pr(3)] }));
  await writeStackSeen(d, {
    version: 1, at: '2020-01-01T00:00:00.000Z', issueState: 'OPEN', prs: {},
    pending: [{ event: 'merged', number: 12, command: 'a' }, { event: 'updated', number: 13, command: 'b' }],
  });
  const j = (await stackJson(d, { steps: STEPS, listed: [] }))!;
  assert.deepEqual(j.prs.map((p) => p.restackDue), [false, false, false]);
  await fs.rm(d, { recursive: true, force: true });
});

test('stackJson is null without a stack and for a broken stack.json', async () => {
  const d = await tmp();
  assert.equal(await stackJson(d, { steps: STEPS, listed: [] }), null);
  await fs.writeFile(path.join(d, 'stack.json'), '{ "version": 1, "prs": [');
  assert.equal(await stackJson(d, { steps: STEPS, listed: [] }), null);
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
  const j = (await stackJson(d, { steps: STEPS, listed: [] }))!;
  assert.deepEqual(j.prs.map((p) => p.state), ['merged', 'draft', 'local']);
  assert.deepEqual(j.pending, seen.pending);
  assert.equal(j.seenAt, seen.at);
  assert.deepEqual(j.asking, { k: 2, commentUrl: 'https://github.com/o/r/issues/5#issuecomment-9' });
  // an observation older than stack.json does not override it
  await writeStackSeen(d, { ...seen, at: '2020-01-01T00:00:00.000Z' });
  assert.deepEqual((await stackJson(d, { steps: STEPS, listed: [] }))!.prs.map((p) => p.state), ['ready', 'draft', 'local']);
  await fs.rm(d, { recursive: true, force: true });
});

const CONFIG = [
  '    pipelines:',
  '      feature:',
  '        outputs: { plan: [layers] }',
  '        stack: { on: { merged: stack-restack } }',
  '      stack-restack:',
  '        stages: [intake, deliver]',
  '        exit: none',
  '        inputs: { pr: { required: true } }',
].join('\n');

async function setup(prs: StackPr[], o: Partial<StackFile> = {}, extra = CONFIG) {
  const e = await fakeRunEnv({ extra });
  const parent: RunMeta = await fakeRunDir(e.home, { repoRoot: e.root, configFile: e.configFile });
  const dir = runDir(e.home, parent.runId);
  const s = stack({
    parent: parent.runId, ticket: parent.ticket!, repo: parent.repo,
    prs: prs.map((p) => ({ ...p, branch: p.branch.replace(PARENT, parent.runId) })),
    ...o,
  });
  await writeStack(dir, s);
  e.deps.gh.addIssue(parent.repo, 5, { state: 'OPEN' });
  for (const p of s.prs) {
    if (p.number === undefined) continue;
    e.deps.gh.prs.push({ number: p.number, url: p.url!, repo: parent.repo, base: 'main', head: p.branch, title: p.title, body: '', state: p.k === 1 ? 'MERGED' : 'OPEN', draft: p.k !== 1, headSha: p.head });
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

test('without a watcher pendingText leaves out a merge whose run ended, as the watcher would', async () => {
  const fx = await setup([pr(1), pr(2)]);
  const restack = await fakeRunDir(fx.e.home, { runId: 't5-20260304-050607-ef01', repoRoot: fx.e.root, configFile: fx.e.configFile }, 'completed');
  await saveLedger(path.join(fx.e.home, '.percolator'), {
    version: 1, lastPoll: {}, fired: { [`stack:${fx.s.repo}:feature:${fx.parent.runId}:merged:#12:11`]: { runId: restack.runId, at: 'x', prepared: true } },
  });
  const git = new FakeStackGit();
  git.refs.set('origin/main', 'base1');
  const lines = await pendingText({ deps: fx.e.deps, runDir: fx.dir, stack: fx.s, watcherAlive: false, git });
  // the merged run handled the restack; PR 2, still a draft at the bottom, is promoted next
  assert.deepEqual(lines, [
    `pending: promote #12 → perc run ${fx.s.ticket} --pipeline stack-restack --input pr=https://github.com/o/r/pull/12`,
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
    `waiting for your answer on #5: perc stack ${fx.parent.runId} drop|replan`,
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
  const fx = await setup([pr(1), pr(2)], {}, config);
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
