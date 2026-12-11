import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeOutcome, RunContext } from '../../src/engine/runtime.ts';
import type { Step } from '../../src/graph/build.ts';
import type { StepHandler } from '../../src/runtime/herdr-runtime.ts';
import { updateStackPr } from '../../src/stack/file.ts';
import { stackPromote } from '../../src/stack/promote.ts';
import { githubGate } from '../../src/tracker/gate.ts';
import { readWaiting, writeDecision } from '../../src/tracker/gate-store.ts';
import { stepDir } from '../../src/workspace/run-dir.ts';
import { EVENT, REPO, stackFixture } from '../helpers/stack-fixture.ts';
import type { StackFx } from '../helpers/stack-fixture.ts';

const OWNER = 'owner';
const step = { id: 'promote', def: { builtin: 'stack.promote' } } as unknown as Step;
const ctx = { state: { history: [] }, graph: { steps: [step] }, previousOutputs: {} } as unknown as RunContext;
const promoteFile = (fx: StackFx) => path.join(fx.eventDir, 'stack-promote.json');
const exists = (p: string) => fs.access(p).then(() => true, () => false);
const ghCalls = (fx: StackFx, method: string): unknown[][] => fx.gh.calls.filter((c) => c.method === method).map((c) => c.args);

/** PR 1 merged and PR 2 restacked onto main: PR 2 is the bottom draft. */
function bottom2(fx: StackFx): void {
  fx.gh.prs[0]!.state = 'MERGED';
  fx.gh.prs[1]!.base = 'main';
}

/** The event run is on issue 5; `onSleep(n)` runs before the gate's n-th sleep resolves. */
async function withIssue(fx: StackFx): Promise<void> {
  await fs.writeFile(path.join(fx.eventDir, 'issue.json'), JSON.stringify({ repo: REPO, number: 5, title: 'T', url: `https://${REPO}/issues/5` }));
  fx.gh.addIssue(REPO, 5);
}

function promoteOf(fx: StackFx, k: number, promote: 'ask' | 'auto', onSleep: (n: number) => Promise<void> | void = () => {}): StepHandler {
  let n = 0;
  let t = 0;
  const gate = githubGate({
    gh: fx.gh,
    runDir: fx.eventDir,
    runId: EVENT,
    approvers: [OWNER],
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      // a gate that never decides fails the test instead of hanging it
      if (n > 100) throw new Error('the gate never decided');
      await onSleep(++n);
    },
  });
  const o = fx.opts(k);
  return stackPromote({ gh: fx.gh, gate, home: fx.home, runDir: fx.eventDir, repo: o.repo, inputs: o.inputs, runId: EVENT, promote: () => promote });
}

async function run(fx: StackFx, h: StepHandler): Promise<{ outcome: NodeOutcome; read(key: string): Promise<string>; sd: string }> {
  const sd = stepDir(fx.eventDir, step.id, 1);
  const outputsDir = path.join(sd, 'outputs');
  const outcome = await h(step, ctx, { stepDir: sd, outputsDir });
  return { outcome, sd, read: (key) => fs.readFile(path.join(outputsDir, `${key}.md`), 'utf8') };
}

test('auto readies the bottom draft', async () => {
  const fx = await stackFixture();
  try {
    bottom2(fx);
    const r = await run(fx, promoteOf(fx, 2, 'auto'));
    assert.equal(r.outcome.status, 'pass');
    assert.equal(await r.read('promoted'), 'PR #12 is ready for review\n');
    assert.deepEqual(ghCalls(fx, 'readyPr'), [[REPO, 12]]);
    assert.equal(fx.gh.prs[1]!.draft, false);
    const pr = (await fx.stack()).prs[1]!;
    assert.deepEqual({ state: pr.state, promote: pr.promote }, { state: 'ready', promote: 'approved' });
    assert.equal(ghCalls(fx, 'comment').length, 0);
  } finally {
    await fx.cleanup();
  }
});

test('ask posts a gate on the ticket and readies the PR once approved', async () => {
  const fx = await stackFixture();
  try {
    bottom2(fx);
    await withIssue(fx);
    const h = promoteOf(fx, 2, 'ask', (n) => {
      if (n === 1) {
        assert.deepEqual(ghCalls(fx, 'readyPr'), []);
        assert.equal(ghCalls(fx, 'comment').length, 1);
        fx.gh.addComment(REPO, 5, OWNER, '/percolator approve');
      }
    });
    const r = await run(fx, h);
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(ghCalls(fx, 'comment')[0]!.slice(0, 2), [REPO, 5]);
    assert.deepEqual(ghCalls(fx, 'readyPr'), [[REPO, 12]]);
    const url = fx.gh.issues.get(`${REPO}#5`)!.comments.at(-1)!.url;
    assert.equal(await r.read('promoted'), `PR #12 is ready for review (Approved by @${OWNER} via comment ${url}.)\n`);
    assert.deepEqual(Object.keys(r.outcome.outputs), ['promoted']);
    const pr = (await fx.stack()).prs[1]!;
    assert.deepEqual({ state: pr.state, promote: pr.promote }, { state: 'ready', promote: 'approved' });
  } finally {
    await fx.cleanup();
  }
});

