import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { PipelineSpec } from '../../src/config/pipelines.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { deleteFinished } from '../../src/run/delete.ts';
import { readStack, readStackSeen, writeStack, writeStackSeen } from '../../src/stack/file.ts';
import type { StackFile, StackPr } from '../../src/stack/file.ts';
import { pollStacks } from '../../src/stack/watch.ts';
import { fire } from '../../src/watch/ledger.ts';
import type { Ledger } from '../../src/watch/ledger.ts';
import type { Firing } from '../../src/watch/poll.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { FakeGh } from '../helpers/fake-gh.ts';
import type { FakePr } from '../helpers/fake-gh.ts';
import { fakeRunDir } from '../helpers/fake-run.ts';
import { FakeStackGit } from '../helpers/fake-stack-git.ts';
import { fakeRunEnv, setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';
import { concurrentTests } from '../helpers/concurrent.ts';

// Git-heavy: each test builds its own run env, so the tests run concurrently (AGENTS.md); end() closes the file.
const { test, end } = concurrentTests('the stack watch');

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

const NOW = new Date('2026-12-04T10:00:00Z');

type Fx = {
  e: RunEnv;
  gh: FakeGh;
  git: FakeStackGit;
  parent: RunMeta;
  dir: string;
  stack: StackFile;
  ledger: Ledger;
  logs: string[];
  /** the key prefix of the parent's stack events */
  prefix: string;
  url: (n: number) => string;
  ghPr: (n: number) => FakePr;
};

/**
 * A completed parent run of feature on #5 whose stack has `n` PRs #11… (PR k is #10+k on branch …-l<k>), opened
 * and each open on GitHub at the head recorded (PR 1 ready on main, the rest drafts on the PR below).
 * No git behind it (FakeStackGit answers), unless `repo`: a real repo, for an answer that starts a run.
 */
async function setup(o: { n?: number; prs?: Record<number, Partial<StackPr>>; repo?: boolean } = {}): Promise<Fx> {
  const gh = new FakeGh({ readFile: (f) => readFileSync(f, 'utf8') });
  const e = o.repo === true ? await setupRunEnv({ extra: STACKING, gh }) : await fakeRunEnv({ extra: STACKING, gh });
  const parent = await fakeRunDir(e.home, { repoRoot: e.root, configFile: e.configFile });
  const dir = runDir(e.home, parent.runId);
  const branch = (k: number): string => `percolator/${parent.runId}-l${k}`;
  const url = (n: number): string => `https://github.com/o/r/pull/${n}`;
  const pr = (k: number): StackPr => ({
    k,
    title: `Part ${k}`,
    branch: branch(k),
    criteria: [],
    number: 10 + k,
    url: url(10 + k),
    state: k === 1 ? 'ready' : 'draft',
    head: `head${k}`,
    ...o.prs?.[k],
  });
  const n = o.n ?? 3;
  const stack: StackFile = {
    version: 2,
    parent: parent.runId,
    pipeline: 'feature',
    ticket: parent.ticket!,
    issue: 5,
    repo: parent.repo,
    base: 'main',
    prs: Array.from({ length: n }, (_, i) => pr(i + 1)),
    followed: true,
    openedAt: '2026-12-01T00:00:00.000Z',
  };
  await writeStack(dir, stack);
  // a stack the watcher already polled once: its failed checks are no longer seeded
  await writeStackSeen(dir, { version: 1, at: '2026-12-01T00:00:00.000Z', prs: {}, issueState: 'OPEN', pending: [], seeded: true });
  gh.addIssue(parent.repo, 5);
  for (const p of stack.prs) {
    if (p.number === undefined) continue;
    gh.prs.push({
      number: p.number, url: p.url!, repo: parent.repo, base: p.k === 1 ? 'main' : branch(p.k - 1), head: p.branch, title: p.title, body: '',
      draft: p.state === 'draft', headSha: p.head!,
    });
  }
  const git = new FakeStackGit();
  git.refs.set('origin/main', 'base0');
  return {
    e, gh, git, parent, dir, stack, ledger: { version: 1, fired: {}, lastPoll: {} }, logs: [],
    prefix: `stack:${parent.repo}:feature:${parent.runId}`,
    url,
    ghPr: (num) => gh.prs.find((p) => p.number === num)!,
  };
}

const SPEC_ON = { merged: 'stack-restack', checks_failed: 'stack-checks', closed: 'ask' };

function spec(on: Record<string, string> = SPEC_ON): PipelineSpec {
  return {
    name: 'feature', stages: ['intake', 'implement', 'deliver'], exit: 'pr', ticket: 'required', inputs: {}, default: true,
    triggers: [{ stack: true }], stack: { on },
  } as PipelineSpec;
}

type PollOpts = {
  spec?: PipelineSpec;
  first?: boolean;
  live?: boolean;
  /** blockingRunOn's answer per PR number (0: no PR); default: blocked whenever a run is live */
  blocking?: (pr: number) => boolean;
  gone?: Set<string>;
  approvers?: string[];
  logged?: Set<string>;
  watchStarted?: Date;
};

function poll(fx: Fx, o: PollOpts = {}): Promise<Firing[]> {
  const live = o.live ?? false;
  return pollStacks({
    home: fx.e.home,
    repo: fx.parent.repo,
    repoRoot: fx.e.root,
    spec: o.spec ?? spec(),
    gh: fx.gh,
    git: fx.git,
    now: NOW,
    ledger: fx.ledger,
    first: o.first ?? false,
    approvers: async () => o.approvers ?? ['Owner'],
    liveRunOn: async () => live,
    blockingRunOn: async (_t, pr) => live && (o.blocking?.(pr) ?? true),
    runExists: async (id) => !(o.gone?.has(id) ?? false),
    deps: fx.e.deps,
    log: (s) => fx.logs.push(s),
    ...(o.logged !== undefined ? { logged: o.logged } : {}),
    ...(o.watchStarted !== undefined ? { watchStarted: o.watchStarted } : {}),
  });
}

const calls = (fx: Fx, method: string) => fx.gh.calls.filter((c) => c.method === method).map((c) => c.args);
/** Each failure is its own workflow: the watcher keeps only the newest failed run of a workflow. */
const failRun = (fx: Fx, k: number, id: number) =>
  fx.gh.runs.push({ databaseId: id, attempt: 1, url: `https://github.com/o/r/actions/runs/${id}`, workflowName: `CI-${id}`, repo: fx.parent.repo, branch: fx.stack.prs[k - 1]!.branch });

/** The key of the merged event PR 1's merge fires on PR 2. */
const mergedKey = (fx: Fx): string => `${fx.prefix}:merged:#12:11`;

/**
 * PR 1 merged and its restack run ended: the bottom of the stack is PR 2, its promote asked by `promoteRun`.
 */
async function promoteWaiting(promoteRun = 'promote-run'): Promise<Fx> {
  const fx = await setup({ prs: { 1: { state: 'merged' }, 2: { promote: 'asked', promoteRun } } });
  fx.ghPr(11).state = 'MERGED';
  fx.ghPr(12).base = 'main';
  fx.ledger.fired[mergedKey(fx)] = { runId: 'restack-run', at: NOW.toISOString(), prepared: true };
  return fx;
}

test('squash-merging PR 1 starts stack-restack for PR 2 on the ticket', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  const firings = await poll(fx);
  assert.deepEqual(firings, [
    {
      key: mergedKey(fx),
      pipeline: 'stack-restack',
      ticket: fx.parent.ticket,
      inputs: { pr: fx.url(12) },
      trigger: { kind: 'stack', detail: 'PR #11 merged; PR #12 goes onto main', event: 'merged' },
    },
  ]);
  const seen = (await readStackSeen(fx.dir))!;
  assert.equal(seen.at, NOW.toISOString());
  assert.equal(seen.issueState, 'OPEN');
  assert.equal(seen.prs['11']!.state, 'MERGED');
  assert.deepEqual(seen.pending, [
    { event: 'merged', number: 12, pipeline: 'stack-restack', command: `perc run ${fx.parent.ticket} --pipeline stack-restack --input pr=${fx.url(12)}` },
  ]);
  await fx.e.cleanup();
});

