import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunContext } from '../../src/engine/runtime.ts';
import type { Step } from '../../src/graph/build.ts';
import { deciderLogin, githubGate, renderShown, showOutputs } from '../../src/tracker/gate.ts';
import { readWaiting, writeDecision } from '../../src/tracker/gate-store.ts';
import { parseGateComment, renderGateComment } from '../../src/tracker/gate-comment.ts';
import { gateItems } from '../../src/tracker/gate-items.ts';
import { FakeGh } from '../helpers/fake-gh.ts';

const REPO = 'github.com/o/r';
const OWNER = 'owner';
const rm = (d: string) => fsp.rm(d, { recursive: true, force: true, maxRetries: 5 });

type Env = {
  runDir: string;
  gh: FakeGh;
  io: { stepDir: string; outputsDir: string };
  step: Step;
  ctx: RunContext;
  clock: { t: number };
  /** runs before each sleep resolves, with the 1-based sleep number */
  onSleep: { fn: (n: number) => Promise<void> | void };
  opts: { sleep: (ms: number) => Promise<void>; now: () => number };
};

async function setup(): Promise<Env> {
  const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'perc-gate-'));
  await fsp.writeFile(
    path.join(runDir, 'issue.json'),
    JSON.stringify({ repo: REPO, number: 7, title: 'T', url: `https://${REPO}/issues/7` }),
  );
  const stepDir = path.join(runDir, 'steps', 'approve-groom', '1');
  const outputsDir = path.join(stepDir, 'outputs');
  await fsp.mkdir(outputsDir, { recursive: true });
  const groomOut = path.join(runDir, 'steps', 'groom', '1', 'outputs');
  await fsp.mkdir(groomOut, { recursive: true });
  await fsp.writeFile(path.join(groomOut, 'spec.md'), 'The spec.\n');
  await fsp.writeFile(path.join(groomOut, 'notes.md'), 'Some notes.');
  await fsp.writeFile(path.join(groomOut, 'data.json'), '{}');
  const gh = new FakeGh({ user: OWNER, readFile: (f) => fs.readFileSync(f, 'utf8') });
  gh.addIssue(REPO, 7);
  const groomStep = { id: 'groom' } as Step;
  const step = { id: 'approve-groom' } as Step;
  const ctx = {
    state: { history: [] },
    graph: { steps: [{ id: 'intake' }, groomStep, step] },
    previousOutputs: {
      intake: {},
      groom: {
        spec: 'steps/groom/1/outputs/spec.md',
        notes: 'steps/groom/1/outputs/notes.md',
        data: 'steps/groom/1/outputs/data.json',
      },
    },
  } as unknown as RunContext;
  const clock = { t: 0 };
  const onSleep = { fn: (_n: number): Promise<void> | void => {} };
  let n = 0;
  return {
    runDir,
    gh,
    io: { stepDir, outputsDir },
    step,
    ctx,
    clock,
    onSleep,
    opts: {
      now: () => clock.t,
      sleep: async (ms: number) => {
        clock.t += ms;
        await onSleep.fn(++n);
      },
    },
  };
}

const MARKER = '<!-- percolator:gate run=r1 step=approve-groom -->';
/** a round-1 gate comment as an earlier attempt posted it */
const OLD = renderGateComment({ runId: 'r1', stepId: 'approve-groom', round: 1, outputs: 'old', rejected: [] });
const OUTPUTS = '### notes\n\nSome notes.\n\n### spec\n\nThe spec.';
const readGate = async (stepDir: string) => JSON.parse(await fsp.readFile(path.join(stepDir, 'gate.json'), 'utf8'));
const count = (e: Env, method: string) => e.gh.calls.filter((c) => c.method === method).length;

const EXPECTED_BODY = `${MARKER}
**Percolator** needs approval to continue run \`r1\` (step \`approve-groom\`, round 1).

### notes

Some notes.

### spec

The spec.

Reply \`/percolator approve r1\` to continue, or \`/percolator reject r1 <what to change>\` to send it back.
Locally: \`perc approve r1\` or \`perc reject r1 "<what to change>"\`.
`;

