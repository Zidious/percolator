import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeGh, boardCard } from '../helpers/fake-gh.ts';
import { commentIdOf } from '../../src/tracker/gh.ts';

test('FakeGh comments are authored by the user with increasing createdAt', async () => {
  const gh = new FakeGh({ user: 'bot' });
  gh.addIssue('github.com/o/r', 1);
  const u1 = await gh.comment('github.com/o/r', 1, 'a.md');
  const u2 = await gh.comment('github.com/o/r', 1, 'b.md');
  assert.notEqual(u1, u2);
  const i = await gh.issue('github.com/o/r', 1);
  assert.deepEqual(i.comments.map((c) => c.author), ['bot', 'bot']);
  assert.ok(i.comments[0]!.createdAt < i.comments[1]!.createdAt);
  assert.equal(i.comments[0]!.url, u1);
});

test('FakeGh createPr is found by findPr and fail() throws GhError', async () => {
  const gh = new FakeGh();
  const url = await gh.createPr('github.com/o/r', { base: 'main', head: 'h', title: 't', bodyFile: 'b' });
  assert.deepEqual(await gh.findPr('github.com/o/r', 'h'), { number: 1, url });
  gh.fail('user', 'boom');
  await assert.rejects(gh.user(), { name: 'GhError', message: 'gh user failed: boom' });
});

test('FakeGh editPr sets the body, and the title only when given one', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh({ readFile: (f) => `body of ${f}` });
  await gh.createPr(R, { base: 'main', head: 'h', title: 't', bodyFile: 'b' });
  await gh.editPr(R, 1, 'c.md');
  assert.deepEqual([gh.prs[0]!.title, gh.prs[0]!.body], ['t', 'body of c.md']);
  await gh.editPr(R, 1, 'd.md', 'New title');
  assert.deepEqual([gh.prs[0]!.title, gh.prs[0]!.body], ['New title', 'body of d.md']);
  assert.deepEqual(gh.calls.filter((c) => c.method === 'editPr').map((c) => c.args), [[R, 1, 'c.md'], [R, 1, 'd.md', 'New title']]);
});

test('FakeGh editComment replaces the body, records it and returns a later updatedAt', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh({ user: 'bot', readFile: (f) => `body of ${f}` });
  gh.addIssue(R, 1);
  const url = await gh.comment(R, 1, 'a.md');
  const c0 = (await gh.issue(R, 1)).comments[0]!;
  assert.equal(c0.id, commentIdOf(url));
  const at = await gh.editComment(R, c0.id, 'b.md');
  const c1 = (await gh.issue(R, 1)).comments[0]!;
  assert.equal(c1.body, 'body of b.md');
  assert.equal(c1.createdAt, c0.createdAt);
  assert.ok(at > c0.createdAt);
  assert.equal(gh.bodies.at(-1), 'body of b.md');
});

test('FakeGh editComment of an unknown id throws GhError', async () => {
  const gh = new FakeGh();
  gh.addIssue('github.com/o/r', 1);
  await assert.rejects(gh.editComment('github.com/o/r', 99, 'b.md'),
    { name: 'GhError', message: 'gh editComment failed: comment 99 not found' });
});

test('FakeGh issues carry labels, empty unless seeded', async () => {
  const gh = new FakeGh();
  gh.addIssue('github.com/o/r', 1);
  gh.addIssue('github.com/o/r', 2, { labels: ['pipeline:hotfix'] });
  assert.deepEqual((await gh.issue('github.com/o/r', 1)).labels, []);
  assert.deepEqual((await gh.issue('github.com/o/r', 2)).labels, ['pipeline:hotfix']);
});

test('FakeGh myIssues lists the issues its user opened, newest first, up to 50', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh({ user: 'bot', readFile: (f) => `draft ${f}` });
  gh.addIssue(R, 3);
  const url = await gh.createIssue(R, { title: 'New', bodyFile: '1' });
  assert.equal(url, 'https://github.com/o/r/issues/4');
  gh.addIssue(R, 5, { author: 'bot', state: 'CLOSED', body: 'closed one' });
  assert.deepEqual(await gh.myIssues(R), [
    { number: 5, url: 'https://github.com/o/r/issues/5', body: 'closed one' },
    { number: 4, url, body: 'draft 1' },
  ]);
  assert.deepEqual(await gh.myIssues('github.com/o/other'), []);
  for (let n = 6; n < 60; n++) gh.addIssue(R, n, { author: 'bot' });
  const many = await gh.myIssues(R);
  assert.equal(many.length, 50);
  assert.equal(many[0]!.number, 59);
  const i = await gh.issue(R, 4);
  assert.equal(i.title, 'New');
  assert.equal(i.author, 'bot');
});