test('a running run on the ticket starts nothing', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  assert.deepEqual(await poll(fx, { live: true }), []);
  // the event is still listed for the owner
  assert.deepEqual((await readStackSeen(fx.dir))!.pending.map((p) => p.number), [12]);
  await fx.e.cleanup();
});

test('one event run per stack: a stack-restack run on PR 1, even waiting at its promote gate, holds back an event for PR 3', async () => {
  const fx = await setup();
  failRun(fx, 3, 70);
  // blockingRunOn exempts a run at a promote gate for every PR but its own
  assert.deepEqual(await poll(fx, { live: true, blocking: (pr) => pr === 11 }), []);
  assert.deepEqual((await readStackSeen(fx.dir))!.pending.map((p) => `${p.event} #${p.number}`), ['checks_failed #13']);
  await fx.e.cleanup();
});

test('one event run per stack: with a stack-restack run live on PR 1, a push by hand to PR 2 is pending, not fired', async () => {
  const fx = await setup();
  fx.ghPr(12).headSha = 'head2b';
  assert.deepEqual(await poll(fx, { spec: spec({ ...SPEC_ON, updated: 'stack-restack' }), live: true, blocking: (pr) => pr === 11 }), []);
  assert.deepEqual((await readStackSeen(fx.dir))!.pending, [
    { event: 'updated', number: 12, pipeline: 'stack-restack', command: `perc run ${fx.parent.ticket} --pipeline stack-restack --input pr=${fx.url(12)}` },
  ]);
  assert.deepEqual(fx.ledger.fired, {});
  // once that run ends, it fires, telling the run which event it is
  const firings = await poll(fx, { spec: spec({ ...SPEC_ON, updated: 'stack-restack' }) });
  assert.deepEqual(firings.map((f) => [f.key, f.trigger]), [
    [`${fx.prefix}:updated:#12:head2b`, { kind: 'stack', detail: 'PR #12 changed to head2b', event: 'updated' }],
  ]);
  await fx.e.cleanup();
});