test('the promote gate says that approving readies the PR, above the pushed heads', async () => {
  const fx = await stackFixture();
  try {
    bottom2(fx);
    await withIssue(fx);
    const push = { id: 'push', def: { builtin: 'stack.push' } } as unknown as Step;
    const pushed = path.join('steps', 'push', '1', 'outputs', 'pushed.md');
    await fs.mkdir(path.dirname(path.join(fx.eventDir, pushed)), { recursive: true });
    await fs.writeFile(path.join(fx.eventDir, pushed), 'percolator/x-l2 at abc1234\n');
    const withPush = { state: { history: [] }, graph: { steps: [push, step] }, previousOutputs: { push: { pushed } } } as unknown as RunContext;
    let body = '';
    const h = promoteOf(fx, 2, 'ask', async (n) => {
      if (n === 1) {
        body = await fs.readFile(path.join(stepDir(fx.eventDir, step.id, 1), 'gate-comment.md'), 'utf8');
        fx.gh.addComment(REPO, 5, OWNER, '/percolator approve');
      }
    });
    const sd = stepDir(fx.eventDir, step.id, 1);
    const outcome = await h(step, withPush, { stepDir: sd, outputsDir: path.join(sd, 'outputs') });
    assert.equal(outcome.status, 'pass');
    assert.match(body, /\n\nApproving marks PR #12 ready for review\.\n\n### pushed\n\npercolator\/x-l2 at abc1234\n/);
  } finally {
    await fx.cleanup();
  }
});

test('a reject keeps the draft, passes, and marks the stack declined', async () => {
  const fx = await stackFixture();
  try {
    bottom2(fx);
    await withIssue(fx);
    const h = promoteOf(fx, 2, 'ask', (n) => {
      if (n === 1) fx.gh.addComment(REPO, 5, OWNER, '/percolator reject not before the release');
    });
    const r = await run(fx, h);
    assert.equal(r.outcome.status, 'pass');
    assert.equal(await r.read('promoted'), `PR #12 stays a draft: Rejected by @${OWNER}: not before the release\n`);
    assert.deepEqual(ghCalls(fx, 'readyPr'), []);
    assert.equal(fx.gh.prs[1]!.draft, true);
    const pr = (await fx.stack()).prs[1]!;
    assert.deepEqual({ state: pr.state, promote: pr.promote }, { state: 'draft', promote: 'declined' });
    assert.equal(await exists(promoteFile(fx)), false);
  } finally {
    await fx.cleanup();
  }
});

test('a PR that is not at the bottom is left alone', async () => {
  const fx = await stackFixture();
  try {
    // PR 3 still targets PR 2's branch
    const r = await run(fx, promoteOf(fx, 3, 'ask'));
    assert.equal(r.outcome.status, 'pass');
    assert.equal(await r.read('promoted'), 'PR #13 stays as it is: it is not at the bottom of the stack\n');
    assert.deepEqual(ghCalls(fx, 'readyPr'), []);
    assert.equal(ghCalls(fx, 'comment').length, 0);
    assert.equal((await fx.stack()).prs[2]!.promote, undefined);
    assert.equal(await exists(promoteFile(fx)), false);
  } finally {
    await fx.cleanup();
  }
});

test('a merged, closed or ready PR, or an open one the rebase skipped, stays as it is', async () => {
  const cases: [string, (fx: StackFx) => Promise<void> | void, string][] = [
    ['merged', (fx) => void (fx.gh.prs[1]!.state = 'MERGED'), 'it is merged'],
    ['closed', (fx) => void (fx.gh.prs[1]!.state = 'CLOSED'), 'it is closed'],
    ['ready', (fx) => void (fx.gh.prs[1]!.draft = false), 'it is already ready'],
    ['skipped', (fx) => fx.writeRebaseFile({ number: 12, k: 2, skip: true }), 'the rebase step skipped it'],
  ];
  for (const [name, arrange, why] of cases) {
    const fx = await stackFixture();
    try {
      bottom2(fx);
      await arrange(fx);
      const r = await run(fx, promoteOf(fx, 2, 'auto'));
      assert.equal(r.outcome.status, 'pass', name);
      assert.equal(await r.read('promoted'), `PR #12 stays as it is: ${why}\n`, name);
      assert.deepEqual(ghCalls(fx, 'readyPr'), [], name);
    } finally {
      await fx.cleanup();
    }
  }
});

test('perc approve answers the promote gate', async () => {
  const fx = await stackFixture();
  try {
    bottom2(fx);
    await withIssue(fx);
    let waiting: unknown;
    const h = promoteOf(fx, 2, 'ask', async (n) => {
      if (n === 1) {
        const w = await readWaiting(fx.eventDir);
        waiting = { stepId: w?.stepId, stepDir: w?.stepDir };
        await writeDecision(fx.eventDir, { decision: 'approve', by: OWNER });
      }
    });
    const r = await run(fx, h);
    assert.deepEqual(waiting, { stepId: 'promote', stepDir: r.sd });
    assert.equal(r.outcome.status, 'pass');
    assert.equal(await r.read('promoted'), `PR #12 is ready for review (Approved by @${OWNER} via perc approve.)\n`);
    assert.deepEqual(ghCalls(fx, 'readyPr'), [[REPO, 12]]);
    // the gate's own outputs stay in its dir, out of the exit's outputs
    assert.equal(await exists(path.join(r.sd, 'gate', 'approval.md')), true);
    assert.equal(await exists(path.join(r.sd, 'outputs', 'approval.md')), false);
  } finally {
    await fx.cleanup();
  }
});

test('asking records promoteRun and stack-promote.json, and a decision removes the file', async () => {
  const fx = await stackFixture();
  try {
    bottom2(fx);
    await withIssue(fx);
    let during: unknown;
    let stackDuring: unknown;
    const h = promoteOf(fx, 2, 'ask', async (n) => {
      if (n === 1) {
        during = JSON.parse(await fs.readFile(promoteFile(fx), 'utf8'));
        const pr = (await fx.stack()).prs[1]!;
        stackDuring = { promote: pr.promote, promoteRun: pr.promoteRun };
        await writeDecision(fx.eventDir, { decision: 'reject', feedback: 'later', by: OWNER });
      }
    });
    const r = await run(fx, h);
    assert.equal(r.outcome.status, 'pass');
    assert.deepEqual(during, { number: 12, stepId: 'promote' });
    assert.deepEqual(stackDuring, { promote: 'asked', promoteRun: EVENT });
    assert.equal(await exists(promoteFile(fx)), false);
  } finally {
    await fx.cleanup();
  }
});

test('a gate that escalates is returned unchanged and the run stays waiting', async () => {
  const fx = await stackFixture();
  try {
    bottom2(fx);
    await withIssue(fx);
    fx.gh.fail('comment', 'HTTP 502');
    const r = await run(fx, promoteOf(fx, 2, 'ask'));
    assert.equal(r.outcome.status, 'escalate');
    assert.equal(r.outcome.reason, 'gate promote: gh comment failed: HTTP 502');
    assert.equal(await exists(promoteFile(fx)), true);
    assert.deepEqual(ghCalls(fx, 'readyPr'), []);
  } finally {
    await fx.cleanup();
  }
});

test('a PR no stack lists escalates', async () => {
  const fx = await stackFixture();
  try {
    const gate: StepHandler = async () => ({ status: 'pass', outputs: {} });
    const h = stackPromote({ gh: fx.gh, gate, home: fx.home, runDir: fx.eventDir, repo: REPO, inputs: { pr: 'https://github.com/o/r/pull/99' }, runId: EVENT, promote: () => 'ask' });
    const r = await run(fx, h);
    assert.deepEqual(r.outcome, {
      status: 'escalate',
      outputs: {},
      reason: `stack.promote: https://github.com/o/r/pull/99 is not a PR of any stack Percolator follows in ${REPO}; pass a PR from the stack perc status shows`,
    });
  } finally {
    await fx.cleanup();
  }
});

test('a PR left as it is drops a leftover stack-promote.json and the ask it recorded', async () => {
  const fx = await stackFixture();
  try {
    bottom2(fx);
    // an earlier attempt asked, then the owner marked the PR ready on GitHub
    const stack = await fx.stack();
    stack.prs[1] = { ...stack.prs[1]!, promote: 'asked', promoteRun: EVENT };
    await fs.writeFile(path.join(fx.parentDir, 'stack.json'), JSON.stringify(stack));
    await fs.writeFile(promoteFile(fx), JSON.stringify({ number: 12, stepId: 'promote' }));
    fx.gh.prs[1]!.draft = false;
    const r = await run(fx, promoteOf(fx, 2, 'ask'));
    assert.equal(r.outcome.status, 'pass');
    assert.equal(await r.read('promoted'), 'PR #12 stays as it is: it is already ready\n');
    assert.equal(await exists(promoteFile(fx)), false);
    const pr = (await fx.stack()).prs[1]!;
    assert.deepEqual({ promote: pr.promote, promoteRun: pr.promoteRun }, { promote: undefined, promoteRun: undefined });
  } finally {
    await fx.cleanup();
  }
});

test('a PR the owner declined on an earlier ask is not asked again', async () => {
  const fx = await stackFixture();
  try {
    bottom2(fx);
    await withIssue(fx);
    await updateStackPr(fx.parentDir, 2, { promote: 'declined' });
    for (const mode of ['ask', 'auto'] as const) {
      const r = await run(fx, promoteOf(fx, 2, mode));
      assert.equal(r.outcome.status, 'pass');
      assert.equal(await r.read('promoted'), 'PR #12 stays as it is: the owner declined it on an earlier ask; mark it ready on GitHub to open it for review\n');
    }
    assert.deepEqual(ghCalls(fx, 'readyPr'), []);
    assert.equal(ghCalls(fx, 'comment').length, 0);
    assert.equal((await fx.stack()).prs[1]!.promote, 'declined');
    assert.equal(await exists(promoteFile(fx)), false);
  } finally {
    await fx.cleanup();
  }
});
