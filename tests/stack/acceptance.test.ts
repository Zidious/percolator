import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import type { RunState } from '../../src/engine/state.ts';
import { drive } from '../../src/run/drive.ts';
import { blockingRunOn, liveRunOn } from '../../src/run/meta.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import { readStack } from '../../src/stack/file.ts';
import { cliStackGit } from '../../src/stack/git.ts';
import { lostCommits } from '../../src/stack/guard.ts';
import { pollStacks } from '../../src/stack/watch.ts';
import { GhStackError } from '../../src/tracker/gh-stack.ts';
import { GATE_MARKER, gateMarker, stackMarker } from '../../src/tracker/markers.ts';
import { validate } from '../../src/validate.ts';
import type { Ledger } from '../../src/watch/ledger.ts';
import type { Firing } from '../../src/watch/poll.ts';
import { runDir } from '../../src/workspace/run-dir.ts';
import { FakeGh } from '../helpers/fake-gh.ts';
import type { FakePr } from '../helpers/fake-gh.ts';
import type { FakeGhStack } from '../helpers/fake-gh-stack.ts';
import { FakeHc } from '../helpers/fake-hc.ts';
import type { FakeTerminal } from '../helpers/fake-hc.ts';
import { git } from '../helpers/git-repo.ts';
import { NOW, setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';

const REPO = 'github.com/o/r';
const BINDINGS = [
  '      intake: { builtin: github.intake }',
  "      groom: { command: [groom-script, '{outputs_dir}'] }",
  "      plan: { command: [plan-script, '{outputs_dir}'] }",
  "      implement: { command: [implement-script, '{outputs_dir}'] }",
  "      review: { command: [review-script, '{outputs_dir}'] }",
  '      deliver: { builtin: github.open_pr }',
];
/**
 * The shape of the template's stacking feature (layers from plan, a `layer-checks` agent on every layer, stacked on
 * gh stack) and its stack-restack event pipeline, plus a bugfix pipeline whose diagnose writes the layers. Scripts
 * stand in for most agents; implement, fix, layer-checks and resolve stay agents (`agent: command`), so they get a
 * brief.
 */
const EXTRA = [
  '    tracker: { kind: github, approvers: [alice] }',
  '    pipelines:',
  '      feature:',
  '        bindings:',
  '          implement: { agent: command, command: [implement-agent] }',
  '        nodes:',
  '          layer-checks: { after: implement, agent: command, command: [layer-checks-agent], layers: each }',
  '        outputs: { plan: [layers] }',
  '        stack:',
  '          max_prs: 5',
  '          first_pr: ready',
  '          promote: ask',
  '          on: { merged: stack-restack, base_moved: stack-restack, updated: stack-restack, closed: ask }',
  '        triggers:',
  '          - { stack: true }',
  '      bugfix:',
  '        stages: [intake, diagnose, fix, review, deliver]',
  '        ticket: required',
  '        outputs: { diagnose: [diagnosis, layers] }',
  '        bindings:',
  '          intake: { builtin: github.intake }',
  "          diagnose: { command: [diagnose-script, '{outputs_dir}'] }",
  '          fix: { agent: command, command: [fix-agent] }',
  "          review: { command: [review-script, '{outputs_dir}'] }",
  '          deliver: { builtin: github.open_pr }',
  '        stack: { first_pr: ready, promote: ask }',
  '      stack-restack:',
  '        inputs:',
  '          pr: { required: true }',
  '        stages: [intake, rebase, resolve, review, verify, push, promote]',
  '        outputs:',
  '          rebase: [conflicts, patch_changed, range_diff, new_base]',
  '        bindings:',
  '          rebase: { builtin: stack.rebase }',
  '          resolve: { agent: command, command: [resolve-agent] }',
  "          review: { when: { output: patch_changed, is: 'true' }, agent: command, command: [restack-review-agent], max_rounds: 3 }",
  "          verify: { command: [verify-script, '{layer}', '{outputs_dir}'], layers: each, on_fail: { back_to: resolve, max_rounds: 3 } }",
  '          push: { builtin: stack.push }',
  '          promote: { builtin: stack.promote }',
].join('\n');

const TITLES = ['Add the config key', 'Cut the stack', 'Watch the stack'];
const LAYERS_MD = TITLES.map((t, i) => `## ${t}\n\nPart ${i + 1}.\nCriteria: ${i + 1}\n`).join('\n');
const CONTRACT: Record<string, string> = { groom: 'groomed_ticket', plan: 'plan', implement: 'summary', review: 'findings', diagnose: 'diagnosis' };

/**
 * A script or agent step: what it does in its worktree (`t.cwd`) and outputs dir, given an agent's task text; returns
 * its exit code (default 0; an agent then finishes with done.json status pass, else fail).
 */
type Script = (t: FakeTerminal, out: string, task: string) => Promise<number | void>;

type Env = RunEnv & {
  ghStack: FakeGhStack;
  /** the next gh stack init dies once it has made the branches */
  crashInit: boolean;
  /** scripts by step id, for the stacking run (`parent`) or an event run (`event`) */
  scripts: Partial<Record<'parent' | 'event', Record<string, Script>>>;
  /** each script or agent step that ran, as `<who>:<step>@<branch checked out>`, in order */
  ran: string[];
  /** the agent tasks, by `<who>:<step>`, latest last */
  tasks: Map<string, string>;
  parentId: () => string;
  prepare(pipeline?: string): Promise<RunMeta>;
};

const write = (dir: string, file: string, text: string) => fs.writeFile(path.join(dir, file), text);

/** Commits `files` in `wt`; returns the new commit's sha. */
async function commit(wt: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [f, text] of Object.entries(files)) await write(wt, f, text);
  await git(wt, 'add', '--', ...Object.keys(files));
  await git(wt, 'commit', '-q', '-m', message);
  return git(wt, 'rev-parse', 'HEAD');
}