test('a push by hand to the top open PR starts no run: it is recorded as seen in stack.json, head kept, so it fires no more', async () => {
  const fx = await setup();
  fx.ghPr(13).headSha = 'head3b';
  const on = spec({ ...SPEC_ON, updated: 'stack-restack' });
  // held back while a run is live on the stack
  assert.deepEqual(await poll(fx, { spec: on, live: true, blocking: (pr) => pr === 11 }), []);
  assert.equal((await readStack(fx.dir))!.prs[2]!.seen, undefined);
  assert.deepEqual(await poll(fx, { spec: on }), []);
  const top = (await readStack(fx.dir))!.prs[2]!;
  assert.deepEqual([top.head, top.seen], ['head3', 'head3b']);
  assert.deepEqual((await readStackSeen(fx.dir))!.pending, []);
  assert.deepEqual(fx.ledger.fired, {});
  assert.deepEqual(await poll(fx, { spec: on }), []);
  await fx.e.cleanup();
});

test('a stack whose PRs are not opened yet is skipped: no gh call, no event, no ledger or seen write', async () => {
  const fx = await setup({
    prs: Object.fromEntries([1, 2, 3].map((k) => [k, { state: 'local' as const, number: undefined, url: undefined, head: undefined }])),
  });
  const { openedAt: _never, ...local } = (await readStack(fx.dir))!;
  await writeStack(fx.dir, local);
  const seen = await fs.readFile(path.join(fx.dir, 'stack-seen.json'), 'utf8');
  failRun(fx, 1, 72);
  fx.gh.calls = [];
  assert.deepEqual(await poll(fx), []);
  assert.deepEqual(await poll(fx, { first: true }), []);
  assert.deepEqual(fx.gh.calls, []);
  assert.deepEqual(fx.git.calls, []);
  assert.deepEqual(fx.ledger.fired, {});
  assert.deepEqual(fx.logs, []);
  assert.equal(await fs.readFile(path.join(fx.dir, 'stack-seen.json'), 'utf8'), seen);
  assert.deepEqual(await readStack(fx.dir), local);
  await fx.e.cleanup();
});

test("a run waiting at PR 2's promote gate stops events for PR 2", async () => {
  const fx = await promoteWaiting();
  failRun(fx, 2, 71);
  assert.deepEqual(await poll(fx, { live: true, blocking: (pr) => pr === 12 }), []);
  await fx.e.cleanup();
});

test('a promote asked by a deleted run is asked again', async () => {
  const fx = await promoteWaiting('gone-run');
  const firings = await poll(fx, { gone: new Set(['gone-run']) });
  assert.deepEqual(firings.map((f) => [f.key, f.pipeline, f.trigger?.detail]), [
    [`${fx.prefix}:promote:#12:gone-run`, 'stack-restack', 'PR #12 is a draft at the bottom of the stack; run gone-run that asked was deleted'],
  ]);
  await fx.e.cleanup();
});

test('a merged event whose run was deleted while it still holds fires again', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  const key = mergedKey(fx);
  fx.ledger.fired[key] = { runId: 'deleted-run', at: NOW.toISOString(), prepared: true };
  const firings = await poll(fx, { gone: new Set(['deleted-run']) });
  assert.deepEqual(firings.map((f) => f.key), [key]);
  await fx.e.cleanup();
});

test('a merged event whose run ended is handled: it neither fires again nor stays pending', async () => {
  const fx = await setup({ prs: { 2: { state: 'ready' } } });
  fx.ghPr(11).state = 'MERGED';
  fx.ghPr(12).draft = false;
  const run = await fakeRunDir(fx.e.home, { runId: 't5-20260304-050607-ef01', repoRoot: fx.e.root, configFile: fx.e.configFile }, 'completed');
  fx.ledger.fired[mergedKey(fx)] = { runId: run.runId, at: NOW.toISOString(), prepared: true };
  assert.deepEqual(await poll(fx), []);
  assert.deepEqual((await readStackSeen(fx.dir))!.pending, []);
  // PR 2 merged next: a new merged event on PR 3
  fx.ghPr(12).state = 'MERGED';
  assert.deepEqual((await poll(fx)).map((f) => f.key), [`${fx.prefix}:merged:#13:12`]);
  await fx.e.cleanup();
});

test('an event whose run is live is left out of the pending list', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  const run = await fakeRunDir(fx.e.home, { runId: 't5-20260304-050607-ef01', repoRoot: fx.e.root, configFile: fx.e.configFile }, 'running');
  fx.ledger.fired[mergedKey(fx)] = { runId: run.runId, at: NOW.toISOString(), prepared: true };
  failRun(fx, 3, 72);
  assert.deepEqual(await poll(fx, { live: true }), []);
  assert.deepEqual((await readStackSeen(fx.dir))!.pending.map((p) => `${p.event} #${p.number}`), ['checks_failed #13']);
  await fx.e.cleanup();
});