test('posts the groomed ticket once and passes on an approver comment', async () => {
  const e = await setup();
  try {
    e.onSleep.fn = (n) => {
      if (n === 1) {
        assert.equal(e.gh.calls.filter((c) => c.method === 'comment').length, 1);
        e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
      }
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    // waiting.json is visible while the gate loops
    let waiting: unknown;
    const inner = e.onSleep.fn;
    e.onSleep.fn = async (n) => {
      if (n === 1) waiting = await readWaiting(e.runDir);
      await inner(n);
    };
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.equal(e.gh.calls.filter((c) => c.method === 'comment').length, 1);
    assert.equal(e.gh.bodies[0], EXPECTED_BODY);
    const posted = (await e.gh.issue(REPO, 7)).comments[0]!;
    assert.deepEqual(waiting, {
      stepId: 'approve-groom',
      stepDir: e.io.stepDir,
      since: (waiting as { since: string }).since,
      commentUrl: posted.url,
    });
    assert.equal(await readWaiting(e.runDir), undefined);
    const approval = await fsp.readFile(path.join(e.io.outputsDir, 'approval.md'), 'utf8');
    const reply = (await e.gh.issue(REPO, 7)).comments[1]!;
    assert.equal(approval, `Approved by @${OWNER} via comment ${reply.url}.\n`);
    assert.deepEqual(out.outputs, { approval: 'steps/approve-groom/1/outputs/approval.md' });
  } finally {
    await rm(e.runDir);
  }
});

test('reject carries the feedback to findings', async () => {
  const e = await setup();
  try {
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator reject  split it up \nand add tests\n');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'fail');
    assert.equal(
      await fsp.readFile(path.join(e.io.outputsDir, 'findings.md'), 'utf8'),
      `Rejected by @${OWNER}: split it up\nand add tests\n`,
    );
    assert.deepEqual(out.outputs, { findings: 'steps/approve-groom/1/outputs/findings.md' });
  } finally {
    await rm(e.runDir);
  }
});

test('a decision from a comment is recorded in decision.json, like a local one', async () => {
  for (const [command, decision] of [['/percolator approve', 'approve'], ['/percolator reject  split it up ', 'reject']] as const) {
    const e = await setup();
    try {
      e.onSleep.fn = () => {
        e.gh.addComment(REPO, 7, OWNER, command);
      };
      await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
      const reply = (await e.gh.issue(REPO, 7)).comments[1]!;
      const expected: Record<string, unknown> = { decision, by: OWNER, via: 'comment', url: reply.url };
      if (decision === 'reject') expected['feedback'] = 'split it up';
      assert.deepEqual(await readJsonFile(path.join(e.io.stepDir, 'decision.json')), expected);
    } finally {
      await rm(e.runDir);
    }
  }
});

test('ignores non-approvers, earlier comments and quoted commands', async () => {
  const e = await setup();
  try {
    // an earlier round's approval by the owner, before this gate's comment
    e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    e.onSleep.fn = (n) => {
      if (n === 1) {
        e.gh.addComment(REPO, 7, 'mallory', '/percolator approve');
        e.gh.addComment(REPO, 7, OWNER, 'please do not /percolator approve yet');
      }
      if (n === 2) e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    const comments = (await e.gh.issue(REPO, 7)).comments;
    const last = comments[comments.length - 1]!;
    assert.equal(
      await fsp.readFile(path.join(e.io.outputsDir, 'approval.md'), 'utf8'),
      `Approved by @${OWNER} via comment ${last.url}.\n`,
    );
  } finally {
    await rm(e.runDir);
  }
});

test('a crash after posting edits the found comment instead of posting again', async () => {
  const e = await setup();
  try {
    const existing = e.gh.addComment(REPO, 7, OWNER, OLD);
    let editedAt: string | undefined;
    const realEdit = e.gh.editComment.bind(e.gh);
    e.gh.editComment = async (repo, id, bodyFile) => {
      const at = await realEdit(repo, id, bodyFile);
      editedAt ??= at; // the first edit is the round's; a later one records the decision
      return at;
    };
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.equal(count(e, 'comment'), 0);
    // the round edit, then the approval
    assert.equal(count(e, 'editComment'), 2);
    assert.equal(e.gh.bodies[0], EXPECTED_BODY);
    assert.deepEqual(await readGate(e.io.stepDir), { commentUrl: existing.url, commentId: existing.id, round: 1, postedAt: editedAt });
  } finally {
    await rm(e.runDir);
  }
});

test('an error from sleep aborts the gate (a killed driver), keeping gate.json for the resume', async () => {
  const e = await setup();
  try {
    e.onSleep.fn = () => {
      throw new Error('driver killed');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    await assert.rejects(gate(e.step, e.ctx, e.io), { message: 'driver killed' });
    assert.equal(e.gh.calls.filter((c) => c.method === 'comment').length, 1);
    const g = JSON.parse(await fsp.readFile(path.join(e.io.stepDir, 'gate.json'), 'utf8'));
    assert.equal(g.commentUrl, (await e.gh.issue(REPO, 7)).comments[0]!.url);
  } finally {
    await rm(e.runDir);
  }
});

test('a local decision wins without the tracker', async () => {
  const e = await setup();
  try {
    e.onSleep.fn = async (n) => {
      if (n === 1) {
        const w = await writeDecision(e.runDir, { decision: 'approve', by: 'alice' });
        assert.equal(w.stepId, 'approve-groom');
      }
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    const d = JSON.parse(await fsp.readFile(path.join(e.io.stepDir, 'decision.json'), 'utf8'));
    assert.deepEqual(d, { decision: 'approve', by: 'alice', via: 'local' });
    assert.equal(
      await fsp.readFile(path.join(e.io.outputsDir, 'approval.md'), 'utf8'),
      'Approved by @alice via perc approve.\n',
    );
    assert.equal(e.gh.calls.filter((c) => c.method === 'comment').length, 1);
  } finally {
    await rm(e.runDir);
  }
});

test('a local approval closes the gate comment', async () => {
  const e = await setup();
  try {
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.equal(count(e, 'comment'), 1);
    assert.equal(count(e, 'editComment'), 1);
    const posted = parseGateComment(e.gh.bodies[0]!)!;
    assert.equal(e.gh.bodies[1], renderGateComment({ ...posted, approvedBy: OWNER }));
    assert.ok(e.gh.bodies[1]!.endsWith('\n\nApproved by @owner\n'));
    assert.equal((await e.gh.issue(REPO, 7)).comments.length, 1);
  } finally {
    await rm(e.runDir);
  }
});

test("a comment rejection is kept in the comment's history", async () => {
  const e = await setup();
  try {
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator reject  split it up \nand add tests\n');
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
    assert.equal(out.status, 'fail');
    assert.equal(count(e, 'editComment'), 1);
    const edited = parseGateComment(e.gh.bodies.at(-1)!)!;
    assert.deepEqual(edited.rejected, [{ round: 1, by: OWNER, feedback: 'split it up\nand add tests' }]);
    assert.equal('approvedBy' in edited, false);
  } finally {
    await rm(e.runDir);
  }
});

test('a decision already in the comment is not written again', async () => {
  const e = await setup();
  try {
    const c = e.gh.addComment(
      REPO, 7, OWNER,
      renderGateComment({ runId: 'r1', stepId: 'approve-groom', round: 1, outputs: 'old', rejected: [], approvedBy: OWNER }),
    );
    await fsp.writeFile(
      path.join(e.io.stepDir, 'gate.json'),
      JSON.stringify({ commentUrl: c.url, commentId: c.id, round: 1, postedAt: c.createdAt }),
    );
    await fsp.writeFile(path.join(e.io.stepDir, 'decision.json'), JSON.stringify({ decision: 'approve', by: OWNER, via: 'local' }));
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.equal(count(e, 'editComment'), 0);
  } finally {
    await rm(e.runDir);
  }
});

test('a failure to record the decision does not stop the gate', async () => {
  const e = await setup();
  try {
    e.onSleep.fn = async (n) => {
      if (n === 1) {
        await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
        e.gh.fail('editComment', 'HTTP 502');
      }
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
  } finally {
    await rm(e.runDir);
  }
});

test('an invalid decision.json escalates', async () => {
  const e = await setup();
  try {
    await fsp.writeFile(path.join(e.io.stepDir, 'decision.json'), '{"decision":"maybe"}');
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'escalate');
    assert.match(out.reason ?? '', /decision\.json is invalid: /);
  } finally {
    await rm(e.runDir);
  }
});

test('writeDecision when nothing waits', async () => {
  const e = await setup();
  try {
    await assert.rejects(writeDecision(e.runDir, { decision: 'approve', by: OWNER }), {
      message: 'run is not waiting at a gate',
    });
  } finally {
    await rm(e.runDir);
  }
});

test('gh failure while polling keeps waiting', async () => {
  const e = await setup();
  try {
    let issueCalls = 0;
    let failed = false;
    const realIssue = e.gh.issue.bind(e.gh);
    e.gh.issue = async (repo, n) => {
      // the first poll after the gate comment was recorded fails
      if (!failed && fs.existsSync(path.join(e.io.stepDir, 'gate.json'))) {
        failed = true;
        throw new Error('network down');
      }
      if (failed) issueCalls++;
      return realIssue(repo, n);
    };
    e.onSleep.fn = (n) => {
      if (n === 2) e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.ok(failed && issueCalls >= 1);
  } finally {
    await rm(e.runDir);
  }
});

test('a posting error escalates with the step id', async () => {
  const e = await setup();
  try {
    e.gh.fail('comment', 'boom');
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'escalate');
    assert.equal(out.reason, 'gate approve-groom: gh comment failed: boom');
  } finally {
    await rm(e.runDir);
  }
});

test('the 60000-char cap bounds the total output text of the comment', async () => {
  const e = await setup();
  try {
    const dir = path.join(e.runDir, 'steps', 'groom', '1', 'outputs');
    await fsp.writeFile(path.join(dir, 'a.md'), 'x'.repeat(40000));
    await fsp.writeFile(path.join(dir, 'b.md'), 'y'.repeat(40000));
    await fsp.writeFile(path.join(dir, 'c.md'), 'z');
    e.ctx.previousOutputs.groom = {
      a: 'steps/groom/1/outputs/a.md',
      b: 'steps/groom/1/outputs/b.md',
      c: 'steps/groom/1/outputs/c.md',
    };
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    await gate(e.step, e.ctx, e.io);
    const body = e.gh.bodies[0]!;
    const expected =
      `### a\n\n${'x'.repeat(40000)}\n\n### b\n\n${'y'.repeat(20000)}\n` +
      '… (truncated; full text in steps/groom/1/outputs/b.md of run r1)\n\nReply';
    assert.ok(body.includes(expected), 'body holds the capped sections');
    assert.equal(body.includes(e.runDir), false);
    assert.ok(!body.includes('### c'));
    assert.ok(body.length < 65536);
  } finally {
    await rm(e.runDir);
  }
});

const record = (status: 'pass' | 'fail' | 'escalate' | 'contract_error', attempt: number) => ({
  stepId: 'approve-groom',
  attempt,
  startedAt: '',
  endedAt: '',
  status,
  outputs: {},
});
/** The runtime creates each attempt's step dir before calling the gate. */
const attemptIo = async (e: Env, n: number) => {
  const stepDir = path.join(e.runDir, 'steps', 'approve-groom', String(n));
  await fsp.mkdir(path.join(stepDir, 'outputs'), { recursive: true });
  return { stepDir, outputsDir: path.join(stepDir, 'outputs') };
};

test('an escalation after posting, then a new attempt, edits nothing and reuses postedAt', async () => {
  const e = await setup();
  try {
    await fsp.writeFile(path.join(e.io.stepDir, 'decision.json'), '{"decision":"maybe"}');
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const first = await gate(e.step, e.ctx, e.io);
    assert.equal(first.status, 'escalate');
    const g1 = await readGate(e.io.stepDir);
    e.ctx.state.history.push(record('escalate', 1));
    // after attempt 1 posted, before attempt 2 starts: it answers this round
    e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    const writes = count(e, 'comment') + count(e, 'editComment');
    const io2 = await attemptIo(e, 2);
    const out = await gate(e.step, e.ctx, io2);
    assert.equal(out.status, 'pass');
    // only the approval is written
    assert.equal(count(e, 'comment') + count(e, 'editComment'), writes + 1);
    assert.deepEqual(await readGate(io2.stepDir), g1);
  } finally {
    await rm(e.runDir);
  }
});

test('a later round edits the same comment and keeps its history', async () => {
  const e = await setup();
  try {
    const rejected = [{ round: 1, by: OWNER, feedback: 'x' }];
    const existing = e.gh.addComment(
      REPO, 7, OWNER, renderGateComment({ runId: 'r1', stepId: 'approve-groom', round: 1, outputs: 'old', rejected }),
    );
    e.gh.addComment(REPO, 7, OWNER, '/percolator reject x');
    e.ctx.state.history.push(record('fail', 1));
    e.onSleep.fn = (n) => {
      if (n === 1) e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const io2 = await attemptIo(e, 2);
    const out = await gate(e.step, e.ctx, io2);
    // round 1's reply came before the edit: only the approve added at sleep 1 counts
    assert.equal(out.status, 'pass');
    assert.equal(
      await fsp.readFile(path.join(io2.outputsDir, 'approval.md'), 'utf8'),
      `Approved by @${OWNER} via comment ${(await e.gh.issue(REPO, 7)).comments.at(-1)!.url}.\n`,
    );
    assert.equal(count(e, 'comment'), 0);
    assert.equal(
      e.gh.bodies[0],
      renderGateComment({ runId: 'r1', stepId: 'approve-groom', round: 2, outputs: OUTPUTS, rejected }),
    );
    const gates = (await e.gh.issue(REPO, 7)).comments.filter((c) => c.body.includes(MARKER));
    assert.deepEqual(gates.map((c) => c.url), [existing.url]);
    assert.equal((await readGate(io2.stepDir)).round, 2);
  } finally {
    await rm(e.runDir);
  }
});

test('a legacy gate.json from before the upgrade is still used', async () => {
  const e = await setup();
  try {
    const existing = e.gh.addComment(REPO, 7, OWNER, OLD);
    await fsp.writeFile(
      path.join(e.io.stepDir, 'gate.json'),
      JSON.stringify({ commentUrl: existing.url, postedAt: existing.createdAt }),
    );
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    let waitingUrl: string | undefined;
    const gate = githubGate({
      gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts, onWaiting: (_s, url) => (waitingUrl = url),
    });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    // only the approval is written
    assert.equal(count(e, 'comment'), 0);
    assert.equal(count(e, 'editComment'), 1);
    assert.equal(waitingUrl, existing.url);
  } finally {
    await rm(e.runDir);
  }
});

test('an edit error escalates with the step id', async () => {
  const e = await setup();
  try {
    e.gh.addComment(REPO, 7, OWNER, OLD);
    e.gh.fail('editComment', 'boom');
    e.onSleep.fn = () => {
      throw new Error('the gate waited instead of escalating');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'escalate');
    assert.equal(out.reason, 'gate approve-groom: gh editComment failed: boom');
  } finally {
    await rm(e.runDir);
  }
});

test('a failed lookup after posting falls back to the pre-post time', async () => {
  const e = await setup();
  try {
    e.clock.t = Date.UTC(2025, 0, 1);
    const realIssue = e.gh.issue.bind(e.gh);
    let issueCalls = 0;
    e.gh.issue = async (repo, n) => {
      issueCalls++;
      // call 1 searches for the marker, call 2 looks up the posted comment
      if (issueCalls === 2) throw new Error('network down');
      return realIssue(repo, n);
    };
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    const posted = (await realIssue(REPO, 7)).comments[0]!;
    assert.deepEqual(await readGate(e.io.stepDir), {
      commentUrl: posted.url,
      commentId: posted.id,
      round: 1,
      postedAt: '2025-01-01T00:00:00.000Z',
    });
  } finally {
    await rm(e.runDir);
  }
});

test('the marker search only trusts comments by the gh user', async () => {
  const e = await setup();
  try {
    const forged = e.gh.addComment(REPO, 7, 'mallory', OLD);
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER.toUpperCase(), '/percolator approve');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', approvers: [OWNER], ...e.opts });
    const out = await gate(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.equal(e.gh.calls.filter((c) => c.method === 'comment').length, 1);
    const g = JSON.parse(await fsp.readFile(path.join(e.io.stepDir, 'gate.json'), 'utf8'));
    assert.notEqual(g.commentUrl, forged.url);
  } finally {
    await rm(e.runDir);
  }
});

test('the marker search matches the gh user case-insensitively', async () => {
  const e = await setup();
  try {
    const existing = e.gh.addComment(REPO, 7, OWNER.toUpperCase(), OLD);
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    assert.equal((await gate(e.step, e.ctx, e.io)).status, 'pass');
    assert.equal(e.gh.calls.filter((c) => c.method === 'comment').length, 0);
    const g = JSON.parse(await fsp.readFile(path.join(e.io.stepDir, 'gate.json'), 'utf8'));
    assert.equal(g.commentUrl, existing.url);
  } finally {
    await rm(e.runDir);
  }
});

test('deciderLogin is the gh login', async () => {
  assert.equal(await deciderLogin(new FakeGh({ user: 'alice' }), () => 'os-user'), 'alice');
});

test('deciderLogin falls back to the OS user when gh fails or has no login, as one handle', async () => {
  const gh = new FakeGh();
  gh.fail('user', 'not logged in');
  assert.equal(await deciderLogin(gh, () => 'Gabe  Smith'), 'Gabe-Smith');
  assert.equal(await deciderLogin(new FakeGh({ user: '' }), () => 'gabe'), 'gabe');
});

test('a corrupt gate.json escalates naming the file and what to do', async () => {
  const e = await setup();
  try {
    const file = path.join(e.io.stepDir, 'gate.json');
    await fsp.writeFile(file, '{');
    let why = '';
    try {
      JSON.parse('{');
    } catch (err) {
      why = (err as Error).message;
    }
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
    assert.equal(out.status, 'escalate');
    assert.equal(out.reason, `gate approve-groom: Gate file ${file} is invalid: ${why}; delete it and resume the run`);
  } finally {
    await rm(e.runDir);
  }
});

test("a corrupt gate.json in an earlier attempt escalates naming that file", async () => {
  const e = await setup();
  try {
    const file = path.join(e.io.stepDir, 'gate.json');
    await fsp.writeFile(file, 'not json');
    let why = '';
    try {
      JSON.parse('not json');
    } catch (err) {
      why = (err as Error).message;
    }
    const io2 = await attemptIo(e, 2);
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, io2);
    assert.equal(out.status, 'escalate');
    assert.equal(out.reason, `gate approve-groom: Gate file ${file} is invalid: ${why}; delete it and resume the run`);
  } finally {
    await rm(e.runDir);
  }
});

test('a long rejection history shrinks the outputs so the whole comment fits GitHub', async () => {
  const e = await setup();
  try {
    const dir = path.join(e.runDir, 'steps', 'groom', '1', 'outputs');
    await fsp.writeFile(path.join(dir, 'a.md'), 'x'.repeat(60000));
    e.ctx.previousOutputs.groom = { a: 'steps/groom/1/outputs/a.md' };
    const rejected = [1, 2].map((round) => ({ round, by: OWNER, feedback: 'f'.repeat(5000) }));
    e.gh.addComment(REPO, 7, OWNER, renderGateComment({ runId: 'r1', stepId: 'approve-groom', round: 2, outputs: 'old', rejected }));
    e.ctx.state.history.push(record('fail', 1), record('fail', 2));
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const io3 = await attemptIo(e, 3);
    await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, io3);
    const body = e.gh.bodies[0]!;
    assert.ok(body.includes('\n… (truncated; full text in steps/groom/1/outputs/a.md of run r1)\n'), 'outputs are truncated');
    assert.ok(body.length <= 65536, `body is ${body.length} chars`);
    assert.equal(parseGateComment(body)?.rejected.length, 2);
  } finally {
    await rm(e.runDir);
  }
});

test('a legacy comment url without an id records no decision in any comment', async () => {
  const e = await setup();
  try {
    // another run's gate comment that happens to have id 0
    const other = e.gh.addComment(REPO, 7, OWNER, renderGateComment({ runId: 'r0', stepId: 'approve-groom', round: 1, outputs: 'o', rejected: [] }));
    other.id = 0;
    await fsp.writeFile(
      path.join(e.io.stepDir, 'gate.json'),
      JSON.stringify({ commentUrl: `https://${REPO}/issues/7`, postedAt: other.createdAt }),
    );
    await fsp.writeFile(path.join(e.io.stepDir, 'decision.json'), JSON.stringify({ decision: 'approve', by: OWNER, via: 'local' }));
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.equal(count(e, 'editComment'), 0);
    assert.equal(parseGateComment((await e.gh.issue(REPO, 7)).comments[0]!.body)?.approvedBy, undefined);
  } finally {
    await rm(e.runDir);
  }
});

test('a gate without an issue waits locally and posts nothing', async () => {
  const e = await setup();
  try {
    await fsp.rm(path.join(e.runDir, 'issue.json'));
    const waited: [string, string | undefined][] = [];
    e.onSleep.fn = async (n) => {
      if (n !== 1) return;
      const w = await readWaiting(e.runDir);
      assert.deepEqual(Object.keys(w!).sort(), ['since', 'stepDir', 'stepId']);
      await writeDecision(e.runDir, { decision: 'approve', by: 'bob' });
    };
    const h = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts, onWaiting: (s, u) => void waited.push([s, u]) });
    const out = await h(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.deepEqual(waited, [['approve-groom', undefined]]);
    assert.deepEqual(e.gh.calls.filter((c) => c.method !== 'user'), []);
    assert.equal(await fsp.readFile(path.join(e.io.outputsDir, 'approval.md'), 'utf8'), 'Approved by @bob via perc approve.\n');
    assert.equal(await readWaiting(e.runDir), undefined);
  } finally {
    await rm(e.runDir);
  }
});

test('a gate with when_output passes at once without the output', async () => {
  const e = await setup();
  try {
    const step = { id: 'approve-issue', def: { kind: 'gate', when_output: 'issues' } } as unknown as Step;
    const h = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts, onWaiting: () => assert.fail('the gate waited') });
    const out = await h(step, e.ctx, e.io);
    assert.deepEqual(out, { status: 'pass', outputs: {} });
    assert.deepEqual(e.gh.calls, []);
    assert.equal(await readWaiting(e.runDir), undefined);
  } finally {
    await rm(e.runDir);
  }
});

