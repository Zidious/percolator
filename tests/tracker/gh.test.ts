import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliGh, GhError, ISSUE_BOARDS_QUERY, SET_COLUMN_MUTATION } from '../../src/tracker/gh.ts';
import { ExecRecorder } from '../helpers/exec-recorder.ts';

const R = 'github.com/o/r';

test('issue runs gh issue view and parses the result', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, {
    stdout: JSON.stringify({
      number: 5, title: 'T', body: 'B', url: 'u', state: 'OPEN', author: { login: 'me' },
      comments: [{ author: { login: 'bob' }, body: 'hi', createdAt: '2026-01-01T00:00:00Z', url: 'cu' }],
    }),
  });
  const issue = await cliGh({ exec: rec.exec }).issue(R, 5);
  assert.deepEqual(rec.calls[0]!.args, ['issue', 'view', '--repo', R, '--json', 'number,title,body,url,state,author,comments,labels', '--', '5']);
  assert.equal(rec.calls[0]!.file, 'gh');
  assert.deepEqual(issue, {
    number: 5, title: 'T', body: 'B', url: 'u', state: 'OPEN', author: 'me', labels: [],
    comments: [{ id: 0, author: 'bob', body: 'hi', createdAt: '2026-01-01T00:00:00Z', url: 'cu' }],
  });
});

test('every call carries the prompt-free env', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'me\n' });
  assert.equal(await cliGh({ exec: rec.exec }).user(), 'me');
  assert.deepEqual(rec.calls[0]!.args, ['api', 'user', '--jq', '.login']);
  assert.equal(rec.calls[0]!.opts?.env?.['GH_PROMPT_DISABLED'], '1');
  assert.equal(rec.calls[0]!.opts?.env?.['GH_NO_UPDATE_NOTIFIER'], '1');
  assert.equal(rec.calls[0]!.opts?.env?.['NO_COLOR'], '1');
});

test('comment returns the trimmed url', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'https://x/c/1\n' });
  assert.equal(await cliGh({ exec: rec.exec }).comment(R, 5, 'f.md'), 'https://x/c/1');
  const a = rec.calls[0]!.args;
  assert.deepEqual(a.slice(-4), ['--body-file', 'f.md', '--', '5']);
  assert.deepEqual(a.slice(0, 4), ['issue', 'comment', '--repo', R]);
});

test('findPr returns undefined for none and the first match otherwise', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '[]' });
  const gh = cliGh({ exec: rec.exec });
  assert.equal(await gh.findPr(R, 'br'), undefined);
  assert.deepEqual(rec.calls[0]!.args, ['pr', 'list', '--repo', R, '--head', 'br', '--state', 'open', '--json', 'number,url']);
  const rec2 = new ExecRecorder();
  rec2.respond(() => true, { stdout: '[{"number":3,"url":"pu"}]' });
  assert.deepEqual(await cliGh({ exec: rec2.exec }).findPr(R, 'br'), { number: 3, url: 'pu' });
});

test('createPr passes values and returns the url; editPr uses body-file', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'https://x/pull/9\n' });
  const gh = cliGh({ exec: rec.exec });
  assert.equal(await gh.createPr(R, { base: 'main', head: 'h', title: 'Ti', bodyFile: 'b.md' }), 'https://x/pull/9');
  assert.deepEqual(rec.calls[0]!.args, ['pr', 'create', '--repo', R, '--base', 'main', '--head', 'h', '--title=Ti', '--body-file', 'b.md']);
  await gh.editPr(R, 9, 'b.md');
  assert.deepEqual(rec.calls[1]!.args, ['pr', 'edit', '--repo', R, '--body-file', 'b.md', '--', '9']);
});

test('createPr refuses dash-leading values', async () => {
  const gh = cliGh({ exec: new ExecRecorder().exec });
  const o = { base: 'main', head: 'h', title: 't', bodyFile: 'b' };
  await assert.rejects(gh.createPr(R, { ...o, head: '-x' }), { message: 'gh pr create: head must not start with "-": -x' });
  await assert.rejects(gh.createPr(R, { ...o, base: '-x' }), { message: 'gh pr create: base must not start with "-": -x' });
  await assert.rejects(gh.findPr(R, '-x'), { message: 'gh pr list: head must not start with "-": -x' });
});

test('createPr passes a dash-leading title as one --title= token', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'https://x/pull/9\n' });
  const gh = cliGh({ exec: rec.exec });
  assert.equal(await gh.createPr(R, { base: 'main', head: 'h', title: '-x fix', bodyFile: 'b.md' }), 'https://x/pull/9');
  assert.deepEqual(rec.calls[0]!.args, ['pr', 'create', '--repo', R, '--base', 'main', '--head', 'h', '--title=-x fix', '--body-file', 'b.md']);
});

test('a non-zero exit throws GhError keeping the stderr text', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { code: 4, stderr: '  To get started with GitHub CLI, please run: gh auth login\n' });
  await assert.rejects(cliGh({ exec: rec.exec }).issue(R, 5), (e: unknown) => {
    assert.ok(e instanceof GhError);
    assert.equal(e.message, 'gh issue view failed: To get started with GitHub CLI, please run: gh auth login');
    return true;
  });
});

