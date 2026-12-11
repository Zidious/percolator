import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handledMerges, observeStack, stackActions } from '../../src/stack/events.ts';
import type { StackObservation } from '../../src/stack/events.ts';
import type { StackFile, StackPr } from '../../src/stack/file.ts';
import type { PrView } from '../../src/tracker/gh.ts';
import { FakeGh } from '../helpers/fake-gh.ts';
import { FakeStackGit } from '../helpers/fake-stack-git.ts';

const PARENT = 't95-20261204-042211-d6f4';
const PREFIX = `stack:o/r:feature:${PARENT}`;
const branch = (k: number): string => `percolator/${PARENT}-l${k}`;

/** Layer k's PR is #200+k; PR 1 ready, the rest drafts; each recorded at the head Percolator last pushed. */
function pr(k: number, o: Partial<StackPr> = {}): StackPr {
  return {
    k, title: `Part ${k}`, branch: branch(k), criteria: [k],
    number: 200 + k, url: `https://github.com/o/r/pull/${200 + k}`, state: k === 1 ? 'ready' : 'draft', head: `head${k}`, ...o,
  };
}

function stack(prs: StackPr[] = [pr(1), pr(2), pr(3)], o: Partial<StackFile> = {}): StackFile {
  return {
    version: 2, parent: PARENT, pipeline: 'feature', ticket: 'o/r#95', issue: 95, repo: 'o/r', base: 'main', prs, followed: true,
    openedAt: '2026-12-04T00:00:00.000Z', ...o,
  };
}

function view(p: StackPr, o: Partial<PrView> = {}): PrView {
  return {
    number: p.number ?? 0, url: p.url ?? '', state: 'OPEN', isDraft: p.state === 'draft', baseRefName: p.k === 1 ? 'main' : branch(p.k - 1),
    headRefName: p.branch, headRefOid: p.head ?? '', mergeable: 'MERGEABLE', ...o,
  };
}

/** The observation of `s` where every PR is as recorded, with `views` overriding by k. */
function obs(s: StackFile, views: Record<number, Partial<PrView>> = {}, o: Partial<StackObservation> = {}): StackObservation {
  const prs: Record<number, PrView> = {};
  for (const p of s.prs) if (p.number !== undefined) prs[p.number] = view(p, views[p.k]);
  return { at: '2026-12-04T00:00:00.000Z', issueState: 'OPEN', prs, baseHead: 'base0', failures: {}, goneRuns: [], ...o };
}

const actions = (s: StackFile, o: StackObservation) => stackActions({ stack: s, obs: o, keyPrefix: PREFIX, closed: 'ask' });
const kinds = (got: ReturnType<typeof actions>) => got.map((a) => (a.kind === 'event' ? `${a.event} #${200 + a.k}` : a.kind));

test('observeStack reads the issue, every PR, the base head, failed runs of open PRs and gone promote runs', async () => {
  const gh = new FakeGh();
  gh.addIssue('o/r', 95, { state: 'OPEN' });
  gh.prs.push(
    { number: 201, url: 'https://github.com/o/r/pull/201', repo: 'o/r', base: 'main', head: branch(1), title: 'Part 1', body: '', state: 'MERGED', headSha: 'head1' },
    { number: 202, url: 'https://github.com/o/r/pull/202', repo: 'o/r', base: branch(1), head: branch(2), title: 'Part 2', body: '', draft: true, headSha: 'head2', mergeable: 'CONFLICTING' },
  );
  gh.runs.push(
    { databaseId: 7, attempt: 2, url: 'https://github.com/o/r/actions/runs/7', workflowName: 'CI', repo: 'o/r', branch: branch(2) },
    { databaseId: 5, attempt: 1, url: 'https://github.com/o/r/actions/runs/5', workflowName: 'CI', repo: 'o/r', branch: branch(1) },
  );
  const git = new FakeStackGit();
  git.refs.set('origin/main', 'base1');
  const s = stack([pr(1, { state: 'merged' }), pr(2, { promote: 'asked', promoteRun: 'gone-run' }), pr(3, { number: undefined, url: undefined, state: 'local' })]);
  const o = await observeStack({
    gh, git, repoRoot: '/repo', stack: s, now: new Date('2026-12-04T10:00:00Z'), runExists: async (id) => id !== 'gone-run',
  });
  assert.deepEqual(o, {
    at: '2026-12-04T10:00:00.000Z',
    issueState: 'OPEN',
    prs: {
      201: { number: 201, url: 'https://github.com/o/r/pull/201', state: 'MERGED', isDraft: false, baseRefName: 'main', headRefName: branch(1), headRefOid: 'head1', mergeable: 'MERGEABLE' },
      202: { number: 202, url: 'https://github.com/o/r/pull/202', state: 'OPEN', isDraft: true, baseRefName: branch(1), headRefName: branch(2), headRefOid: 'head2', mergeable: 'CONFLICTING' },
    },
    baseHead: 'base1',
    failures: { 202: [{ databaseId: 7, attempt: 2, url: 'https://github.com/o/r/actions/runs/7', workflowName: 'CI' }] },
    goneRuns: ['gone-run'],
  });
  assert.deepEqual(git.calls, [{ method: 'remoteHead', args: ['/repo', 'main'] }]);
});