test('a gate with when_output waits when a step wrote that output', async () => {
  const e = await setup();
  try {
    // groom wrote spec: a gate on spec stops for a decision
    const step = { id: 'approve-groom', def: { kind: 'gate', when_output: 'spec' } } as unknown as Step;
    const waited: string[] = [];
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: 'bob' });
    };
    const h = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts, onWaiting: (s) => void waited.push(s) });
    const out = await h(step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.deepEqual(waited, ['approve-groom']);
  } finally {
    await rm(e.runDir);
  }
});

test('a decision gives its outcome no reason: every gate loops back on reject, so it never fails the run', async () => {
  for (const [decision, findings] of [
    [{ decision: 'reject', by: 'zid', feedback: 'tighten\n  scope' }, 'Rejected by @zid: tighten\n  scope\n'],
    [{ decision: 'reject', by: 'zid', feedback: '' }, 'Rejected by @zid: (no feedback given)\n'],
    [{ decision: 'approve', by: 'zid' }, undefined],
  ] as const) {
    const e = await setup();
    try {
      e.onSleep.fn = async (n) => {
        if (n === 1) await writeDecision(e.runDir, decision);
      };
      const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
      assert.ok(!('reason' in out));
      if (findings !== undefined) assert.equal(await fsp.readFile(path.join(e.io.outputsDir, 'findings.md'), 'utf8'), findings);
    } finally {
      await rm(e.runDir);
    }
  }
});