test('one event per stack per poll', async () => {
  const fx = await setup();
  failRun(fx, 2, 80);
  failRun(fx, 3, 81);
  const firings = await poll(fx);
  assert.deepEqual(firings.map((f) => f.key), [`${fx.prefix}:checks_failed:#12:80`]);
  await fx.e.cleanup();
});

test('an event already in the ledger does not fire again', async () => {
  const fx = await setup();
  failRun(fx, 2, 80);
  failRun(fx, 3, 81);
  fx.ledger.fired[`${fx.prefix}:checks_failed:#12:80`] = { runId: 'r1', at: NOW.toISOString(), prepared: true };
  const firings = await poll(fx, { gone: new Set(['r1']) });
  // a failed check is not a state: its run deleted does not fire it again; the next event fires instead
  assert.deepEqual(firings.map((f) => f.key), [`${fx.prefix}:checks_failed:#13:81`]);
  await fx.e.cleanup();
});

test('an event with no stack.on pipeline is only listed as pending', async () => {
  const fx = await setup();
  failRun(fx, 2, 80);
  assert.deepEqual(await poll(fx, { spec: spec({ merged: 'stack-restack' }) }), []);
  assert.deepEqual(fx.ledger.fired, {});
  assert.deepEqual((await readStackSeen(fx.dir))!.pending, [
    { event: 'checks_failed', number: 12, command: 'set pipelines.feature.stack.on.checks_failed to start a run for it' },
  ]);
  await fx.e.cleanup();
});

test("PR 3 merged into PR 2's branch neither folds nor renumbers the stack, and writes nothing to GitHub", async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(13).state = 'MERGED';
  assert.deepEqual(await poll(fx), []);
  const s = (await readStack(fx.dir))!;
  assert.deepEqual(s.prs.map((p) => [p.k, p.number, p.state]), [[1, 11, 'ready'], [2, 12, 'draft'], [3, 13, 'merged'], [4, 14, 'draft']]);
  assert.deepEqual((await readStackSeen(fx.dir))!.pending, []);
  for (const m of ['retargetPr', 'editPr', 'closePr', 'comment']) assert.deepEqual(calls(fx, m), [], m);
  await fx.e.cleanup();
});

test('closing the top PR while those below stay open marks it closed and keeps following', async () => {
  const fx = await setup();
  fx.ghPr(13).state = 'CLOSED';
  assert.deepEqual(await poll(fx), []);
  const s = (await readStack(fx.dir))!;
  assert.deepEqual(s.prs.map((p) => p.state), ['ready', 'draft', 'closed']);
  assert.equal(s.followed, true);
  assert.deepEqual(calls(fx, 'editPr'), []);
  await fx.e.cleanup();
});

test('closing PR 2 posts the question once', async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(12).state = 'CLOSED';
  await poll(fx);
  await poll(fx);
  const asks = fx.gh.issues.get(`${fx.parent.repo}#5`)!.comments;
  assert.equal(asks.length, 1);
  assert.equal(
    asks[0]!.body,
    [
      `<!-- percolator:stack-closed run=${fx.parent.runId} pr=12 -->`,
      'PR #12 (part 2 of 4) was closed without merging. What should happen to the PRs above it (#13, #14)?',
      '',
      `- \`/percolator stack ${fx.parent.runId} drop\`: close #13, #14 and stop following the stack`,
      `- \`/percolator stack ${fx.parent.runId} replan\`: close #13, #14 and start a new run on this issue`,
      '',
      `Or locally: \`perc stack ${fx.parent.runId} drop|replan\`.`,
      '',
    ].join('\n'),
  );
  // when GitHub says it was posted, so an answer is compared with GitHub's clock
  assert.deepEqual((await readStack(fx.dir))!.closedAsk, { k: 2, number: 12, commentUrl: asks[0]!.url, at: asks[0]!.createdAt });
  assert.notEqual(asks[0]!.createdAt, NOW.toISOString());
  // an ask lost from stack.json (a crash after posting) is found by its marker, not posted again
  await writeStack(fx.dir, { ...(await readStack(fx.dir))!, closedAsk: undefined });
  await poll(fx);
  assert.equal(fx.gh.issues.get(`${fx.parent.repo}#5`)!.comments.length, 1);
  assert.equal((await readStack(fx.dir))!.closedAsk?.commentUrl, asks[0]!.url);
  await fx.e.cleanup();
});

test('a PR recorded closed that GitHub shows open again is restored, as a draft or ready per GitHub', async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(12).state = 'CLOSED';
  fx.ghPr(13).state = 'CLOSED';
  await poll(fx);
  assert.equal((await readStack(fx.dir))!.prs.find((p) => p.number === 12)!.state, 'closed');
  fx.ghPr(12).state = 'OPEN';
  fx.ghPr(12).draft = true;
  fx.ghPr(13).state = 'OPEN';
  fx.ghPr(13).draft = false;
  await poll(fx);
  const states = (await readStack(fx.dir))!.prs.map((p) => p.state);
  assert.deepEqual(states.slice(1, 3), ['draft', 'ready']);
  await fx.e.cleanup();
});