test('FakeGh findComment finds the marked comment', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh();
  gh.addIssue(R, 1);
  gh.addComment(R, 1, 'alice', 'hello');
  const c = gh.addComment(R, 1, 'bot', 'done <!-- m -->');
  assert.deepEqual(await gh.findComment(R, 1, '<!-- m -->'), c);
  assert.equal(await gh.findComment(R, 1, '<!-- other -->'), undefined);
  assert.deepEqual(gh.calls.at(-1), { method: 'findComment', args: [R, 1, '<!-- other -->'] });
});

test('FakeGh createRelease is found by release', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh({ readFile: () => 'notes' });
  assert.equal(await gh.release(R, 'v1'), undefined);
  const url = await gh.createRelease(R, { tag: 'v1', target: 'abc', notesFile: 'n.md' });
  assert.equal(url, 'https://github.com/o/r/releases/tag/v1');
  assert.deepEqual(await gh.release(R, 'v1'), { url, body: 'notes' });
  assert.deepEqual(gh.releases, [{ repo: R, tag: 'v1', target: 'abc', notes: 'notes', url }]);
});

test('FakeGh postReview is listed by prReviews', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh({ readFile: () => 'looks fine <!-- percolator:review run=r1 -->' });
  assert.deepEqual(await gh.prReviews(R, 4), []);
  const url = await gh.postReview(R, 4, 'r.md');
  assert.equal(url, 'https://github.com/o/r/pull/4#pullrequestreview-1');
  assert.deepEqual(await gh.prReviews(R, 4), [{ body: 'looks fine <!-- percolator:review run=r1 -->', url }]);
  assert.deepEqual(await gh.prReviews(R, 5), []);
});

test('FakeGh advisoryFork returns a fork and refuses a malformed id', async () => {
  const gh = new FakeGh();
  assert.deepEqual(await gh.advisoryFork('github.com/o/r', 'GHSA-2345-6789-cfgh'), {
    fullName: 'o/r-ghsa-2345-6789-cfgh', cloneUrl: 'https://github.com/o/r-ghsa-2345-6789-cfgh.git',
  });
  assert.equal(gh.forks.length, 1);
  await assert.rejects(gh.advisoryFork('github.com/o/r', 'x'), { message: 'advisory "x" is not a GHSA id (GHSA-xxxx-xxxx-xxxx)' });
});

test('FakeGh listIssues lists open issues with the label', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh();
  gh.addIssue(R, 1, { labels: ['perc:triage'] });
  gh.addIssue(R, 2, { labels: ['bug'] });
  gh.addIssue(R, 3, { labels: ['perc:triage'], state: 'CLOSED' });
  gh.addIssue('github.com/o/other', 4, { labels: ['perc:triage'] });
  assert.deepEqual(await gh.listIssues(R, { label: 'perc:triage' }), [{ number: 1, url: 'https://github.com/o/r/issues/1' }]);
  assert.deepEqual(gh.calls.at(-1), { method: 'listIssues', args: [R, { label: 'perc:triage' }] });
});

test('FakeGh listPrs lists the repo PRs with authors', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh({ user: 'bot' });
  const url = await gh.createPr(R, { base: 'main', head: 'h', title: 't', bodyFile: 'b' });
  gh.addPr(R, { head: 'dependabot/npm/x', author: 'app/dependabot' });
  await gh.createPr('github.com/o/other', { base: 'main', head: 'h', title: 't', bodyFile: 'b' });
  assert.deepEqual(await gh.listPrs(R), [
    { number: 1, url, author: 'bot' },
    { number: 2, url: 'https://github.com/o/r/pull/2', author: 'app/dependabot' },
  ]);
});

test('FakeGh failedRuns filters by repo, branch and workflow', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh();
  const ci = gh.addFailedRun(R, { branch: 'main', workflowName: 'CI', workflow: 'ci.yml' });
  const lint = gh.addFailedRun(R, { branch: 'main', workflowName: 'Lint' });
  gh.addFailedRun(R, { branch: 'dev', workflowName: 'CI' });
  assert.deepEqual(ci, { databaseId: 1, attempt: 1, url: 'https://github.com/o/r/actions/runs/1', workflowName: 'CI' });
  assert.deepEqual(await gh.failedRuns(R, { branch: 'main' }), [ci, lint]);
  assert.deepEqual(await gh.failedRuns(R, { branch: 'main', workflow: 'ci.yml' }), [ci]);
  assert.deepEqual(await gh.failedRuns(R, { branch: 'main', workflow: 'Lint' }), [lint]);
  assert.deepEqual(await gh.failedRuns('github.com/o/other', { branch: 'main' }), []);
  gh.rerun(ci.databaseId);
  assert.deepEqual(await gh.failedRuns(R, { branch: 'main', workflow: 'ci.yml' }), [{ ...ci, attempt: 2 }]);
  assert.throws(() => gh.rerun(99), { message: 'FakeGh: no run 99' });
});