test('invalid JSON from gh is reported', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'nope' });
  await assert.rejects(cliGh({ exec: rec.exec }).issue(R, 5), { message: 'gh issue view returned invalid JSON: nope' });
});

test('issue gives each comment the REST id from its url', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, {
    stdout: JSON.stringify({
      number: 5, title: 'T', body: 'B', url: 'u', state: 'OPEN', author: { login: 'me' },
      comments: [
        { author: { login: 'bob' }, body: 'a', createdAt: 't', url: 'https://github.com/o/r/issues/5#issuecomment-123' },
        { author: { login: 'bob' }, body: 'b', createdAt: 't', url: 'cu' },
      ],
    }),
  });
  const issue = await cliGh({ exec: rec.exec }).issue(R, 5);
  assert.deepEqual(issue.comments.map((c) => c.id), [123, 0]);
});

test('editComment PATCHes the comment through gh api and returns updated_at', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '2026-01-01T00:00:09Z\n' });
  assert.equal(await cliGh({ exec: rec.exec }).editComment('github.com/o/r', 42, 'f.md'), '2026-01-01T00:00:09Z');
  assert.deepEqual(rec.calls[0]!.args, [
    'api', '--hostname', 'github.com', '-X', 'PATCH', 'repos/o/r/issues/comments/42', '-F', 'body=@f.md', '--jq', '.updated_at',
  ]);
});

test('editComment on an owner/repo omits --hostname', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '2026-01-01T00:00:09Z\n' });
  await cliGh({ exec: rec.exec }).editComment('o/r', 42, 'f.md');
  assert.deepEqual(rec.calls[0]!.args, [
    'api', '-X', 'PATCH', 'repos/o/r/issues/comments/42', '-F', 'body=@f.md', '--jq', '.updated_at',
  ]);
});

test('editComment refuses a dash-leading repo', async () => {
  await assert.rejects(cliGh({ exec: new ExecRecorder().exec }).editComment('-x/o/r', 1, 'f.md'),
    { message: 'gh api comment edit: repo must not start with "-": -x/o/r' });
});

test('editComment with no updated_at in the reply fails', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '\n' });
  await assert.rejects(cliGh({ exec: rec.exec }).editComment('o/r', 42, 'f.md'),
    { message: 'gh api comment edit returned no updated_at for comment 42' });
});

test('deleteComment sends DELETE to the comment\'s REST path', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '' });
  const gh = cliGh({ exec: rec.exec });
  assert.equal(await gh.deleteComment('o/r', 7), true);
  assert.equal(await gh.deleteComment('ghe.x/o/r', 7), true);
  assert.deepEqual(rec.calls.map((c) => c.args), [
    ['api', '-X', 'DELETE', 'repos/o/r/issues/comments/7'],
    ['api', '--hostname', 'ghe.x', '-X', 'DELETE', 'repos/o/r/issues/comments/7'],
  ]);
});

test('deleteComment of a comment already gone returns false', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { code: 1, stderr: 'gh: Not Found (HTTP 404)\n' });
  assert.equal(await cliGh({ exec: rec.exec }).deleteComment('o/r', 7), false);
});

test('deleteComment fails on any other error', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { code: 1, stderr: 'HTTP 403: Resource not accessible\n' });
  await assert.rejects(cliGh({ exec: rec.exec }).deleteComment('o/r', 7),
    { name: 'GhError', message: 'gh api comment delete failed: HTTP 403: Resource not accessible' });
});

test('deleteComment refuses a dash-leading repo', async () => {
  await assert.rejects(cliGh({ exec: new ExecRecorder().exec }).deleteComment('-x/r', 7),
    { message: 'gh api comment delete: repo must not start with "-": -x/r' });
});

test('issue view reads labels', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, {
    stdout: JSON.stringify({
      number: 5, title: 'T', body: 'B', url: 'u', state: 'OPEN', author: { login: 'me' }, comments: [],
      labels: [{ name: 'pipeline:hotfix', color: 'fff' }, { name: 'bug' }],
    }),
  });
  const issue = await cliGh({ exec: rec.exec }).issue(R, 5);
  assert.deepEqual(rec.calls[0]!.args, ['issue', 'view', '--repo', R, '--json', 'number,title,body,url,state,author,comments,labels', '--', '5']);
  assert.deepEqual(issue.labels, ['pipeline:hotfix', 'bug']);
});

test('createIssue passes the title as one token and returns the url', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'https://github.com/o/r/issues/8\n' });
  assert.equal(await cliGh({ exec: rec.exec }).createIssue(R, { title: '-x Fix', bodyFile: 'b.md' }), 'https://github.com/o/r/issues/8');
  assert.deepEqual(rec.calls[0]!.args, ['issue', 'create', '--repo', R, '--title=-x Fix', '--body-file', 'b.md']);
});