test('a merged PR stays merged whatever GitHub shows later', async () => {
  const fx = await setup({ n: 3 });
  fx.ghPr(11).state = 'MERGED';
  await poll(fx);
  assert.equal((await readStack(fx.dir))!.prs[0]!.state, 'merged');
  fx.ghPr(11).state = 'OPEN';
  await poll(fx);
  assert.equal((await readStack(fx.dir))!.prs[0]!.state, 'merged');
  await fx.e.cleanup();
});

test('perc delete --finished keeps the run of a stack whose closed PR was reopened', async () => {
  const fx = await setup({ n: 3 });
  const kept = `kept run ${fx.parent.runId}: its stack has open PRs (#11, #12, #13); perc delete ${fx.parent.runId} to delete it anyway`;
  const del = async (): Promise<string[]> => {
    const out: string[] = [];
    await deleteFinished(true, { ...fx.e.deps, out: (l: string) => void out.push(l) }, { stderr: () => {} });
    return out;
  };
  fx.ghPr(12).state = 'CLOSED';
  await poll(fx);
  assert.equal((await readStack(fx.dir))!.prs[1]!.state, 'closed');
  fx.ghPr(12).state = 'OPEN';
  await poll(fx);
  assert.ok((await del()).includes(kept));
  await fs.access(fx.dir);
  await fx.e.cleanup();
});

test('a closed PR that is reopened clears its question, and a later close asks anew without taking the old answer', async () => {
  const fx = await setup({ n: 4 });
  const comments = fx.gh.issues.get(`${fx.parent.repo}#5`)!.comments;
  fx.ghPr(12).state = 'CLOSED';
  await poll(fx);
  assert.equal(comments.length, 1);
  assert.equal((await readStack(fx.dir))!.closedAsk?.number, 12);
  // answered, then reopened before the watcher carried the answer out
  fx.gh.addComment(fx.parent.repo, 5, 'Owner', '/percolator stack drop');
  fx.ghPr(12).state = 'OPEN';
  await poll(fx);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.closedAsk, undefined);
  assert.equal(s.followed, true);
  assert.deepEqual(calls(fx, 'closePr'), []);
  // closed again: a fresh question, which the answer posted before the reopen does not answer
  fx.ghPr(12).state = 'CLOSED';
  await poll(fx);
  assert.equal(comments.length, 3);
  assert.match(comments[2]!.body, /^<!-- percolator:stack-closed run=\S+ pr=12 round=1 -->\nPR #12 \(part 2 of 4\) was closed/);
  assert.equal((await readStack(fx.dir))!.closedAsk?.commentUrl, comments[2]!.url);
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr'), []);
  fx.gh.addComment(fx.parent.repo, 5, 'Owner', '/percolator stack drop');
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr').map((a) => a[1]), [13, 14]);
  await fx.e.cleanup();
});

/** PR 2 closed and its question asked before the comments FakeGh makes (its clock starts 2026-01-01). */
async function asked(o: { repo?: boolean } = {}): Promise<Fx> {
  const fx = await setup({ prs: { 2: { state: 'closed' } }, ...o });
  fx.ghPr(12).state = 'CLOSED';
  await writeStack(fx.dir, { ...fx.stack, prs: (await readStack(fx.dir))!.prs, closedAsk: { k: 2, number: 12, at: '2025-12-31T00:00:00.000Z' } });
  return fx;
}

test('/percolator stack drop from an approver drops; from someone else is ignored', async () => {
  const fx = await asked();
  fx.gh.addComment(fx.parent.repo, 5, 'stranger', '/percolator stack drop');
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr'), []);
  assert.equal((await readStack(fx.dir))!.followed, true);

  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack drop');
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr').map((a) => a[1]), [13]);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, false);
  assert.equal(s.reason, 'dropped');
  assert.deepEqual(fx.logs, [`stack of run ${fx.parent.runId}: drop: closed #13; the stack of run ${fx.parent.runId} is no longer followed`]);
  await fx.e.cleanup();
});

/** A second completed stack on #5 (run `OTHER`, PRs #21 and #22), PR #21 closed and its question asked. */
const OTHER = 't5-20260304-050607-ef01';
async function otherAsked(fx: Fx): Promise<string> {
  await fakeRunDir(fx.e.home, { runId: OTHER, repoRoot: fx.e.root, configFile: fx.e.configFile });
  const dir = runDir(fx.e.home, OTHER);
  const branch = (k: number): string => `percolator/${OTHER}-l${k}`;
  const prs: StackPr[] = [1, 2].map((k) => ({
    k, title: `Other ${k}`, branch: branch(k), criteria: [], number: 20 + k, url: fx.url(20 + k), state: k === 1 ? 'closed' : 'draft', head: `other${k}`,
  }));
  await writeStack(dir, { ...fx.stack, parent: OTHER, prs, closedAsk: { k: 1, number: 21, at: '2025-12-31T00:00:00.000Z' } });
  await writeStackSeen(dir, { version: 1, at: '2026-12-01T00:00:00.000Z', prs: {}, issueState: 'OPEN', pending: [], seeded: true });
  for (const p of prs) {
    fx.gh.prs.push({
      number: p.number!, url: p.url!, repo: fx.parent.repo, base: p.k === 1 ? 'main' : branch(1), head: p.branch, title: p.title, body: '', draft: p.state === 'draft', headSha: p.head!,
    });
  }
  fx.ghPr(21).state = 'CLOSED';
  return dir;
}

