import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observeStack, stackActions } from '../../src/stack/events.ts';
import type { StackObservation } from '../../src/stack/events.ts';
import type { StackFile, StackPr } from '../../src/stack/file.ts';
import type { PrView } from '../../src/tracker/gh.ts';
import { FakeGh } from '../helpers/fake-gh.ts';
import { FakeStackGit } from '../helpers/fake-stack-git.ts';

const PARENT = 't95-20261204-042211-d6f4';
const PREFIX = `stack:o/r:feature:${PARENT}`;
const branch = (k: number): string => `percolator/${PARENT}-p${k}`;

function pr(k: number, o: Partial<StackPr> = {}): StackPr {
  return {
    k, title: `Part ${k}`, runId: `${PARENT}-p${k}`, branch: branch(k), base: k === 1 ? 'main' : branch(k - 1), end: `e${k}`,
    number: 10 + k, url: `https://github.com/o/r/pull/${10 + k}`, state: k === 1 ? 'ready' : 'draft', onto: k === 1 ? 'base0' : `head${k - 1}`,
    head: `head${k}`, ...o,
  };
}

function stack(prs: StackPr[] = [pr(1), pr(2), pr(3)], o: Partial<StackFile> = {}): StackFile {
  return { version: 1, parent: PARENT, pipeline: 'feature', ticket: 'o/r#95', issue: 95, repo: 'o/r', base: 'main', prs, followed: true, ...o };
}

function view(p: StackPr, o: Partial<PrView> = {}): PrView {
  return {
    number: p.number ?? 0, url: p.url ?? '', state: 'OPEN', isDraft: p.state === 'draft', baseRefName: p.base, headRefName: p.branch,
    headRefOid: p.head ?? '', mergeable: 'MERGEABLE', ...o,
  };
}

/** The observation of `s` where every PR is as recorded, with `views` overriding by k. */
function obs(s: StackFile, views: Record<number, Partial<PrView>> = {}, o: Partial<StackObservation> = {}): StackObservation {
  const prs: Record<number, PrView> = {};
  for (const p of s.prs) if (p.number !== undefined) prs[p.number] = view(p, views[p.k]);
  return { at: '2026-12-04T00:00:00.000Z', issueState: 'OPEN', prs, baseHead: 'base0', failures: {}, goneRuns: [], ...o };
}

const actions = (s: StackFile, o: StackObservation) => stackActions({ stack: s, obs: o, keyPrefix: PREFIX, closed: 'ask' });

test('observeStack reads the issue, every PR, the base head, failed runs of open PRs and gone promote runs', async () => {
  const gh = new FakeGh();
  gh.addIssue('o/r', 95, { state: 'OPEN' });
  gh.prs.push(
    { number: 11, url: 'https://github.com/o/r/pull/11', repo: 'o/r', base: 'main', head: branch(1), title: 'Part 1', body: '', state: 'MERGED', headSha: 'head1' },
    { number: 12, url: 'https://github.com/o/r/pull/12', repo: 'o/r', base: branch(1), head: branch(2), title: 'Part 2', body: '', draft: true, headSha: 'head2', mergeable: 'CONFLICTING' },
  );
  gh.runs.push(
    { databaseId: 7, attempt: 2, url: 'https://github.com/o/r/actions/runs/7', workflowName: 'CI', repo: 'o/r', branch: branch(2) },
    { databaseId: 5, attempt: 1, url: 'https://github.com/o/r/actions/runs/5', workflowName: 'CI', repo: 'o/r', branch: branch(1) },
  );
  const git = new FakeStackGit();
  git.refs.set('origin/main', 'base1');
  const s = stack([pr(1, { state: 'merged' }), pr(2, { promote: 'asked', promoteRun: 'gone-run' }), pr(3, { number: undefined, url: undefined, state: 'pending' })]);
  const o = await observeStack({
    gh, git, repoRoot: '/repo', stack: s, now: new Date('2026-12-04T10:00:00Z'), runExists: async (id) => id !== 'gone-run',
  });
  assert.deepEqual(o, {
    at: '2026-12-04T10:00:00.000Z',
    issueState: 'OPEN',
    prs: {
      11: { number: 11, url: 'https://github.com/o/r/pull/11', state: 'MERGED', isDraft: false, baseRefName: 'main', headRefName: branch(1), headRefOid: 'head1', mergeable: 'MERGEABLE' },
      12: { number: 12, url: 'https://github.com/o/r/pull/12', state: 'OPEN', isDraft: true, baseRefName: branch(1), headRefName: branch(2), headRefOid: 'head2', mergeable: 'CONFLICTING' },
    },
    baseHead: 'base1',
    failures: { 12: [{ databaseId: 7, attempt: 2, url: 'https://github.com/o/r/actions/runs/7', workflowName: 'CI' }] },
    goneRuns: ['gone-run'],
  });
  assert.deepEqual(git.calls, [{ method: 'remoteHead', args: ['/repo', 'main'] }]);
});