test('FakeGh keeps posted review replies, lists them and resolves threads', async () => {
  const R = 'github.com/o/r';
  const body = 'fixed <!-- percolator:reply run=r1 item=1 -->';
  const gh = new FakeGh({ readFile: () => body });
  gh.addReviewComment(R, 4, { id: 11, author: 'rev', body: 'rename this' });
  const url = await gh.replyToReviewComment(R, 4, 11, 'r.md');
  assert.equal(url, 'https://github.com/o/r/pull/4#discussion_r12');
  const all = await gh.prReviewComments(R, 4);
  assert.deepEqual(all.map((c) => [c.id, c.author, c.body]), [[11, 'rev', 'rename this'], [12, 'perc-bot', body]]);
  assert.deepEqual(await gh.prReviewComments(R, 5), []);
  await gh.resolveReviewThread(R, 4, 11);
  assert.deepEqual(gh.resolvedThreads, [{ repo: R, number: 4, commentId: 11 }]);
  await assert.rejects(gh.replyToReviewComment(R, 4, 999, 'r.md'),
    { message: 'gh replyToReviewComment failed: review comment 999 not found on pull request 4' });
  await assert.rejects(gh.resolveReviewThread(R, 4, 999),
    { message: 'gh resolveReviewThread failed: review comment 999 not found on pull request 4' });
});

test('FakeGh models threads: a reply joins its thread, a reply to a reply is refused, the root of any comment is found', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh({ readFile: () => 'ok' });
  gh.addReviewComment(R, 4, { id: 11, author: 'rev', body: 'rename this' });
  const reply = await gh.replyToReviewComment(R, 4, 11, 'r.md');
  assert.equal(reply, 'https://github.com/o/r/pull/4#discussion_r12');
  assert.equal(await gh.reviewThreadRoot(R, 4, 12), 11);
  assert.equal(await gh.reviewThreadRoot(R, 4, 11), 11);
  assert.equal(await gh.reviewThreadRoot(R, 4, 999), undefined);
  await assert.rejects(gh.replyToReviewComment(R, 4, 12, 'r.md'),
    { message: 'gh replyToReviewComment failed: review comment 12 is a reply; use the first comment of its thread, 11' });
  await assert.rejects(gh.resolveReviewThread(R, 4, 12),
    { message: 'gh resolveReviewThread failed: review comment 12 is a reply; use the first comment of its thread, 11' });
});

test('FakeGh prComment and prComments post and list the conversation of a PR', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh({ readFile: () => 'hello' });
  gh.addIssue(R, 4);
  const url = await gh.prComment(R, 4, 'c.md');
  assert.deepEqual((await gh.prComments(R, 4)).map((c) => [c.url, c.author, c.body]), [[url, 'perc-bot', 'hello']]);
});

test('FakeGh draft PRs: createPr draft, readyPr, retargetPr, closePr, prView', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh();
  await gh.createPr(R, { base: 'main', head: 'h', title: 't', bodyFile: 'b', draft: true });
  assert.equal(gh.prs[0]!.draft, true);
  assert.deepEqual(await gh.prView(R, 1), {
    number: 1, url: `https://${R}/pull/1`, state: 'OPEN', isDraft: true, baseRefName: 'main', headRefName: 'h', headRefOid: '', mergeable: 'MERGEABLE',
  });
  await gh.readyPr(R, 1);
  assert.equal(gh.prs[0]!.draft, false);
  await gh.retargetPr(R, 1, 'dev');
  assert.equal(gh.prs[0]!.base, 'dev');
  await gh.closePr(R, 1, 'bye');
  assert.equal(gh.prs[0]!.state, 'CLOSED');
  assert.equal(gh.prs[0]!.closeComment, 'bye');
  assert.equal((await gh.prView(R, 1)).state, 'CLOSED');
  assert.equal(await gh.findPr(R, 'h'), undefined);
});

test('FakeGh prView of an unknown number throws GhError', async () => {
  await assert.rejects(new FakeGh().prView('github.com/o/r', 5), {
    name: 'GhError', message: 'gh pr view failed: no pull request found',
  });
});