test('a bare answer while two stacks on the ticket wait is taken by neither, for good; a named one by its stack only', async () => {
  const fx = await asked();
  const other = await otherAsked(fx);
  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack drop');
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr'), []);
  assert.deepEqual(fx.logs.sort(), [
    `stack of run ${fx.parent.runId}: /percolator stack drop on #5 names no run, and another stack waits for an answer there too; answer with /percolator stack ${fx.parent.runId} drop`,
    `stack of run ${OTHER}: /percolator stack drop on #5 names no run, and another stack waits for an answer there too; answer with /percolator stack ${OTHER} drop`,
  ]);
  fx.gh.addComment(fx.parent.repo, 5, 'owner', `/percolator stack ${OTHER} drop`);
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr').map((a) => a[1]), [22]);
  assert.equal((await readStack(other))!.reason, 'dropped');
  // the other question is gone, but the bare answer was ambiguous when given: it stays unanswered
  await poll(fx);
  assert.equal((await readStack(fx.dir))!.followed, true);
  fx.gh.addComment(fx.parent.repo, 5, 'owner', `/percolator stack ${fx.parent.runId} drop`);
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr').map((a) => a[1]), [22, 13]);
  await fx.e.cleanup();
});

test('an answer naming another run is not taken', async () => {
  const fx = await asked();
  fx.gh.addComment(fx.parent.repo, 5, 'owner', `/percolator stack ${OTHER} drop`);
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr'), []);
  assert.equal((await readStack(fx.dir))!.followed, true);
  await fx.e.cleanup();
});

test('an approver answer whose comment id parsed as 0 is taken when nothing was consumed', async () => {
  const fx = await asked();
  const c = fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack drop');
  c.id = 0;
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr').map((a) => a[1]), [13]);
  assert.equal((await readStack(fx.dir))!.reason, 'dropped');
  await fx.e.cleanup();
});

test('an answer that fails is logged and the stack keeps waiting', async () => {
  const fx = await asked();
  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack drop');
  fx.gh.fail('closePr', 'HTTP 502');
  await poll(fx);
  assert.deepEqual(fx.logs, [`stack of run ${fx.parent.runId}: gh closePr failed: HTTP 502`]);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, true);
  assert.equal(s.closedAsk?.k, 2);
  await fx.e.cleanup();
});

test('an onto-base answer is ignored like any other text; a drop after it is taken', async () => {
  const fx = await asked();
  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack onto-base');
  fx.gh.addComment(fx.parent.repo, 5, 'owner', `/percolator stack ${fx.parent.runId} onto-base`);
  await poll(fx);
  assert.deepEqual(fx.logs, []);
  assert.deepEqual(calls(fx, 'closePr'), []);
  const s0 = (await readStack(fx.dir))!;
  assert.equal(s0.followed, true);
  assert.equal(s0.closedAsk?.k, 2);

  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack drop');
  await poll(fx);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, false);
  assert.equal(s.reason, 'dropped');
  assert.equal(s.closedAsk, undefined);
  await fx.e.cleanup();
});

test('a newer answer supersedes an older one that keeps failing', async () => {
  const fx = await asked({ repo: true });
  // the replan cannot start (no config to start from), poll after poll
  await fs.rm(fx.e.configFile);
  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack replan');
  await poll(fx);
  await poll(fx);
  assert.equal(fx.logs.length, 2);
  assert.equal((await readStack(fx.dir))!.followed, true);

  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack drop');
  await poll(fx);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, false);
  assert.equal(s.reason, 'dropped');
  assert.deepEqual(calls(fx, 'closePr').map((a) => a[1]), [13]);
  await fx.e.cleanup();
});

test('the ticket closed by hand ends the stack', async () => {
  const fx = await setup();
  fx.gh.issues.get(`${fx.parent.repo}#5`)!.state = 'CLOSED';
  assert.deepEqual(await poll(fx), []);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, false);
  assert.equal(s.reason, 'ticket closed');
  assert.deepEqual(fx.logs, [`stack of run ${fx.parent.runId} ended: ticket closed`]);
  await fx.e.cleanup();
});

test('checks that failed before the watcher started are not acted on', async () => {
  const fx = await setup();
  failRun(fx, 2, 90);
  // even while a run blocks the PR, so it never fires once that run ends
  assert.deepEqual(await poll(fx, { first: true, live: true }), []);
  assert.deepEqual(fx.ledger.fired, { [`${fx.prefix}:checks_failed:#12:90`]: { runId: '', at: NOW.toISOString() } });
  assert.deepEqual(await poll(fx), []);
  await fx.e.cleanup();
});