const FINDINGS = '## F1 Too slow [agree]\n\nIt is slow.\n\n## F2 Naming\n\nBad names.\n\n## F3 Docs\n\nNo docs.\n';
/** The gate ticks the `findings` groom wrote; the gate's own earlier `findings` and a later step's never count. */
async function findingsGate(e: Env, def: Record<string, unknown> = {}, text = FINDINGS): Promise<Step> {
  const dir = path.join(e.runDir, 'steps', 'groom', '1', 'outputs');
  await fsp.writeFile(path.join(dir, 'findings.md'), text);
  const own = path.join(e.runDir, 'steps', 'approve-groom', '0', 'outputs');
  await fsp.mkdir(own, { recursive: true });
  await fsp.writeFile(path.join(own, 'findings.md'), 'Rejected by @owner: no\n');
  const later = path.join(e.runDir, 'steps', 'implement', '1', 'outputs');
  await fsp.mkdir(later, { recursive: true });
  await fsp.writeFile(path.join(later, 'findings.md'), '## L1 Later\n');
  const step = { id: 'approve-groom', stage: 'groom', def: { kind: 'gate', findings: 'findings', ...def } } as unknown as Step;
  const groom = { id: 'groom', stage: 'groom' } as Step;
  e.ctx.graph = {
    ...e.ctx.graph,
    steps: [{ id: 'intake' } as Step, groom, step, { id: 'implement', stage: 'implement' } as Step],
    failRoutes: { 'approve-groom': 'approve-groom' },
    backEdges: { 'approve-groom': { id: 'approve-groom', fromStepId: 'approve-groom', toStepIndex: 1, jumpAfterIndex: 2, maxRounds: 3, onCap: 'escalate' } },
  } as unknown as RunContext['graph'];
  e.ctx.previousOutputs = {
    intake: {},
    groom: { findings: 'steps/groom/1/outputs/findings.md' },
    'approve-groom': { findings: 'steps/approve-groom/0/outputs/findings.md' },
    implement: { findings: 'steps/implement/1/outputs/findings.md' },
  };
  return step;
}
const readJsonFile = async (f: string) => JSON.parse(await fsp.readFile(f, 'utf8'));

test("a findings gate writes items.json from the step before it and posts them as a checklist", async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e);
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    const items = await readJsonFile(path.join(e.io.stepDir, 'items.json'));
    assert.equal(items.source, 'steps/groom/1/outputs/findings.md');
    assert.deepEqual(items.items.map((i: { label: string }) => i.label), ['F1 Too slow', 'F2 Naming', 'F3 Docs']);
    assert.equal(items.preset, undefined);
    const body = e.gh.bodies[0]!;
    assert.ok(
      body.startsWith(`<!-- percolator:gate run=r1 step=approve-groom -->
**Percolator** needs approval to continue run \`r1\` (step \`approve-groom\`, round 1).

### Items

1. F1 Too slow \`[agree]\`
2. F2 Naming
3. F3 Docs

### findings

## F1 Too slow [agree]`),
      body,
    );
    assert.ok(body.includes('`/percolator fix r1 1,3` to send those items back to groom ('), body);
    assert.ok(body.includes('Locally: `perc answer r1 --agree 1,3 [--answer 3="<note>"]`'), body);
  } finally {
    await rm(e.runDir);
  }
});

test('items.json already in the attempt dir is reused, so a resume numbers the same items', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e);
    const kept = { source: 'steps/groom/1/outputs/findings.md', items: [{ text: '## Kept', label: 'Kept', id: 'Kept' }] };
    await fsp.writeFile(path.join(e.io.stepDir, 'items.json'), JSON.stringify(kept));
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
    };
    await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    assert.deepEqual(await readJsonFile(path.join(e.io.stepDir, 'items.json')), kept);
    assert.ok(e.gh.bodies[0]!.includes('### Items\n\n1. Kept\n\n'), e.gh.bodies[0]);
  } finally {
    await rm(e.runDir);
  }
});

test('a findings output with no items, or never written, makes a gate that says so', async () => {
  for (const text of ['No findings.\n', undefined]) {
    const e = await setup();
    try {
      const step = await findingsGate(e, {}, text ?? '');
      if (text === undefined) e.ctx.previousOutputs.groom = {};
      e.onSleep.fn = async (n) => {
        if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
      };
      await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
      const items = await readJsonFile(path.join(e.io.stepDir, 'items.json'));
      assert.deepEqual(items.items, []);
      const body = e.gh.bodies[0]!;
      assert.ok(body.includes('round 1).\n\n_findings has no items to tick._\n\n'), body);
      assert.ok(body.includes('Reply `/percolator approve r1` to continue, or `/percolator reject r1 <what to change>` to send it back.\n'), body);
    } finally {
      await rm(e.runDir);
    }
  }
});

test('a ticked: forward, noted: back gate pre-sets the earlier fix answer on items matched by label', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e, { ticked: 'forward' });
    const earlier = path.join(e.runDir, 'steps', 'approve-groom', '1');
    await fsp.writeFile(
      path.join(earlier, 'items.json'),
      JSON.stringify({ items: [{ text: '## F2 Naming', label: 'f2 naming', id: 'F2' }, { text: '## Gone', label: 'Gone', id: 'Gone' }] }),
    );
    await fsp.writeFile(
      path.join(earlier, 'decision.json'),
      JSON.stringify({ decision: 'fix', agree: [1, 2], notes: { '1': 'shorter' }, by: OWNER, via: 'local' }),
    );
    const io2 = await attemptIo(e, 2);
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
    };
    await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, io2);
    const items = await readJsonFile(path.join(io2.stepDir, 'items.json'));
    assert.deepEqual(items.preset, { '2': { ticked: true } });
  } finally {
    await rm(e.runDir);
  }
});

test('a ticked: forward, noted: back gate does not pre-set an answer that a later reject from a comment replaced', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e, { ticked: 'forward' });
    const first = path.join(e.runDir, 'steps', 'approve-groom', '1');
    await fsp.writeFile(path.join(first, 'items.json'), JSON.stringify({ items: [{ text: '## F2 Naming', label: 'f2 naming', id: 'F2' }] }));
    await fsp.writeFile(path.join(first, 'decision.json'), JSON.stringify({ decision: 'fix', agree: [1], notes: { '1': 'shorter' }, by: OWNER, via: 'local' }));
    // attempt 2: the owner rejects from GitHub
    const io2 = await attemptIo(e, 2);
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator reject start over');
    };
    await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, io2);
    // attempt 3 asks again: the reject came after the fix, so nothing is pre-set
    const io3 = await attemptIo(e, 3);
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
    };
    await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, io3);
    assert.equal((await readJsonFile(path.join(io3.stepDir, 'items.json'))).preset, undefined);
  } finally {
    await rm(e.runDir);
  }
});

test('several shown outputs: a huge one becomes a path line, later ones still show, the checklist stays whole', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e, { show: ['a', 'b', 'c', 'never'] });
    const dir = path.join(e.runDir, 'steps', 'groom', '1', 'outputs');
    await fsp.writeFile(path.join(dir, 'a.md'), 'x'.repeat(70000));
    await fsp.writeFile(path.join(dir, 'b.md'), 'B text.\n');
    await fsp.writeFile(path.join(dir, 'c.md'), 'C text.\n');
    e.ctx.previousOutputs.groom = {
      ...e.ctx.previousOutputs.groom,
      a: 'steps/groom/1/outputs/a.md',
      b: 'steps/groom/1/outputs/b.md',
      c: 'steps/groom/1/outputs/c.md',
    };
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
    };
    await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    const body = e.gh.bodies[0]!;
    assert.ok(body.length <= 65000, `body is ${body.length} chars`);
    assert.ok(
      body.includes(`### Items

1. F1 Too slow \`[agree]\`
2. F2 Naming
3. F3 Docs

### a

_Too long for this comment (70000 characters): steps/groom/1/outputs/a.md in run r1._

<details><summary>b</summary>

B text.

</details>

<details><summary>c</summary>

C text.

</details>

### never

_Not written._

Reply`),
      body,
    );
  } finally {
    await rm(e.runDir);
  }
});