test('myIssues lists the user\'s latest issues in any state without a search', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '[{"number":8,"url":"iu","body":"x <!-- percolator:issue run=r n=1 -->"}]' });
  const found = await cliGh({ exec: rec.exec }).myIssues(R);
  assert.deepEqual(rec.calls[0]!.args, [
    'issue', 'list', '--repo', R, '--state', 'all', '--author', '@me', '--json', 'number,url,body', '--limit', '50',
  ]);
  assert.deepEqual(found, [{ number: 8, url: 'iu', body: 'x <!-- percolator:issue run=r n=1 -->' }]);
});

test('findComment returns the first comment holding the marker', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, {
    stdout: JSON.stringify({
      number: 5, title: 'T', body: 'B', url: 'u', state: 'OPEN', author: { login: 'me' }, labels: [],
      comments: [
        { author: { login: 'bob' }, body: 'plain', createdAt: 't', url: 'https://github.com/o/r/issues/5#issuecomment-1' },
        { author: { login: 'bot' }, body: 'x <!-- m -->', createdAt: 't', url: 'https://github.com/o/r/issues/5#issuecomment-2' },
      ],
    }),
  });
  const gh = cliGh({ exec: rec.exec });
  assert.equal((await gh.findComment(R, 5, '<!-- m -->'))?.id, 2);
  assert.deepEqual(rec.calls[0]!.args, ['issue', 'view', '--repo', R, '--json', 'number,title,body,url,state,author,comments,labels', '--', '5']);
  assert.equal(await gh.findComment(R, 5, '<!-- other -->'), undefined);
});

test('release views the release and reads its url and notes', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '{"url":"https://github.com/o/r/releases/tag/v1","body":"notes"}' });
  assert.deepEqual(await cliGh({ exec: rec.exec }).release(R, 'v1'), { url: 'https://github.com/o/r/releases/tag/v1', body: 'notes' });
  assert.deepEqual(rec.calls[0]!.args, ['release', 'view', '--repo', R, '--json', 'url,body', '--', 'v1']);
});

test('release returns undefined when the release is not found', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { code: 1, stderr: 'release not found\n' });
  assert.equal(await cliGh({ exec: rec.exec }).release(R, 'v1'), undefined);
});

test('release keeps other failures and refuses a dash-leading tag', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { code: 1, stderr: 'HTTP 401: Bad credentials\n' });
  await assert.rejects(cliGh({ exec: rec.exec }).release(R, 'v1'), { message: 'gh release view failed: HTTP 401: Bad credentials' });
  await assert.rejects(cliGh({ exec: rec.exec }).release(R, '-x'), { message: 'gh release view: tag must not start with "-": -x' });
});

test('createRelease targets the commit with the notes file', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'https://github.com/o/r/releases/tag/v1\n' });
  const gh = cliGh({ exec: rec.exec });
  assert.equal(await gh.createRelease(R, { tag: 'v1', target: 'abc123', notesFile: 'n.md' }), 'https://github.com/o/r/releases/tag/v1');
  assert.deepEqual(rec.calls[0]!.args, ['release', 'create', '--repo', R, '--target', 'abc123', '--title=v1', '--notes-file', 'n.md', '--', 'v1']);
  const o = { tag: 'v1', target: 'abc123', notesFile: 'n.md' };
  await assert.rejects(gh.createRelease(R, { ...o, tag: '-x' }), { message: 'gh release create: tag must not start with "-": -x' });
  await assert.rejects(gh.createRelease(R, { ...o, target: '-x' }), { message: 'gh release create: target must not start with "-": -x' });
});

test('prReviews lists bodies and html urls through gh api', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '[{"body":"b <!-- m -->","url":"ru"}]\n' });
  assert.deepEqual(await cliGh({ exec: rec.exec }).prReviews(R, 4), [{ body: 'b <!-- m -->', url: 'ru' }]);
  assert.deepEqual(rec.calls[0]!.args, [
    'api', '--hostname', 'github.com', '--paginate', 'repos/o/r/pulls/4/reviews', '--jq', '[.[]|{body,url:.html_url}]',
  ]);
});

test('prReviews joins the pages --paginate prints one array each', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '[{"body":"a","url":"u1"}]\n[{"body":"b","url":"u2"}]\n' });
  assert.deepEqual(await cliGh({ exec: rec.exec }).prReviews(R, 4), [{ body: 'a', url: 'u1' }, { body: 'b', url: 'u2' }]);
});

test('postReview posts a COMMENT review and returns its url', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'https://github.com/o/r/pull/4#pullrequestreview-1\n' });
  assert.equal(await cliGh({ exec: rec.exec }).postReview('o/r', 4, 'r.md'), 'https://github.com/o/r/pull/4#pullrequestreview-1');
  assert.deepEqual(rec.calls[0]!.args, [
    'api', '-X', 'POST', 'repos/o/r/pulls/4/reviews', '-f', 'event=COMMENT', '-F', 'body=@r.md', '--jq', '.html_url',
  ]);
  await assert.rejects(cliGh({ exec: rec.exec }).postReview('-x/o/r', 4, 'r.md'),
    { message: 'gh api pr review: repo must not start with "-": -x/o/r' });
});