test('a broken stack.json is logged once and skipped', async () => {
  const fx = await setup();
  await fs.writeFile(path.join(fx.dir, 'stack.json'), '{"version": 1, "prs": [');
  fx.gh.calls = [];
  const logged = new Set<string>();
  assert.deepEqual(await poll(fx, { logged }), []);
  assert.deepEqual(await poll(fx, { logged }), []);
  assert.deepEqual(fx.logs, [`${path.join(fx.dir, 'stack.json')} is not a valid stack file: prs; restore it or delete the run`]);
  assert.deepEqual(fx.gh.calls, []);
  await fx.e.cleanup();
});

test('a stack whose first poll failed still seeds the checks that failed before it', async () => {
  const fx = await setup();
  await fs.rm(path.join(fx.dir, 'stack-seen.json'));
  // the stack was opened before the watcher started
  const watchStarted = new Date(Date.parse(fx.stack.openedAt!) + 60_000);
  failRun(fx, 2, 90);
  fx.gh.fail('failedRuns', 'HTTP 502');
  assert.deepEqual(await poll(fx, { first: true, watchStarted }), []);
  fx.gh.heal('failedRuns');
  // the repo's next poll is not its first, but this stack's is
  assert.deepEqual(await poll(fx, { watchStarted }), []);
  assert.deepEqual(fx.ledger.fired, { [`${fx.prefix}:checks_failed:#12:90`]: { runId: '', at: NOW.toISOString() } });
  assert.equal((await readStackSeen(fx.dir))!.seeded, true);
  // a failure after that fires
  failRun(fx, 2, 91);
  assert.deepEqual((await poll(fx, { watchStarted })).map((f) => f.key), [`${fx.prefix}:checks_failed:#12:91`]);
  await fx.e.cleanup();
});

test('a stack opened while the watcher runs fires for checks that failed before its first poll', async () => {
  const fx = await setup();
  await fs.rm(path.join(fx.dir, 'stack-seen.json'));
  failRun(fx, 2, 90);
  const firings = await poll(fx, { watchStarted: new Date(Date.parse(fx.stack.openedAt!) - 3_600_000) });
  assert.deepEqual(firings.map((f) => f.key), [`${fx.prefix}:checks_failed:#12:90`]);
  assert.equal((await readStackSeen(fx.dir))!.seeded, true);
  await fx.e.cleanup();
});

test('closing PR 2 without stack.on.closed: ask stops following the stack and asks nothing', async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(12).state = 'CLOSED';
  assert.deepEqual(await poll(fx, { spec: spec({ merged: 'stack-restack' }) }), []);
  assert.equal(fx.gh.issues.get(`${fx.parent.repo}#5`)!.comments.length, 0);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, false);
  assert.equal(s.reason, 'closed');
  assert.equal(s.closedAsk, undefined);
  assert.deepEqual(calls(fx, 'closePr'), []);
  assert.deepEqual(fx.logs, [`stack of run ${fx.parent.runId} ended: closed`]);
  await fx.e.cleanup();
});

test('a stack opened before the watcher started stays old when its stack.json is rewritten after', async () => {
  const fx = await setup();
  await fs.rm(path.join(fx.dir, 'stack-seen.json'));
  const watchStarted = new Date(Date.now() - 60_000);
  // opened long before; the file itself was (re)written after the watcher started
  await writeStack(fx.dir, { ...fx.stack, openedAt: '2026-01-01T00:00:00.000Z' });
  failRun(fx, 2, 90);
  fx.gh.fail('failedRuns', 'HTTP 502');
  assert.deepEqual(await poll(fx, { first: true, watchStarted }), []);
  fx.gh.heal('failedRuns');
  assert.deepEqual(await poll(fx, { watchStarted }), []);
  assert.deepEqual(fx.ledger.fired, { [`${fx.prefix}:checks_failed:#12:90`]: { runId: '', at: NOW.toISOString() } });
  await fx.e.cleanup();
});

test('a stack whose openedAt is after the watcher started fires for earlier failures', async () => {
  const fx = await setup();
  await fs.rm(path.join(fx.dir, 'stack-seen.json'));
  const watchStarted = new Date(Date.now() + 60_000);
  await writeStack(fx.dir, { ...fx.stack, openedAt: new Date(watchStarted.getTime() + 1000).toISOString() });
  failRun(fx, 2, 90);
  assert.deepEqual((await poll(fx, { watchStarted })).map((f) => f.key), [`${fx.prefix}:checks_failed:#12:90`]);
  await fx.e.cleanup();
});

