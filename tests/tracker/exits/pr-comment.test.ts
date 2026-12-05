import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunContext } from '../../../src/engine/runtime.ts';
import type { Graph, Step } from '../../../src/graph/build.ts';
import { githubPrComment } from '../../../src/tracker/exits/pr-comment.ts';
import { FakeGh } from '../../helpers/fake-gh.ts';

const REPO = 'github.com/o/r';
const rm = (d: string) => fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
const MARKER = '<!-- percolator:exit run=r1 step=post -->';

async function setup(comment?: string) {
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-prcomment-'));
  const stepDir = path.join(runDir, 'steps', 'post', '1');
  const previousOutputs: Record<string, Record<string, string>> = {};
  if (comment !== undefined) {
    const rel = 'steps/triage/1/outputs/comment.md';
    await fs.mkdir(path.join(runDir, 'steps', 'triage', '1', 'outputs'), { recursive: true });
    await fs.writeFile(path.join(runDir, rel), comment);
    previousOutputs['triage'] = { comment: rel };
  }
  const graph = {
    steps: [
      { id: 'triage', stage: 'triage', role: 'slot', slotLast: true },
      { id: 'post', stage: 'post', role: 'slot', slotLast: true },
    ] as Step[],
    backEdges: {},
  } as unknown as Graph;
  const ctx = { graph, state: { runId: 'r1', rounds: {}, history: [] }, previousOutputs } as unknown as RunContext;
  return { runDir, io: { stepDir, outputsDir: path.join(stepDir, 'outputs') }, ctx };
}

const step = { id: 'post' } as Step;
const newGh = () => {
  const gh = new FakeGh({ readFile: (f) => readFileSync(f, 'utf8') });
  gh.addIssue(REPO, 12);
  return gh;
};
const run = (gh: FakeGh, s: Awaited<ReturnType<typeof setup>>, pr = '#12') =>
  githubPrComment({ gh, runDir: s.runDir, runId: 'r1', repo: REPO, inputs: { pr } })(step, s.ctx, s.io);

test('posts the comment on the PR with its marker', async () => {
  const s = await setup('Known flake.\n');
  try {
    const gh = newGh();
    const out = await run(gh, s, `https://${REPO}/pull/12`);
    const posted = gh.issues.get(`${REPO}#12`)!.comments;
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.body, `Known flake.\n\n${MARKER}\n`);
    assert.deepEqual(out, { status: 'pass', outputs: { comment_url: 'steps/post/1/outputs/comment_url.md' } });
    assert.equal(readFileSync(path.join(s.io.outputsDir, 'comment_url.md'), 'utf8'), `${posted[0]!.url}\n`);
  } finally {
    await rm(s.runDir);
  }
});

test('a resume edits the comment instead of posting another', async () => {
  const s = await setup('Second try.');
  try {
    const gh = newGh();
    const old = gh.addComment(REPO, 12, 'perc-bot', `First try.\n\n${MARKER}\n`);
    const out = await run(gh, s);
    assert.deepEqual(gh.calls.filter((c) => c.method === 'comment'), []);
    assert.equal(gh.calls.filter((c) => c.method === 'editComment').length, 1);
    const posted = gh.issues.get(`${REPO}#12`)!.comments;
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.body, `Second try.\n\n${MARKER}\n`);
    assert.equal(out.status, 'pass');
    assert.equal(readFileSync(path.join(s.io.outputsDir, 'comment_url.md'), 'utf8'), `${old.url}\n`);
  } finally {
    await rm(s.runDir);
  }
});

test('no comment output escalates', async () => {
  const s = await setup();
  try {
    const gh = newGh();
    assert.deepEqual(await run(gh, s), {
      status: 'escalate',
      outputs: {},
      reason: 'github.pr_comment: no step wrote a comment output; write comment.md in the stage before the exit',
    });
    assert.deepEqual(gh.calls.filter((c) => c.method === 'comment' || c.method === 'editComment'), []);
  } finally {
    await rm(s.runDir);
  }
});