const branchOf = (e: Env, k: number) => `percolator/${e.parentId()}-l${k}`;
const branches = (e: Env) => [1, 2, 3].map((k) => branchOf(e, k));

/**
 * What `gh stack rebase` does to the layers from index `from` up, with real git: each goes onto the layer below
 * (onto `origin/main` when it is the bottom or the layer below merged), dropping the commits the layer below had
 * before; a merged layer stays as it is. Leaves `cwd` on the branch it was on.
 */
async function restack(cwd: string, layers: string[], merged: ReadonlySet<string>, from = 0): Promise<void> {
  const current = await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
  const old = new Map<string, string>();
  for (const b of layers) old.set(b, await git(cwd, 'rev-parse', b));
  for (let i = from; i < layers.length; i++) {
    const b = layers[i]!;
    if (merged.has(b)) continue;
    const below = layers[i - 1];
    const oldBase = await git(cwd, 'merge-base', below === undefined ? 'origin/main' : old.get(below)!, old.get(b)!);
    const onto = below === undefined || merged.has(below) ? 'origin/main' : below;
    await git(cwd, 'rebase', '-q', '--onto', onto, oldBase, b);
  }
  await git(cwd, 'checkout', '-q', current);
}

/**
 * GitHub's side of `gh stack` for the stack its init made, with real git in the worktree it runs in: init makes the
 * branches at HEAD; submit pushes them and opens one draft PR per layer (#201…), once; view reads the branches and
 * their PRs; rebase restacks every open layer; push force-pushes the open layers and moves their PRs' heads.
 */
function emulateGhStack(e: Env): void {
  const gh = e.deps.gh;
  let layers: string[] = [];
  const prOf = (b: string): FakePr | undefined => gh.prs.find((p) => p.repo === REPO && p.head === b);
  const merged = () => new Set(layers.filter((b) => prOf(b)?.state === 'MERGED'));
  e.ghStack.on('init', async (cwd, args) => {
    const asked = args[1] as string[];
    if (layers.length > 0) {
      throw new GhStackError('invalid-args', 5, '', `gh stack init failed (exit 5): current branch "${asked[0]}" is already part of a stack`);
    }
    layers = asked;
    // adopts a branch that exists, unmoved; creates a missing one at the local base
    for (const b of layers) if ((await git(cwd, 'branch', '--list', b)) === '') await git(cwd, 'branch', b, args[0] as string);
    await git(cwd, 'checkout', '-q', layers.at(-1)!);
    if (e.crashInit) {
      e.crashInit = false;
      throw new Error('the process died');
    }
  });
  e.ghStack.on('submit', async (cwd) => {
    for (const [i, b] of layers.entries()) {
      await git(cwd, 'push', '-q', '--force', 'origin', `${b}:refs/heads/${b}`);
      const head = await git(cwd, 'rev-parse', b);
      const pr = prOf(b);
      if (pr !== undefined) pr.headSha = head;
      else gh.addPr(REPO, { number: 201 + i, base: i === 0 ? 'main' : layers[i - 1]!, head: b, title: b, draft: true, headSha: head });
    }
  });
  e.ghStack.on('view', async (cwd) => {
    const out = [];
    for (const [i, b] of layers.entries()) {
      const pr = prOf(b);
      out.push({
        name: b,
        base: await git(cwd, 'rev-parse', i === 0 ? 'origin/main' : layers[i - 1]!),
        head: await git(cwd, 'rev-parse', b),
        isCurrent: false,
        isMerged: pr?.state === 'MERGED',
        isQueued: false,
        needsRebase: false,
        ...(pr !== undefined ? { pr: { number: pr.number, url: pr.url, state: pr.state ?? 'OPEN' } } : {}),
      });
    }
    e.ghStack.views.set(cwd, { trunk: 'main', branches: out });
  });
  e.ghStack.on('rebase', async (cwd, args) => {
    const o = args[0] as { upstack?: boolean; noTrunk?: boolean; branch?: string } | undefined;
    if (o?.upstack === true && o.branch !== undefined) {
      // --upstack -- <b>: <b> onto its parent (skipped when that is the trunk), then every layer above; --no-trunk: no fetch
      if (o.noTrunk !== true) await git(cwd, 'fetch', '-q', 'origin');
      await restack(cwd, layers, merged(), Math.max(1, layers.indexOf(o.branch)));
      return;
    }
    await git(cwd, 'fetch', '-q', 'origin');
    await restack(cwd, layers, merged());
  });
}

/**
 * A repo with issue #5, the stacking config, gh stack emulated over real git, and a FakeHc whose script and agent
 * steps run `env.scripts` (or write their stage contract and exit 0). Each sleep answers any gate comment on #5 with
 * alice's approval.
 */