test('advisoryFork creates the private fork and reads its name and clone url', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '{"full_name":"o/r-ghsa-abcd","clone_url":"https://github.com/o/r-ghsa-abcd.git","id":1}' });
  const fork = await cliGh({ exec: rec.exec }).advisoryFork(R, 'GHSA-2345-6789-cfgh');
  assert.deepEqual(rec.calls[0]!.args, ['api', '--hostname', 'github.com', '-X', 'POST', 'repos/o/r/security-advisories/GHSA-2345-6789-cfgh/forks']);
  assert.deepEqual(fork, { fullName: 'o/r-ghsa-abcd', cloneUrl: 'https://github.com/o/r-ghsa-abcd.git' });
});

test('advisoryFork refuses a malformed GHSA id before calling gh', async () => {
  const rec = new ExecRecorder();
  for (const x of ['x', 'GHSA-1234-5678-abcd', '-GHSA-2345-6789-cfgh']) {
    await assert.rejects(cliGh({ exec: rec.exec }).advisoryFork(R, x), { message: `advisory "${x}" is not a GHSA id (GHSA-xxxx-xxxx-xxxx)` });
  }
  assert.equal(rec.calls.length, 0);
});

test('advisoryFork without full_name or clone_url in the reply fails', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '{"id":1}' });
  await assert.rejects(cliGh({ exec: rec.exec }).advisoryFork(R, 'GHSA-2345-6789-cfgh'),
    { message: 'gh api advisory fork returned no full_name or clone_url for GHSA-2345-6789-cfgh' });
});

test('listIssues lists open issues with a label', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '[{"number":3,"url":"iu"}]' });
  assert.deepEqual(await cliGh({ exec: rec.exec }).listIssues(R, { label: 'perc:triage' }), [{ number: 3, url: 'iu' }]);
  assert.deepEqual(rec.calls[0]!.args, [
    'issue', 'list', '--repo', R, '--label', 'perc:triage', '--state', 'open', '--json', 'number,url', '--limit', '100',
  ]);
  await assert.rejects(cliGh({ exec: rec.exec }).listIssues(R, { label: '-x' }), { message: 'gh issue list: label must not start with "-": -x' });
});

test('listPrs lists open pull requests with their author login', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '[{"number":4,"url":"pu","author":{"login":"app/dependabot","is_bot":true}}]' });
  assert.deepEqual(await cliGh({ exec: rec.exec }).listPrs(R), [{ number: 4, url: 'pu', author: 'app/dependabot' }]);
  assert.deepEqual(rec.calls[0]!.args, ['pr', 'list', '--repo', R, '--state', 'open', '--json', 'number,url,author', '--limit', '100']);
});

test('failedRuns lists failed workflow runs on a branch', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '[{"databaseId":77,"attempt":2,"url":"ru","workflowName":"CI","headSha":"abc"},{"databaseId":78,"url":"rv","workflowName":"CI"}]' });
  const gh = cliGh({ exec: rec.exec });
  assert.deepEqual(await gh.failedRuns(R, { branch: 'main' }), [
    { databaseId: 77, attempt: 2, url: 'ru', workflowName: 'CI', headSha: 'abc' },
    { databaseId: 78, attempt: 1, url: 'rv', workflowName: 'CI' },
  ]);
  assert.deepEqual(rec.calls[0]!.args, [
    'run', 'list', '--repo', R, '--branch', 'main', '--status', 'failure', '--json', 'databaseId,attempt,url,workflowName,headSha', '--limit', '20',
  ]);
  await gh.failedRuns(R, { branch: 'main', workflow: 'ci.yml' });
  assert.deepEqual(rec.calls[1]!.args.slice(-2), ['--workflow', 'ci.yml']);
  await assert.rejects(gh.failedRuns(R, { branch: '-x' }), { message: 'gh run list: branch must not start with "-": -x' });
  await assert.rejects(gh.failedRuns(R, { branch: 'main', workflow: '-x' }), { message: 'gh run list: workflow must not start with "-": -x' });
});

test('prReviewComments lists review comments with REST ids through gh api, joining pages', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, {
    stdout: '[{"id":11,"author":"rev","body":"a","createdAt":"t1","url":"u1"}]\n[{"id":12,"author":"me","body":"b","createdAt":"t2","url":"u2"}]\n',
  });
  assert.deepEqual(await cliGh({ exec: rec.exec }).prReviewComments(R, 4), [
    { id: 11, author: 'rev', body: 'a', createdAt: 't1', url: 'u1' },
    { id: 12, author: 'me', body: 'b', createdAt: 't2', url: 'u2' },
  ]);
  assert.deepEqual(rec.calls[0]!.args, [
    'api', '--hostname', 'github.com', '--paginate', 'repos/o/r/pulls/4/comments',
    '--jq', '[.[]|{id,author:.user.login,body,createdAt:.created_at,url:.html_url}]',
  ]);
  await assert.rejects(cliGh({ exec: rec.exec }).prReviewComments('-x/o/r', 4),
    { message: 'gh api pr review comments: repo must not start with "-": -x/o/r' });
});

