import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { StepRecord } from '../../src/engine/state.ts';
import type { RunContext } from '../../src/engine/runtime.ts';
import type { Graph, Step } from '../../src/graph/build.ts';
import { githubOpenPr, prBody } from '../../src/tracker/pr.ts';
import { FakeGh } from '../helpers/fake-gh.ts';

const REPO = 'github.com/o/r';
const rm = (d: string) => fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
const issue = { repo: REPO, number: 7, title: 'Fix it', url: `https://${REPO}/issues/7` };
const readBody = (f: string) => readFileSync(f, 'utf8');

test('prBody is only the closing line without a description', () => {
  assert.equal(prBody(7), 'Closes #7\n');
  assert.equal(prBody(7, '  \n'), 'Closes #7\n');
});

test('prBody without an issue has no Closes line', () => {
  assert.equal(prBody(undefined), '');
  assert.equal(prBody(undefined, '\n## What\n\nDid it.\n\n'), '## What\n\nDid it.\n');
});

test('prBody puts the trimmed description after the closing line', () => {
  assert.equal(prBody(7, '\n## What\n\nDid it.\n\n'), 'Closes #7\n\n## What\n\nDid it.\n');
});

const MISSING = '<missing>';

type Setup = { runDir: string; io: { stepDir: string; outputsDir: string }; ctx: RunContext };

async function setup(
  o: { unresolved?: string; prBody?: { step: string; text: string }[]; notes?: { round: number; text: string }[] } = {},
): Promise<Setup> {
  const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-pr-'));
  const stepDir = path.join(runDir, 'steps', 'deliver');
  const outputsDir = path.join(stepDir, 'outputs');
  await fs.mkdir(outputsDir, { recursive: true });
  await fs.writeFile(path.join(runDir, 'issue.json'), JSON.stringify(issue));
  await fs.mkdir(path.join(runDir, 'steps', 'implement.1'), { recursive: true });
  await fs.writeFile(path.join(runDir, 'steps', 'implement.1', 'summary.md'), 'Implemented it.');
  let unresolvedFindings: string | undefined;
  if (o.unresolved !== undefined) {
    unresolvedFindings = 'steps/review/findings.md';
    await fs.mkdir(path.join(runDir, 'steps', 'review'), { recursive: true });
    await fs.writeFile(path.join(runDir, unresolvedFindings), o.unresolved);
  }
  const previousOutputs: Record<string, Record<string, string>> = {
    'implement.0': { summary: 'steps/implement.0/summary.md' },
    'implement.1': { summary: 'steps/implement.1/summary.md' },
  };
  for (const e of o.prBody ?? []) {
    const rel = `steps/${e.step}/outputs/pr_body.md`;
    if (e.text !== MISSING) {
      await fs.mkdir(path.join(runDir, 'steps', e.step, 'outputs'), { recursive: true });
      await fs.writeFile(path.join(runDir, rel), e.text);
    }
    previousOutputs[e.step] = { pr_body: rel };
  }
  const history: StepRecord[] = [];
  for (const n of o.notes ?? []) {
    const rel = `steps/review/${n.round}/outputs/notes.md`;
    await fs.mkdir(path.join(runDir, 'steps', 'review', String(n.round), 'outputs'), { recursive: true });
    await fs.writeFile(path.join(runDir, rel), n.text);
    history.push({ stepId: 'review', attempt: n.round, startedAt: '', endedAt: '', status: 'pass', verifyRound: n.round, outputs: { notes: rel } });
  }
  const graph = {
    steps: [
      { id: 'implement.0', stage: 'implement', role: 'slot', slotLast: false },
      { id: 'implement.1', stage: 'implement', role: 'slot', slotLast: true },
      { id: 'review', stage: 'review', role: 'slot', slotLast: true },
      { id: 'pr-description', stage: 'deliver', role: 'hook', slotLast: false },
      { id: 'team-pr', stage: 'deliver', role: 'hook', slotLast: false },
      { id: 'deliver', stage: 'deliver', role: 'slot', slotLast: true },
    ] as Step[],
    backEdges: {
      'groom-gate': { id: 'groom-gate', onCap: 'escalate', maxRounds: 5 },
      review: { id: 'review', onCap: 'continue', maxRounds: 3 },
    },
  } as unknown as Graph;
  const ctx = {
    graph,
    state: {
      runId: 'r1',
      rounds: { review: 1 },
      groundVersions: { g: 'local' },
      history,
      ...(unresolvedFindings ? { unresolvedFindings } : {}),
    },
    previousOutputs,
  } as unknown as RunContext;
  return { runDir, io: { stepDir, outputsDir }, ctx };
}

