import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunContext } from '../../src/engine/runtime.ts';
import type { Graph, Step } from '../../src/graph/build.ts';
import { githubPrReply } from '../../src/tracker/pr-reply.ts';
import { ExecRecorder } from '../helpers/exec-recorder.ts';
import { FakeGh } from '../helpers/fake-gh.ts';

const REPO = 'github.com/o/r';
const PR = `https://${REPO}/pull/4`;
const rm = (d: string) => fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
const readBody = (f: string) => readFileSync(f, 'utf8');
const marker = (item: string) => `<!-- percolator:reply run=r1 item=${item} -->`;

type Reply = { n: number; id: string; comment?: string; body: string; post: boolean; applied: boolean };
type Setup = { runDir: string; worktree: string; io: { stepDir: string; outputsDir: string }; ctx: RunContext };

/** A run dir whose gate step wrote `replies` (a list, or raw text) and, optionally, `commits` and `pr_url`. */
async function setup(o: { replies?: Reply[] | string; commits?: string; prUrl?: string } = {}): Promise<Setup> {
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-pr-reply-'));
  const stepDir = path.join(runDir, 'steps', 'reply', '1');
  const outputsDir = path.join(stepDir, 'outputs');
  await fs.mkdir(outputsDir, { recursive: true });
  const outs: Record<string, string> = {};
  const write = async (key: string, file: string, text: string) => {
    const rel = `steps/gate/1/outputs/${file}`;
    await fs.mkdir(path.join(runDir, 'steps', 'gate', '1', 'outputs'), { recursive: true });
    await fs.writeFile(path.join(runDir, rel), text);
    outs[key] = rel;
  };
  if (o.replies !== undefined) {
    await write('replies', 'replies.json', typeof o.replies === 'string' ? o.replies : JSON.stringify(o.replies));
  }
  if (o.commits !== undefined) await write('commits', 'commits.md', o.commits);
  if (o.prUrl !== undefined) await write('pr_url', 'pr_url.md', `${o.prUrl}\n`);
  const graph = {
    steps: [
      { id: 'gate', stage: 'gate', role: 'slot', slotLast: true },
      { id: 'reply', stage: 'reply', role: 'hook', slotLast: false },
    ] as Step[],
    backEdges: {},
  } as unknown as Graph;
  const ctx = { graph, state: { runId: 'r1', rounds: {}, groundVersions: {} }, previousOutputs: { gate: outs } } as unknown as RunContext;
  return { runDir, worktree: path.join(runDir, 'wt'), io: { stepDir, outputsDir }, ctx };
}

const step = (resolve?: boolean) =>
  ({ id: 'reply', def: { builtin: 'github.pr_reply', ...(resolve === undefined ? {} : { resolve }) } }) as unknown as Step;

function mk(s: Setup, gh: FakeGh, o: { inputs?: Record<string, string>; exec?: ExecRecorder } = {}) {
  return githubPrReply({
    gh,
    runDir: s.runDir,
    runId: 'r1',
    repo: REPO,
    worktree: s.worktree,
    inputs: o.inputs ?? { pr: PR },
    ...(o.exec === undefined ? {} : { exec: o.exec.exec }),
  });
}

const posted = (s: Setup) => fs.readFile(path.join(s.io.outputsDir, 'replies_posted.md'), 'utf8');

function seeded(): FakeGh {
  const gh = new FakeGh({ readFile: readBody });
  gh.addIssue(REPO, 4, { url: PR });
  gh.addReviewComment(REPO, 4, { id: 10, author: 'alice', body: 'Rename this.' });
  gh.addReviewComment(REPO, 4, { id: 11, author: 'bob', body: 'Add a test.' });
  return gh;
}

const REPLIES: Reply[] = [
  { n: 1, id: 'F1', comment: `${PR}#discussion_r10`, body: 'Fixed in {commit}.', post: true, applied: true },
  { n: 2, id: 'F2', comment: `${PR}#discussion_r11`, body: 'Keeping it: out of scope.', post: true, applied: false },
  { n: 3, id: 'F3', comment: `${PR}#issuecomment-77`, body: 'Done in {commit}.', post: true, applied: true },
  { n: 4, id: 'F4', comment: `${PR}#discussion_r10`, body: 'Not posted.', post: false, applied: true },
  { n: 5, id: 'F5', body: 'CI item.', post: true, applied: true },
];