test('replyToReviewComment posts to the thread and returns the reply url', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'https://github.com/o/r/pull/4#discussion_r99\n' });
  assert.equal(await cliGh({ exec: rec.exec }).replyToReviewComment('o/r', 4, 11, 'r.md'), 'https://github.com/o/r/pull/4#discussion_r99');
  assert.deepEqual(rec.calls[0]!.args, [
    'api', '-X', 'POST', 'repos/o/r/pulls/4/comments/11/replies', '-F', 'body=@r.md', '--jq', '.html_url',
  ]);
  await assert.rejects(cliGh({ exec: rec.exec }).replyToReviewComment('-x/o/r', 4, 11, 'r.md'),
    { message: 'gh api review reply: repo must not start with "-": -x/o/r' });
});

test('resolveReviewThread finds the thread of the comment and resolves it', async () => {
  const rec = new ExecRecorder();
  rec.respond((a) => a.includes('--paginate'), { stdout: 'PRRT_abc\tfalse\n' });
  await cliGh({ exec: rec.exec }).resolveReviewThread(R, 4, 11);
  assert.equal(rec.calls.length, 2);
  const find = rec.calls[0]!.args;
  assert.deepEqual(find.slice(0, 4), ['api', '--hostname', 'github.com', 'graphql']);
  assert.ok(find.includes('--paginate'));
  for (const kv of ['owner=o', 'name=r', 'number=4']) assert.ok(find.includes(kv), kv);
  assert.ok(find.some((x) => x.startsWith('query=') && x.includes('reviewThreads') && x.includes('$endCursor')));
  assert.ok(find.some((x) => x.includes('databaseId==11')));
  const mutate = rec.calls[1]!.args;
  assert.deepEqual(mutate.slice(0, 4), ['api', '--hostname', 'github.com', 'graphql']);
  assert.ok(mutate.includes('id=PRRT_abc'));
  assert.ok(mutate.some((x) => x.startsWith('query=') && x.includes('resolveReviewThread')));
});

test('resolveReviewThread leaves a resolved thread alone and names a missing one', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'PRRT_abc\ttrue\n' });
  await cliGh({ exec: rec.exec }).resolveReviewThread(R, 4, 11);
  assert.equal(rec.calls.length, 1);
  const none = new ExecRecorder();
  none.respond(() => true, { stdout: '' });
  await assert.rejects(cliGh({ exec: none.exec }).resolveReviewThread(R, 4, 11),
    { message: 'gh api review thread: no review thread starts with comment 11 on o/r#4' });
  await assert.rejects(cliGh({ exec: none.exec }).resolveReviewThread('-x/o/r', 4, 11),
    { message: 'gh api review thread: repo must not start with "-": -x/o/r' });
});

test('reviewThreadRoot reads the comment itself: the comment it replies to, else its own id, however long the thread', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '10\thttps://api.github.com/repos/o/r/pulls/4\n' });
  assert.equal(await cliGh({ exec: rec.exec }).reviewThreadRoot(R, 4, 312), 10);
  assert.deepEqual(rec.calls[0]!.args, [
    'api', '--hostname', 'github.com', 'repos/o/r/pulls/comments/312', '--jq', '[(.in_reply_to_id // .id), .pull_request_url]|@tsv',
  ]);
  const root = new ExecRecorder();
  root.respond(() => true, { stdout: '12\thttps://api.github.com/repos/O/R/pulls/4\n' });
  assert.equal(await cliGh({ exec: root.exec }).reviewThreadRoot(R, 4, 12), 12);
  await assert.rejects(cliGh({ exec: root.exec }).reviewThreadRoot('-x/o/r', 4, 12),
    { message: 'gh api review thread: repo must not start with "-": -x/o/r' });
});

test('reviewThreadRoot is undefined for a comment on another PR or no review comment, and fails on any other gh error', async () => {
  const other = new ExecRecorder();
  other.respond(() => true, { stdout: '10\thttps://api.github.com/repos/o/r/pulls/40\n' });
  assert.equal(await cliGh({ exec: other.exec }).reviewThreadRoot(R, 4, 12), undefined);
  const missing = new ExecRecorder();
  missing.respond(() => true, { code: 1, stderr: 'gh: Not Found (HTTP 404)\n' });
  assert.equal(await cliGh({ exec: missing.exec }).reviewThreadRoot(R, 4, 12), undefined);
  const down = new ExecRecorder();
  down.respond(() => true, { code: 1, stderr: 'gh: Server Error (HTTP 502)\n' });
  await assert.rejects(cliGh({ exec: down.exec }).reviewThreadRoot(R, 4, 12), { message: 'gh api review thread failed: gh: Server Error (HTTP 502)' });
});