test('renderShown puts the first output in full and folds the later ones', async () => {
  const e = await setup();
  try {
    const text = await renderShown(e.runDir, 'r1', [
      { key: 'spec', rel: 'steps/groom/1/outputs/spec.md' },
      { key: 'notes', rel: 'steps/groom/1/outputs/notes.md' },
      { key: 'gone' },
    ], 60000);
    assert.equal(text, '### spec\n\nThe spec.\n\n<details><summary>notes</summary>\n\nSome notes.\n\n</details>\n\n### gone\n\n_Not written._');
  } finally {
    await rm(e.runDir);
  }
});

test('a show key resolves from the steps before the gate, never its own or a later output', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e, { show: ['findings'] });
    assert.deepEqual(showOutputs(step, e.ctx), [{ key: 'findings', rel: 'steps/groom/1/outputs/findings.md' }]);
  } finally {
    await rm(e.runDir);
  }
});

test('a checklist too long for the comment cuts its labels to 80, then points at the findings file', async () => {
  for (const [count, len, expect] of [
    [500, 190, 'cut'],
    [3000, 150, 'many'],
  ] as const) {
    const e = await setup();
    try {
      const text = Array.from({ length: count }, (_, i) => `## ${String(i).padStart(4, '0')}${'y'.repeat(len)}`).join('\n\n');
      const step = await findingsGate(e, {}, text);
      e.onSleep.fn = async (n) => {
        if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
      };
      await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
      const body = e.gh.bodies[0]!;
      assert.ok(body.length <= 65000, `body is ${body.length} chars`);
      if (expect === 'cut') {
        assert.ok(body.includes(`\n1. 0000${'y'.repeat(75)}…\n2. 0001`), body.slice(0, 400));
        assert.ok(body.includes(`\n500. 0499${'y'.repeat(75)}…\n`));
      } else {
        assert.ok(body.includes('round 1).\n\n_3000 items: see steps/groom/1/outputs/findings.md; answer by number._\n\n'), body.slice(0, 400));
      }
    } finally {
      await rm(e.runDir);
    }
  }
});

test("an approver's /percolator fix from GitHub ends the wait with a fix decision; a non-approver's is ignored", async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e);
    let fix: { url: string } | undefined;
    e.onSleep.fn = (n) => {
      if (n === 1) {
        e.gh.addComment(REPO, 7, 'mallory', '/percolator fix 2');
        fix = e.gh.addComment(REPO, 7, OWNER, '/percolator fix 1,3 3="say \\"why\\""\n\nkeep it short');
      }
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    assert.equal(out.status, 'fail');
    assert.deepEqual(out.outputs, {
      findings: 'steps/approve-groom/1/outputs/findings.md',
      ticked: 'steps/approve-groom/1/outputs/ticked.md',
    });
    assert.deepEqual(await readJsonFile(path.join(e.io.stepDir, 'decision.json')), {
      decision: 'fix', agree: [1, 3], notes: { '3': 'say "why"' }, feedback: 'keep it short', by: OWNER, via: 'comment', url: fix!.url,
    });
    const recorded = parseGateComment(e.gh.bodies.at(-1)!)!;
    assert.deepEqual(recorded.rejected, [{ round: 1, by: OWNER, feedback: 'fix 1, 3\n3="say \\"why\\""\n\nkeep it short' }]);
    assert.equal((recorded.items as unknown[]).length, 3);
  } finally {
    await rm(e.runDir);
  }
});

const refusals = async (e: Env) => (await e.gh.issue(REPO, 7)).comments.filter((c) => c.body.includes('<!-- percolator:refused'));

test('an invalid /percolator fix gets one refusal across polls and a resume; a later valid one decides', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e);
    let bad: { id: number } | undefined;
    e.onSleep.fn = (n) => {
      if (n === 1) bad = e.gh.addComment(REPO, 7, OWNER, '/percolator fix 1,9');
      if (n === 4) throw new Error('driver killed');
    };
    const opts = { gh: e.gh, runDir: e.runDir, runId: 'r1', trackerPollMs: 2000, pollMs: 2000, ...e.opts };
    await assert.rejects(githubGate(opts)(step, e.ctx, e.io), { message: 'driver killed' });
    const once = await refusals(e);
    assert.equal(once.length, 1);
    assert.equal(
      once[0]!.body,
      `@${OWNER} \`/percolator fix\` was not applied: there is no item 9 (the gate lists 1–3). Reply again with numbers from the list above.\n\n<!-- percolator:refused comment=${bad!.id} -->\n`,
    );
    // the resume: a new driver, nothing in memory
    e.onSleep.fn = (n) => {
      if (n === 6) e.gh.addComment(REPO, 7, OWNER, '/percolator fix 2');
    };
    const out = await githubGate(opts)(step, e.ctx, e.io);
    assert.equal(out.status, 'fail');
    assert.equal((await refusals(e)).length, 1);
    assert.deepEqual((await readJsonFile(path.join(e.io.stepDir, 'decision.json'))).agree, [2]);
  } finally {
    await rm(e.runDir);
  }
});

test('/percolator fix on a gate without findings is refused, not read as a reject', async () => {
  const e = await setup();
  try {
    e.onSleep.fn = (n) => {
      if (n === 1) e.gh.addComment(REPO, 7, OWNER, '/percolator fix 1');
      if (n === 3) e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', trackerPollMs: 2000, pollMs: 2000, ...e.opts })(e.step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    const r = await refusals(e);
    assert.equal(r.length, 1);
    assert.ok(
      r[0]!.body.startsWith(`@${OWNER} \`/percolator fix\` was not applied: this gate has no items to tick; reply /percolator approve or /percolator reject <what to change>.\n\n<!-- percolator:refused`),
      r[0]!.body,
    );
  } finally {
    await rm(e.runDir);
  }
});

test('a findings gate with no back-edge names the stage it follows as where a fix sends items', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e);
    e.ctx.graph = {
      ...e.ctx.graph,
      steps: [{ id: 'intake', stage: 'intake', role: 'slot' } as Step, { id: 'groom', stage: 'groom', role: 'slot' } as Step, step],
      failRoutes: {},
      backEdges: {},
    } as unknown as RunContext['graph'];
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
    };
    await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    assert.ok(e.gh.bodies[0]!.includes('`/percolator fix r1 1,3` to send those items back to groom ('), e.gh.bodies[0]);
  } finally {
    await rm(e.runDir);
  }
});

test('a checklist leaving under 100 characters of room keeps the whole comment under the body cap', async () => {
  const e = await setup();
  try {
    const frame = (labels: string[]) =>
      renderGateComment({
        runId: 'r1', stepId: 'approve-groom', round: 1, outputs: '', rejected: [],
        items: labels.map((label, i) => ({ n: i + 1, label })), ticked: 'back', backTo: 'groom',
      }).length;
    const labels: string[] = [];
    const label = (i: number, len: number) => `${String(i).padStart(4, '0')}${'z'.repeat(len - 4)}`;
    while (frame([...labels, label(labels.length, 160)]) <= 64950 - 20) labels.push(label(labels.length, 160));
    const rest = 64950 - frame([...labels, label(labels.length, 10)]);
    labels.push(label(labels.length, 10 + rest));
    assert.equal(frame(labels), 64950);
    const step = await findingsGate(e, {}, labels.map((l) => `## ${l}`).join('\n\n'));
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
    };
    await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    const body = e.gh.bodies[0]!;
    assert.ok(body.length <= 65000, `body is ${body.length} chars`);
    assert.ok(body.includes(`\n${labels.length}. ${labels.at(-1)}\n`), 'the checklist is whole');
  } finally {
    await rm(e.runDir);
  }
});

test('a show gate with a long rejection history stays under the body cap', async () => {
  const e = await setup();
  try {
    const rejected = [1, 2].map((round) => ({ round, by: OWNER, feedback: 'f'.repeat(5000) }));
    e.gh.addComment(REPO, 7, OWNER, renderGateComment({ runId: 'r1', stepId: 'approve-groom', round: 2, outputs: 'old', rejected }));
    e.ctx.state.history.push(record('fail', 1), record('fail', 2));
    const frame = renderGateComment({ runId: 'r1', stepId: 'approve-groom', round: 3, outputs: '', rejected }).length;
    const dir = path.join(e.runDir, 'steps', 'groom', '1', 'outputs');
    await fsp.writeFile(path.join(dir, 'a.md'), 'x'.repeat(65000 - frame - '### a\n\n'.length));
    e.ctx.previousOutputs.groom = { a: 'steps/groom/1/outputs/a.md' };
    const step = { id: 'approve-groom', def: { kind: 'gate', show: ['a'] } } as unknown as Step;
    e.onSleep.fn = () => {
      e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const io3 = await attemptIo(e, 3);
    await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, io3);
    const body = e.gh.bodies[0]!;
    assert.ok(body.length <= 65000, `body is ${body.length} chars`);
  } finally {
    await rm(e.runDir);
  }
});