test('observeStack keeps a promote run that still exists out of goneRuns', async () => {
  const gh = new FakeGh();
  gh.addIssue('o/r', 95);
  gh.prs.push({ number: 11, url: 'u', repo: 'o/r', base: 'main', head: branch(1), title: 'Part 1', body: '' });
  const o = await observeStack({
    gh, git: new FakeStackGit(), repoRoot: '/repo', stack: stack([pr(1, { promote: 'asked', promoteRun: 'live-run' })]),
    now: new Date('2026-12-04T10:00:00Z'), runExists: async () => true,
  });
  assert.deepEqual(o.goneRuns, []);
  assert.equal(o.baseHead, undefined);
});

test('nothing happened: no action', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s)), []);
});

test('PR 1 squash-merged: merged event for PR 2', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 1: { state: 'MERGED' }, 2: { baseRefName: 'main' } })), [
    { kind: 'event', event: 'merged', k: 2, key: `${PREFIX}:merged:#12:main`, detail: 'PR #11 merged; PR #12 goes onto main' },
  ]);
});

test('a merge commit or rebase merge reads the same as a squash', () => {
  // only the state and the recorded heads count: the merged PR's head on GitHub may be anything
  const s = stack();
  const squash = actions(s, obs(s, { 1: { state: 'MERGED', headRefOid: 'squashed' } }));
  const mergeCommit = actions(s, obs(s, { 1: { state: 'MERGED', headRefOid: 'head1' } }));
  const rebased = actions(s, obs(s, { 1: { state: 'MERGED', headRefOid: 'rebased1' } }));
  assert.deepEqual(mergeCommit, squash);
  assert.deepEqual(rebased, squash);
  assert.equal(squash[0]?.kind, 'event');
});

test('PR 2 already restacked onto the base after PR 1 merged: no merged event', () => {
  const s = stack([pr(1, { state: 'merged' }), pr(2, { base: 'main', onto: 'base0' }), pr(3)]);
  assert.deepEqual(actions(s, obs(s, { 1: { state: 'MERGED' }, 2: { isDraft: false } })), []);
});

test('PR 3 above a dropped PR 2 with PR 1 open: merged event onto PR 1 branch', () => {
  const s = stack([pr(1), pr(2, { state: 'closed', dropped: true }), pr(3)]);
  assert.deepEqual(actions(s, obs(s, { 2: { state: 'CLOSED' } })), [
    { kind: 'event', event: 'merged', k: 3, key: `${PREFIX}:merged:#13:${branch(1)}`, detail: `PR #12 was dropped; PR #13 goes onto ${branch(1)}` },
  ]);
});

test('promote event for a bottom draft never asked', () => {
  const s = stack([pr(1, { state: 'draft' }), pr(2), pr(3)]);
  assert.deepEqual(actions(s, obs(s)), [
    { kind: 'event', event: 'promote', k: 1, key: `${PREFIX}:promote:#11`, detail: 'PR #11 is a draft at the bottom of the stack' },
  ]);
});

test('promote not asked again once declined', () => {
  for (const promote of ['declined', 'approved'] as const) {
    const s = stack([pr(1, { state: 'draft', promote }), pr(2), pr(3)]);
    assert.deepEqual(actions(s, obs(s)), [], promote);
  }
});