async function setup(): Promise<Env> {
  let parent: string | undefined;
  const scripts: Env['scripts'] = {};
  const ran: string[] = [];
  const tasks = new Map<string, string>();
  const hc = new FakeHc(async (t) => {
    const step = t.labels['percolator.step']!;
    const w = t.labels['percolator.run'] === parent ? 'parent' : 'event';
    const agent = /^Your task is in /.test(t.argv.at(-1) ?? '');
    const out = agent ? path.join(path.dirname(hc.taskFileOf(t)), 'outputs') : t.argv.at(-1)!;
    // an agent's terminal stays live after its done.json: a later wait finds the step done
    if (agent && (await fs.stat(path.join(path.dirname(out), 'done.json')).then(() => true, () => false))) return;
    ran.push(`${w}:${step}@${await git(t.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')}`);
    const task = agent ? await fs.readFile(hc.taskFileOf(t), 'utf8') : '';
    if (agent) tasks.set(`${w}:${step}`, task);
    await fs.mkdir(out, { recursive: true });
    const script = scripts[w]?.[step];
    let code: number | void = 0;
    if (script !== undefined) code = await script(t, out, task);
    else if (CONTRACT[step] !== undefined) await write(out, `${CONTRACT[step]}.md`, `${step} output\n`);
    if (agent) {
      await write(path.dirname(out), 'done.json', JSON.stringify({ status: (code ?? 0) === 0 ? 'pass' : 'fail' }));
      return;
    }
    t.state = 'finished';
    t.exitCode = code ?? 0;
  });
  const gh = new FakeGh({ readFile: (f) => readFileSync(f, 'utf8') });
  gh.addIssue(REPO, 5, { title: 'Stack it', body: 'A big change.' });
  const base = await setupRunEnv({ hc, gh, bindings: BINDINGS, extra: EXTRA });
  const answered = new Set<number>();
  const clock = { t: NOW.getTime() };
  const deps = base.deps;
  Object.assign(deps, {
    now: () => new Date(clock.t),
    sleep: async () => {
      clock.t += 30000;
      for (const c of gh.issues.get(`${REPO}#5`)!.comments) {
        if (!c.body.includes(GATE_MARKER) || answered.has(c.id)) continue;
        answered.add(c.id);
        gh.addComment(REPO, 5, 'alice', '/percolator approve');
      }
    },
  });
  const e: Env = {
    ...base,
    ghStack: deps.ghStack as FakeGhStack,
    crashInit: false,
    scripts,
    ran,
    tasks,
    parentId: () => parent!,
    prepare: async (pipeline) => {
      const meta = await prepareRun(
        { ticket: '#5', ...(pipeline !== undefined ? { pipeline } : {}), repoDir: base.root, configFile: base.configFile, profile: 'work' },
        deps,
      );
      parent = meta.runId;
      return meta;
    },
  };
  emulateGhStack(e);
  return e;
}

/**
 * The feature's scripts: plan writes three layers; implement builds them bottom up (layer 1 in two commits, layer 2
 * with a file layer-checks finds broken); layer-checks fixes layer 2 on its branch and rebases the layer above it.
 */