test('a show key whose file is gone renders as not written', async () => {
  const e = await setup();
  try {
    const text = await renderShown(e.runDir, 'r1', [{ key: 'spec', rel: 'steps/groom/1/outputs/spec.md' }, { key: 'lost', rel: 'steps/groom/1/outputs/lost.md' }], 60000);
    assert.equal(text, '### spec\n\nThe spec.\n\n### lost\n\n_Not written._');
  } finally {
    await rm(e.runDir);
  }
});

const readOut = (e: Env, name: string) => fsp.readFile(path.join(e.io.outputsDir, name), 'utf8');
const hasOut = (e: Env, name: string) => fsp.access(path.join(e.io.outputsDir, name)).then(() => true, () => false);
/** A findings gate on a run without an issue, answered by a local decision.json. */
async function decideLocally(e: Env, def: Record<string, unknown>, decision: Parameters<typeof writeDecision>[1], text = FINDINGS) {
  await fsp.rm(path.join(e.runDir, 'issue.json'));
  const step = await findingsGate(e, def, text);
  e.onSleep.fn = async (n) => {
    if (n === 1) await writeDecision(e.runDir, decision);
  };
  return githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
}
const F1 = '## F1 Too slow [agree]\n\nIt is slow.';
const F2 = '## F2 Naming\n\nBad names.';
const F3 = '## F3 Docs\n\nNo docs.';

test('a fix on a ticked: back gate sends exactly the ticked items back, with notes and feedback', async () => {
  const e = await setup();
  try {
    const out = await decideLocally(e, {}, { decision: 'fix', agree: [1], notes: { '3': 'keep the old name' }, feedback: 'be brief', by: OWNER });
    assert.equal(out.status, 'fail');
    assert.equal(
      await readOut(e, 'findings.md'),
      `Fix requested by @${OWNER}: address exactly these 2 items the owner ticked at approve-groom, nothing else.\n\n${F1}\n\n${F3}\n\n**Owner's note:** keep the old name\n\n## General feedback\n\nbe brief\n`,
    );
    assert.equal(await readOut(e, 'ticked.md'), `${F1}\n\n${F3}\n`);
    assert.deepEqual(out.outputs, {
      findings: 'steps/approve-groom/1/outputs/findings.md',
      ticked: 'steps/approve-groom/1/outputs/ticked.md',
    });
  } finally {
    await rm(e.runDir);
  }
});

test('a fix of one item says "1 item"', async () => {
  const e = await setup();
  try {
    await decideLocally(e, {}, { decision: 'fix', agree: [2], by: OWNER });
    assert.equal(
      await readOut(e, 'findings.md'),
      `Fix requested by @${OWNER}: address exactly these 1 item the owner ticked at approve-groom, nothing else.\n\n${F2}\n`,
    );
  } finally {
    await rm(e.runDir);
  }
});

test('approve and reject on a findings gate behave as today', async () => {
  for (const [decision, file, text] of [
    [{ decision: 'approve', by: OWNER }, 'approval.md', `Approved by @${OWNER} via perc approve.\n`],
    [{ decision: 'reject', feedback: 'start over', by: OWNER }, 'findings.md', `Rejected by @${OWNER}: start over\n`],
  ] as const) {
    const e = await setup();
    try {
      const out = await decideLocally(e, {}, decision);
      assert.equal(out.status, decision.decision === 'approve' ? 'pass' : 'fail');
      assert.equal(await readOut(e, file), text);
      assert.equal(await hasOut(e, 'ticked.md'), false);
    } finally {
      await rm(e.runDir);
    }
  }
});

test('the approve perc answer writes at a findings gate with no items passes, ticked back or forward', async () => {
  for (const def of [{}, { ticked: 'forward' }]) {
    const e = await setup();
    try {
      const out = await decideLocally(e, def, { decision: 'approve', by: OWNER }, 'No findings.\n');
      assert.equal(out.status, 'pass');
      assert.equal(await readOut(e, 'approval.md'), `Approved by @${OWNER} via perc approve.\n`);
      assert.deepEqual(Object.keys(out.outputs), ['approval']);
    } finally {
      await rm(e.runDir);
    }
  }
});

const PR_FINDINGS = `## F1 Speed

Author: @alice
Comment: https://github.com/o/r/pull/5#discussion_r11

### Reply if fixed
Fixed in {commit}.

### Reply if declined
Keeping it.

## F2 Lint

Author: @ci-bot[bot]
Comment: https://github.com/o/r/pull/5#discussion_r12

### Reply if fixed
Done.

### Reply if declined
Not now.

## F3 Docs

No docs.
`;

test('a fix on a ticked: forward gate goes on with the ticked items, declines the rest and drafts the replies', async () => {
  const e = await setup();
  try {
    const out = await decideLocally(
      e,
      { ticked: 'forward' },
      { decision: 'fix', agree: [1], replies: { '1': { text: 'Fixed, thanks.', post: true } }, by: OWNER },
      PR_FINDINGS,
    );
    assert.equal(out.status, 'pass');
    const [p1, p2, p3] = PR_FINDINGS.trim().split(/\n\n(?=## )/);
    assert.equal(await readOut(e, 'approval.md'), `Approved by @${OWNER} via perc answer: 1 of 3 items go on.\n`);
    assert.equal(await readOut(e, 'ticked.md'), `${p1}\n`);
    assert.equal(await readOut(e, 'declined.md'), `Declined by @${OWNER} at approve-groom:\n\n${p2}\n\n${p3}\n`);
    assert.deepEqual(JSON.parse(await readOut(e, 'replies.json')), [
      { n: 1, id: 'F1', comment: 'https://github.com/o/r/pull/5#discussion_r11', body: 'Fixed, thanks.', post: true, applied: true },
      { n: 2, id: 'F2', comment: 'https://github.com/o/r/pull/5#discussion_r12', body: 'Not now.', post: false, applied: false },
    ]);
    assert.deepEqual(Object.keys(out.outputs).sort(), ['approval', 'declined', 'replies', 'ticked']);
  } finally {
    await rm(e.runDir);
  }
});

test('the replies of a findings file with ## **F1** headings carry the plain id, the key of commits.md', async () => {
  const e = await setup();
  try {
    const bold = PR_FINDINGS.replace('## F1 ', '## **F1** ').replace('## F2 ', '## `F2` ');
    const out = await decideLocally(
      e,
      { ticked: 'forward' },
      { decision: 'fix', agree: [1], replies: { '1': { text: 'Fixed in {commit}.', post: true } }, by: OWNER },
      bold,
    );
    assert.equal(out.status, 'pass');
    assert.deepEqual(JSON.parse(await readOut(e, 'replies.json')).map((r: { id: string }) => r.id), ['F1', 'F2']);
  } finally {
    await rm(e.runDir);
  }
});

test('a fix ticking nothing on a ticked: forward gate declines every item', async () => {
  const e = await setup();
  try {
    const out = await decideLocally(e, { ticked: 'forward' }, { decision: 'fix', agree: [], by: OWNER });
    assert.equal(out.status, 'pass');
    assert.equal(await readOut(e, 'approval.md'), `Approved by @${OWNER} via perc answer: 0 of 3 items go on.\n`);
    assert.equal(await hasOut(e, 'ticked.md'), false);
    assert.equal(await hasOut(e, 'replies.json'), false);
    assert.equal(await readOut(e, 'declined.md'), `Declined by @${OWNER} at approve-groom:\n\n${F1}\n\n${F2}\n\n${F3}\n`);
  } finally {
    await rm(e.runDir);
  }
});

test('an approve on a ticked: forward gate with items goes on with none: every item declined, the declined replies drafted', async () => {
  const e = await setup();
  try {
    const out = await decideLocally(e, { ticked: 'forward' }, { decision: 'approve', by: OWNER }, PR_FINDINGS);
    assert.equal(out.status, 'pass');
    const [p1, p2, p3] = PR_FINDINGS.trim().split(/\n\n(?=## )/);
    assert.equal(await readOut(e, 'approval.md'), `Approved by @${OWNER} via perc approve: 0 of 3 items go on.\n`);
    assert.equal(await hasOut(e, 'ticked.md'), false);
    assert.equal(await readOut(e, 'declined.md'), `Declined by @${OWNER} at approve-groom:\n\n${p1}\n\n${p2}\n\n${p3}\n`);
    assert.deepEqual(JSON.parse(await readOut(e, 'replies.json')), [
      { n: 1, id: 'F1', comment: 'https://github.com/o/r/pull/5#discussion_r11', body: 'Keeping it.', post: true, applied: false },
      { n: 2, id: 'F2', comment: 'https://github.com/o/r/pull/5#discussion_r12', body: 'Not now.', post: false, applied: false },
    ]);
  } finally {
    await rm(e.runDir);
  }
});


const PR_TWO = `## F1 Speed

Author: @alice
Comment: https://github.com/o/r/pull/5#discussion_r11

### Reply if fixed
Fixed in {commit}.

### Reply if declined
Keeping it.

## F2 Style

Author: @bob
Comment: https://github.com/o/r/pull/5#discussion_r13

### Reply if fixed
Fixed style.

### Reply if declined
Style stays.
`;

/** A ticked: forward gate asked again (attempt 2) after an answer that ticked both PR_TWO items, noted item 1, turned
 *  item 1's reply off and edited item 2's; `decide` answers attempt 2. Returns its outcome and its replies.json. */
async function askedAgain(e: Env, decide: (n: number) => unknown) {
  const step = await findingsGate(e, { ticked: 'forward' }, PR_TWO);
  await fsp.writeFile(path.join(e.io.stepDir, 'items.json'), JSON.stringify({ items: gateItems(PR_TWO) }));
  await fsp.writeFile(
    path.join(e.io.stepDir, 'decision.json'),
    JSON.stringify({
      decision: 'fix',
      agree: [1, 2],
      notes: { '1': 'faster' },
      replies: { '1': { text: 'Fixed in {commit}.', post: false }, '2': { text: 'Style fixed, thanks.', post: true } },
      by: OWNER,
      via: 'local',
    }),
  );
  const io2 = await attemptIo(e, 2);
  e.onSleep.fn = decide as (n: number) => Promise<void>;
  const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, io2);
  return { out, replies: JSON.parse(await fsp.readFile(path.join(io2.outputsDir, 'replies.json'), 'utf8')) };
}

test('a /percolator fix at a gate asked again keeps the earlier answer\'s replies: one turned off, one edited', async () => {
  const e = await setup();
  try {
    const { out, replies } = await askedAgain(e, (n) => {
      if (n === 1) e.gh.addComment(REPO, 7, OWNER, '/percolator fix 1,2');
    });
    assert.equal(out.status, 'pass');
    assert.deepEqual(replies, [
      { n: 1, id: 'F1', comment: 'https://github.com/o/r/pull/5#discussion_r11', body: 'Fixed in {commit}.', post: false, applied: true },
      { n: 2, id: 'F2', comment: 'https://github.com/o/r/pull/5#discussion_r13', body: 'Style fixed, thanks.', post: true, applied: true },
    ]);
  } finally {
    await rm(e.runDir);
  }
});

test('perc approve at a gate asked again: an unedited earlier reply follows the new tick and stays off, an edited one stays', async () => {
  const e = await setup();
  try {
    const { out, replies } = await askedAgain(e, async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'approve', by: OWNER });
    });
    assert.equal(out.status, 'pass');
    assert.deepEqual(replies, [
      { n: 1, id: 'F1', comment: 'https://github.com/o/r/pull/5#discussion_r11', body: 'Keeping it.', post: false, applied: false },
      { n: 2, id: 'F2', comment: 'https://github.com/o/r/pull/5#discussion_r13', body: 'Style fixed, thanks.', post: true, applied: false },
    ]);
  } finally {
    await rm(e.runDir);
  }
});