test('promote asked by a run that still exists does not fire', () => {
  const s = stack([pr(1, { state: 'draft', promote: 'asked', promoteRun: 'live-run' }), pr(2), pr(3)]);
  assert.deepEqual(actions(s, obs(s)), []);
});

test('promote asked by a deleted run fires again with the run id in the key', () => {
  const s = stack([pr(1, { state: 'draft', promote: 'asked', promoteRun: 'gone-run' }), pr(2), pr(3)]);
  assert.deepEqual(actions(s, obs(s, {}, { goneRuns: ['gone-run'] })), [
    { kind: 'event', event: 'promote', k: 1, key: `${PREFIX}:promote:#11:gone-run`, detail: 'PR #11 is a draft at the bottom of the stack; run gone-run that asked was deleted' },
  ]);
});

test('a draft whose recorded base is not the stack base is not promoted', () => {
  // PR 2 after PR 1 merged, before its restack: merged comes first, promote waits for the restack
  const s = stack([pr(1, { state: 'merged' }), pr(2), pr(3)]);
  const got = actions(s, obs(s, { 1: { state: 'MERGED' }, 2: { baseRefName: 'main' } }));
  assert.deepEqual(got.map((a) => (a.kind === 'event' ? a.event : a.kind)), ['merged']);
});

test('base moved and the bottom PR conflicts: base_moved', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 1: { mergeable: 'CONFLICTING' } }, { baseHead: 'base9' })), [
    { kind: 'event', event: 'base_moved', k: 1, key: `${PREFIX}:base_moved:#11:base9`, detail: 'PR #11 conflicts with main at base9' },
  ]);
});

test('base_moved needs the base head', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 1: { mergeable: 'CONFLICTING' } }, { baseHead: undefined })), []);
});

test('PR 2 changed: updated for PR 3, then (after PR 3\'s onto moves) none', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 2: { headRefOid: 'head2b' } })), [
    { kind: 'event', event: 'updated', k: 3, key: `${PREFIX}:updated:#13:head2b`, detail: 'PR #12 below PR #13 changed to head2b' },
  ]);
  const after = stack([pr(1), pr(2), pr(3, { onto: 'head2b' })]);
  assert.deepEqual(actions(after, obs(after, { 2: { headRefOid: 'head2b' } })), []);
});

test('checks fail: one event per failing workflow, keyed by attempt', () => {
  const s = stack();
  const run = (databaseId: number, attempt: number, workflowName = 'CI') => ({ databaseId, attempt, url: `https://github.com/o/r/actions/runs/${databaseId}`, workflowName });
  assert.deepEqual(actions(s, obs(s, {}, { failures: { 11: [run(5, 1)], 13: [run(7, 2), run(8, 1, 'lint')] } })), [
    { kind: 'event', event: 'checks_failed', k: 1, key: `${PREFIX}:checks_failed:#11:5`, detail: 'CI failed on PR #11: https://github.com/o/r/actions/runs/5' },
    { kind: 'event', event: 'checks_failed', k: 3, key: `${PREFIX}:checks_failed:#13:7.2`, detail: 'CI failed on PR #13: https://github.com/o/r/actions/runs/7' },
    { kind: 'event', event: 'checks_failed', k: 3, key: `${PREFIX}:checks_failed:#13:8`, detail: 'lint failed on PR #13: https://github.com/o/r/actions/runs/8' },
  ]);
});

test('checks fail on an older head: nothing fires, and only the newest run of a workflow on the current head does', () => {
  const s = stack();
  const run = (databaseId: number, workflowName: string, headSha: string) => ({ databaseId, attempt: 1, url: `u${databaseId}`, workflowName, headSha });
  const head = s.prs[2]!.head!;
  const got = actions(s, obs(s, {}, { failures: { 13: [run(9, 'test', 'stale'), run(8, 'lint', 'stale'), run(7, 'test', head), run(6, 'test', head)] } }));
  assert.deepEqual(got.map((a) => (a.kind === 'event' ? a.key : a.kind)), [`${PREFIX}:checks_failed:#13:7`]);
});

