import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cliGhStack, GhStackError, parseStackView, versionAtLeast } from '../../src/tracker/gh-stack.ts';
import type { Exec } from '../../src/util/exec.ts';
import { ExecRecorder } from '../helpers/exec-recorder.ts';

const fixture = (name: string): string => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('parses the local view', () => {
  const v = parseStackView(fixture('gh-stack-view-local.json'));
  assert.equal(v.trunk, 'main');
  assert.equal(v.branches.length, 2);
  assert.equal(v.branches[0]!.head, undefined);
  assert.equal(v.branches[1]!.isCurrent, true);
});

test('parses a view with PRs', () => {
  const v = parseStackView(fixture('gh-stack-view-prs.json'));
  assert.deepEqual(v.branches[0]!.pr, { number: 201, url: 'https://github.com/o/r/pull/201', state: 'OPEN' });
  assert.ok(v.branches[0]!.head);
});

test('parses a view that omits a base and a PR url, as gh stack does with omitempty', () => {
  const v = parseStackView(fixture('gh-stack-view-omitted.json'));
  assert.equal(v.branches[0]!.base, undefined);
  assert.deepEqual(v.branches[0]!.pr, { number: 201, state: 'OPEN' });
  assert.equal(v.branches[1]!.base, '1111111111111111111111111111111111111111');
});

test('refuses a view that is not a stack', () => {
  assert.throws(() => parseStackView('{}'), (e: Error) => e.message.includes('gh stack view --json'));
});

test('maps exit codes', async () => {
  const kinds: [number, string][] = [[3, 'conflict'], [5, 'invalid-args'], [6, 'ambiguous'], [7, 'rebase-in-progress'], [9, 'disabled'], [2, 'failed']];
  for (const [code, kind] of kinds) {
    const rec = new ExecRecorder();
    rec.respond(() => true, { code, stderr: 'x' });
    await assert.rejects(
      cliGhStack({ exec: rec.exec }).rebase('/w'),
      (e: unknown) => e instanceof GhStackError && e.kind === kind && e.code === code && e.message === `gh stack rebase failed (exit ${code}): x`,
    );
  }
});

test('passes argv without a shell', async () => {
  const rec = new ExecRecorder();
  const gh = cliGhStack({ exec: rec.exec });
  await gh.init('/w', 'main', ['a', 'b']);
  await gh.submit('/w');
  await gh.rebase('/w', { upstack: true, branch: 'x' });
  await gh.rebaseContinue('/w');
  assert.deepEqual(rec.calls[0]!.args, ['stack', 'init', '--base', 'main', '--', 'a', 'b']);
  assert.equal(rec.calls[0]!.opts?.cwd, '/w');
  // --remote origin: with a second remote, gh stack refuses to pick one without a terminal
  assert.deepEqual(rec.calls[1]!.args, ['stack', 'submit', '--auto', '--remote', 'origin']);
  assert.deepEqual(rec.calls[2]!.args, ['stack', 'rebase', '--remote', 'origin', '--upstack', '--', 'x']);
  assert.equal(rec.calls[3]!.opts?.env?.GIT_EDITOR, 'true');
});

test('runs gh stack and its git children without credential prompts', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'gh stack version 0.3.0\n' });
  const gh = cliGhStack({ exec: rec.exec });
  await gh.submit('/w');
  await gh.version();
  for (const c of rec.calls) {
    assert.equal(c.opts?.env?.GIT_TERMINAL_PROMPT, '0', c.args.join(' '));
    assert.equal(c.opts?.env?.GCM_INTERACTIVE, 'never', c.args.join(' '));
    assert.equal(c.opts?.env?.GH_PROMPT_DISABLED, '1', c.args.join(' '));
  }
  assert.equal(rec.calls.length, 2);
});

test('refuses a branch starting with -', async () => {
  const rec = new ExecRecorder();
  await assert.rejects(cliGhStack({ exec: rec.exec }).init('/w', 'main', ['-x']), /-x/);
  assert.equal(rec.calls.length, 0);
});

test('retries a locked stack, then gives up', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { code: 8, stderr: 'locked' });
  const waits: number[] = [];
  const gh = cliGhStack({ exec: rec.exec, lockRetries: 3, lockWaitMs: 7, sleep: async (ms) => { waits.push(ms); } });
  await assert.rejects(
    gh.submit('/w'),
    (e: unknown) => e instanceof GhStackError && e.kind === 'locked' && e.message.includes('locked by another gh stack') && e.message.includes('try again'),
  );
  assert.deepEqual(waits, [7, 7, 7]);
});