test('FakeGh prView reports seeded headSha, mergeable and state', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh();
  gh.addPr(R, { number: 4, headSha: 'deadbeef', mergeable: 'CONFLICTING', state: 'MERGED' });
  const v = await gh.prView(R, 4);
  assert.equal(v.headRefOid, 'deadbeef');
  assert.equal(v.mergeable, 'CONFLICTING');
  assert.equal(v.state, 'MERGED');
});

test('FakeGh issueBoards returns a copy and setBoardColumn changes the value', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh();
  assert.deepEqual(await gh.issueBoards(R, 1), []);
  gh.boards.set(`${R}#1`, [boardCard({ id: 'P1', title: 'Roadmap', columns: ['Todo', 'In Progress'], at: 'Todo' })]);
  const first = await gh.issueBoards(R, 1);
  assert.equal(first[0]!.project.url, 'https://github.com/users/o/projects/P1');
  const f = first[0]!.fields[0]!;
  assert.equal(f.name, 'Status');
  assert.deepEqual(f.options, [{ id: 'P1:Todo', name: 'Todo' }, { id: 'P1:In Progress', name: 'In Progress' }]);
  assert.deepEqual(first[0]!.values, { [f.id]: 'P1:Todo' });
  first[0]!.values[f.id] = 'mutated';
  assert.equal((await gh.issueBoards(R, 1))[0]!.values[f.id], 'P1:Todo');
  await gh.setBoardColumn(R, { projectId: 'P1', itemId: first[0]!.itemId, fieldId: f.id, optionId: 'P1:In Progress' });
  assert.equal((await gh.issueBoards(R, 1))[0]!.values[f.id], 'P1:In Progress');
  assert.deepEqual(gh.calls.map((c) => c.method), ['issueBoards', 'issueBoards', 'issueBoards', 'setBoardColumn', 'issueBoards']);
});

test('FakeGh setBoardColumn only touches cards of issues in that repo', async () => {
  const gh = new FakeGh();
  gh.boards.set('github.com/o/a#1', [boardCard({ id: 'P1', title: 'T', columns: ['Todo', 'Done'], at: 'Todo' })]);
  gh.boards.set('github.com/o/b#1', [boardCard({ id: 'P1', title: 'T', columns: ['Todo', 'Done'], at: 'Todo' })]);
  const f = 'P1:field';
  await gh.setBoardColumn('github.com/o/b', { projectId: 'P1', itemId: 'P1:item', fieldId: f, optionId: 'P1:Done' });
  assert.equal((await gh.issueBoards('github.com/o/a', 1))[0]!.values[f], 'P1:Todo');
  assert.equal((await gh.issueBoards('github.com/o/b', 1))[0]!.values[f], 'P1:Done');
  await assert.rejects(gh.setBoardColumn('github.com/o/c', { projectId: 'P1', itemId: 'P1:item', fieldId: f, optionId: 'P1:Done' }),
    { name: 'GhError' });
});

test("FakeGh fail('setBoardColumn') rejects with GhError", async () => {
  const gh = new FakeGh();
  gh.fail('setBoardColumn', 'boom');
  await assert.rejects(gh.setBoardColumn('github.com/o/r', { projectId: 'P', itemId: 'I', fieldId: 'F', optionId: 'o' }),
    { name: 'GhError', message: 'gh setBoardColumn failed: boom' });
});

test('FakeGh setBoardColumn rejects a field the card lacks or an option of another field', async () => {
  const R = 'github.com/o/r';
  const gh = new FakeGh();
  const status = boardCard({ id: 'P1', title: 'T', columns: ['Todo', 'Done'], at: 'Todo' });
  status.fields.push({ id: 'stage', name: 'Stage', options: [{ id: 'S:Doing', name: 'Doing' }] });
  gh.boards.set(`${R}#1`, [status]);
  const move = (fieldId: string, optionId: string) => gh.setBoardColumn(R, { projectId: 'P1', itemId: 'P1:item', fieldId, optionId });
  await assert.rejects(move('nope', 'P1:Done'), { name: 'GhError', message: 'gh api project move failed: no field nope on project P1' });
  await assert.rejects(move('P1:field', 'S:Doing'), { name: 'GhError', message: 'gh api project move failed: no option S:Doing in field P1:field' });
  assert.equal((await gh.issueBoards(R, 1))[0]!.values['P1:field'], 'P1:Todo');
  await move('stage', 'S:Doing');
  assert.equal((await gh.issueBoards(R, 1))[0]!.values['stage'], 'S:Doing');
});