const step = { id: 'deliver' } as Step;

const mk = (s: Setup, gh: FakeGh) =>
  githubOpenPr({ gh, runDir: s.runDir, worktree: '/wt', branch: 'percolator/r1', base: 'origin/main', push: async () => {} });

test('open_pr without a pr_body output opens the PR with only the closing line', async () => {
  const s = await setup();
  try {
    const gh = new FakeGh({ readFile: readBody });
    const pushes: string[][] = [];
    const h = githubOpenPr({
      gh, runDir: s.runDir, worktree: '/wt', branch: 'percolator/r1', base: 'origin/main',
      push: async (w, b) => void pushes.push([w, b]),
    });
    const out = await h(step, s.ctx, s.io);
    assert.equal(out.status, 'pass');
    assert.deepEqual(pushes, [['/wt', 'percolator/r1']]);
    const creates = gh.calls.filter((c) => c.method === 'createPr');
    assert.equal(creates.length, 1);
    const [repo, args] = creates[0]!.args as [string, { base: string; head: string; title: string; bodyFile: string }];
    assert.equal(repo, REPO);
    assert.deepEqual(
      { base: args.base, head: args.head, title: args.title },
      { base: 'main', head: 'percolator/r1', title: 'Fix it' },
    );
    assert.equal(args.bodyFile, path.join(s.io.stepDir, 'pr-body.md'));
    assert.equal(gh.prs[0]!.body, 'Closes #7\n');
    assert.equal(
      await fs.readFile(path.join(s.io.outputsDir, 'pr_url.md'), 'utf8'),
      `https://${REPO}/pull/1\n`,
    );
    assert.deepEqual(out.outputs, { pr_url: 'steps/deliver/outputs/pr_url.md' });
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr uses the pr_body output after the closing line', async () => {
  const s = await setup({ prBody: [{ step: 'pr-description', text: 'Adds X.\n' }] });
  try {
    const gh = new FakeGh({ readFile: readBody });
    assert.equal((await mk(s, gh)(step, s.ctx, s.io)).status, 'pass');
    assert.equal(gh.prs[0]!.body, 'Closes #7\n\nAdds X.\n');
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr leaves unresolved findings, summary, grounds and run id out of the body', async () => {
  const s = await setup({ unresolved: 'Still broken.' });
  try {
    const gh = new FakeGh({ readFile: readBody });
    assert.equal((await mk(s, gh)(step, s.ctx, s.io)).status, 'pass');
    assert.equal(gh.prs[0]!.body, 'Closes #7\n');
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr takes the last pr_body in graph order', async () => {
  const s = await setup({
    prBody: [{ step: 'team-pr', text: 'B' }, { step: 'pr-description', text: 'A' }],
  });
  try {
    const gh = new FakeGh({ readFile: readBody });
    assert.equal((await mk(s, gh)(step, s.ctx, s.io)).status, 'pass');
    assert.equal(gh.prs[0]!.body, 'Closes #7\n\nB\n');
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr treats a missing pr_body file as no description', async () => {
  const s = await setup({ prBody: [{ step: 'pr-description', text: MISSING }] });
  try {
    const gh = new FakeGh({ readFile: readBody });
    assert.equal((await mk(s, gh)(step, s.ctx, s.io)).status, 'pass');
    assert.equal(gh.prs[0]!.body, 'Closes #7\n');
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr rerun edits the existing PR to the new pr_body', async () => {
  const s = await setup({ prBody: [{ step: 'pr-description', text: 'A' }] });
  try {
    const gh = new FakeGh({ readFile: readBody });
    const h = mk(s, gh);
    await h(step, s.ctx, s.io);
    await fs.writeFile(path.join(s.runDir, 'steps', 'pr-description', 'outputs', 'pr_body.md'), 'B');
    assert.equal((await h(step, s.ctx, s.io)).status, 'pass');
    assert.equal(gh.calls.filter((c) => c.method === 'createPr').length, 1);
    assert.equal(gh.calls.filter((c) => c.method === 'editPr').length, 1);
    assert.equal(gh.prs.length, 1);
    assert.equal(gh.prs[0]!.body, 'Closes #7\n\nB\n');
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr run twice opens one PR', async () => {
  const s = await setup();
  try {
    const gh = new FakeGh({ readFile: readBody });
    const h = githubOpenPr({
      gh, runDir: s.runDir, worktree: '/wt', branch: 'b', base: 'main', push: async () => {},
    });
    await h(step, s.ctx, s.io);
    const again = await h(step, s.ctx, s.io);
    assert.equal(again.status, 'pass');
    assert.equal(gh.calls.filter((c) => c.method === 'createPr').length, 1);
    assert.equal(gh.calls.filter((c) => c.method === 'editPr').length, 1);
    assert.equal(gh.prs.length, 1);
    assert.equal(
      await fs.readFile(path.join(s.io.outputsDir, 'pr_url.md'), 'utf8'),
      `https://${REPO}/pull/1\n`,
    );
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr escalates on a push failure', async () => {
  const s = await setup();
  try {
    const gh = new FakeGh();
    const h = githubOpenPr({
      gh, runDir: s.runDir, worktree: '/wt', branch: 'b', base: 'main',
      push: async () => { throw new Error('remote rejected'); },
    });
    const out = await h(step, s.ctx, s.io);
    assert.equal(out.status, 'escalate');
    assert.equal(out.reason, 'github.open_pr: remote rejected');
    assert.equal(gh.calls.length, 0);
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr without an issue titles the PR <pipeline>: <runId> and closes nothing', async () => {
  const s = await setup({ prBody: [{ step: 'pr-description', text: 'Adds X.\n' }] });
  try {
    await fs.rm(path.join(s.runDir, 'issue.json'));
    const gh = new FakeGh({ readFile: readBody });
    const h = githubOpenPr({
      gh, runDir: s.runDir, worktree: '/wt', branch: 'percolator/r1', base: 'origin/main', push: async () => {},
      repo: REPO, pipeline: 'dd-alert', runId: 'r1',
    });
    assert.equal((await h(step, s.ctx, s.io)).status, 'pass');
    const pr = gh.prs[0]!;
    assert.deepEqual({ repo: pr.repo, title: pr.title, body: pr.body }, { repo: REPO, title: 'dd-alert: r1', body: 'Adds X.\n' });
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr takes its title from the latest pr_title output', async () => {
  const s = await setup();
  try {
    await fs.mkdir(path.join(s.runDir, 'steps', 'team-pr', 'outputs'), { recursive: true });
    await fs.writeFile(path.join(s.runDir, 'steps', 'team-pr', 'outputs', 'pr_title.md'), '  Fix the alert  \n');
    s.ctx.previousOutputs['team-pr'] = { pr_title: 'steps/team-pr/outputs/pr_title.md' };
    const gh = new FakeGh({ readFile: readBody });
    assert.equal((await mk(s, gh)(step, s.ctx, s.io)).status, 'pass');
    assert.equal(gh.prs[0]!.title, 'Fix the alert');
  } finally {
    await rm(s.runDir);
  }
});

test('prBody of a fan-out slice says Part of #<n>, which closes nothing', () => {
  assert.equal(prBody(7, 'Adds X.\n', { slice: true }), 'Part of #7\n\nAdds X.\n');
});

test('open_pr of a fan-out slice titles the PR <issue title>: <slice title> and leaves the issue open', async () => {
  const s = await setup({ prBody: [{ step: 'pr-description', text: 'Adds X.\n' }] });
  try {
    const gh = new FakeGh({ readFile: readBody });
    const h = githubOpenPr({
      gh, runDir: s.runDir, worktree: '/wt', branch: 'percolator/r1-s2', base: 'origin/main', push: async () => {},
      slice: { title: 'Parser' },
    });
    assert.equal((await h(step, s.ctx, s.io)).status, 'pass');
    assert.deepEqual({ title: gh.prs[0]!.title, body: gh.prs[0]!.body }, { title: 'Fix it: Parser', body: 'Part of #7\n\nAdds X.\n' });
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr of a fan-out slice without an issue titles the PR <pipeline>: <slice title>', async () => {
  const s = await setup();
  try {
    await fs.rm(path.join(s.runDir, 'issue.json'));
    const gh = new FakeGh({ readFile: readBody });
    const h = githubOpenPr({
      gh, runDir: s.runDir, worktree: '/wt', branch: 'percolator/r1-s2', base: 'origin/main', push: async () => {},
      repo: REPO, pipeline: 'split', runId: 'r1-s2', slice: { title: 'Parser' },
    });
    assert.equal((await h(step, s.ctx, s.io)).status, 'pass');
    assert.equal(gh.prs[0]!.title, 'split: Parser');
  } finally {
    await rm(s.runDir);
  }
});

test('prBody puts the notes after the description', () => {
  assert.equal(
    prBody(7, 'Adds X.', { notes: '## Noticed in review, not fixed\n\nN.' }),
    'Closes #7\n\nAdds X.\n\n## Noticed in review, not fixed\n\nN.\n',
  );
});

test('open_pr adds the notes of every verify round to the body', async () => {
  const s = await setup({ notes: [{ round: 4, text: 'N4.' }, { round: 5, text: 'N5.\n' }] });
  try {
    const gh = new FakeGh({ readFile: readBody });
    assert.equal((await mk(s, gh)(step, s.ctx, s.io)).status, 'pass');
    assert.equal(gh.prs[0]!.body, 'Closes #7\n\n## Noticed in review, not fixed\n\n### Review round 4 (after the cap)\n\nN4.\n\n### Review round 5 (after the cap)\n\nN5.\n');
  } finally {
    await rm(s.runDir);
  }
});

test('open_pr rerun keeps one notes section', async () => {
  const s = await setup({ prBody: [{ step: 'pr-description', text: 'A' }], notes: [{ round: 4, text: 'N4.' }] });
  try {
    const gh = new FakeGh({ readFile: readBody });
    const h = mk(s, gh);
    await h(step, s.ctx, s.io);
    assert.equal((await h(step, s.ctx, s.io)).status, 'pass');
    assert.equal(gh.prs.length, 1);
    assert.equal(gh.prs[0]!.body, 'Closes #7\n\nA\n\n## Noticed in review, not fixed\n\nN4.\n');
  } finally {
    await rm(s.runDir);
  }
});

// --- a PR of a stack (part k of n) ---

import { readStack, writeStack } from '../../src/stack/file.ts';
import type { StackFile } from '../../src/stack/file.ts';
import { FakeStackGit } from '../helpers/fake-stack-git.ts';

const PARENT = 'r1';
const stackFile = (): StackFile => ({
  version: 1,
  parent: PARENT,
  pipeline: 'feature',
  ticket: issue.url,
  issue: 7,
  repo: REPO,
  base: 'main',
  followed: true,
  prs: [1, 2, 3].map((k) => ({
    k,
    title: ['Add the key', 'Cut it', 'Watch it'][k - 1]!,
    runId: `${PARENT}-p${k}`,
    branch: `percolator/${PARENT}-p${k}`,
    base: k === 1 ? 'main' : `percolator/${PARENT}-p${k - 1}`,
    end: `end${k}`,
    state: 'pending' as const,
  })),
});

async function stackSetup(k: number, firstPr: 'ready' | 'draft' = 'ready') {
  const s = await setup({ prBody: [{ step: 'pr-description', text: 'Adds X.\n' }] });
  const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-pr-parent-'));
  await writeStack(parentDir, stackFile());
  const git = new FakeStackGit();
  git.refs.set('HEAD', 'headsha');
  git.refs.set(k === 1 ? 'origin/main' : `percolator/${PARENT}-p${k - 1}`, 'basesha');
  const gh = new FakeGh({ readFile: readBody });
  const h = githubOpenPr({
    gh, runDir: s.runDir, worktree: '/wt', branch: `percolator/${PARENT}-p${k}`,
    base: k === 1 ? 'origin/main' : `percolator/${PARENT}-p${k - 1}`, push: async () => {},
    runId: `${PARENT}-p${k}`,
    stack: { parentDir, parent: PARENT, k, n: 3, firstPr, git },
  });
  const cleanup = async () => { await rm(s.runDir); await rm(parentDir); };
  return { s, gh, h, git, parentDir, cleanup };
}

test('PR 1 of 3 opens ready against the base with Ref', async () => {
  const t = await stackSetup(1);
  try {
    assert.equal((await t.h(step, t.s.ctx, t.s.io)).status, 'pass');
    const [, args] = t.gh.calls.find((c) => c.method === 'createPr')!.args as [string, { base: string; draft?: boolean; title: string }];
    assert.equal(args.base, 'main');
    assert.notEqual(args.draft, true);
    assert.equal(args.title, 'Fix it (1/3): Add the key');
    const body = t.gh.prs[0]!.body;
    assert.ok(body.startsWith('Part 1 of 3 · Ref #7'), body);
    assert.ok(body.endsWith(`<!-- percolator:stack run=${PARENT} k=1 n=3 -->\n`), body);
  } finally {
    await t.cleanup();
  }
});

test('PR 2 of 3 opens as a draft against PR 1\'s branch', async () => {
  const t = await stackSetup(2);
  try {
    assert.equal((await t.h(step, t.s.ctx, t.s.io)).status, 'pass');
    const [, args] = t.gh.calls.find((c) => c.method === 'createPr')!.args as [string, { base: string; draft?: boolean }];
    assert.equal(args.base, `percolator/${PARENT}-p1`);
    assert.equal(args.draft, true);
  } finally {
    await t.cleanup();
  }
});

test('PR 3 of 3 says Closes', async () => {
  const t = await stackSetup(3);
  try {
    assert.equal((await t.h(step, t.s.ctx, t.s.io)).status, 'pass');
    assert.ok(t.gh.prs[0]!.body.startsWith('Part 3 of 3 · Closes #7'));
  } finally {
    await t.cleanup();
  }
});

test('first_pr: draft opens PR 1 as a draft', async () => {
  const t = await stackSetup(1, 'draft');
  try {
    assert.equal((await t.h(step, t.s.ctx, t.s.io)).status, 'pass');
    assert.equal(t.gh.prs[0]!.draft, true);
  } finally {
    await t.cleanup();
  }
});

test('a resume edits the open PR instead of opening another', async () => {
  const t = await stackSetup(2);
  try {
    await t.h(step, t.s.ctx, t.s.io);
    assert.equal((await t.h(step, t.s.ctx, t.s.io)).status, 'pass');
    assert.equal(t.gh.calls.filter((c) => c.method === 'createPr').length, 1);
    assert.equal(t.gh.calls.filter((c) => c.method === 'editPr').length, 1);
    assert.equal(t.gh.prs.length, 1);
  } finally {
    await t.cleanup();
  }
});

test('stack.json records the PR\'s number, url, state, head and onto', async () => {
  const t = await stackSetup(2);
  try {
    await t.h(step, t.s.ctx, t.s.io);
    const pr = (await readStack(t.parentDir))!.prs[1]!;
    assert.deepEqual(
      { number: pr.number, url: pr.url, state: pr.state, head: pr.head, onto: pr.onto },
      { number: 1, url: `https://${REPO}/pull/1`, state: 'draft', head: 'headsha', onto: 'basesha' },
    );
  } finally {
    await t.cleanup();
  }
});

test('the description is saved in the parent run dir under the PR\'s number', async () => {
  const t = await stackSetup(1);
  try {
    await t.h(step, t.s.ctx, t.s.io);
    assert.equal(await fs.readFile(path.join(t.parentDir, 'stack-prs', '1.md'), 'utf8'), 'Adds X.');
  } finally {
    await t.cleanup();
  }
});

test('a cherry-pick still in progress escalates and opens nothing', async () => {
  const t = await stackSetup(1);
  try {
    t.git.inProgressState = 'cherry-pick';
    const out = await t.h(step, t.s.ctx, t.s.io);
    assert.equal(out.status, 'escalate');
    assert.equal(
      out.reason,
      'github.open_pr: a cherry-pick is still in progress in /wt; finish it (git cherry-pick --continue), then perc resume r1-p1',
    );
    assert.equal(t.gh.calls.filter((c) => c.method === 'createPr').length, 0);
  } finally {
    await t.cleanup();
  }
});

test('a stack PR whose parent has no stack.json escalates, naming the parent run', async () => {
  const t = await stackSetup(1);
  try {
    await fs.rm(path.join(t.parentDir, 'stack.json'));
    const out = await t.h(step, t.s.ctx, t.s.io);
    assert.equal(out.status, 'escalate');
    assert.equal(
      out.reason,
      `github.open_pr: ${path.join(t.parentDir, 'stack.json')} does not exist; restore it or delete run ${PARENT}`,
    );
  } finally {
    await t.cleanup();
  }
});

test('a cherry-pick in progress in a run with no id still tells what to resume', async () => {
  const s = await setup({ prBody: [{ step: 'pr-description', text: 'Adds X.\n' }] });
  try {
    const git = new FakeStackGit();
    git.inProgressState = 'cherry-pick';
    const h = githubOpenPr({
      gh: new FakeGh({ readFile: readBody }), runDir: s.runDir, worktree: '/wt', branch: 'percolator/x', base: 'origin/main',
      push: async () => {}, stack: { parentDir: s.runDir, parent: PARENT, k: 1, n: 3, firstPr: 'ready', git },
    });
    const out = await h(step, s.ctx, s.io);
    assert.equal(out.reason, 'github.open_pr: a cherry-pick is still in progress in /wt; finish it (git cherry-pick --continue), then resume the run');
  } finally {
    await rm(s.runDir);
  }
});

// --- a createPr answer that is no PR URL ---

class OddUrlGh extends FakeGh {
  override async createPr(repo: string, o: { base: string; head: string; title: string; bodyFile: string; draft?: boolean }): Promise<string> {
    await super.createPr(repo, o);
    if (this.hide) this.prs.pop();
    return 'created\n  (a warning gh printed)\n';
  }
  hide = false;
}

function oddStackSetup(hide: boolean) {
  return stackSetup(1).then((t) => {
    const gh = new OddUrlGh({ readFile: readBody });
    gh.hide = hide;
    const h = githubOpenPr({
      gh, runDir: t.s.runDir, worktree: '/wt', branch: `percolator/${PARENT}-p1`, base: 'origin/main', push: async () => {},
      runId: `${PARENT}-p1`, stack: { parentDir: t.parentDir, parent: PARENT, k: 1, n: 3, firstPr: 'ready', git: t.git },
    });
    return { ...t, gh, h };
  });
}

test('a createPr answer without a PR URL: the PR is looked up by its branch and its number stored', async () => {
  const t = await oddStackSetup(false);
  try {
    assert.equal((await t.h(step, t.s.ctx, t.s.io)).status, 'pass');
    const pr = (await readStack(t.parentDir))!.prs[0]!;
    assert.deepEqual({ number: pr.number, url: pr.url }, { number: 1, url: `https://${REPO}/pull/1` });
    assert.equal(await fs.readFile(path.join(t.parentDir, 'stack-prs', '1.md'), 'utf8'), 'Adds X.');
  } finally {
    await t.cleanup();
  }
});

test('a createPr answer without a PR URL and no PR on the branch escalates and stores nothing', async () => {
  const t = await oddStackSetup(true);
  try {
    const out = await t.h(step, t.s.ctx, t.s.io);
    assert.equal(out.status, 'escalate');
    assert.equal(
      out.reason,
      `github.open_pr: gh pr create printed "created (a warning gh printed)", not a PR URL, and no open PR has the branch percolator/${PARENT}-p1; check the repository's PRs, then perc resume ${PARENT}-p1`,
    );
    assert.equal((await readStack(t.parentDir))!.prs[0]!.number, undefined);
  } finally {
    await t.cleanup();
  }
});