test('pr_reply posts each post: true reply with a comment url, {commit} from commits.md, and the marker', async () => {
  const s = await setup({ replies: REPLIES, commits: 'F1 abcdef0123456789\nF3 1234567890abcdef\n' });
  try {
    const gh = seeded();
    const out = await mk(s, gh)(step(), s.ctx, s.io);
    assert.deepEqual(out, { status: 'pass', outputs: { replies_posted: 'steps/reply/1/outputs/replies_posted.md' } });
    const replies = gh.reviewComments.filter((c) => c.author === 'perc-bot');
    assert.deepEqual(replies.map((c) => c.body), [
      `Fixed in abcdef0.\n\n${marker('F1')}\n`,
      `Keeping it: out of scope.\n\n${marker('F2')}\n`,
    ]);
    assert.deepEqual(gh.calls.filter((c) => c.method === 'replyToReviewComment').map((c) => c.args.slice(0, 3)), [
      [REPO, 4, 10],
      [REPO, 4, 11],
    ]);
    const comments = (await gh.issue(REPO, 4)).comments;
    assert.deepEqual(comments.map((c) => c.body), [`Re: ${PR}#issuecomment-77\n\nDone in 1234567.\n\n${marker('F3')}\n`]);
    assert.equal(
      await posted(s),
      [
        `F1: ${replies[0]!.url}`,
        `F2: ${replies[1]!.url}`,
        `F3: ${comments[0]!.url}`,
        'F4: skipped: not to be posted',
        'F5: skipped: no comment to reply to',
      ].join('\n') + '\n',
    );
    assert.deepEqual(gh.resolvedThreads, []);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply fills {commit} with the short HEAD of the worktree when commits.md has no line for the item', async () => {
  const s = await setup({ replies: [REPLIES[0]!] });
  try {
    const gh = seeded();
    const exec = new ExecRecorder();
    exec.respond((a) => a.join(' ') === 'rev-parse --short HEAD', { stdout: 'f00ba12\n' });
    assert.equal((await mk(s, gh, { exec })(step(), s.ctx, s.io)).status, 'pass');
    assert.deepEqual(exec.calls.map((c) => [c.file, c.args, c.opts?.cwd]), [['git', ['rev-parse', '--short', 'HEAD'], s.worktree]]);
    assert.equal(gh.reviewComments.at(-1)!.body, `Fixed in f00ba12.\n\n${marker('F1')}\n`);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply run again posts nothing it already posted and writes the same replies_posted.md', async () => {
  const s = await setup({ replies: REPLIES, commits: 'F1 abcdef0\nF3 1234567\n' });
  try {
    const gh = seeded();
    await mk(s, gh)(step(), s.ctx, s.io);
    const first = await posted(s);
    const before = { review: gh.reviewComments.length, issue: (await gh.issue(REPO, 4)).comments.length };
    const out = await mk(s, gh)(step(), s.ctx, s.io);
    assert.equal(out.status, 'pass');
    assert.deepEqual({ review: gh.reviewComments.length, issue: (await gh.issue(REPO, 4)).comments.length }, before);
    assert.equal(await posted(s), first);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply with resolve: true resolves the threads of applied items with a discussion url only', async () => {
  const s = await setup({ replies: REPLIES, commits: 'F1 abcdef0\nF3 1234567\n' });
  try {
    const gh = seeded();
    assert.equal((await mk(s, gh)(step(true), s.ctx, s.io)).status, 'pass');
    assert.deepEqual(gh.resolvedThreads, [
      { repo: REPO, number: 4, commentId: 10 },
      { repo: REPO, number: 4, commentId: 10 },
    ]);
    assert.match(await posted(s), /^F1: \S+ \(thread resolved\)\nF2: \S+\n/);
    assert.match(await posted(s), /\nF4: skipped: not to be posted \(thread resolved\)\n/);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply takes the PR from the latest pr_url output when the run has no pr input', async () => {
  const s = await setup({ replies: [REPLIES[1]!], prUrl: 'https://github.com/o/r/pull/4' });
  try {
    const gh = seeded();
    assert.equal((await mk(s, gh, { inputs: {} })(step(), s.ctx, s.io)).status, 'pass');
    assert.deepEqual(gh.calls.filter((c) => c.method === 'replyToReviewComment').map((c) => c.args.slice(0, 3)), [[REPO, 4, 11]]);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply escalates when there is no PR to reply on', async () => {
  const s = await setup({ replies: REPLIES });
  try {
    const out = await mk(s, seeded(), { inputs: {} })(step(), s.ctx, s.io);
    assert.deepEqual(out, {
      status: 'escalate',
      outputs: {},
      reason: 'github.pr_reply: no PR to reply on; give the run --input pr=<n> or run it after github.open_pr',
    });
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply passes with "No replies to post." when no step wrote replies', async () => {
  const s = await setup();
  try {
    const gh = seeded();
    const out = await mk(s, gh, { inputs: {} })(step(), s.ctx, s.io);
    assert.deepEqual(out, { status: 'pass', outputs: { replies_posted: 'steps/reply/1/outputs/replies_posted.md' } });
    assert.equal(await posted(s), 'No replies to post.\n');
    assert.deepEqual(gh.calls, []);
  } finally {
    await rm(s.runDir);
  }
});

for (const [name, text, why] of [
  ['not JSON', '{nope', 'it is not JSON'],
  ['not a list', '{"n":1}', 'it is not a list'],
  ['an entry without post', JSON.stringify([{ n: 1, id: 'F1', body: 'x', applied: true }]), 'entry 1 needs post (true or false)'],
  ['an entry with a numeric id', JSON.stringify([{ n: 1, id: 2, body: 'x', post: true, applied: true }]), 'entry 1 needs id (text)'],
  ['a comment that is not text', JSON.stringify([{ n: 1, id: 'F1', comment: 3, body: 'x', post: true, applied: true }]), 'entry 1 needs comment (text) or none'],
] as const) {
  test(`pr_reply escalates on a replies.json that is ${name}`, async () => {
    const s = await setup({ replies: text });
    try {
      const out = await mk(s, seeded())(step(), s.ctx, s.io);
      assert.deepEqual(out, {
        status: 'escalate',
        outputs: {},
        reason: `github.pr_reply: steps/gate/1/outputs/replies.json is invalid: ${why}; fix it and resume the run`,
      });
    } finally {
      await rm(s.runDir);
    }
  });
}

test('pr_reply escalates two items with one id before posting anything: their marker and commit would collide', async () => {
  const s = await setup({ replies: [REPLIES[0]!, { ...REPLIES[1]!, id: 'Rename' }, { ...REPLIES[2]!, id: 'Rename' }] });
  try {
    const gh = seeded();
    const out = await mk(s, gh)(step(), s.ctx, s.io);
    assert.deepEqual(out, {
      status: 'escalate',
      outputs: {},
      reason: 'github.pr_reply: steps/gate/1/outputs/replies.json has two items with id Rename; give each item its own id (## F<n> …) and resume the run',
    });
    assert.deepEqual(gh.calls, []);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply escalates a gh failure; the resume posts only what was not posted', async () => {
  const s = await setup({ replies: REPLIES, commits: 'F1 abcdef0\nF3 1234567\n' });
  try {
    const gh = seeded();
    gh.fail('prComment', 'HTTP 502');
    const out = await mk(s, gh)(step(), s.ctx, s.io);
    assert.deepEqual(out, { status: 'escalate', outputs: {}, reason: 'github.pr_reply: gh prComment failed: HTTP 502' });
    const fresh = new FakeGh({ readFile: readBody });
    Object.assign(fresh, { issues: gh.issues, reviewComments: gh.reviewComments });
    assert.equal((await mk(s, fresh)(step(), s.ctx, s.io)).status, 'pass');
    assert.deepEqual(fresh.calls.filter((c) => c.method === 'replyToReviewComment'), []);
    assert.equal(fresh.calls.filter((c) => c.method === 'prComment').length, 1);
    assert.equal(gh.reviewComments.filter((c) => c.author === 'perc-bot').length, 2);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply escalates when git cannot read HEAD for {commit}', async () => {
  const s = await setup({ replies: [REPLIES[0]!] });
  try {
    const exec = new ExecRecorder();
    exec.respond((a) => a.join(' ') === 'rev-parse --short HEAD', { code: 128, stderr: 'fatal: not a git repository\n' });
    const out = await mk(s, seeded(), { exec })(step(), s.ctx, s.io);
    assert.deepEqual(out, {
      status: 'escalate',
      outputs: {},
      reason: `github.pr_reply: git rev-parse --short HEAD failed in ${s.worktree}: fatal: not a git repository; check the worktree and resume the run`,
    });
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply escalates when the replies output was recorded but its file is gone', async () => {
  const s = await setup({ replies: REPLIES });
  try {
    await fs.rm(path.join(s.runDir, 'steps/gate/1/outputs/replies.json'));
    const gh = seeded();
    const out = await mk(s, gh)(step(), s.ctx, s.io);
    assert.deepEqual(out, {
      status: 'escalate',
      outputs: {},
      reason: 'github.pr_reply: steps/gate/1/outputs/replies.json is missing; restore it (or answer the gate again) and resume the run',
    });
    assert.deepEqual(gh.calls, []);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply answers a review link with a PR comment starting Re: and skips a link that is not a PR comment', async () => {
  const review = `${PR}#pullrequestreview-9`;
  const other = `https://${REPO}/issues/3#issuecomment-5`;
  const s = await setup({
    replies: [
      { n: 1, id: 'F1', comment: review, body: 'Thanks, done.', post: true, applied: true },
      { n: 2, id: 'F2', comment: other, body: 'x', post: true, applied: true },
    ],
  });
  try {
    const gh = seeded();
    assert.equal((await mk(s, gh)(step(), s.ctx, s.io)).status, 'pass');
    const comments = (await gh.issue(REPO, 4)).comments;
    assert.deepEqual(comments.map((c) => c.body), [`Re: ${review}\n\nThanks, done.\n\n${marker('F1')}\n`]);
    assert.equal(await posted(s), `F1: ${comments[0]!.url}\nF2: skipped: ${other} is not a PR comment\n`);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply replies on and resolves the first comment of the thread when the link points at a reply inside it', async () => {
  const link = `${PR}#discussion_r12`;
  const s = await setup({ replies: [{ n: 1, id: 'F1', comment: link, body: 'Fixed.', post: true, applied: true }] });
  try {
    const gh = seeded();
    gh.addReviewComment(REPO, 4, { id: 12, author: 'alice', body: 'Still wrong.', root: 10 });
    assert.equal((await mk(s, gh)(step(true), s.ctx, s.io)).status, 'pass');
    assert.deepEqual(gh.calls.filter((c) => c.method === 'replyToReviewComment').map((c) => c.args.slice(0, 3)), [[REPO, 4, 10]]);
    assert.deepEqual(gh.resolvedThreads, [{ repo: REPO, number: 4, commentId: 10 }]);
    assert.equal(gh.reviewComments.filter((c) => c.author === 'perc-bot').every((c) => c.root === 10), true);
    const before = gh.reviewComments.length;
    assert.equal((await mk(s, gh)(step(true), s.ctx, s.io)).status, 'pass');
    assert.equal(gh.reviewComments.length, before);
  } finally {
    await rm(s.runDir);
  }
});

test('pr_reply escalates a discussion link on no review thread before posting anything, naming the PR and the id', async () => {
  const s = await setup({
    replies: [
      { n: 1, id: 'F1', comment: `${PR}#discussion_r10`, body: 'Fixed.', post: true, applied: true },
      { n: 2, id: 'F2', comment: `${PR}#discussion_r99`, body: 'Fixed too.', post: true, applied: true },
    ],
  });
  try {
    const gh = seeded();
    const out = await mk(s, gh)(step(true), s.ctx, s.io);
    assert.deepEqual(out, {
      status: 'escalate',
      outputs: {},
      reason: `github.pr_reply: comment 99 of item F2 is on no review thread of ${REPO}#4; fix its Comment: link in steps/gate/1/outputs/replies.json (or set its post and applied to false) and resume the run`,
    });
    assert.deepEqual(gh.calls.filter((c) => c.method === 'replyToReviewComment' || c.method === 'resolveReviewThread'), []);
  } finally {
    await rm(s.runDir);
  }
});

for (const [name, r, resolve, advice] of [
  ['an item that would only post', { post: true, applied: false }, false, 'set its post to false'],
  ['an item that would only resolve', { post: false, applied: true }, true, 'set its applied to false'],
] as const) {
  test(`pr_reply escalates a link on no thread for ${name} with advice that gets the run past it`, async () => {
    const s = await setup({ replies: [{ n: 1, id: 'F1', comment: `${PR}#discussion_r99`, body: 'Fixed.', ...r }] });
    try {
      const out = await mk(s, seeded())(step(resolve), s.ctx, s.io);
      assert.deepEqual(out, {
        status: 'escalate',
        outputs: {},
        reason: `github.pr_reply: comment 99 of item F1 is on no review thread of ${REPO}#4; fix its Comment: link in steps/gate/1/outputs/replies.json (or ${advice}) and resume the run`,
      });
    } finally {
      await rm(s.runDir);
    }
  });
}
