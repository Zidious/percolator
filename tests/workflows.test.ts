import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

const WORKFLOWS = path.resolve(import.meta.dirname, '..', '.github', 'workflows');

interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  concurrency?: unknown;
  if?: string;
  'runs-on'?: string;
  environment?: unknown;
  permissions?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  concurrency?: unknown;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

async function load(name: string): Promise<{ text: string; wf: Workflow }> {
  const text = await fs.readFile(path.join(WORKFLOWS, name), 'utf8');
  return { text, wf: parse(text) as Workflow };
}

const runs = (job: Job): string => (job.steps ?? []).map((s) => s.run ?? '').join('\n');

test('release-pr: dispatch only, admins only, opens or updates the release PR and never tags, publishes or releases', async () => {
  const { wf } = await load('release-pr.yml');
  assert.deepEqual(Object.keys(wf.on), ['workflow_dispatch']);
  const admin = runs(wf.jobs.admin!);
  assert.match(admin, /collaborators\//);
  assert.match(admin, /\/permission/);
  assert.match(admin, /Only repo admins can start a release/);
  assert.match(admin, /Could not read \$ACTOR's permission: /);
  assert.doesNotMatch(admin, /\|\| PERMISSION=none/);
  const pr = wf.jobs.pr!;
  assert.ok([pr.needs].flat().includes('admin'), 'pr needs admin');
  const prRuns = runs(pr);
  for (const s of ['release.ts prepare', 'release/next', 'gh pr edit', 'gh pr create']) assert.ok(prRuns.includes(s), `pr runs ${s}`);
  for (const s of ['git tag', 'pnpm publish', 'gh release']) assert.ok(!prRuns.includes(s), `pr never runs ${s}`);
  assert.ok(prRuns.includes('Release-Base:'), 'pr records the base of the release PR in its body');
  assert.ok(prRuns.indexOf('BASE=$(git rev-parse HEAD)') < prRuns.indexOf('git switch -C release/next'), 'base read on main');
});

test('release: on push to main, detects the release PR merge, verifies, then publishes, tags and releases with guards', async () => {
  const { wf } = await load('release.yml');
  assert.deepEqual(wf.on, { push: { branches: ['main'] } });
  const detect = runs(wf.jobs.detect!);
  assert.match(detect, /release\/next/);
  assert.match(detect, /\/pulls/);
  assert.match(detect, /Release-Base/);
  assert.match(
    detect,
    /main moved since the release PR was prepared, so its CHANGELOG entry misses commits; revert the release commit on main, then re-run release-pr\./,
  );
  assert.doesNotMatch(detect, /merge its PR again/);
  assert.equal(wf.jobs.detect!.steps![0]!.with?.['fetch-depth'], 2, 'detect checks out the parent of the merge');
  for (const name of ['verify', 'publish', 'github-release']) {
    assert.equal(wf.jobs[name]!.if, "needs.detect.outputs.release == 'true'", `${name} if`);
  }
  const verify = runs(wf.jobs.verify!);
  for (const s of ['pnpm typecheck', 'pnpm test', 'pnpm build', 'pnpm pack:check']) assert.ok(verify.includes(s), `verify runs ${s}`);
  const publish = runs(wf.jobs.publish!);
  for (const s of ['ls-remote', 'pnpm view "percolator-cli@$VERSION"', '--provenance', '--tag beta']) assert.ok(publish.includes(s), `publish runs ${s}`);
  const steps = wf.jobs.publish!.steps!.map((st) => st.run ?? '');
  const publishAt = steps.findIndex((r) => r.includes('pnpm publish'));
  const tagAt = steps.findIndex((r) => r.includes('git push origin "refs/tags/v$VERSION"'));
  assert.ok(publishAt >= 0 && tagAt > publishAt, 'publish tags only after the package is published');
  const release = runs(wf.jobs['github-release']!);
  for (const s of ['gh release view', '--prerelease', 'release.ts notes']) assert.ok(release.includes(s), `github-release runs ${s}`);
});

test('release: only the jobs that release join the release concurrency group, so ordinary merges never cancel a queued release', async () => {
  const { wf } = await load('release.yml');
  assert.equal(wf.concurrency, undefined, 'no workflow-level concurrency');
  for (const id of ['detect', 'verify']) assert.equal(wf.jobs[id]!.concurrency, undefined, `${id} has no concurrency`);
  for (const id of ['publish', 'github-release']) {
    assert.deepEqual(wf.jobs[id]!.concurrency, { group: 'release', 'cancel-in-progress': false }, `${id} concurrency`);
  }
});

test('release: only publish runs in the RELEASE environment, the one npm trusted publishing accepts tokens from', async () => {
  // npm's trusted publisher for percolator-cli names environment RELEASE: an OIDC token from any other job or environment is refused.
  const { wf } = await load('release.yml');
  for (const [id, job] of Object.entries(wf.jobs)) {
    assert.equal(job.environment, id === 'publish' ? 'RELEASE' : undefined, `${id} environment`);
  }
});

// On Windows, `bash` on PATH may be System32's WSL launcher: use Git for Windows' bash, found from git (which the suite needs),
// whose exec path is <git>/mingw64/libexec/git-core (or <git>/usr/libexec/git-core); its bash is <git>/bin/bash.exe.
function gateBash(): string {
  if (process.platform !== 'win32') return 'bash';
  const r = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  assert.ok(r.status === 0, `git --exec-path: ${r.error?.message ?? r.stderr}`);
  const bash = path.resolve(r.stdout.trim(), '..', '..', '..', 'bin', 'bash.exe');
  assert.ok(existsSync(bash), `no Git for Windows bash at ${bash} (from git --exec-path ${r.stdout.trim()})`);
  return bash;
}

type MatrixJob = Job & { strategy?: { matrix?: Record<string, unknown> }; env?: Record<string, string> };

// release.yml's verify job stays unsharded on purpose: it runs on ubuntu only, where the whole suite takes about a minute.
test('ci: the suite is split into shards, one job each, so no ci runner runs every test file (#102)', async () => {
  const { wf } = await load('ci.yml');
  const jobs = wf.jobs as Record<string, MatrixJob>;
  const runsSuite = (r: string): boolean => /\bpnpm\b.*\btest\b|\bnode\b.*--test\b/.test(r);
  const suiteJobs = Object.entries(jobs).filter(([, job]) => (job.steps ?? []).some((s) => runsSuite(s.run ?? '')));
  assert.deepEqual(
    suiteJobs.map(([id]) => id),
    ['shard'],
    'only the shard job runs the suite',
  );
  const shard = jobs.shard!;
  const [run, ...more] = shard.steps!.map((s) => s.run ?? '').filter(runsSuite);
  assert.equal(more.length, 0, 'the shard job runs the suite once');
  const total = shard.strategy?.matrix?.shard as number[];
  assert.ok(Array.isArray(total) && total.length >= 2, 'at least two shards');
  assert.deepEqual(total, Array.from({ length: total.length }, (_, i) => i + 1), `matrix.shard lists 1..${total.length}`);
  // The shard step is `pnpm test`'s script with --test-shard right after `node --test`: node ignores the flag after the file glob
  // (it runs every file), so `pnpm test -- --test-shard=…` does not shard, and a copy of the glob must not drift from the script.
  const pkg = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  const script = pkg.scripts.test!;
  assert.ok(script.startsWith('node --test '), `package.json's test script starts with node --test: ${script}`);
  assert.equal(run, script.replace(/^node --test /, `node --test --test-shard=\${{ matrix.shard }}/${total.length} `));
});

test('ci: the required checks test (<os>, <node>) still report, failing unless every shard passed (#102)', async () => {
  // The main ruleset requires `test (ubuntu-latest, 24)`, `test (windows-latest, 24)` and `test (macos-latest, 24)`; GitHub names a
  // matrix job's check after its id and matrix values, so the gate keeps the id `test` and a matrix of os × node, no shard.
  const { wf } = await load('ci.yml');
  const jobs = wf.jobs as Record<string, MatrixJob>;
  const gate = jobs.test!;
  assert.ok(gate, 'a job with id test');
  assert.deepEqual(gate.strategy?.matrix, { os: ['ubuntu-latest', 'windows-latest', 'macos-latest'], node: [24] });
  // The check's name comes from the id and matrix, not the runner: reading a result needs no macOS or Windows runner.
  assert.equal(gate['runs-on'], 'ubuntu-latest', 'the gate runs on linux whatever its matrix os');
  assert.deepEqual([gate.needs].flat(), ['shard']);
  // Without always(), a failed shard skips the gate, and GitHub counts a skipped required check as passing.
  assert.match(gate.if ?? '', /\balways\(\)/);
  const [step, ...more] = gate.steps ?? [];
  assert.equal(more.length, 0, 'the gate has one step');
  const { run = '', shell, env = {} } = step as Step & { shell?: string; env?: Record<string, string> };
  assert.equal(shell, 'bash', 'the gate script is bash');
  assert.ok(!run.includes('${{'), `no \${{ in the gate's run: ${run}`);
  const shardVar = Object.keys(env).find((k) => env[k] === '${{ needs.shard.result }}');
  assert.ok(shardVar, 'the gate reads needs.shard.result through env');
  // The script runs in a POSIX bash with this env var, so a spawn that failed, or a wrong bash (WSL's, which does not pass
  // Windows env vars through), fails here with its stderr instead of passing a `not 0` check.
  const gateRun = (shard: string): { status: number; stdout: string } => {
    const r = spawnSync(gateBash(), ['-c', run], { env: { ...process.env, [shardVar]: shard }, encoding: 'utf8' });
    assert.ok(r.error === undefined && r.status !== null, `bash ran the gate's script: ${r.error?.message ?? `signal ${r.signal}`}`);
    return { status: r.status, stdout: `${r.stdout}${r.stderr}` };
  };
  assert.deepEqual(gateRun('success'), { status: 0, stdout: '' }, 'passes when every shard passed');
  for (const shard of ['failure', 'cancelled', 'skipped']) {
    assert.deepEqual(gateRun(shard), { status: 1, stdout: `shard: ${shard}; every shard must succeed\n` }, `fails when shard is ${shard}`);
  }
});

test('ci: shard 1 runs the checks (typecheck, build, pack, schema), so no job sets up a runner only for them (#102)', async () => {
  const { wf } = await load('ci.yml');
  assert.deepEqual(Object.keys(wf.jobs).sort(), ['shard', 'test'], 'no separate check job');
  const steps = wf.jobs.shard!.steps! as (Step & { if?: string })[];
  const suiteAt = steps.findIndex((s) => /--test-shard/.test(s.run ?? ''));
  const checks = ['pnpm typecheck', 'pnpm build', 'pnpm pack:check', 'pnpm schema', 'git diff --exit-code -- schema/'];
  assert.deepEqual(steps.slice(suiteAt + 1).map((s) => s.run), checks, 'the checks follow the suite, in order');
  // !cancelled(): a failing test does not hide a failing check (each check runs whatever came before); shard 1 only.
  for (const s of steps.slice(suiteAt + 1)) assert.equal(s.if, '${{ !cancelled() && matrix.shard == 1 }}', `${s.run} if`);
  for (const s of steps.slice(0, suiteAt + 1)) assert.equal(s.if, undefined, `${s.uses ?? s.run} runs in every shard`);
});

test('ci: runs once per push (a PR branch or main), and a newer push to the same ref cancels the run in progress', async () => {
  const { wf } = await load('ci.yml');
  // push alone: a PR's head is a pushed branch, so pull_request would run the same commit a second time.
  assert.deepEqual(Object.keys(wf.on), ['push']);
  assert.deepEqual(wf.concurrency, { group: 'ci-${{ github.ref }}', 'cancel-in-progress': true });
});

for (const name of ['release-pr.yml', 'release.yml']) {
  test(`${name}: least privilege, no npm tokens or npm/npx, no expressions in run scripts, pinned toolchain`, async () => {
    const { text, wf } = await load(name);
    assert.deepEqual(wf.permissions, {});
    for (const [id, job] of Object.entries(wf.jobs)) {
      assert.ok(job.permissions && typeof job.permissions === 'object', `${id} has its own permissions`);
      const oidc = job.permissions['id-token'] === 'write';
      assert.equal(oidc, name === 'release.yml' && id === 'publish', `${id}: id-token: write only on release publish`);
      for (const step of job.steps ?? []) {
        assert.ok(!(step.run ?? '').includes('${{'), `${id}: no \${{ in run: ${step.run}`);
        if (step.uses?.startsWith('pnpm/action-setup')) assert.equal(step.with?.version, 12, `${id}: pnpm 12`);
        if (step.uses?.startsWith('actions/setup-node')) assert.equal(step.with?.['node-version'], 24, `${id}: node 24`);
      }
    }
    assert.ok(!text.includes('NPM_TOKEN'), 'no NPM_TOKEN');
    assert.ok(!text.includes('NODE_AUTH_TOKEN'), 'no NODE_AUTH_TOKEN');
    assert.doesNotMatch(text, /(^|\s)(npm|npx)\s/m);
  });
}