test('events come in priority order', () => {
  const s = stack([pr(1, { state: 'merged' }), pr(2), pr(3)]);
  const got = actions(s, obs(s, { 1: { state: 'MERGED' }, 2: { headRefOid: 'head2b' } }, {
    failures: { 13: [{ databaseId: 9, attempt: 1, url: 'u9', workflowName: 'CI' }] },
  }));
  assert.deepEqual(got.map((a) => (a.kind === 'event' ? `${a.event} ${a.k}` : a.kind)), ['merged 2', 'updated 3', 'checks_failed 3']);
});

test('PR 2 closed without merging: ask-closed; with closedAsk set: wait-closed and nothing else', () => {
  const s = stack();
  const o = obs(s, { 2: { state: 'CLOSED' }, 3: { headRefOid: 'head3b' } }, { failures: { 13: [{ databaseId: 9, attempt: 1, url: 'u9', workflowName: 'CI' }] } });
  assert.deepEqual(actions(s, o), [{ kind: 'ask-closed', k: 2 }]);
  const asked = stack(undefined, { closedAsk: { k: 2, number: 12, at: '2026-12-04T00:00:00.000Z' } });
  assert.deepEqual(actions(asked, o), [{ kind: 'wait-closed' }]);
});

test('top PR closed: mark-closed while PRs below are open, and events go on', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 3: { state: 'CLOSED' }, 1: { mergeable: 'CONFLICTING' } })), [
    { kind: 'mark-closed', k: 3 },
    { kind: 'event', event: 'base_moved', k: 1, key: `${PREFIX}:base_moved:#11:base0`, detail: 'PR #11 conflicts with main at base0' },
  ]);
});

test('top PR closed and already marked closed: no mark-closed again', () => {
  const s = stack([pr(1), pr(2), pr(3, { state: 'closed' })]);
  assert.deepEqual(actions(s, obs(s, { 3: { state: 'CLOSED' } })), []);
});

test('top PR closed: end closed once no PR is open', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 1: { state: 'MERGED' }, 2: { state: 'MERGED' }, 3: { state: 'CLOSED' } })), [
    { kind: 'end', reason: 'closed' },
  ]);
});

test('PR 3 merged into PR 2\'s branch: fold', () => {
  const s = stack([pr(1), pr(2), pr(3), pr(4)]);
  assert.deepEqual(actions(s, obs(s, { 3: { state: 'MERGED' } })), [{ kind: 'fold', into: 2, merged: 3 }]);
});

test('ticket closed by hand: end ticket closed', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, {}, { issueState: 'CLOSED' })), [{ kind: 'end', reason: 'ticket closed' }]);
});

test('all merged: end merged', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 1: { state: 'MERGED' }, 2: { state: 'MERGED' }, 3: { state: 'MERGED' } }, { issueState: 'CLOSED' })), [
    { kind: 'end', reason: 'merged' },
  ]);
});

test('a stack with a dropped PR ends merged once nothing is open', () => {
  const s = stack([pr(1), pr(2, { state: 'closed', dropped: true }), pr(3)]);
  assert.deepEqual(actions(s, obs(s, { 1: { state: 'MERGED' }, 2: { state: 'CLOSED' }, 3: { state: 'MERGED' } })), [
    { kind: 'end', reason: 'merged' },
  ]);
});

test('PR 2 closed without merging and no stack.on.closed: ask ends the stack as closed', () => {
  const s = stack();
  const o = obs(s, { 2: { state: 'CLOSED' } }, { failures: { 13: [{ databaseId: 9, attempt: 1, url: 'u9', workflowName: 'CI' }] } });
  assert.deepEqual(stackActions({ stack: s, obs: o, keyPrefix: PREFIX }), [{ kind: 'end', reason: 'closed' }]);
  // an ask posted before the setting was removed is still waited on
  const asked = stack(undefined, { closedAsk: { k: 2, number: 12, at: '2026-12-04T00:00:00.000Z' } });
  assert.deepEqual(stackActions({ stack: asked, obs: o, keyPrefix: PREFIX }), [{ kind: 'wait-closed' }]);
});
