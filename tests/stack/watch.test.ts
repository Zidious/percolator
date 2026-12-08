import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { PipelineSpec } from '../../src/config/pipelines.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { deleteFinished } from '../../src/run/delete.ts';
import { readStack, readStackSeen, writePrDescription, writeStack, writeStackSeen } from '../../src/stack/file.ts';
import type { StackFile, StackPr } from '../../src/stack/file.ts';
import { pollStacks } from '../../src/stack/watch.ts';
import { fire } from '../../src/watch/ledger.ts';
import type { Ledger } from '../../src/watch/ledger.ts';
import type { Firing } from '../../src/watch/poll.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { boardCard, FakeGh } from '../helpers/fake-gh.ts';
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
 * A completed parent run of feature on #5 whose stack has `n` PRs #11… (PR k is #10+k on branch …-p<k>), each
 * open on GitHub as recorded (PR 1 ready on main, the rest drafts on the PR below, each built on the head below).
 * No git behind it (FakeStackGit answers), unless `repo`: a real repo, for an answer that starts a run.
 */
async function setup(o: { n?: number; prs?: Record<number, Partial<StackPr>>; repo?: boolean } = {}): Promise<Fx> {
  const gh = new FakeGh({ readFile: (f) => readFileSync(f, 'utf8') });
  const e = o.repo === true ? await setupRunEnv({ extra: STACKING, gh }) : await fakeRunEnv({ extra: STACKING, gh });
  const parent = await fakeRunDir(e.home, { repoRoot: e.root, configFile: e.configFile });
  const dir = runDir(e.home, parent.runId);
  const branch = (k: number): string => `percolator/${parent.runId}-p${k}`;
  const url = (n: number): string => `https://github.com/o/r/pull/${n}`;
  const pr = (k: number): StackPr => ({
    k,
    title: `Part ${k}`,
    runId: `${parent.runId}-p${k}`,
    branch: branch(k),
    base: k === 1 ? 'main' : branch(k - 1),
    end: String(k).repeat(7),
    number: 10 + k,
    url: url(10 + k),
    state: k === 1 ? 'ready' : 'draft',
    onto: k === 1 ? 'base0' : `head${k - 1}`,
    head: `head${k}`,
    ...o.prs?.[k],
  });
  const n = o.n ?? 3;
  const stack: StackFile = {
    version: 1,
    parent: parent.runId,
    pipeline: 'feature',
    ticket: parent.ticket!,
    issue: 5,
    repo: parent.repo,
    base: 'main',
    prs: Array.from({ length: n }, (_, i) => pr(i + 1)),
    followed: true,
  };
  await writeStack(dir, stack);
  // a stack the watcher already polled once: its failed checks are no longer seeded
  await writeStackSeen(dir, { version: 1, at: '2026-12-01T00:00:00.000Z', prs: {}, issueState: 'OPEN', pending: [], seeded: true });
  gh.addIssue(parent.repo, 5);
  for (const p of stack.prs) {
    gh.prs.push({
      number: p.number!, url: p.url!, repo: parent.repo, base: p.base, head: p.branch, title: p.title, body: '', draft: p.state === 'draft', headSha: p.head!,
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

/** PR 1 merged and PR 2 restacked onto main: the bottom of the stack is PR 2, its promote asked by `promoteRun`. */
async function promoteWaiting(promoteRun = 'promote-run'): Promise<Fx> {
  const fx = await setup({ prs: { 1: { state: 'merged' }, 2: { base: 'main', promote: 'asked', promoteRun } } });
  fx.ghPr(11).state = 'MERGED';
  fx.ghPr(12).base = 'main';
  return fx;
}

test('squash-merging PR 1 starts stack-restack for PR 2 on the ticket', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  const firings = await poll(fx);
  assert.deepEqual(firings, [
    {
      key: `${fx.prefix}:merged:#12:main`,
      pipeline: 'stack-restack',
      ticket: fx.parent.ticket,
      inputs: { pr: fx.url(12) },
      trigger: { kind: 'stack', detail: 'merged #12' },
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

test("a run waiting at PR 2's promote gate does not stop an event for PR 3", async () => {
  const fx = await promoteWaiting();
  failRun(fx, 3, 70);
  const firings = await poll(fx, { live: true, blocking: (pr) => pr === 12 });
  assert.deepEqual(firings, [
    {
      key: `${fx.prefix}:checks_failed:#13:70`,
      pipeline: 'stack-checks',
      ticket: fx.parent.ticket,
      inputs: { pr: fx.url(13) },
      trigger: { kind: 'stack', detail: 'checks_failed #13' },
    },
  ]);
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
    [`${fx.prefix}:promote:#12:gone-run`, 'stack-restack', 'promote #12'],
  ]);
  await fx.e.cleanup();
});

test('a merged event whose run was deleted while it still holds fires again', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  const key = `${fx.prefix}:merged:#12:main`;
  fx.ledger.fired[key] = { runId: 'deleted-run', at: NOW.toISOString(), prepared: true };
  const firings = await poll(fx, { gone: new Set(['deleted-run']) });
  assert.deepEqual(firings.map((f) => f.key), [key]);
  await fx.e.cleanup();
});

test('an event whose run is live is left out of the pending list', async () => {
  const fx = await setup();
  fx.ghPr(11).state = 'MERGED';
  const run = await fakeRunDir(fx.e.home, { runId: 't5-20260304-050607-ef01', repoRoot: fx.e.root, configFile: fx.e.configFile }, 'running');
  fx.ledger.fired[`${fx.prefix}:merged:#12:main`] = { runId: run.runId, at: NOW.toISOString(), prepared: true };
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

test("PR 3 merged into PR 2's branch folds the stack and renumbers", async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(13).state = 'MERGED';
  fx.ghPr(12).headSha = 'head2-with-3';
  for (const n of [11, 12, 14]) await writePrDescription(fx.dir, n, `What #${n} does.\n`);
  assert.deepEqual(await poll(fx), []);
  const s = (await readStack(fx.dir))!;
  assert.deepEqual(s.prs.map((p) => [p.k, p.number, p.base]), [
    [1, 11, 'main'],
    [2, 12, fx.stack.prs[0]!.branch],
    [3, 14, fx.stack.prs[1]!.branch],
  ]);
  assert.equal(s.prs[1]!.head, 'head2-with-3');
  assert.deepEqual(calls(fx, 'retargetPr'), [[fx.parent.repo, 14, fx.stack.prs[1]!.branch]]);
  assert.deepEqual(calls(fx, 'editPr').map((a) => a[1]), [11, 12, 14]);
  assert.equal(
    fx.ghPr(14).body,
    [
      'Part 3 of 3 · Closes #5',
      '',
      '**Stack**',
      `1. Part 1 (${fx.url(11)})`,
      `2. Part 2 (${fx.url(12)})`,
      '3. **Part 4 (this PR)**',
      '',
      'What #14 does.',
      '',
      `<!-- percolator:stack run=${fx.parent.runId} k=3 n=3 -->`,
      '',
    ].join('\n'),
  );
  assert.match(fx.ghPr(11).body, /^Part 1 of 3 · Ref #5\n[\s\S]*What #11 does\.\n\n<!-- percolator:stack run=\S+ k=1 n=3 -->\n$/);
  // the next poll finds nothing left to fold
  fx.gh.calls = [];
  await poll(fx);
  assert.deepEqual(calls(fx, 'retargetPr'), []);
  assert.equal((await readStack(fx.dir))!.prs.length, 3);
  await fx.e.cleanup();
});

test('a fold waits while any run on the ticket is live', async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(13).state = 'MERGED';
  assert.deepEqual(await poll(fx, { live: true, blocking: () => false }), []);
  assert.equal((await readStack(fx.dir))!.prs.length, 4);
  assert.deepEqual(calls(fx, 'retargetPr'), []);
  assert.deepEqual(calls(fx, 'editPr'), []);
  await fx.e.cleanup();
});

test('closing the top PR while those below stay open marks it closed and keeps following', async () => {
  const fx = await setup();
  fx.ghPr(13).state = 'CLOSED';
  assert.deepEqual(await poll(fx), []);
  const s = (await readStack(fx.dir))!;
  assert.deepEqual(s.prs.map((p) => p.state), ['ready', 'draft', 'closed']);
  assert.equal(s.followed, true);
  assert.deepEqual(calls(fx, 'editPr').map((a) => a[1]), [11, 12]);
  assert.match(fx.ghPr(12).body, /^Part 2 of 3 · Ref #5\n/);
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
      `- \`/percolator stack ${fx.parent.runId} onto-base\`: move #13 onto main without #12's commits, and carry on`,
      `- \`/percolator stack ${fx.parent.runId} drop\`: close #13, #14 and stop following the stack`,
      `- \`/percolator stack ${fx.parent.runId} replan\`: close #13, #14 and start a new run on this issue`,
      '',
      `Or locally: \`perc stack ${fx.parent.runId} onto-base|drop|replan\`.`,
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

test('a different PR closed at the same position after a fold is asked about anew', async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(12).state = 'CLOSED';
  await poll(fx);
  const comments = fx.gh.issues.get(`${fx.parent.repo}#5`)!.comments;
  assert.equal(comments.length, 1);
  // answered and carried out; a fold since renumbered the PRs, so #13 now sits at k=2
  const s = (await readStack(fx.dir))!;
  const prs = s.prs.filter((p) => p.number !== 12).map((p, i) => ({ ...p, k: i + 1 }));
  await writeStack(fx.dir, { ...s, prs, closedAsk: undefined });
  fx.ghPr(13).state = 'CLOSED';
  await poll(fx);
  assert.equal(comments.length, 2);
  assert.match(comments[1]!.body, /^<!-- percolator:stack-closed run=\S+ pr=13 -->\nPR #13 \(part 2 of 3\) was closed/);
  assert.equal((await readStack(fx.dir))!.closedAsk?.number, 13);
  assert.equal((await readStack(fx.dir))!.closedAsk?.commentUrl, comments[1]!.url);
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
  const branch = (k: number): string => `percolator/${OTHER}-p${k}`;
  const prs: StackPr[] = [1, 2].map((k) => ({
    k, title: `Other ${k}`, runId: `${OTHER}-p${k}`, branch: branch(k), base: k === 1 ? 'main' : branch(1), end: String(k).repeat(7),
    number: 20 + k, url: fx.url(20 + k), state: k === 1 ? 'closed' : 'draft', onto: k === 1 ? 'base0' : 'other1', head: `other${k}`,
  }));
  await writeStack(dir, { ...fx.stack, parent: OTHER, prs, closedAsk: { k: 1, number: 21, at: '2025-12-31T00:00:00.000Z' } });
  await writeStackSeen(dir, { version: 1, at: '2026-12-01T00:00:00.000Z', prs: {}, issueState: 'OPEN', pending: [], seeded: true });
  for (const p of prs) {
    fx.gh.prs.push({ number: p.number!, url: p.url!, repo: fx.parent.repo, base: p.base, head: p.branch, title: p.title, body: '', draft: p.state === 'draft', headSha: p.head! });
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

test('an answer that cannot be carried out is read once; a corrected answer after it is taken', async () => {
  const fx = await asked();
  // no PR above #12 is still open, so onto-base has nothing to move
  const s0 = (await readStack(fx.dir))!;
  await writeStack(fx.dir, { ...s0, prs: s0.prs.map((p) => (p.k === 3 ? { ...p, dropped: true as const } : p)) });
  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack onto-base');
  await poll(fx);
  const refusal = `the stack of run ${fx.parent.runId} has no open PR above #12 to move; perc status ${fx.parent.runId} shows it`;
  assert.deepEqual(fx.logs, [`stack of run ${fx.parent.runId}: onto-base: ${refusal}; answer again with another command on #5`]);
  assert.equal((await readStack(fx.dir))!.followed, true);
  // the same answer is not read again on the next polls
  await poll(fx);
  assert.equal(fx.logs.length, 1);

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

test('a fold whose retarget failed is repaired on the next poll', async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(13).state = 'MERGED';
  for (const n of [11, 12, 14]) await writePrDescription(fx.dir, n, `What #${n} does.\n`);
  fx.gh.fail('retargetPr', 'HTTP 502');
  await poll(fx);
  assert.deepEqual(fx.logs, [`stack of run ${fx.parent.runId}: gh retargetPr failed: HTTP 502`]);
  assert.deepEqual((await readStack(fx.dir))!.repair, { retarget: [{ number: 14, base: fx.stack.prs[1]!.branch }], render: true });
  // still owed while a run on the ticket is live
  fx.gh.heal('retargetPr');
  fx.gh.calls = [];
  await poll(fx, { live: true, blocking: () => false });
  assert.deepEqual(calls(fx, 'retargetPr'), []);
  await poll(fx);
  assert.deepEqual(calls(fx, 'retargetPr'), [[fx.parent.repo, 14, fx.stack.prs[1]!.branch]]);
  assert.deepEqual(calls(fx, 'editPr').map((a) => a[1]), [11, 12, 14]);
  assert.match(fx.ghPr(14).body, /^Part 3 of 3 · Closes #5\n/);
  assert.equal((await readStack(fx.dir))!.repair, undefined);
  // once repaired, nothing is owed
  fx.gh.calls = [];
  await poll(fx);
  assert.deepEqual(calls(fx, 'retargetPr'), []);
  assert.deepEqual(calls(fx, 'editPr'), []);
  await fx.e.cleanup();
});

test('a closed top PR whose bodies failed to render is rendered on the next poll', async () => {
  const fx = await setup();
  fx.ghPr(13).state = 'CLOSED';
  fx.gh.fail('editPr', 'HTTP 502');
  await poll(fx);
  assert.deepEqual(fx.logs, [`stack of run ${fx.parent.runId}: gh editPr failed: HTTP 502`]);
  assert.deepEqual((await readStack(fx.dir))!.repair, { render: true });
  fx.gh.heal('editPr');
  fx.gh.calls = [];
  await poll(fx);
  assert.deepEqual(calls(fx, 'editPr').map((a) => a[1]), [11, 12]);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.repair, undefined);
  assert.deepEqual(s.prs.map((p) => p.state), ['ready', 'draft', 'closed']);
  await fx.e.cleanup();
});

test('a stack whose first poll failed still seeds the checks that failed before it', async () => {
  const fx = await setup();
  await fs.rm(path.join(fx.dir, 'stack-seen.json'));
  // the stack was cut before the watcher started
  const watchStarted = new Date(Date.now() + 60_000);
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

test('a stack cut while the watcher runs fires for checks that failed before its first poll', async () => {
  const fx = await setup();
  await fs.rm(path.join(fx.dir, 'stack-seen.json'));
  failRun(fx, 2, 90);
  const firings = await poll(fx, { watchStarted: new Date(Date.now() - 3_600_000) });
  assert.deepEqual(firings.map((f) => f.key), [`${fx.prefix}:checks_failed:#12:90`]);
  assert.equal((await readStackSeen(fx.dir))!.seeded, true);
  await fx.e.cleanup();
});

test('a leftover repair that keeps failing is logged once and the stack still moves on', async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(13).state = 'MERGED';
  fx.gh.fail('retargetPr', 'HTTP 422');
  const logged = new Set<string>();
  await poll(fx, { logged });
  await poll(fx, { logged });
  fx.gh.issues.get(`${fx.parent.repo}#5`)!.state = 'CLOSED';
  await poll(fx, { logged });
  assert.deepEqual(fx.logs, [
    `stack of run ${fx.parent.runId}: gh retargetPr failed: HTTP 422`,
    `stack of run ${fx.parent.runId}: repair failed: gh retargetPr failed: HTTP 422`,
    `stack of run ${fx.parent.runId} ended: ticket closed`,
  ]);
  assert.equal((await readStack(fx.dir))!.followed, false);
  await fx.e.cleanup();
});

test('a repair drops a retarget whose PR is no longer open or no longer wants that base', async () => {
  const fx = await setup();
  fx.ghPr(13).state = 'CLOSED';
  // #13 is closed now; #12 is recorded on PR 1's branch, not on 'elsewhere'
  await writeStack(fx.dir, { ...fx.stack, repair: { retarget: [{ number: 13, base: fx.stack.prs[1]!.branch }, { number: 12, base: 'elsewhere' }] } });
  await poll(fx);
  assert.deepEqual(calls(fx, 'retargetPr'), []);
  assert.equal((await readStack(fx.dir))!.repair, undefined);
  await fx.e.cleanup();
});

test('a PR marked closed while a run is live renders now and leaves the owed retargets for later', async () => {
  const fx = await setup();
  fx.ghPr(13).state = 'CLOSED';
  const owed = { number: 12, base: fx.stack.prs[0]!.branch };
  await writeStack(fx.dir, { ...fx.stack, repair: { retarget: [owed] } });
  await poll(fx, { live: true, blocking: () => false });
  assert.deepEqual(calls(fx, 'retargetPr'), []);
  assert.deepEqual(calls(fx, 'editPr').map((a) => a[1]), [11, 12]);
  const s = (await readStack(fx.dir))!;
  assert.equal(s.prs[2]!.state, 'closed');
  assert.deepEqual(s.repair, { retarget: [owed] });
  await poll(fx);
  assert.deepEqual(calls(fx, 'retargetPr'), [[fx.parent.repo, 12, owed.base]]);
  assert.equal((await readStack(fx.dir))!.repair, undefined);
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

test('a stack cut before the watcher started stays old when its stack.json is rewritten after', async () => {
  const fx = await setup();
  await fs.rm(path.join(fx.dir, 'stack-seen.json'));
  const watchStarted = new Date(Date.now() - 60_000);
  // cut long before; the file itself was (re)written after the watcher started
  await writeStack(fx.dir, { ...fx.stack, cutAt: '2026-01-01T00:00:00.000Z' });
  failRun(fx, 2, 90);
  fx.gh.fail('failedRuns', 'HTTP 502');
  assert.deepEqual(await poll(fx, { first: true, watchStarted }), []);
  fx.gh.heal('failedRuns');
  assert.deepEqual(await poll(fx, { watchStarted }), []);
  assert.deepEqual(fx.ledger.fired, { [`${fx.prefix}:checks_failed:#12:90`]: { runId: '', at: NOW.toISOString() } });
  await fx.e.cleanup();
});

test('a stack whose cutAt is after the watcher started fires for earlier failures', async () => {
  const fx = await setup();
  await fs.rm(path.join(fx.dir, 'stack-seen.json'));
  const watchStarted = new Date(Date.now() + 60_000);
  await writeStack(fx.dir, { ...fx.stack, cutAt: new Date(watchStarted.getTime() + 1000).toISOString() });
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
  const key = `${fx.prefix}:merged:#12:main`;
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
  const key = `${fx.prefix}:merged:#12:main`;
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

test('a fold while a closed-PR question waits renumbers it, so onto-base drops the closed PR', async () => {
  const fx = await setup({ n: 4 });
  fx.ghPr(13).state = 'CLOSED';
  await poll(fx);
  assert.equal((await readStack(fx.dir))!.closedAsk?.k, 3);
  // #12 merged into #11's branch while the question waits: #13 moves to k=2, #14 to k=3
  fx.ghPr(12).state = 'MERGED';
  fx.ghPr(11).headSha = 'head1-with-2';
  await poll(fx);
  const folded = (await readStack(fx.dir))!;
  assert.deepEqual(folded.prs.map((p) => [p.k, p.number]), [[1, 11], [2, 13], [3, 14]]);
  assert.equal(folded.closedAsk?.k, 2);
  fx.gh.addComment(fx.parent.repo, 5, 'owner', '/percolator stack onto-base');
  await poll(fx);
  const s = (await readStack(fx.dir))!;
  assert.deepEqual(s.prs.map((p) => [p.number, p.dropped === true]), [[11, false], [13, true], [14, false]]);
  assert.equal(s.closedAsk, undefined);
  await fx.e.cleanup();
});

const boardSpec = (): PipelineSpec => ({ ...spec(), board: {} }) as PipelineSpec;
const onBoard = (fx: Fx, at = 'Has PR'): void => {
  fx.gh.boards.set(`${fx.parent.repo}#5`, [boardCard({ id: 'P1', title: 'Roadmap', columns: ['Todo', 'In Progress', 'Has PR', 'Done'], at })]);
};
const mergeAll = (fx: Fx): void => {
  for (const p of fx.stack.prs) fx.ghPr(p.number!).state = 'MERGED';
};

test('a merged stack moves the card to Done once', async () => {
  const fx = await setup({ n: 2 });
  onBoard(fx);
  mergeAll(fx);
  await poll(fx, { spec: boardSpec() });
  const s = (await readStack(fx.dir))!;
  assert.equal(s.followed, false);
  assert.equal(s.reason, 'merged');
  assert.equal(calls(fx, 'setBoardColumn').length, 1);
  const saved = JSON.parse(readFileSync(path.join(fx.dir, 'board.json'), 'utf8'));
  assert.equal(saved.boards.P1.column, 'Done');
  await fx.e.cleanup();
});

test('a merged stack moves the card once, again a no-op', async () => {
  const fx = await setup({ n: 2 });
  onBoard(fx);
  mergeAll(fx);
  await poll(fx, { spec: boardSpec() });
  await writeStack(fx.dir, { ...(await readStack(fx.dir))!, followed: true });
  await poll(fx, { spec: boardSpec() });
  assert.equal((await readStack(fx.dir))!.followed, false);
  assert.equal(calls(fx, 'setBoardColumn').length, 1);
  await fx.e.cleanup();
});

test('a stack that ends closed moves no card', async () => {
  const fx = await setup({ n: 1 });
  onBoard(fx);
  fx.ghPr(11).state = 'CLOSED';
  await poll(fx, { spec: boardSpec(), });
  assert.equal(calls(fx, 'issueBoards').length, 0);
  await fx.e.cleanup();
});

test('a stack whose ticket closed moves no card', async () => {
  const fx = await setup();
  onBoard(fx);
  fx.gh.issues.get(`${fx.parent.repo}#5`)!.state = 'CLOSED';
  await poll(fx, { spec: boardSpec() });
  assert.equal((await readStack(fx.dir))!.reason, 'ticket closed');
  assert.equal(calls(fx, 'issueBoards').length, 0);
  await fx.e.cleanup();
});

test('a merged stack with a failing gh still ends and warns', async () => {
  const fx = await setup({ n: 2 });
  onBoard(fx);
  mergeAll(fx);
  fx.gh.fail('setBoardColumn', 'HTTP 502');
  await poll(fx, { spec: boardSpec() });
  assert.equal((await readStack(fx.dir))!.followed, false);
  assert.ok(fx.logs.some((l) => l.startsWith(`stack of run ${fx.parent.runId}: board: could not move the card on `)), fx.logs.join('\n'));
  const saved = JSON.parse(readFileSync(path.join(fx.dir, 'board.json'), 'utf8'));
  assert.equal(saved.warnings.merged.length, 1);
  await fx.e.cleanup();
});

test('a merged stack of a pipeline without board makes no board call', async () => {
  const fx = await setup({ n: 2 });
  onBoard(fx);
  mergeAll(fx);
  await poll(fx);
  assert.equal((await readStack(fx.dir))!.reason, 'merged');
  assert.equal(calls(fx, 'issueBoards').length, 0);
  await fx.e.cleanup();
});

end();