test('a replan answer waits while a run waits at a promote gate on the ticket, then goes ahead', async () => {
  // replan starts a run of the pipeline: prepareRun needs the repo
  const fx = await asked({ repo: true });
  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack replan');
  // only a promote gate for another PR is live: events go on, but a new run of the pipeline would be refused
  await poll(fx, { live: true, blocking: (pr) => pr === 99 });
  assert.deepEqual(calls(fx, 'closePr'), []);
  assert.deepEqual(fx.logs, []);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, true);
  assert.equal(s.closedAsk?.k, 2);
  await poll(fx);
  assert.deepEqual(calls(fx, 'closePr').map((a) => a[1]), [13]);
  assert.equal((await readStack(fx.dir))!.reason, 'replanned');
  await fx.e.cleanup();
});

test('a replan answer whose run was prepared but not launched launches it, though that run is live on the ticket', async () => {
  const fx = await asked();
  const id = 't5-20260304-050607-be11';
  await fakeRunDir(fx.e.home, { runId: id, repoRoot: fx.e.root, configFile: fx.e.configFile }, 'running');
  const s0 = (await readStack(fx.dir))!;
  await writeStack(fx.dir, { ...s0, closedAsk: { ...s0.closedAsk!, replan: id } });
  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack replan');
  await poll(fx, { live: true });
  assert.deepEqual(fx.logs, [`stack of run ${fx.parent.runId}: replan: started run ${id}`]);
  assert.deepEqual(calls(fx, 'closePr').map((a) => a[1]), [13]);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.reason, 'replanned');
  assert.equal(s.closedAsk, undefined);
  await fx.e.cleanup();
});

test('a failed check already in the ledger, seeded or fired, is left out of the pending list', async () => {
  const fx = await setup();
  failRun(fx, 2, 73);
  failRun(fx, 3, 74);
  failRun(fx, 3, 75);
  fx.ledger.fired[`${fx.prefix}:checks_failed:#12:73`] = { runId: '', at: NOW.toISOString() };
  fx.ledger.fired[`${fx.prefix}:checks_failed:#13:74`] = { runId: 'finished-run', at: NOW.toISOString(), prepared: true };
  const firings = await poll(fx);
  assert.deepEqual(firings.map((f) => f.key), [`${fx.prefix}:checks_failed:#13:75`]);
  assert.deepEqual((await readStackSeen(fx.dir))!.pending.map((p) => `${p.event} #${p.number}`), ['checks_failed #13']);
  await fx.e.cleanup();
});

test('a state event whose start failed before its run existed fires again on a later poll', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  const key = mergedKey(fx);
  // fired, never prepared: prepareRun threw before the run dir was written
  fx.ledger.fired[key] = { runId: 'never-started', at: NOW.toISOString() };
  const firings = await poll(fx, { gone: new Set(['never-started']) });
  assert.deepEqual(firings.map((f) => f.key), [key]);
  // a failed check is not retried that way: it fires once
  const fx2 = await setup();
  failRun(fx2, 2, 76);
  fx2.ledger.fired[`${fx2.prefix}:checks_failed:#12:76`] = { runId: 'never-started', at: NOW.toISOString() };
  assert.deepEqual(await poll(fx2, { gone: new Set(['never-started']) }), []);
  await fx.e.cleanup();
  await fx2.e.cleanup();
});

test('a state event whose start keeps failing retries under one key, one ledger entry', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  const key = mergedKey(fx);
  const gone = new Set<string>();
  for (let i = 1; i <= 4; i++) {
    const firings = await poll(fx, { gone });
    assert.deepEqual(firings.map((f) => f.key), [key], `poll ${i}`);
    // each start fails before its run dir exists, as with Herdr closed
    const fired = await fire(fx.e.home, fx.ledger, firings[0]!, async () => { throw new Error('herdr is closed'); }, () => `try-${i}`);
    assert.deepEqual(fired, { runId: `try-${i}`, error: 'herdr is closed' });
    gone.add(`try-${i}`);
    assert.deepEqual(Object.keys(fx.ledger.fired), [key], `poll ${i}`);
  }
  await fx.e.cleanup();
});

test('the watcher records a PR it saw merged in stack.json, once', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  await poll(fx);
  assert.equal((await readStack(fx.dir))!.prs[0]!.state, 'merged');
  const before = await fs.readFile(path.join(fx.dir, 'stack.json'), 'utf8');
  const mtime = (await fs.stat(path.join(fx.dir, 'stack.json'))).mtimeMs;
  await poll(fx);
  assert.equal(await fs.readFile(path.join(fx.dir, 'stack.json'), 'utf8'), before);
  assert.equal((await fs.stat(path.join(fx.dir, 'stack.json'))).mtimeMs, mtime);
  await fx.e.cleanup();
});

test('the watcher records a PR closed below open ones in stack.json', async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(12).state = 'CLOSED';
  await poll(fx);
  assert.equal((await readStack(fx.dir))!.prs[1]!.state, 'closed');
  await fx.e.cleanup();
});

test('a top PR closed while the stack waits for an answer is left to mark-closed, not recorded directly', async () => {
  const fx = await asked();
  fx.ghPr(13).state = 'CLOSED';
  await poll(fx);
  // wait-closed returned early: no mark-closed ran, so the file must not already say closed
  assert.equal((await readStack(fx.dir))!.prs[2]!.state, 'draft');
  await fx.e.cleanup();
});

end();