test('prComments lists a PR conversation through the REST issues endpoint, not gh issue view, joining pages', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, {
    stdout: '[{"id":5,"author":"a","body":"x","createdAt":"t1","url":"u1"}]\n[{"id":6,"author":"b","body":"y","createdAt":"t2","url":"u2"}]\n',
  });
  assert.deepEqual(await cliGh({ exec: rec.exec }).prComments(R, 4), [
    { id: 5, author: 'a', body: 'x', createdAt: 't1', url: 'u1' },
    { id: 6, author: 'b', body: 'y', createdAt: 't2', url: 'u2' },
  ]);
  assert.deepEqual(rec.calls[0]!.args, [
    'api', '--hostname', 'github.com', '--paginate', 'repos/o/r/issues/4/comments',
    '--jq', '[.[]|{id,author:.user.login,body,createdAt:.created_at,url:.html_url}]',
  ]);
  await assert.rejects(cliGh({ exec: rec.exec }).prComments('-x/o/r', 4),
    { message: 'gh api pr comments: repo must not start with "-": -x/o/r' });
});

test('prComment posts through gh pr comment, not gh issue comment, and returns the url', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'https://x/pull/4#issuecomment-8\n' });
  assert.equal(await cliGh({ exec: rec.exec }).prComment(R, 4, 'f.md'), 'https://x/pull/4#issuecomment-8');
  assert.deepEqual(rec.calls[0]!.args, ['pr', 'comment', '--repo', R, '--body-file', 'f.md', '--', '4']);
});

test('prView asks for the PR json and maps it; an unknown mergeable becomes UNKNOWN', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, {
    stdout: JSON.stringify({
      number: 7, url: 'u', state: 'OPEN', isDraft: true, baseRefName: 'main', headRefName: 'h', headRefOid: 'abc', mergeable: 'WEIRD',
    }),
  });
  const gh = cliGh({ exec: rec.exec });
  assert.deepEqual(await gh.prView(R, 7), {
    number: 7, url: 'u', state: 'OPEN', isDraft: true, baseRefName: 'main', headRefName: 'h', headRefOid: 'abc', mergeable: 'UNKNOWN',
  });
  assert.deepEqual(rec.calls[0]!.args, [
    'pr', 'view', '--repo', R, '--json', 'number,url,state,isDraft,baseRefName,headRefName,headRefOid,mergeable', '--', '7',
  ]);
  const rec2 = new ExecRecorder();
  rec2.respond(() => true, { stdout: JSON.stringify({ number: 8, state: 'MERGED', mergeable: 'CONFLICTING' }) });
  const v = await cliGh({ exec: rec2.exec }).prView(R, 8);
  assert.equal(v.state, 'MERGED');
  assert.equal(v.mergeable, 'CONFLICTING');
});

test('readyPr, retargetPr and closePr pass their values after --', async () => {
  const rec = new ExecRecorder();
  const gh = cliGh({ exec: rec.exec });
  await gh.readyPr(R, 3);
  await gh.retargetPr(R, 3, 'main');
  await gh.closePr(R, 3, 'because');
  assert.deepEqual(rec.calls[0]!.args, ['pr', 'ready', '--repo', R, '--', '3']);
  assert.deepEqual(rec.calls[1]!.args, ['pr', 'edit', '--repo', R, '--base', 'main', '--', '3']);
  assert.deepEqual(rec.calls[2]!.args, ['pr', 'close', '--repo', R, '--comment', 'because', '--', '3']);
});

test('retargetPr refuses a dash-leading base', async () => {
  const gh = cliGh({ exec: new ExecRecorder().exec });
  await assert.rejects(gh.retargetPr(R, 3, '-x'), { message: 'gh pr edit: base must not start with "-": -x' });
});

const boardReply = (items: unknown[], page = { hasNextPage: false, endCursor: null as string | null }): string =>
  JSON.stringify({ data: { repository: { issue: { projectItems: { nodes: items, pageInfo: page } } } } });
const item = (o: { id?: string; archived?: boolean; closed?: boolean; project?: string } = {}) => ({
  id: o.id ?? 'I1',
  isArchived: o.archived ?? false,
  project: {
    id: o.project ?? 'P1', title: 'Roadmap', url: 'u', closed: o.closed ?? false,
    fields: { nodes: [
      { id: 'F1', name: 'Status', options: ['Todo', 'In Progress', 'Has PR', 'Done'].map((n, i) => ({ id: `o${i + 1}`, name: n })) },
      {},
    ] },
  },
  fieldValues: { nodes: [{ optionId: 'o2', field: { id: 'F1' } }, {}] },
});

test('issueBoards sends the query as argv', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: boardReply([]) });
  await cliGh({ exec: rec.exec }).issueBoards(R, 7);
  const args = rec.calls[0]!.args;
  assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'github.com', 'graphql']);
  assert.deepEqual(args.slice(4), ['-f', `query=${ISSUE_BOARDS_QUERY}`, '-f', 'owner=o', '-f', 'name=r', '-F', 'number=7']);
  assert.equal(rec.calls[0]!.opts?.env?.['GH_PROMPT_DISABLED'], '1');
  const ghe = new ExecRecorder();
  ghe.respond(() => true, { stdout: boardReply([]) });
  await cliGh({ exec: ghe.exec }).issueBoards('ghe.example.com/o/r', 7);
  assert.deepEqual(ghe.calls[0]!.args.slice(0, 4), ['api', '--hostname', 'ghe.example.com', 'graphql']);
});