test('a failure with empty stderr names the exit code without a dangling separator', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { code: 2, stderr: '\n  \n' });
  await assert.rejects(
    cliGhStack({ exec: rec.exec }).rebase('/w'),
    (e: unknown) => e instanceof GhStackError && e.kind === 'failed' && e.message === 'gh stack rebase failed with exit code 2 and printed no error',
  );
});

test('a failure redacts credentials in URLs from the message and the stderr', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { code: 1, stderr: "fatal: unable to access 'https://user:ghp_SECRET@github.com/o/r.git/': The requested URL returned error: 403\n" });
  await assert.rejects(cliGhStack({ exec: rec.exec }).submit('/w'), (e: unknown) => {
    assert.ok(e instanceof GhStackError);
    assert.equal(e.message, "gh stack submit failed (exit 1): fatal: unable to access 'https://***@github.com/o/r.git/': The requested URL returned error: 403");
    assert.ok(!e.stderr.includes('ghp_SECRET'), e.stderr);
    return true;
  });
});

test('refuses an empty branch name in init and rebase', async () => {
  const rec = new ExecRecorder();
  const gh = cliGhStack({ exec: rec.exec });
  const empty = { message: 'gh stack: refusing an empty branch name' };
  await assert.rejects(gh.init('/w', '', ['a']), empty);
  await assert.rejects(gh.init('/w', 'main', ['a', '']), empty);
  await assert.rejects(gh.rebase('/w', { branch: '' }), empty);
  assert.equal(rec.calls.length, 0);
});

test('refuses a base or rebase branch starting with -', async () => {
  const rec = new ExecRecorder();
  const gh = cliGhStack({ exec: rec.exec });
  await assert.rejects(gh.init('/w', '-main', ['a']), { message: 'gh stack: refusing "-main", a branch name must not start with "-"' });
  await assert.rejects(gh.rebase('/w', { branch: '--onto' }), { message: 'gh stack: refusing "--onto", a branch name must not start with "-"' });
  assert.equal(rec.calls.length, 0);
});

test('passes --no-trunk to rebase', async () => {
  const rec = new ExecRecorder();
  await cliGhStack({ exec: rec.exec }).rebase('/w', { upstack: true, noTrunk: true, branch: 'x' });
  assert.deepEqual(rec.calls[0]!.args, ['stack', 'rebase', '--remote', 'origin', '--upstack', '--no-trunk', '--', 'x']);
});

test('a view that is not JSON is a one-line error naming the command', async () => {
  const rec = new ExecRecorder();
  rec.respond(() => true, { stdout: 'not json\n' });
  await assert.rejects(cliGhStack({ exec: rec.exec }).view('/w'), (e: Error) => {
    assert.ok(e.message.startsWith('gh stack view --json did not print JSON'), e.message);
    assert.ok(!e.message.includes('\n'));
    return true;
  });
});

test('retries a locked stack until it is free', async () => {
  let n = 0;
  const exec: Exec = async () => (++n <= 2 ? { code: 8, stdout: '', stderr: 'locked' } : { code: 0, stdout: 'ok', stderr: '' });
  const waits: number[] = [];
  await cliGhStack({ exec, lockRetries: 3, lockWaitMs: 7, sleep: async (ms) => { waits.push(ms); } }).submit('/w');
  assert.equal(n, 3);
  assert.deepEqual(waits, [7, 7]);
});

test('reads the version', async () => {
  const ok = new ExecRecorder();
  ok.respond(() => true, { stdout: 'gh stack version 0.3.0\n' });
  assert.equal(await cliGhStack({ exec: ok.exec }).version(), '0.3.0');

  const missing = async (): Promise<never> => { throw new Error('gh not found on PATH'); };
  assert.equal(await cliGhStack({ exec: missing }).version(), undefined);

  const noExt = new ExecRecorder();
  noExt.respond(() => true, { code: 1, stderr: 'unknown command "stack" for "gh"' });
  assert.equal(await cliGhStack({ exec: noExt.exec }).version(), undefined);
});

test('compares versions', () => {
  assert.equal(versionAtLeast('0.3.0', '0.3.0'), true);
  assert.equal(versionAtLeast('0.10.1', '0.3.0'), true);
  assert.equal(versionAtLeast('0.2.9', '0.3.0'), false);
});