function featureScripts(e: Env): void {
  e.scripts.parent = {
    plan: async (_t, out) => {
      await write(out, 'plan.md', 'The plan.\n');
      await write(out, 'layers.md', LAYERS_MD);
    },
    implement: async (t, out) => buildLayers(e, t.cwd, out),
    'layer-checks': async (t) => {
      // layer 2's tests fail once; the agent fixes it on that layer and runs gh stack rebase --upstack
      if ((await git(t.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')) !== branchOf(e, 2)) return;
      if ((await fs.readFile(path.join(t.cwd, 'two.txt'), 'utf8')).trim() !== 'broken') return;
      await commit(t.cwd, { 'two.txt': 'two\n' }, 'Fix the cut');
      await restack(t.cwd, branches(e), new Set(), 2);
    },
  };
}

/** Commits each layer on its branch, bottom up, leaving the worktree on the top one. */
async function buildLayers(e: Env, wt: string, out: string): Promise<void> {
  const [b1, b2, b3] = branches(e);
  await commit(wt, { 'one.txt': 'one\n' }, `${TITLES[0]}: the key`);
  await commit(wt, { 'one-doc.txt': 'doc\n' }, `${TITLES[0]}: its docs`);
  await git(wt, 'checkout', '-q', b2!);
  await git(wt, 'merge', '-q', '--ff-only', b1!);
  await commit(wt, { 'two.txt': 'broken\n' }, TITLES[1]!);
  await git(wt, 'checkout', '-q', b3!);
  await git(wt, 'merge', '-q', '--ff-only', b2!);
  await commit(wt, { 'three.txt': 'three\n' }, TITLES[2]!);
  await write(out, 'summary.md', 'Three layers.\n');
}

const calls = (e: Env, method: string) => e.deps.gh.calls.filter((c) => c.method === method);
const stackCalls = (e: Env, method: string) => e.ghStack.calls.filter((c) => c.method === method);
const subjects = async (e: Env, range: string) => (await git(e.bare, 'log', '--format=%s', range)).split('\n').filter(Boolean);
const statusOf = (s: RunState, id: string) => s.history.findLast((h) => h.stepId === id)?.status;
const prOf = (e: Env, n: number) => e.deps.gh.prs.find((p) => p.number === n)!;
const url = (n: number) => `https://${REPO}/pull/${n}`;

function expectedBody(e: Env, k: number): string {
  const covers = k === 3 ? 'completes #5 · Closes #5' : `delivers criteria ${k} · Ref #5`;
  return `Part ${k} of 3 · ${covers}\n\n${stackMarker(e.parentId(), k, 3)}\n`;
}

/** Drives a feature run that stacks three layers to completion. */
async function runFeature(e: Env): Promise<{ meta: RunMeta; state: RunState }> {
  featureScripts(e);
  const meta = await e.prepare();
  const state = await drive(meta.runId, e.deps);
  return { meta, state };
}

async function poll(e: Env, ledger: Ledger): Promise<Firing[]> {
  // GitHub's view of each open PR's head: what the bare origin has (stack.push pushes there with git)
  for (const pr of e.deps.gh.prs.filter((p) => p.repo === REPO && p.state !== 'MERGED')) {
    const head = (await git(e.bare, 'for-each-ref', '--format=%(objectname)', `refs/heads/${pr.head}`)).trim();
    if (head !== '') pr.headSha = head;
  }
  const v = await validate({ configFile: e.configFile, cwd: e.root, home: e.home, profile: 'work', pipeline: 'feature' });
  const logs: string[] = [];
  const firings = await pollStacks({
    home: e.home,
    repo: REPO,
    repoRoot: e.root,
    spec: v.pipeline,
    gh: e.deps.gh,
    git: cliStackGit,
    now: NOW,
    ledger,
    first: false,
    approvers: async () => ['alice'],
    liveRunOn: async (t) => (await liveRunOn(e.home, t)) !== undefined,
    blockingRunOn: async (t, pr) => (await blockingRunOn(e.home, t, pr)) !== undefined,
    runExists: async (id) => (await fs.stat(runDir(e.home, id)).then(() => true, () => false)),
    deps: e.deps,
    log: (s) => logs.push(s),
  });
  assert.deepEqual(logs, []);
  return firings;
}

/** Starts the firing's run the way perc watch does and drives it. */
async function driveFiring(e: Env, f: Firing): Promise<{ meta: RunMeta; state: RunState }> {
  const meta = await prepareRun(
    { ...(f.ticket !== undefined ? { ticket: f.ticket } : {}), pipeline: f.pipeline, inputs: f.inputs, ...(f.trigger !== undefined ? { trigger: f.trigger } : {}), repoDir: e.root, configFile: e.configFile, profile: 'work' },
    e.deps,
  );
  return { meta, state: await drive(meta.runId, e.deps) };
}

/** Someone pushes a commit with `files` to `branch` on origin from their own clone; returns its sha (now the PR's head). */
async function handPush(e: Env, branch: string, files: Record<string, string>, message: string): Promise<string> {
  const hand = path.join(e.root, '.worktrees', 'hand');
  await git(e.root, 'fetch', '-q', 'origin');
  await git(e.root, 'worktree', 'add', '-q', '--detach', hand, `origin/${branch}`);
  const pushed = await commit(hand, files, message);
  await git(hand, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  await git(e.root, 'worktree', 'remove', '--force', hand);
  e.deps.gh.prs.find((p) => p.repo === REPO && p.head === branch)!.headSha = pushed;
  return pushed;
}

describe('stack acceptance', { concurrency: true }, () => {
  test('a second event run on the same PR runs after the first finished, though its worktree still holds the layer branch', async () => {
    const e = await setup();
    try {
      const { meta } = await runFeature(e);
      const [, b2] = branches(e);
      const ledger: Ledger = { version: 1, fired: {}, lastPoll: {} };
      const runs: RunMeta[] = [];
      for (const n of [1, 2]) {
        const pushed = await handPush(e, b2!, { [`hand-${n}.txt`]: `by hand ${n}\n` }, `Hand fix ${n}`);
        const firings = await poll(e, ledger);
        assert.deepEqual(firings.map((f) => f.key), [`stack:${REPO}:feature:${meta.runId}:updated:#202:${pushed}`]);
        const ev = await driveFiring(e, firings[0]!);
        assert.equal(ev.state.status, 'completed', ev.state.pausedReason);
        ledger.fired[firings[0]!.key] = { runId: ev.meta.runId, at: NOW.toISOString() };
        runs.push(ev.meta);
      }
      assert.notEqual(runs[0]!.runId, runs[1]!.runId);
      // the first run's worktree let go of l2 for the second
      assert.equal(await git(runs[0]!.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
      assert.equal(await git(runs[1]!.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), b2);
      assert.equal(await git(e.bare, 'show', `${b2}:hand-1.txt`), 'by hand 1');
      assert.equal(await git(e.bare, 'show', `${b2}:hand-2.txt`), 'by hand 2');
    } finally {
      await e.cleanup();
    }
  });

  test('a feature run stacks three layers: checks on each, one review on the top, three PRs opened once', async () => {
    const e = await setup();
    try {
      const { meta, state } = await runFeature(e);
      assert.equal(state.status, 'completed', state.pausedReason);
      const [b1, b2, b3] = branches(e);

      // stack-init made the three branches, and implement's brief names them
      assert.equal(statusOf(state, 'stack-init'), 'pass');
      assert.deepEqual(stackCalls(e, 'init').map((c) => c.args), [['main', [b1, b2, b3]]]);
      const brief = e.tasks.get('parent:implement')!;
      TITLES.forEach((t, i) => assert.ok(brief.includes(`- ${i + 1} "${t}": ${branchOf(e, i + 1)}`), brief));

      // layer-checks ran once on each layer, bottom up; layer 2's fix reached layer 3 through the rebase
      assert.deepEqual(e.ran.filter((r) => r.startsWith('parent:layer-checks')), [b1, b2, b3].map((b) => `parent:layer-checks@${b}`));
      assert.equal(statusOf(state, 'layer-checks'), 'pass');
      assert.match(e.tasks.get('parent:layer-checks')!, /This run checks layer 3 of 3, "Watch the stack"/);

      // one review, on the top layer
      assert.deepEqual(e.ran.filter((r) => r.includes(':review')), [`parent:review@${b3}`]);

      // stack-open submitted once, set three bodies, readied #201; deliver was skipped
      assert.equal(statusOf(state, 'stack-open'), 'pass');
      assert.equal(statusOf(state, 'deliver'), 'skipped');
      assert.equal(stackCalls(e, 'submit').length, 1);
      assert.equal(calls(e, 'createPr').length, 0);
      const prs = e.deps.gh.prs;
      assert.deepEqual(prs.map((p) => [p.number, p.head, p.base]), [[201, b1, 'main'], [202, b2, b1], [203, b3, b2]]);
      assert.deepEqual(calls(e, 'editPr').map((c) => [c.args[1], c.args[3]]), [[201, TITLES[0]], [202, TITLES[1]], [203, TITLES[2]]]);
      assert.deepEqual(prs.map((p) => p.title), TITLES);
      assert.deepEqual(prs.map((p) => p.body), [1, 2, 3].map((k) => expectedBody(e, k)));
      assert.deepEqual(calls(e, 'readyPr').map((c) => c.args), [[REPO, 201]]);
      assert.deepEqual(prs.map((p) => p.draft), [false, true, true]);

      // each branch on origin carries its own layer on top of the one below
      assert.deepEqual(await subjects(e, `main..${b1}`), [`${TITLES[0]}: its docs`, `${TITLES[0]}: the key`]);
      assert.deepEqual(await subjects(e, `${b1}..${b2}`), ['Fix the cut', TITLES[1]]);
      assert.deepEqual(await subjects(e, `${b2}..${b3}`), [TITLES[2]]);
      assert.equal(await git(e.bare, 'show', `${b3}:two.txt`), 'two');

      const stack = (await readStack(runDir(e.home, meta.runId)))!;
      assert.deepEqual(
        stack.prs.map((p) => [p.number, p.state, p.checks]),
        [[201, 'ready', 'pass'], [202, 'draft', 'pass'], [203, 'draft', 'pass']],
      );
      for (const p of stack.prs) assert.equal(p.head, await git(e.bare, 'rev-parse', p.branch));
      // no layer branch stays checked out in the parent's worktree
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    } finally {
      await e.cleanup();
    }
  });

  test("squash-merging #201 fires merged on #202: one gh stack rebase, verify on l2 and l3, push, then promote", async () => {
    const e = await setup();
    try {
      const { meta } = await runFeature(e);
      const [b1, b2, b3] = branches(e);
      const l1Head = await git(e.bare, 'rev-parse', b1!);
      // #201's two commits squash-merged into main on GitHub, which moves #202 onto main
      await git(e.root, 'merge', '--squash', '-q', b1!);
      await git(e.root, 'commit', '-q', '-m', `${TITLES[0]} (#201)`);
      await git(e.root, 'push', '-q', 'origin', 'main');
      const main = await git(e.root, 'rev-parse', 'HEAD');
      prOf(e, 201).state = 'MERGED';
      prOf(e, 202).base = 'main';

      const ledger: Ledger = { version: 1, fired: {}, lastPoll: {} };
      const firings = await poll(e, ledger);
      assert.deepEqual(firings, [
        {
          key: `stack:${REPO}:feature:${meta.runId}:merged:#202:201`,
          pipeline: 'stack-restack',
          ticket: meta.ticket,
          inputs: { pr: url(202) },
          trigger: { kind: 'stack', detail: 'PR #201 merged; PR #202 goes onto main', event: 'merged' },
        },
      ]);
      const ev = await driveFiring(e, firings[0]!);
      assert.equal(ev.state.status, 'completed', ev.state.pausedReason);
      assert.equal(ev.meta.branch, b2);

      // one gh stack rebase in the event run's worktree, then verify on l2 and l3, push and promote
      assert.deepEqual(stackCalls(e, 'rebase').map((c) => c.cwd), [ev.meta.worktree]);
      assert.deepEqual(e.ran.filter((r) => r.startsWith('event:verify')), [`event:verify@${b2}`, `event:verify@${b3}`]);
      const order = ev.state.history.map((h) => h.stepId).filter((id) => ['rebase', 'verify', 'push', 'promote'].includes(id));
      assert.deepEqual(order, ['rebase', 'verify', 'push', 'promote']);
      for (const id of ['rebase', 'resolve', 'verify', 'push', 'promote']) assert.equal(statusOf(ev.state, id), 'pass', id);
      // the restack did not change #202's own patch: review was skipped
      assert.equal(statusOf(ev.state, 'review'), 'skipped');

      // #202 on origin: main (with #201 squashed into it) plus its own commits, none of #201's; #203 on top of it
      assert.deepEqual(await subjects(e, `main..${b2}`), ['Fix the cut', TITLES[1]]);
      assert.equal(await git(e.bare, 'merge-base', 'main', b2!), main);
      await assert.rejects(git(e.bare, 'merge-base', '--is-ancestor', l1Head, b2!));
      assert.deepEqual(await subjects(e, `${b2}..${b3}`), [TITLES[2]]);

      // it asked on the ticket before readying #202, and alice approved
      const asks = e.deps.gh.issues.get(`${REPO}#5`)!.comments.filter((c) => c.body.includes(gateMarker(ev.meta.runId, 'promote')));
      assert.equal(asks.length, 1);
      assert.deepEqual(calls(e, 'readyPr').map((c) => c.args), [[REPO, 201], [REPO, 202]]);
      const stack = (await readStack(runDir(e.home, meta.runId)))!;
      assert.deepEqual(
        stack.prs.map((p) => [p.number, p.state, p.head ?? '']),
        [[201, 'merged', l1Head], [202, 'ready', await git(e.bare, 'rev-parse', b2!)], [203, 'draft', await git(e.bare, 'rev-parse', b3!)]],
      );
      assert.equal(stack.prs[1]!.promote, 'approved');
      // the merge was handled and every head is the one perc pushed: nothing more to do
      ledger.fired[firings[0]!.key] = { runId: ev.meta.runId, at: NOW.toISOString() };
      assert.deepEqual(await poll(e, ledger), []);
    } finally {
      await e.cleanup();
    }
  });

  test('a hand push to l2 on origin fires updated on #202, and the restack keeps the commit', async () => {
    const e = await setup();
    try {
      const { meta } = await runFeature(e);
      const [, b2, b3] = branches(e);
      const recorded = (await readStack(runDir(e.home, meta.runId)))!.prs[1]!.head!;
      // someone pushes a commit to #202's branch from their own clone
      const hand = path.join(e.root, '.worktrees', 'hand');
      await git(e.root, 'fetch', '-q', 'origin');
      await git(e.root, 'worktree', 'add', '-q', '--detach', hand, `origin/${b2}`);
      const pushed = await commit(hand, { 'hand.txt': 'by hand\n' }, 'Fix a typo by hand');
      await git(hand, 'push', '-q', 'origin', `HEAD:refs/heads/${b2}`);
      await git(e.root, 'worktree', 'remove', '--force', hand);
      prOf(e, 202).headSha = pushed;

      const ledger: Ledger = { version: 1, fired: {}, lastPoll: {} };
      const firings = await poll(e, ledger);
      assert.deepEqual(firings.map((f) => [f.key, f.trigger?.detail]), [
        [`stack:${REPO}:feature:${meta.runId}:updated:#202:${pushed}`, `PR #202 changed to ${pushed}`],
      ]);
      const ev = await driveFiring(e, firings[0]!);
      assert.equal(ev.state.status, 'completed', ev.state.pausedReason);
      assert.equal(stackCalls(e, 'rebase').length, 1);

      // the commit pushed by hand is on #202 and, restacked, under #203
      assert.deepEqual(await subjects(e, `main..${b2}`), ['Fix a typo by hand', 'Fix the cut', TITLES[1], `${TITLES[0]}: its docs`, `${TITLES[0]}: the key`]);
      assert.equal(await git(e.bare, 'show', `${b2}:hand.txt`), 'by hand');
      assert.equal(await git(e.bare, 'show', `${b3}:hand.txt`), 'by hand');
      // the run completing (its push guard did not escalate) is the real proof; this restates the guard's answer
      await git(e.root, 'fetch', '-q', 'origin');
      assert.deepEqual(await lostCommits(cliStackGit, e.root, { branch: b2!, before: pushed, trunk: 'main', head: recorded }), []);
      // #202 is not at the bottom: it stays a draft
      assert.equal(prOf(e, 202).draft, true);
      assert.equal((await readStack(runDir(e.home, meta.runId)))!.prs[1]!.head, await git(e.bare, 'rev-parse', b2!));
    } finally {
      await e.cleanup();
    }
  });

  test('a hand push to #202 while main moved restacks only #203 onto it, never onto main, and records every layer, so no updated fires after', async () => {
    const e = await setup();
    try {
      const { meta } = await runFeature(e);
      const [b1, b2, b3] = branches(e);
      const base1 = await git(e.bare, 'merge-base', 'main', b1!);
      // main moves on GitHub, and someone pushes a commit to #202's branch
      await commit(e.root, { 'trunk.txt': 'trunk\n' }, 'Move main');
      await git(e.root, 'push', '-q', 'origin', 'main');
      const pushed = await handPush(e, b2!, { 'hand.txt': 'by hand\n' }, 'Fix a typo by hand');

      const ledger: Ledger = { version: 1, fired: {}, lastPoll: {} };
      const firing = (await poll(e, ledger)).find((f) => f.key === `stack:${REPO}:feature:${meta.runId}:updated:#202:${pushed}`)!;
      assert.ok(firing);
      const ev = await driveFiring(e, firing);
      assert.equal(ev.state.status, 'completed', ev.state.pausedReason);

      // l1 stays where it was; l2 is the hand push as it is on GitHub, and l3 sits on it
      assert.equal(await git(e.bare, 'merge-base', 'main', b1!), base1);
      assert.equal(await git(e.bare, 'rev-parse', b2!), pushed);
      assert.deepEqual(await subjects(e, `${b1}..${b2}`), ['Fix a typo by hand', 'Fix the cut', TITLES[1]]);
      assert.deepEqual(await subjects(e, `${b2}..${b3}`), [TITLES[2]]);
      // the guard checked every layer and stack.json records all three heads
      const pushedOut = await fs.readFile(path.join(runDir(e.home, ev.meta.runId), 'steps', 'push', '1', 'outputs', 'pushed.md'), 'utf8');
      for (const b of [b1, b2, b3]) assert.match(pushedOut, new RegExp(`${b} at `));
      const stack = (await readStack(runDir(e.home, meta.runId)))!;
      for (const p of stack.prs) assert.equal(p.head, await git(e.bare, 'rev-parse', p.branch), p.branch);

      ledger.fired[firing.key] = { runId: ev.meta.runId, at: NOW.toISOString() };
      const next = await poll(e, ledger);
      assert.deepEqual(next.filter((f) => f.key.includes(':updated:')), []);
    } finally {
      await e.cleanup();
    }
  });

  test('a hand push to the top PR starts no run and is recorded; a later restack from #202 keeps it, and a hand push to l1, on GitHub', async () => {
    const e = await setup();
    try {
      const { meta } = await runFeature(e);
      const [b1, b2, b3] = branches(e);
      const ours3 = (await readStack(runDir(e.home, meta.runId)))!.prs[2]!.head;
      const pushed3 = await handPush(e, b3!, { 'hand-3.txt': 'by hand 3\n' }, 'Hand fix on l3');
      const ledger: Ledger = { version: 1, fired: {}, lastPoll: {} };
      assert.deepEqual(await poll(e, ledger), []);
      // seen, not head: head stays what perc last pushed, so a later carry and loss check start from it
      const top = (await readStack(runDir(e.home, meta.runId)))!.prs[2]!;
      assert.deepEqual([top.head, top.seen], [ours3, pushed3]);
      assert.deepEqual(await poll(e, ledger), []);
      // then #202 gets a hand push, and l1 one too before the restack runs
      const pushed2 = await handPush(e, b2!, { 'hand-2.txt': 'by hand 2\n' }, 'Hand fix on l2');
      const firing = (await poll(e, ledger)).find((f) => f.key === `stack:${REPO}:feature:${meta.runId}:updated:#202:${pushed2}`)!;
      assert.ok(firing);
      await handPush(e, b1!, { 'hand-1.txt': 'by hand 1\n' }, 'Hand fix on l1');
      const ev = await driveFiring(e, firing);
      assert.equal(ev.state.status, 'completed', ev.state.pausedReason);
      assert.equal(await git(e.bare, 'show', `${b1}:hand-1.txt`), 'by hand 1');
      for (const [f, text] of [['hand-1.txt', 'by hand 1'], ['hand-2.txt', 'by hand 2'], ['hand-3.txt', 'by hand 3']]) {
        assert.equal(await git(e.bare, 'show', `${b3}:${f}`), text);
      }
    } finally {
      await e.cleanup();
    }
  });

  test('an amend force-pushed to the top PR, then a hand push to #202: the restack escalates instead of pushing over the amend', async () => {
    const e = await setup();
    try {
      const { meta } = await runFeature(e);
      const [, b2, b3] = branches(e);
      // the owner amends l3's commit and force-pushes it
      const hand = path.join(e.root, '.worktrees', 'amend');
      await git(e.root, 'fetch', '-q', 'origin');
      await git(e.root, 'worktree', 'add', '-q', '--detach', hand, `origin/${b3}`);
      await write(hand, 'three.txt', 'amended\n');
      await git(hand, 'commit', '-q', '-a', '--amend', '-m', `${TITLES[2]} (amended)`);
      const amended = await git(hand, 'rev-parse', 'HEAD');
      await git(hand, 'push', '-q', '--force', 'origin', `HEAD:refs/heads/${b3}`);
      await git(e.root, 'worktree', 'remove', '--force', hand);
      prOf(e, 203).headSha = amended;
      const ledger: Ledger = { version: 1, fired: {}, lastPoll: {} };
      assert.deepEqual(await poll(e, ledger), []);
      const pushed2 = await handPush(e, b2!, { 'hand-2.txt': 'by hand 2\n' }, 'Hand fix on l2');
      const firing = (await poll(e, ledger)).find((f) => f.key === `stack:${REPO}:feature:${meta.runId}:updated:#202:${pushed2}`)!;
      assert.ok(firing);
      const ev = await driveFiring(e, firing);
      assert.match(
        ev.state.pausedReason ?? '',
        new RegExp(`^stack\\.rebase: ${b3} \\(PR #203\\) was force-pushed on GitHub without [0-9a-f]{7} ${TITLES[2]}; restore them there, then perc resume ${ev.meta.runId}$`),
      );
      assert.equal(await git(e.bare, 'rev-parse', b3!), amended);
    } finally {
      await e.cleanup();
    }
  });

  test('a hand push to the top PR that a later restack drops escalates after the push', async () => {
    const e = await setup();
    try {
      const { meta } = await runFeature(e);
      const [, b2, b3] = branches(e);
      const pushed3 = await handPush(e, b3!, { 'hand-3.txt': 'by hand 3\n' }, 'Hand fix on l3');
      const ledger: Ledger = { version: 1, fired: {}, lastPoll: {} };
      assert.deepEqual(await poll(e, ledger), []);
      const pushed2 = await handPush(e, b2!, { 'hand-2.txt': 'by hand 2\n' }, 'Hand fix on l2');
      const firing = (await poll(e, ledger)).find((f) => f.key === `stack:${REPO}:feature:${meta.runId}:updated:#202:${pushed2}`)!;
      assert.ok(firing);
      // verify on l3 drops the hand commit from it
      e.scripts.event = {
        verify: async (t) => {
          if ((await git(t.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')) !== b3) return;
          const x = (await git(t.cwd, 'log', '--format=%H', '--grep=^Hand fix on l3$', '-n', '1')).trim();
          await git(t.cwd, 'rebase', '-q', '--onto', `${x}~1`, x);
        },
      };
      const ev = await driveFiring(e, firing);
      assert.equal(
        ev.state.pausedReason,
        `stack.push: the push to ${b3} (PR #203) dropped ${pushed3.slice(0, 7)} that were on GitHub; restore them, then perc resume ${ev.meta.runId}`,
      );
    } finally {
      await e.cleanup();
    }
  });

  test('a bugfix pipeline whose diagnose writes the layers stacks the same way', async () => {
    const e = await setup();
    try {
      e.scripts.parent = {
        diagnose: async (_t, out) => {
          await write(out, 'diagnosis.md', 'The cause.\n');
          await write(out, 'layers.md', LAYERS_MD);
        },
        fix: async (t, out) => buildLayers(e, t.cwd, out),
      };
      const meta = await e.prepare('bugfix');
      const state = await drive(meta.runId, e.deps);
      assert.equal(state.status, 'completed', state.pausedReason);
      const [b1, b2, b3] = branches(e);
      assert.deepEqual(
        state.history.map((h) => h.stepId).filter((id, i, all) => all.indexOf(id) === i),
        ['intake', 'diagnose', 'stack-init', 'fix', 'review', 'stack-open', 'deliver'],
      );
      assert.deepEqual(stackCalls(e, 'init').map((c) => c.args), [['main', [b1, b2, b3]]]);
      const brief = e.tasks.get('parent:fix')!;
      TITLES.forEach((t, i) => assert.ok(brief.includes(`- ${i + 1} "${t}": ${branchOf(e, i + 1)}`), brief));
      assert.deepEqual(e.ran.filter((r) => r.includes(':review')), [`parent:review@${b3}`]);
      assert.equal(statusOf(state, 'deliver'), 'skipped');
      assert.equal(stackCalls(e, 'submit').length, 1);
      assert.deepEqual(e.deps.gh.prs.map((p) => [p.number, p.head, p.base, p.draft]), [[201, b1, 'main', false], [202, b2, b1, true], [203, b3, b2, true]]);
      assert.deepEqual(e.deps.gh.prs.map((p) => p.body), [1, 2, 3].map((k) => expectedBody(e, k)));
    } finally {
      await e.cleanup();
    }
  });

  test('a bugfix diagnose that writes no layers.md passes its contract and opens one PR', async () => {
    const e = await setup();
    try {
      e.scripts.parent = {
        // the default script writes diagnosis.md only
        fix: async (t) => {
          await commit(t.cwd, { 'fix.txt': 'fixed\n' }, 'Fix it');
        },
      };
      const meta = await e.prepare('bugfix');
      const state = await drive(meta.runId, e.deps);
      assert.equal(state.status, 'completed', state.pausedReason);
      assert.equal(statusOf(state, 'diagnose'), 'pass');
      assert.equal(stackCalls(e, 'init').length, 0);
      assert.deepEqual(e.deps.gh.prs.map((p) => [p.number, p.base]), [[e.deps.gh.prs[0]!.number, 'main']]);
    } finally {
      await e.cleanup();
    }
  });

  test('resuming after a crash between gh stack init and stack.json finishes stack-init on the same branches', async () => {
    const e = await setup();
    try {
      featureScripts(e);
      e.crashInit = true;
      const meta = await e.prepare();
      const crashed = await drive(meta.runId, e.deps);
      assert.equal(crashed.status, 'paused');
      assert.equal(crashed.currentStep, 'stack-init');
      assert.equal(await readStack(runDir(e.home, meta.runId)), undefined);
      // gh stack init left the worktree on the top layer
      assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), branchOf(e, 3));

      const state = await drive(meta.runId, e.deps);
      assert.equal(state.status, 'completed', state.pausedReason);
      // the second init found the stack already there (exit 5) and went on with it
      assert.deepEqual(stackCalls(e, 'init').map((c) => c.args), [['main', branches(e)], ['main', branches(e)]]);
      const stack = (await readStack(runDir(e.home, meta.runId)))!;
      assert.deepEqual(stack.prs.map((p) => p.branch), branches(e));
      const local = (await git(e.root, 'branch', '--list', '--format=%(refname:short)', `percolator/${meta.runId}-*`)).split('\n');
      assert.deepEqual(local, branches(e));
      assert.deepEqual(e.deps.gh.prs.map((p) => [p.number, p.head]), branches(e).map((b, i) => [201 + i, b]));
    } finally {
      await e.cleanup();
    }
  });

  test('resuming after a crash between submit and the bodies opens no second set of PRs', async () => {
    const e = await setup();
    try {
      featureScripts(e);
      e.deps.gh.fail('editPr', 'connection reset');
      const meta = await e.prepare();
      const crashed = await drive(meta.runId, e.deps);
      assert.equal(crashed.status, 'paused');
      assert.equal(crashed.currentStep, 'stack-open');
      assert.match(crashed.pausedReason ?? '', /^stack\.open: .*connection reset/);
      assert.equal(stackCalls(e, 'submit').length, 1);
      assert.equal(e.deps.gh.prs.length, 3);

      e.deps.gh.heal('editPr');
      const state = await drive(meta.runId, e.deps);
      assert.equal(state.status, 'completed', state.pausedReason);
      assert.equal(stackCalls(e, 'submit').length, 1);
      assert.equal(calls(e, 'createPr').length, 0);
      assert.deepEqual(e.deps.gh.prs.map((p) => p.number), [201, 202, 203]);
      assert.deepEqual(e.deps.gh.prs.map((p) => p.body), [1, 2, 3].map((k) => expectedBody(e, k)));
      assert.deepEqual(calls(e, 'readyPr').map((c) => c.args), [[REPO, 201]]);
    } finally {
      await e.cleanup();
    }
  });
});