test('a reply the answer gives at a gate asked again wins over the earlier one', async () => {
  const e = await setup();
  try {
    const { replies } = await askedAgain(e, async (n) => {
      if (n === 1) {
        await writeDecision(e.runDir, { decision: 'fix', agree: [1, 2], replies: { '1': { text: 'Fixed in {commit}.', post: true } }, by: OWNER });
      }
    });
    assert.deepEqual(replies.map((r: { body: string; post: boolean }) => [r.body, r.post]), [
      ['Fixed in {commit}.', true],
      ['Style fixed, thanks.', true],
    ]);
  } finally {
    await rm(e.runDir);
  }
});
test('/percolator approve on a ticked: forward gate is recorded as an approval of none of the items', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e, { ticked: 'forward' });
    e.onSleep.fn = (n) => {
      if (n === 1) e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    const recorded = parseGateComment(e.gh.bodies.at(-1)!)!;
    assert.equal(recorded.approvedBy, OWNER);
    assert.equal(recorded.approved, '0 of 3 items go on.');
    const reply = (await e.gh.issue(REPO, 7)).comments.find((c) => c.body === '/percolator approve')!;
    assert.equal(await readOut(e, 'approval.md'), `Approved by @${OWNER} via comment ${reply.url}: 0 of 3 items go on.\n`);
    assert.equal(await readOut(e, 'declined.md'), `Declined by @${OWNER} at approve-groom:\n\n${F1}\n\n${F2}\n\n${F3}\n`);
  } finally {
    await rm(e.runDir);
  }
});

test('a note on a ticked: forward, noted: back gate sends the answer back to redo the noted items', async () => {
  const e = await setup();
  try {
    const out = await decideLocally(e, { ticked: 'forward' }, { decision: 'fix', agree: [1, 2], notes: { '1': 'faster please' }, by: OWNER });
    assert.equal(out.status, 'fail');
    assert.equal(
      await readOut(e, 'findings.md'),
      `@${OWNER} sent approve-groom's answer back: redo the items under # Redo as the owner's notes ask, then write findings.md again in full, keeping the items under # Approved and # Declined unchanged, with the same headings.\n\n# Redo\n\n${F1}\n\n**Owner's note:** faster please\n\n# Approved\n\n${F2}\n\n# Declined\n\n${F3}\n`,
    );
    assert.equal(await readOut(e, 'ticked.md'), `${F1}\n\n**Owner's note:** faster please\n\n${F2}\n`);
    assert.deepEqual(Object.keys(out.outputs).sort(), ['findings', 'ticked']);
  } finally {
    await rm(e.runDir);
  }
});

test('a note on a noted: forward gate goes on, the note in ticked.md', async () => {
  const e = await setup();
  try {
    const out = await decideLocally(e, { ticked: 'forward', noted: 'forward' }, { decision: 'fix', agree: [1], notes: { '1': 'faster please' }, by: OWNER });
    assert.equal(out.status, 'pass');
    assert.equal(await readOut(e, 'ticked.md'), `${F1}\n\n**Owner's note:** faster please\n`);
    assert.equal(await readOut(e, 'approval.md'), `Approved by @${OWNER} via perc answer: 1 of 3 items go on.\n`);
  } finally {
    await rm(e.runDir);
  }
});

test('a local fix naming an item the gate does not list escalates, naming the field it came from', async () => {
  for (const [decision, why] of [
    [{ agree: [1, 9] }, 'agree: there is no item 9 (the gate lists 1–3)'],
    [{ agree: [1], notes: { '9': 'x' } }, 'notes: there is no item 9 (the gate lists 1–3)'],
    [{ agree: [1], notes: { abc: 'x' } }, 'notes: "abc" is not an item number'],
    [{ agree: [], notes: { '01': 'x' } }, 'notes: "01" is not an item number'],
  ] as [{ agree: number[]; notes?: Record<string, string> }, string][]) {
    const e = await setup();
    try {
      const out = await decideLocally(e, {}, { decision: 'fix', ...decision, by: OWNER });
      const file = path.join(e.io.stepDir, 'decision.json');
      assert.deepEqual(out, {
        status: 'escalate', outputs: {},
        reason: `${file} is invalid: ${why}; write numbers from 1–3 and resume the run`,
      });
    } finally {
      await rm(e.runDir);
    }
  }
});

test('a fix ticking nothing on a ticked: back gate is an approve', async () => {
  const e = await setup();
  try {
    const out = await decideLocally(e, {}, { decision: 'fix', agree: [], by: OWNER });
    assert.equal(out.status, 'pass');
    assert.deepEqual(out.outputs, { approval: 'steps/approve-groom/1/outputs/approval.md' });
    assert.equal(await readOut(e, 'approval.md'), `Approved by @${OWNER} via perc answer.\n`);
  } finally {
    await rm(e.runDir);
  }
});

test('a fix ticking nothing on a ticked: back gate is recorded on the comment as a plain approval', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e);
    e.onSleep.fn = async (n) => {
      if (n === 1) {
        // as a GitHub fix leaves it, but empty: only a hand-written decision.json can say this
        await fsp.writeFile(path.join(e.io.stepDir, 'decision.json'), JSON.stringify({ decision: 'fix', agree: [], by: OWNER, via: 'comment', url: 'https://x/c' }));
      }
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    assert.equal(await readOut(e, 'approval.md'), `Approved by @${OWNER} via comment https://x/c.\n`);
    assert.equal(await hasOut(e, 'ticked.md'), false);
    const recorded = parseGateComment(e.gh.bodies.at(-1)!)!;
    assert.deepEqual(recorded.rejected, []);
    assert.equal(recorded.approvedBy, OWNER);
    assert.equal(recorded.approved, undefined);
  } finally {
    await rm(e.runDir);
  }
});