test('issueBoards parses boards, fields in board order and current values', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: boardReply([item()]) });
  assert.deepEqual(await cliGh({ exec: rec.exec }).issueBoards(R, 7), {
    cards: [{
      itemId: 'I1',
      project: { id: 'P1', title: 'Roadmap', url: 'u' },
      fields: [{ id: 'F1', name: 'Status', options: [
        { id: 'o1', name: 'Todo' }, { id: 'o2', name: 'In Progress' }, { id: 'o3', name: 'Has PR' }, { id: 'o4', name: 'Done' },
      ] }],
      values: { F1: 'o2' },
    }],
    complete: true,
    hidden: [],
  });
});

test('issueBoards follows pages', async () => {
  const rec = new ExecRecorder();
  rec.respond((a) => !a.includes('after=c1'), { stdout: boardReply([item({ id: 'I1' })], { hasNextPage: true, endCursor: 'c1' }) });
  rec.respond((a) => a.includes('after=c1'), { stdout: boardReply([item({ id: 'I2', project: 'P2' })]) });
  const boards = await cliGh({ exec: rec.exec }).issueBoards(R, 7);
  assert.deepEqual(boards.cards.map((b) => b.itemId), ['I1', 'I2']);
  assert.equal(boards.complete, true);
  assert.equal(rec.calls.length, 2);
  assert.deepEqual(rec.calls[1]!.args.slice(-2), ['-f', 'after=c1']);
});

test('issueBoards skips closed boards and archived items, and names their boards as hidden', async () => {
  const rec = new ExecRecorder();
  const items = [item({ id: 'A', archived: true, project: 'PA' }), item({ id: 'B', closed: true, project: 'PB' }), item({ id: 'C' })];
  rec.respond(() => true, { stdout: boardReply(items) });
  const boards = await cliGh({ exec: rec.exec }).issueBoards(R, 7);
  assert.deepEqual(boards.cards.map((b) => b.itemId), ['C']);
  assert.deepEqual(boards.hidden, ['PA', 'PB']);
  assert.equal(boards.complete, true);
});

test('issueBoards refuses a reply with no issue', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '{"data":{"repository":{"issue":null}}}' });
  await assert.rejects(cliGh({ exec: rec.exec }).issueBoards(R, 7), {
    message: 'gh api project items returned no issue github.com/o/r#7: check that the issue exists and that the gh token can read it',
  });
});

test('issueBoards stops after 10 pages however long gh keeps paging, and says the read is not complete', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: boardReply([item()], { hasNextPage: true, endCursor: 'c' }) });
  const boards = await cliGh({ exec: rec.exec }).issueBoards(R, 7);
  assert.equal(rec.calls.length, 10);
  assert.equal(boards.cards.length, 10);
  assert.equal(boards.complete, false);
});

test('issueBoards drops null and invalid nodes instead of failing', async () => {
  const good = item();
  const messy = {
    id: 'I9', isArchived: false,
    project: {
      id: 'P9', title: 'T', url: 'u', closed: false,
      fields: { nodes: [
        null, 'x', {}, { name: 'NoId', options: [] }, { id: 7 },
        { id: 'F9', name: 'Status', options: [null, { id: 'a' }, { name: 'b' }, { id: 'o1', name: 'Todo' }] },
      ] },
    },
    fieldValues: { nodes: [null, {}, { optionId: 'o1' }, { optionId: 'o1', field: null }, { optionId: 5, field: { id: 'F9' } }, { optionId: 'o1', field: { id: 'F9' } }] },
  };
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: boardReply([null, 'x', { project: null, id: 'I0' }, { id: 5, project: good.project }, { id: 'I3', project: null }, messy, good]) });
  const { cards: boards } = await cliGh({ exec: rec.exec }).issueBoards(R, 7);
  assert.deepEqual(boards.map((b) => b.itemId), ['I9', 'I1']);
  assert.deepEqual(boards[0]!.fields, [{ id: 'F9', name: 'Status', options: [{ id: 'o1', name: 'Todo' }] }]);
  assert.deepEqual(boards[0]!.values, { F9: 'o1' });
});

test('issueBoards tells an issue with no project items from no issue', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: '{"data":{"repository":{"issue":{}}}}' });
  await assert.rejects(cliGh({ exec: rec.exec }).issueBoards(R, 7), {
    message: 'gh api project items returned no project items for github.com/o/r#7: run gh auth refresh -s project so the token can read project boards',
  });
});

test('issueBoards rejects with GhError on a non-zero exit', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { code: 1, stderr: 'boom' });
  await assert.rejects(cliGh({ exec: rec.exec }).issueBoards(R, 7), (e: Error) => e instanceof GhError && e.message === 'gh api project items failed: boom');
});