test('observeStack keeps a promote run that still exists out of goneRuns', async () => {
  const gh = new FakeGh();
  gh.addIssue('o/r', 95);
  gh.prs.push({ number: 201, url: 'u', repo: 'o/r', base: 'main', head: branch(1), title: 'Part 1', body: '' });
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

test('#201 merged with #202 open: merged on #202, keyed by the merged PR', () => {
  const s = stack([pr(1), pr(2, { state: 'ready' }), pr(3)]);
  assert.deepEqual(actions(s, obs(s, { 1: { state: 'MERGED' } })), [
    { kind: 'event', event: 'merged', k: 2, key: `${PREFIX}:merged:#202:201`, detail: 'PR #201 merged; PR #202 goes onto main' },
  ]);
});

test('a merge commit or rebase merge reads the same as a squash', () => {
  // only the state counts: the merged PR's head on GitHub may be anything
  const s = stack();
  const squash = actions(s, obs(s, { 1: { state: 'MERGED', headRefOid: 'squashed' } }));
  const mergeCommit = actions(s, obs(s, { 1: { state: 'MERGED', headRefOid: 'head1' } }));
  const rebased = actions(s, obs(s, { 1: { state: 'MERGED', headRefOid: 'rebased1' } }));
  assert.deepEqual(mergeCommit, squash);
  assert.deepEqual(rebased, squash);
  assert.equal(squash[0]?.kind, 'event');
});

test('two PRs merged at once: one merged event on the next open PR, keyed by the higher one', () => {
  const s = stack([pr(1), pr(2), pr(3, { state: 'ready' })]);
  assert.deepEqual(actions(s, obs(s, { 1: { state: 'MERGED' }, 2: { state: 'MERGED' } })), [
    { kind: 'event', event: 'merged', k: 3, key: `${PREFIX}:merged:#203:202`, detail: 'PR #202 merged; PR #203 goes onto main' },
  ]);
});

test('a PR merged into the open PR below it yields no special action', () => {
  // GitHub merges stacked PRs only into the base: nothing folds the stack
  const s = stack([pr(1), pr(2), pr(3), pr(4)]);
  assert.deepEqual(actions(s, obs(s, { 3: { state: 'MERGED' } })), []);
});

test('promote event for a bottom draft never asked', () => {
  const s = stack([pr(1, { state: 'draft' }), pr(2), pr(3)]);
  assert.deepEqual(actions(s, obs(s)), [
    { kind: 'event', event: 'promote', k: 1, key: `${PREFIX}:promote:#201`, detail: 'PR #201 is a draft at the bottom of the stack' },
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
    { kind: 'event', event: 'promote', k: 1, key: `${PREFIX}:promote:#201:gone-run`, detail: 'PR #201 is a draft at the bottom of the stack; run gone-run that asked was deleted' },
  ]);
});

test('a draft left at the bottom by a merge is promoted only once its merged event was handled', () => {
  const s = stack([pr(1, { state: 'merged' }), pr(2), pr(3)]);
  const o = obs(s, { 1: { state: 'MERGED' } });
  assert.deepEqual(kinds(actions(s, o)), ['merged #202']);
  const handled = new Set([`${PREFIX}:merged:#202:201`]);
  assert.deepEqual(kinds(stackActions({ stack: s, obs: o, keyPrefix: PREFIX, closed: 'ask', handled })), ['promote #202']);
});

test('a handled merged event is no action; a merge above it is a new one', () => {
  const s = stack([pr(1), pr(2, { state: 'ready' }), pr(3, { state: 'ready' })]);
  const handled = new Set([`${PREFIX}:merged:#202:201`]);
  assert.deepEqual(stackActions({ stack: s, obs: obs(s, { 1: { state: 'MERGED' } }), keyPrefix: PREFIX, handled }), []);
  assert.deepEqual(
    kinds(stackActions({ stack: s, obs: obs(s, { 1: { state: 'MERGED' }, 2: { state: 'MERGED' } }), keyPrefix: PREFIX, handled })),
    ['merged #203'],
  );
});

test('handledMerges: the merged events of the stack fired as a run that exists and has ended', async () => {
  const fired = {
    [`${PREFIX}:merged:#202:201`]: { runId: 'ended', at: 'x' },
    [`${PREFIX}:merged:#203:202`]: { runId: 'live', at: 'x' },
    [`${PREFIX}:merged:#204:203`]: { runId: 'gone', at: 'x' },
    [`${PREFIX}:merged:#205:204`]: { runId: '', at: 'x' },
    [`${PREFIX}:updated:#202:h`]: { runId: 'ended', at: 'x' },
    [`stack:o/r:feature:other:merged:#2:1`]: { runId: 'ended', at: 'x' },
  };
  const got = await handledMerges(fired, PREFIX, async (id) => id === 'ended');
  assert.deepEqual([...got], [`${PREFIX}:merged:#202:201`]);
});

test('base moved and the bottom PR conflicts: base_moved', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 1: { mergeable: 'CONFLICTING' } }, { baseHead: 'base9' })), [
    { kind: 'event', event: 'base_moved', k: 1, key: `${PREFIX}:base_moved:#201:base9`, detail: 'PR #201 conflicts with main at base9' },
  ]);
});