test('an invalid fix on the GitHub path escalates and records nothing on the comment', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e);
    e.onSleep.fn = async (n) => {
      if (n === 1) await fsp.writeFile(path.join(e.io.stepDir, 'decision.json'), JSON.stringify({ decision: 'fix', agree: [7], by: OWNER, via: 'local' }));
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    const file = path.join(e.io.stepDir, 'decision.json');
    assert.deepEqual(out, {
      status: 'escalate', outputs: {},
      reason: `${file} is invalid: agree: there is no item 7 (the gate lists 1–3); write numbers from 1–3 and resume the run`,
    });
    assert.equal(count(e, 'editComment'), 0);
  } finally {
    await rm(e.runDir);
  }
});

test('a local fix on a gate without findings escalates', async () => {
  const e = await setup();
  try {
    await fsp.rm(path.join(e.runDir, 'issue.json'));
    e.onSleep.fn = async (n) => {
      if (n === 1) await writeDecision(e.runDir, { decision: 'fix', agree: [1], by: OWNER });
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
    const file = path.join(e.io.stepDir, 'decision.json');
    assert.deepEqual(out, {
      status: 'escalate', outputs: {},
      reason: `${file} is invalid: decision: this gate has no items to tick; write approve or reject`,
    });
  } finally {
    await rm(e.runDir);
  }
});

test('a fix that goes on is recorded on the gate comment as an approval', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e, { ticked: 'forward' });
    e.onSleep.fn = (n) => {
      if (n === 1) e.gh.addComment(REPO, 7, OWNER, '/percolator fix 1,3');
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    assert.equal(out.status, 'pass');
    const recorded = parseGateComment(e.gh.bodies.at(-1)!)!;
    assert.deepEqual(recorded.rejected, []);
    assert.equal(recorded.approvedBy, OWNER);
    assert.equal(recorded.approved, '2 of 3 items go on.');
    const reply = (await e.gh.issue(REPO, 7)).comments.find((c) => c.body.startsWith('/percolator fix'))!;
    assert.equal(await readOut(e, 'approval.md'), `Approved by @${OWNER} via comment ${reply.url}: 2 of 3 items go on.\n`);
  } finally {
    await rm(e.runDir);
  }
});

for (const [verb, status] of [['approve', 'pass'], ['reject', 'fail']] as const) {
  test(`a resume after a comment ${verb} decides once: the same outcome and files, nothing posted twice`, async () => {
    const e = await setup();
    try {
      e.onSleep.fn = (n) => {
        if (n === 1) e.gh.addComment(REPO, 7, OWNER, verb === 'reject' ? '/percolator reject needs another look' : '/percolator approve');
      };
      const first = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
      assert.equal(first.status, status);
      const snapshot = async () =>
        Object.fromEntries(
          await Promise.all(
            [...(await fsp.readdir(e.io.outputsDir)), '../decision.json'].sort().map(async (f) => [f, await fsp.readFile(path.join(e.io.outputsDir, f), 'utf8')]),
          ),
        );
      const before = await snapshot();
      const writes = () => e.gh.calls.filter((c) => c.method === 'comment' || c.method === 'editComment').length;
      const written = writes();
      // the driver died after decision.json, before the engine saved the step: the same attempt runs again
      e.onSleep.fn = () => assert.fail('the resume asked again');
      const second = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(e.step, e.ctx, e.io);
      assert.deepEqual(second, first);
      assert.deepEqual(await snapshot(), before);
      assert.equal(writes(), written);
    } finally {
      await rm(e.runDir);
    }
  });
}

test('a resume after a fix answer gives the same outcome and files and writes nothing to GitHub', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e);
    e.onSleep.fn = (n) => {
      if (n === 1) e.gh.addComment(REPO, 7, OWNER, '/percolator fix 1,3 3="docs too"');
    };
    const gate = githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts });
    const first = await gate(step, e.ctx, e.io);
    const files = async () => Object.fromEntries(await Promise.all(['findings.md', 'ticked.md'].map(async (f) => [f, await readOut(e, f)])));
    const before = await files();
    const writes = () => e.gh.calls.filter((c) => c.method === 'comment' || c.method === 'editComment').length;
    const written = writes();
    // the driver died after decision.json, before the engine saved the fail: the same attempt runs again
    e.onSleep.fn = () => assert.fail('the resume asked again');
    const second = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts })(step, e.ctx, e.io);
    assert.deepEqual(second, first);
    assert.equal(first.status, 'fail');
    assert.deepEqual(await files(), before);
    assert.equal(writes(), written);
  } finally {
    await rm(e.runDir);
  }
});

test('with two gates waiting on the ticket a bare command answers neither; a named one answers only its run', async () => {
  const a = await setup();
  const b = await setup();
  try {
    // both runs share one issue: b's gate reads a's fake gh
    const gh = a.gh;
    const replies: Record<string, string> = {};
    a.onSleep.fn = (n) => {
      if (n === 1) gh.addComment(REPO, 7, OWNER, '/percolator approve');
      if (n === 2) replies.r2 = gh.addComment(REPO, 7, OWNER, '/percolator reject r2 not this one').url;
      if (n === 3) replies.r1 = gh.addComment(REPO, 7, OWNER, '/percolator approve r1').url;
    };
    b.onSleep.fn = a.onSleep.fn;
    const others = async () => true;
    const outA = await githubGate({ gh, runDir: a.runDir, runId: 'r1', ...a.opts, otherGatesWaiting: others, trackerPollMs: 0 })(a.step, a.ctx, a.io);
    assert.equal(outA.status, 'pass');
    assert.equal(await fsp.readFile(path.join(a.io.outputsDir, 'approval.md'), 'utf8'), `Approved by @${OWNER} via comment ${replies.r1}.\n`);
    const outB = await githubGate({ gh, runDir: b.runDir, runId: 'r2', ...b.opts, otherGatesWaiting: others, trackerPollMs: 0 })(b.step, b.ctx, b.io);
    assert.equal(outB.status, 'fail');
    assert.equal(await fsp.readFile(path.join(b.io.outputsDir, 'findings.md'), 'utf8'), `Rejected by @${OWNER}: not this one\n`);
  } finally {
    await rm(a.runDir);
    await rm(b.runDir);
  }
});

test('a single gate on the ticket still answers a bare command, and skips one naming another run', async () => {
  const e = await setup();
  try {
    let bare = '';
    e.onSleep.fn = (n) => {
      if (n === 1) e.gh.addComment(REPO, 7, OWNER, '/percolator approve t7-20261204-042211-d6f4-p2');
      if (n === 2) bare = e.gh.addComment(REPO, 7, OWNER, '/percolator reject tighten the plan').url;
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts, otherGatesWaiting: async () => false, trackerPollMs: 0 })(e.step, e.ctx, e.io);
    assert.equal(out.status, 'fail');
    assert.equal(await fsp.readFile(path.join(e.io.outputsDir, 'findings.md'), 'utf8'), `Rejected by @${OWNER}: tighten the plan\n`);
    assert.ok(bare !== '');
  } finally {
    await rm(e.runDir);
  }
});

test('a bare command skipped while another gate waited is never taken later, after that gate ended', async () => {
  const e = await setup();
  try {
    let othersWaiting = true;
    let named = '';
    e.onSleep.fn = (n) => {
      if (n === 1) e.gh.addComment(REPO, 7, OWNER, '/percolator approve');
      // the other gate was answered by name and ended
      if (n === 2) othersWaiting = false;
      if (n === 4) named = e.gh.addComment(REPO, 7, OWNER, '/percolator reject r1 not yet').url;
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts, otherGatesWaiting: async () => othersWaiting, trackerPollMs: 0 })(e.step, e.ctx, e.io);
    assert.equal(out.status, 'fail');
    assert.equal(await fsp.readFile(path.join(e.io.outputsDir, 'findings.md'), 'utf8'), `Rejected by @${OWNER}: not yet\n`);
    assert.ok(named !== '');
  } finally {
    await rm(e.runDir);
  }
});

test('a findings gate takes a fix naming its run, skips one naming another run without refusing it, and skips a bare one while another gate waits', async () => {
  const e = await setup();
  try {
    const step = await findingsGate(e);
    let mine = '';
    e.onSleep.fn = (n) => {
      if (n === 1) e.gh.addComment(REPO, 7, OWNER, '/percolator fix t7-20261204-042211-d6f4-p2 9');
      if (n === 2) e.gh.addComment(REPO, 7, OWNER, '/percolator fix 1,9');
      if (n === 3) e.gh.addComment(REPO, 7, OWNER, '/percolator fix 2');
      if (n === 4) mine = e.gh.addComment(REPO, 7, OWNER, '/percolator fix r1 1,3').url;
    };
    const out = await githubGate({ gh: e.gh, runDir: e.runDir, runId: 'r1', ...e.opts, otherGatesWaiting: async () => true, trackerPollMs: 0 })(step, e.ctx, e.io);
    assert.equal(out.status, 'fail');
    const decision = await readJsonFile(path.join(e.io.stepDir, 'decision.json'));
    assert.deepEqual(decision.agree, [1, 3]);
    assert.equal(decision.url, mine);
    assert.equal((await refusals(e)).length, 0);
  } finally {
    await rm(e.runDir);
  }
});