test('setBoardColumn sends the mutation', async () => {
  const rec = new ExecRecorder();
  await cliGh({ exec: rec.exec }).setBoardColumn(R, { projectId: 'P1', itemId: 'I1', fieldId: 'F1', optionId: 'o3' });
  assert.deepEqual(rec.calls[0]!.args, [
    'api', '--hostname', 'github.com', 'graphql', '-f', `query=${SET_COLUMN_MUTATION}`, '-f', 'project=P1', '-f', 'item=I1', '-f', 'field=F1', '-f', 'option=o3',
  ]);
  const bad = new ExecRecorder();
  bad.respond(() => true, { code: 1, stderr: 'nope' });
  await assert.rejects(cliGh({ exec: bad.exec }).setBoardColumn(R, { projectId: 'P1', itemId: 'I1', fieldId: 'F1', optionId: 'o3' }),
    { message: 'gh api project move failed: nope' });
});

test('createPr with draft adds --draft before --body-file', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'https://x/pull/9\n' });
  const gh = cliGh({ exec: rec.exec });
  await gh.createPr(R, { base: 'main', head: 'h', title: 'Ti', bodyFile: 'b.md', draft: true });
  assert.deepEqual(rec.calls[0]!.args, ['pr', 'create', '--repo', R, '--base', 'main', '--head', 'h', '--title=Ti', '--draft', '--body-file', 'b.md']);
});

test('issueBoards reads the boards it can when gh exits 1 with partial data for unreadable items', async () => {
  const rec = new ExecRecorder();
  const errors = [{ type: 'FORBIDDEN', path: ['repository', 'issue', 'projectItems', 'nodes', 1, 'project'], message: 'Resource protected by organization SAML enforcement.' }];
  const stdout = JSON.stringify({ ...JSON.parse(boardReply([item(), { id: 'I2', isArchived: false, project: null }])), errors });
  rec.respond(() => true, { code: 1, stdout, stderr: 'gh: Resource protected by organization SAML enforcement.' });
  const boards = await cliGh({ exec: rec.exec }).issueBoards(R, 7);
  assert.deepEqual(boards.cards.map((b) => b.itemId), ['I1']);
  // the item left out may be on a board the issue is still on
  assert.equal(boards.complete, false);
});

test('issueBoards rejects with GhError when the error is not on one item', async () => {
  const rec = new ExecRecorder();
  const scope = { data: { repository: { issue: { projectItems: null } } }, errors: [{ type: 'INSUFFICIENT_SCOPES', path: ['repository', 'issue', 'projectItems'], message: 'needs project' }] };
  rec.respond(() => true, { code: 1, stdout: JSON.stringify(scope), stderr: 'gh: needs project' });
  await assert.rejects(cliGh({ exec: rec.exec }).issueBoards(R, 7), (e: Error) => e instanceof GhError && e.message === 'gh api project items failed: gh: needs project');
  const noPath = new ExecRecorder();
  const top = { ...JSON.parse(boardReply([item()])), errors: [{ type: 'INSUFFICIENT_SCOPES', message: 'needs project' }] };
  noPath.respond(() => true, { code: 1, stdout: JSON.stringify(top), stderr: 'gh: needs project' });
  await assert.rejects(cliGh({ exec: noPath.exec }).issueBoards(R, 7), (e: Error) => e instanceof GhError && e.message === 'gh api project items failed: gh: needs project');
  const noData = new ExecRecorder();
  noData.respond(() => true, { code: 1, stdout: '{"errors":[{"message":"x"}]}', stderr: 'gh: x' });
  await assert.rejects(cliGh({ exec: noData.exec }).issueBoards(R, 7), (e: Error) => e instanceof GhError && e.message === 'gh api project items failed: gh: x');
});

test('issueBoards skips an item with an error below it even when its project came back', async () => {
  const rec = new ExecRecorder();
  const done = { ...item(), fieldValues: { nodes: [{ optionId: 'o4', field: { id: 'F1' } }, null] } };
  const nulled = { ...done, fieldValues: { nodes: [null, {}] } };
  const errors = [{ type: 'FORBIDDEN', path: ['repository', 'issue', 'projectItems', 'nodes', 0, 'fieldValues', 'nodes', 0], message: 'no access' }];
  const stdout = JSON.stringify({ ...JSON.parse(boardReply([nulled, item({ id: 'I2', project: 'P2' })])), errors });
  rec.respond(() => true, { code: 1, stdout, stderr: 'gh: no access' });
  const boards = await cliGh({ exec: rec.exec }).issueBoards(R, 7);
  assert.deepEqual(boards.cards.map((b) => b.itemId), ['I2']);
  assert.equal(boards.complete, false);
});

test('issueBoards rejects with gh stderr when every item it was given failed to read', async () => {
  const rec = new ExecRecorder();
  const errors = [{ type: 'FORBIDDEN', path: ['repository', 'issue', 'projectItems', 'nodes', 0, 'project'], message: 'SAML' }];
  const stdout = JSON.stringify({ ...JSON.parse(boardReply([{ id: 'I1', isArchived: false, project: null }])), errors });
  rec.respond(() => true, { code: 1, stdout, stderr: 'gh: Resource protected by organization SAML enforcement.' });
  await assert.rejects(cliGh({ exec: rec.exec }).issueBoards(R, 7),
    (e: Error) => e instanceof GhError && e.message === 'gh api project items failed: gh: Resource protected by organization SAML enforcement.');
});
