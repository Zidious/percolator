import assert from 'node:assert/strict';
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

test('ci: the suite is split into shards, one job each, so no runner runs every test file (#102)', async () => {
  const { wf } = await load('ci.yml');
  const jobs = Object.values(wf.jobs) as (Job & { strategy?: { matrix?: Record<string, unknown> } })[];
  const testRuns = jobs.flatMap((job) => (job.steps ?? []).map((s) => s.run ?? '')).filter((r) => /pnpm test\b|node --test\b/.test(r));
  assert.ok(testRuns.length > 0, 'ci runs the tests');
  for (const run of testRuns) {
    const flag = /--test-shard=\$\{\{ matrix\.shard \}\}\/(\d+)/.exec(run);
    assert.ok(flag, `every test step shards: ${run}`);
    const glob = run.indexOf('tests/**');
    // node --test ignores --test-shard after the file glob (it runs every file), so `pnpm test -- --test-shard=…` does not shard.
    assert.ok(glob === -1 || flag.index < glob, `--test-shard comes before the file glob: ${run}`);
    if (glob === -1) assert.doesNotMatch(run, /pnpm test/, `pnpm test appends --test-shard after its glob, where node ignores it: ${run}`);
    const total = Number(flag[1]);
    assert.ok(total >= 2, `at least two shards: ${run}`);
    const job = jobs.find((j) => (j.steps ?? []).some((s) => s.run === run))!;
    assert.deepEqual(job.strategy?.matrix?.shard, Array.from({ length: total }, (_, i) => i + 1), `matrix.shard lists 1..${total}`);
  }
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