test('base_moved needs the base head', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 1: { mergeable: 'CONFLICTING' } }, { baseHead: undefined })), []);
});

test("#202's head differs from its recorded head: updated on #202, and none once the head is recorded", () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 2: { headRefOid: 'head2b' } })), [
    { kind: 'event', event: 'updated', k: 2, key: `${PREFIX}:updated:#202:head2b`, detail: 'PR #202 changed to head2b' },
  ]);
  const after = stack([pr(1), pr(2, { head: 'head2b' }), pr(3)]);
  assert.deepEqual(actions(after, obs(after, { 2: { headRefOid: 'head2b' } })), []);
});

test('a push by hand to a layer below the top is updated on that layer, bottom first', () => {
  const s = stack();
  assert.deepEqual(kinds(actions(s, obs(s, { 1: { headRefOid: 'head1b' }, 2: { headRefOid: 'head2b' } }))), ['updated #201', 'updated #202']);
});

test('a push by hand to the top open PR starts nothing: its new head is only recorded, before any event', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 1: { headRefOid: 'head1b' }, 3: { headRefOid: 'head3b' } })), [
    { kind: 'record-head', k: 3, head: 'head3b' },
    { kind: 'event', event: 'updated', k: 1, key: `${PREFIX}:updated:#201:head1b`, detail: 'PR #201 changed to head1b' },
  ]);
  // with PR 3 closed, PR 2 is the top open PR
  const closed = stack([pr(1), pr(2), pr(3, { state: 'closed' })]);
  assert.deepEqual(kinds(actions(closed, obs(closed, { 2: { headRefOid: 'head2b' }, 3: { state: 'CLOSED' } }))), ['record-head']);
});

test('a head already seen is recorded once and fires nothing, on the top PR or a PR below it', () => {
  const s = stack([pr(1), pr(2, { seen: 'head2b' }), pr(3, { seen: 'head3b' })]);
  assert.deepEqual(actions(s, obs(s, { 2: { headRefOid: 'head2b' }, 3: { headRefOid: 'head3b' } })), []);
  // a push after the one seen is new again
  assert.deepEqual(kinds(actions(s, obs(s, { 2: { headRefOid: 'head2b' }, 3: { headRefOid: 'head3c' } }))), ['record-head']);
});

test('a PR with no recorded head is never updated', () => {
  const s = stack([pr(1), pr(2, { head: undefined }), pr(3)]);
  assert.deepEqual(actions(s, obs(s, { 2: { headRefOid: 'head2b' } })), []);
});

test('checks fail: one event per failing workflow, keyed by attempt', () => {
  const s = stack();
  const run = (databaseId: number, attempt: number, workflowName = 'CI') => ({ databaseId, attempt, url: `https://github.com/o/r/actions/runs/${databaseId}`, workflowName });
  assert.deepEqual(actions(s, obs(s, {}, { failures: { 201: [run(5, 1)], 203: [run(7, 2), run(8, 1, 'lint')] } })), [
    { kind: 'event', event: 'checks_failed', k: 1, key: `${PREFIX}:checks_failed:#201:5`, detail: 'CI failed on PR #201: https://github.com/o/r/actions/runs/5' },
    { kind: 'event', event: 'checks_failed', k: 3, key: `${PREFIX}:checks_failed:#203:7.2`, detail: 'CI failed on PR #203: https://github.com/o/r/actions/runs/7' },
    { kind: 'event', event: 'checks_failed', k: 3, key: `${PREFIX}:checks_failed:#203:8`, detail: 'lint failed on PR #203: https://github.com/o/r/actions/runs/8' },
  ]);
});

test('checks fail on an older head: nothing fires, and only the newest run of a workflow on the current head does', () => {
  const s = stack();
  const run = (databaseId: number, workflowName: string, headSha: string) => ({ databaseId, attempt: 1, url: `u${databaseId}`, workflowName, headSha });
  const head = s.prs[2]!.head!;
  const got = actions(s, obs(s, {}, { failures: { 203: [run(9, 'test', 'stale'), run(8, 'lint', 'stale'), run(7, 'test', head), run(6, 'test', head)] } }));
  assert.deepEqual(got.map((a) => (a.kind === 'event' ? a.key : a.kind)), [`${PREFIX}:checks_failed:#203:7`]);
});

test('events come in priority order', () => {
  const s = stack([pr(1, { state: 'merged' }), pr(2), pr(3)]);
  const got = actions(s, obs(s, { 1: { state: 'MERGED' }, 2: { mergeable: 'CONFLICTING', headRefOid: 'head2b' } }, {
    failures: { 203: [{ databaseId: 9, attempt: 1, url: 'u9', workflowName: 'CI' }] },
  }));
  assert.deepEqual(kinds(got), ['merged #202', 'base_moved #202', 'updated #202', 'checks_failed #203']);
});

test('no action that is not an event ever follows an event, so the watcher may stop at a blocked event', () => {
  const failures = { 203: [{ databaseId: 9, attempt: 1, url: 'u9', workflowName: 'CI' }] };
  const cases: [StackFile, StackObservation][] = [];
  for (const top of ['OPEN', 'CLOSED'] as const) {
    for (const s of [stack([pr(1, { state: 'merged' }), pr(2), pr(3)]), stack()]) {
      cases.push([s, obs(s, { 1: { state: 'MERGED' }, 2: { mergeable: 'CONFLICTING', headRefOid: 'head2b' }, 3: { state: top } }, { failures })]);
      cases.push([s, obs(s, { 1: { isDraft: true }, 3: { state: top, headRefOid: 'head3b' } }, { failures })]);
    }
  }
  let checked = 0;
  for (const [s, o] of cases) {
    const got = actions(s, o);
    const first = got.findIndex((a) => a.kind === 'event');
    if (first < 0) continue;
    checked++;
    assert.deepEqual(got.slice(first).filter((a) => a.kind !== 'event'), [], JSON.stringify(got));
  }
  assert.equal(checked, cases.length);
  // a top PR closed in the same poll as events: its mark-closed comes first
  const s = stack();
  assert.deepEqual(kinds(actions(s, obs(s, { 3: { state: 'CLOSED' }, 1: { headRefOid: 'head1b' } }))), ['mark-closed', 'updated #201']);
});

test('PR 2 closed without merging: ask-closed; with closedAsk set: wait-closed and nothing else', () => {
  const s = stack();
  const o = obs(s, { 2: { state: 'CLOSED' }, 3: { headRefOid: 'head3b' } }, { failures: { 203: [{ databaseId: 9, attempt: 1, url: 'u9', workflowName: 'CI' }] } });
  assert.deepEqual(actions(s, o), [{ kind: 'ask-closed', k: 2 }]);
  const asked = stack(undefined, { closedAsk: { k: 2, number: 202, at: '2026-12-04T00:00:00.000Z' } });
  assert.deepEqual(actions(asked, o), [{ kind: 'wait-closed' }]);
});

test('top PR closed: mark-closed while PRs below are open, and events go on', () => {
  const s = stack();
  assert.deepEqual(actions(s, obs(s, { 3: { state: 'CLOSED' }, 1: { mergeable: 'CONFLICTING' } })), [
    { kind: 'mark-closed', k: 3 },
    { kind: 'event', event: 'base_moved', k: 1, key: `${PREFIX}:base_moved:#201:base0`, detail: 'PR #201 conflicts with main at base0' },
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

test('PR 2 closed without merging and no stack.on.closed: ask ends the stack as closed', () => {
  const s = stack();
  const o = obs(s, { 2: { state: 'CLOSED' } }, { failures: { 203: [{ databaseId: 9, attempt: 1, url: 'u9', workflowName: 'CI' }] } });
  assert.deepEqual(stackActions({ stack: s, obs: o, keyPrefix: PREFIX }), [{ kind: 'end', reason: 'closed' }]);
  // an ask posted before the setting was removed is still waited on
  const asked = stack(undefined, { closedAsk: { k: 2, number: 202, at: '2026-12-04T00:00:00.000Z' } });
  assert.deepEqual(stackActions({ stack: asked, obs: o, keyPrefix: PREFIX }), [{ kind: 'wait-closed' }]);
});
