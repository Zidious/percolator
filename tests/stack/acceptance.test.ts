import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import type { NodeOutcome, RunContext } from '../../src/engine/runtime.ts';
import { loadState } from '../../src/engine/state.ts';
import type { RunState } from '../../src/engine/state.ts';
import { builtinHandlers } from '../../src/run/builtins.ts';
import { drive } from '../../src/run/drive.ts';
import { blockingRunOn, listRuns, liveRunOn, readRunMeta } from '../../src/run/meta.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import type { StepHandler } from '../../src/runtime/herdr-runtime.ts';
import { readStack } from '../../src/stack/file.ts';
import { cliStackGit } from '../../src/stack/git.ts';
import { pollStacks } from '../../src/stack/watch.ts';
import { GATE_MARKER, gateMarker, stackMarker } from '../../src/tracker/markers.ts';
import { validate } from '../../src/validate.ts';
import type { Ledger } from '../../src/watch/ledger.ts';
import type { Firing } from '../../src/watch/poll.ts';
import { runDir, stepDir } from '../../src/workspace/run-dir.ts';
import { FakeGh } from '../helpers/fake-gh.ts';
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
 * The template's stacking feature and its stack-restack event pipeline: scripts in place of the feature's agents;
 * the restack's resolve and review stay agents (`agent: command`), so they get a brief with their inputs.
 */
const EXTRA = [
  '    tracker: { kind: github, approvers: [alice] }',
  '    pipelines:',
  '      feature:',
  '        stack:',
  '          first_pr: ready',
  '          promote: ask',
  '          on: { merged: stack-restack, base_moved: stack-restack, updated: stack-restack, closed: ask }',
  '        triggers:',
  '          - { stack: true }',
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
  "          verify: { command: [verify-script, '{outputs_dir}'], on_fail: { back_to: resolve, max_rounds: 3 } }",
  '          push: { builtin: stack.push }',
  '          promote: { builtin: stack.promote }',
].join('\n');

const TITLES = ['Add the config key', 'Cut the stack', 'Watch the stack'];
const CONTRACT: Record<string, string> = { groom: 'groomed_ticket', plan: 'plan', implement: 'summary', review: 'findings' };

/**
 * A script or agent step: what it does in its worktree (`t.cwd`) and outputs dir; returns its exit code (default 0;
 * an agent then finishes with done.json status pass, else fail).
 */
type Script = (t: FakeTerminal, out: string, n: number) => Promise<number | void>;

type Env = RunEnv & {
  out: string[];
  /** scripts by step id, for the run whose id matches `run` (`parent`, `p<k>` or `event`) */
  scripts: Partial<Record<'parent' | 'p1' | 'p2' | 'p3' | 'event', Record<string, Script>>>;
  /** each script step that ran, as `<who>:<step>`, in order */
  ran: string[];
  parentId: () => string;
  prepare(): Promise<RunMeta>;
};

const write = (dir: string, file: string, text: string) => fs.writeFile(path.join(dir, file), text);

/** Commits `files` in `wt`; returns the new commit's sha. */
async function commit(wt: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [f, text] of Object.entries(files)) await write(wt, f, text);
  await git(wt, 'add', '--', ...Object.keys(files));
  await git(wt, 'commit', '-q', '-m', message);
  return git(wt, 'rev-parse', 'HEAD');
}

/**
 * A repo with issue #5, the stacking config and a FakeHc whose script steps run `env.scripts` (or write their stage
 * contract and exit 0). Each sleep answers any gate comment on #5 with alice's approval and, outside a nested drive,
 * drives the parent's PR runs a stack step started (a driver terminal of our own would do it).
 */
async function setup(): Promise<Env> {
  let parent: string | undefined;
  const scripts: Env['scripts'] = {};
  const ran: string[] = [];
  const who = (run: string): 'parent' | 'p1' | 'p2' | 'p3' | 'event' => {
    if (run === parent) return 'parent';
    const m = /-(p[123])$/.exec(run);
    return m !== null ? (m[1] as 'p1' | 'p2' | 'p3') : 'event';
  };
  const hc = new FakeHc(async (t, n) => {
    const step = t.labels['percolator.step']!;
    const w = who(t.labels['percolator.run']!);
    ran.push(`${w}:${step}`);
    const agent = /^Your task is in /.test(t.argv.at(-1) ?? '');
    const out = agent ? path.join(path.dirname(hc.taskFileOf(t)), 'outputs') : t.argv.at(-1)!;
    if (agent) await fs.mkdir(out, { recursive: true });
    const script = scripts[w]?.[step];
    let code: number | void = 0;
    if (script !== undefined) code = await script(t, out, n);
    else if (CONTRACT[step] !== undefined) await write(out, `${CONTRACT[step]}.md`, `${step} output\n`);
    if (agent) {
      // an agent finishes with done.json; its terminal stays live
      await write(path.dirname(out), 'done.json', JSON.stringify({ status: (code ?? 0) === 0 ? 'pass' : 'fail' }));
      return;
    }
    t.state = 'finished';
    t.exitCode = code ?? 0;
  });
  const gh = new FakeGh({ readFile: (f) => readFileSync(f, 'utf8') });
  gh.addIssue(REPO, 5, { title: 'Stack it', body: 'A big change.' });
  const base = await setupRunEnv({ hc, gh, bindings: BINDINGS, extra: EXTRA });
  // every push to origin leaves a reflog entry, so a test can count them
  await git(base.bare, 'config', 'core.logAllRefUpdates', 'always');
  const out: string[] = [];
  const answered = new Set<number>();
  let nested = false;
  const clock = { t: NOW.getTime() };
  const deps = base.deps;
  Object.assign(deps, {
    out: (s: string) => out.push(s),
    now: () => new Date(clock.t),
    sleep: async () => {
      clock.t += 30000;
      for (const c of gh.issues.get(`${REPO}#5`)!.comments) {
        if (!c.body.includes(GATE_MARKER) || answered.has(c.id)) continue;
        answered.add(c.id);
        gh.addComment(REPO, 5, 'alice', '/percolator approve');
      }
      if (nested || parent === undefined) return;
      nested = true;
      try {
        for (const l of await listRuns(base.home)) {
          if (l.meta?.parent !== parent || l.state?.status !== 'running') continue;
          const driver = hc.terminals.get(l.meta.driver)!;
          await drive(l.meta.runId, { ...deps, selfTerminal: driver.address });
          driver.state = 'finished';
        }
      } finally {
        nested = false;
      }
    },
  });
  return {
    ...base,
    out,
    scripts,
    ran,
    parentId: () => parent!,
    prepare: async () => {
      const meta = await prepareRun({ ticket: '#5', repoDir: base.root, configFile: base.configFile, profile: 'work' }, deps);
      parent = meta.runId;
      return meta;
    },
  };
}

/** The parent's implement: three commits (PR 2's touches shared.txt, which PR 1 creates) and stack.md naming them. */
const implementThree = (sections = 3): Script => async (t, out) => {
  const shas = [
    await commit(t.cwd, { 'one.txt': 'one\n', 'shared.txt': 'base\n' }, TITLES[0]!),
    await commit(t.cwd, { 'two.txt': 'two\n', 'shared.txt': 'two\n' }, TITLES[1]!),
    await commit(t.cwd, { 'three.txt': 'three\n' }, TITLES[2]!),
  ];
  await write(out, 'summary.md', 'Three parts.\n');
  if (sections === 0) return;
  const md = sections === 1
    ? `## All of it\n\nEverything.\ncommit: ${shas[2]}\n`
    : TITLES.map((title, i) => `## ${title}\n\nPart ${i + 1}.\ncommit: ${shas[i]}\n`).join('\n');
  await write(out, 'stack.md', md);
};

const branchOf = (e: Env, k: number) => `percolator/${e.parentId()}-p${k}`;
const calls = (e: Env, method: string) => e.deps.gh.calls.filter((c) => c.method === method);
const subjects = async (e: Env, range: string) => (await git(e.bare, 'log', '--format=%s', range)).split('\n').filter(Boolean);
/** reflog entries of every branch of origin: one per push that moved a branch */
async function pushes(e: Env): Promise<Record<string, number>> {
  const refs = (await git(e.bare, 'for-each-ref', '--format=%(refname)', 'refs/heads')).split('\n').filter(Boolean);
  const out: Record<string, number> = {};
  for (const r of refs) out[r] = (await git(e.bare, 'reflog', 'show', '--format=%H', r)).split('\n').filter(Boolean).length;
  return out;
}
const statusOf = (s: RunState, id: string) => s.history.findLast((h) => h.stepId === id)?.status;

function expectedBody(e: Env, k: number, urls: string[]): string {
  return [
    `Part ${k} of 3 · ${k === 3 ? 'Closes' : 'Ref'} #5`,
    '',
    '**Stack**',
    ...TITLES.map((t, i) => (i + 1 === k ? `${i + 1}. **${t} (this PR)**` : `${i + 1}. ${t} (${urls[i]})`)),
    '',
    stackMarker(e.parentId(), k, 3),
    '',
  ].join('\n');
}

/** Drives a parent run whose implement cut three PRs to completion, each PR run driven in turn. */
async function runStack(e: Env): Promise<{ meta: RunMeta; state: RunState }> {
  e.scripts.parent = { implement: implementThree() };
  const meta = await e.prepare();
  const state = await drive(meta.runId, e.deps);
  return { meta, state };
}

/** Re-runs builtin step `stepId` of a finished run once more, in a fresh attempt dir. */
async function rerun(e: Env, runId: string, stepId: string): Promise<NodeOutcome> {
  const dir = runDir(e.home, runId);
  const meta = await readRunMeta(dir);
  const v = await validate({
    configFile: meta.configFile, cwd: meta.repoRoot, home: e.home, profile: meta.profile, pipeline: meta.pipeline,
    ...(meta.stack !== undefined ? { stackChild: true } : {}),
  });
  const handlers: Partial<Record<string, StepHandler>> = builtinHandlers({
    deps: e.deps, meta, v, dir, runId, now: () => NOW, gate: async () => { throw new Error('the gate must not ask again'); },
  });
  const step = v.graph.steps.find((s) => s.id === stepId)!;
  const ctx: RunContext = { state: await loadState(dir), graph: v.graph, round: 1, maxRounds: 1, previousOutputs: {} };
  const sd = stepDir(dir, stepId, 9);
  return handlers[(step.def as { builtin: string }).builtin]!(step, ctx, { stepDir: sd, outputsDir: path.join(sd, 'outputs') });
}

/** PR 1 squash-merged on GitHub: main gets one commit with PR 1's changes; GitHub leaves PR 2 on PR 1's branch. */
async function squashMergePr1(e: Env, edit: Record<string, string> = {}): Promise<string> {
  await git(e.root, 'merge', '--squash', '-q', branchOf(e, 1));
  // what the merger changed while merging
  for (const [f, text] of Object.entries(edit)) {
    await write(e.root, f, text);
    await git(e.root, 'add', '--', f);
  }
  await git(e.root, 'commit', '-q', '-m', `${TITLES[0]} (#1)`);
  await git(e.root, 'push', '-q', 'origin', 'main');
  e.deps.gh.prs.find((p) => p.number === 1)!.state = 'MERGED';
  return git(e.root, 'rev-parse', 'HEAD');
}

async function poll(e: Env, ledger: Ledger): Promise<Firing[]> {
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

describe('stack acceptance', { concurrency: true }, () => {
  for (const [label, sections] of [['no stack.md', 0], ['a stack.md with one section', 1]] as const) {
    test(`a run whose implement writes ${label} behaves exactly as today`, async () => {
      const e = await setup();
      try {
        e.scripts.parent = { implement: implementThree(sections) };
        const meta = await e.prepare();
        const state = await drive(meta.runId, e.deps);
        assert.equal(state.status, 'completed', state.pausedReason);
        assert.equal(statusOf(state, 'stack'), 'pass');
        assert.equal(statusOf(state, 'review'), 'pass');
        assert.equal(statusOf(state, 'deliver'), 'pass');
        assert.equal(await readStack(runDir(e.home, meta.runId)), undefined);
        assert.equal(calls(e, 'createPr').length, 1);
        const pr = e.deps.gh.prs[0]!;
        assert.deepEqual({ base: pr.base, head: pr.head, draft: pr.draft ?? false }, { base: 'main', head: meta.branch, draft: false });
        assert.equal(pr.body, 'Closes #5\n');
        // no PR run was started
        assert.deepEqual((await listRuns(e.home)).map((l) => l.meta?.runId), [meta.runId]);
        assert.deepEqual(await subjects(e, `main..${meta.branch}`), [...TITLES].reverse());
      } finally {
        await e.cleanup();
      }
    });
  }

  test('a 3-PR stack: three child runs reviewed bottom first; PR 1 ready, PRs 2–3 draft and stacked; bodies Ref/Closes', async () => {
    const e = await setup();
    try {
      const { meta, state } = await runStack(e);
      assert.equal(state.status, 'completed', state.pausedReason);
      for (const id of ['review', 'deliver']) assert.equal(statusOf(state, id), 'skipped');
      // each PR run reviewed its PR, bottom first; the parent reviewed nothing
      assert.deepEqual(e.ran.filter((r) => r.endsWith(':review')), ['p1:review', 'p2:review', 'p3:review']);
      for (const k of [1, 2, 3]) {
        const s = await loadState(runDir(e.home, `${meta.runId}-p${k}`));
        assert.equal(s.status, 'completed', s.pausedReason);
        // implement runs in a PR run only to fix something
        assert.equal(statusOf(s, 'implement'), 'skipped');
      }
      const prs = e.deps.gh.prs;
      assert.deepEqual(prs.map((p) => p.head), [1, 2, 3].map((k) => branchOf(e, k)));
      assert.deepEqual(prs.map((p) => p.base), ['main', branchOf(e, 1), branchOf(e, 2)]);
      assert.deepEqual(prs.map((p) => p.draft ?? false), [false, true, true]);
      assert.deepEqual(prs.map((p) => p.title), TITLES.map((t, i) => `Stack it (${i + 1}/3): ${t}`));
      const urls = prs.map((p) => p.url);
      assert.deepEqual(prs.map((p) => p.body), [1, 2, 3].map((k) => expectedBody(e, k, urls)));
      // each branch on origin carries its own part on top of the PR below
      assert.deepEqual(await subjects(e, `main..${branchOf(e, 1)}`), [TITLES[0]]);
      assert.deepEqual(await subjects(e, `${branchOf(e, 1)}..${branchOf(e, 2)}`), [TITLES[1]]);
      assert.deepEqual(await subjects(e, `${branchOf(e, 2)}..${branchOf(e, 3)}`), [TITLES[2]]);
      const stack = (await readStack(runDir(e.home, meta.runId)))!;
      assert.deepEqual(stack.prs.map((p) => [p.number, p.state, p.base]), [[1, 'ready', 'main'], [2, 'draft', branchOf(e, 1)], [3, 'draft', branchOf(e, 2)]]);
    } finally {
      await e.cleanup();
    }
  });

  test("squash-merging PR 1: watch retargets and rebases PR 2 without PR 1's commits, then asks to promote it", async () => {
    const e = await setup();
    try {
      const { meta } = await runStack(e);
      const p1Head = await git(e.bare, 'rev-parse', branchOf(e, 1));
      const main = await squashMergePr1(e);
      const ledger: Ledger = { version: 1, fired: {}, lastPoll: {} };
      const firings = await poll(e, ledger);
      assert.deepEqual(firings, [
        {
          key: `stack:${REPO}:feature:${meta.runId}:merged:#2:main`,
          pipeline: 'stack-restack',
          ticket: meta.ticket,
          inputs: { pr: e.deps.gh.prs[1]!.url },
          trigger: { kind: 'stack', detail: 'merged #2' },
        },
      ]);
      const ev = await driveFiring(e, firings[0]!);
      assert.equal(ev.state.status, 'completed', ev.state.pausedReason);
      // the patch did not change: the restack review was skipped
      assert.equal(statusOf(ev.state, 'review'), 'skipped');
      // PR 2's branch on origin: main (with PR 1 squashed into it) plus PR 2's own commit, none of PR 1's
      const p2 = branchOf(e, 2);
      assert.deepEqual(await subjects(e, `main..${p2}`), [TITLES[1]]);
      assert.equal(await git(e.bare, 'merge-base', 'main', p2), main);
      await assert.rejects(git(e.bare, 'merge-base', '--is-ancestor', p1Head, p2));
      assert.equal(await git(e.bare, 'show', `${p2}:shared.txt`), 'two');
      // GitHub did not retarget PR 2: stack.push did
      assert.deepEqual(calls(e, 'retargetPr').map((c) => c.args), [[REPO, 2, 'main']]);
      // it asked on the ticket before readying PR 2, and alice approved
      const asks = e.deps.gh.issues.get(`${REPO}#5`)!.comments.filter((c) => c.body.includes(gateMarker(ev.meta.runId, 'promote')));
      assert.equal(asks.length, 1);
      const pr2 = e.deps.gh.prs[1]!;
      assert.deepEqual({ base: pr2.base, draft: pr2.draft }, { base: 'main', draft: false });
      const rec = (await readStack(runDir(e.home, meta.runId)))!.prs.find((p) => p.number === 2)!;
      assert.deepEqual(
        { base: rec.base, onto: rec.onto, head: rec.head, state: rec.state, promote: rec.promote },
        { base: 'main', onto: main, head: await git(e.bare, 'rev-parse', p2), state: 'ready', promote: 'approved' },
      );
      // PR 3 still sits on PR 2's branch: the next poll restacks it (PR 2 changed under it)
      const next = await poll(e, ledger);
      assert.deepEqual(next.map((f) => f.trigger?.detail), ['updated #3']);
    } finally {
      await e.cleanup();
    }
  });

  test('a restack that conflicts is resolved, reviewed against the new base, pushed and promoted', async () => {
    const e = await setup();
    try {
      const { meta } = await runStack(e);
      const p2 = branchOf(e, 2);
      const from = await git(e.bare, 'rev-parse', p2);
      // the merger changed shared.txt while squashing PR 1: PR 2's own change to it no longer applies
      const main = await squashMergePr1(e, { 'shared.txt': 'merged\n' });
      let resolved: string[] = [];
      e.scripts.event = {
        resolve: async (t, out) => {
          resolved = (await git(t.cwd, 'diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
          await write(t.cwd, 'shared.txt', 'merged two\n');
          await git(t.cwd, 'add', '--', 'shared.txt');
          await git(t.cwd, '-c', 'core.editor=true', 'rebase', '--continue');
          await write(out, 'patch_changed.md', 'true\n');
        },
      };
      const ev = await driveFiring(e, (await poll(e, { version: 1, fired: {}, lastPoll: {} }))[0]!);
      assert.equal(ev.state.status, 'completed', ev.state.pausedReason);
      const evDir = runDir(e.home, ev.meta.runId);
      const rebaseOut = (key: string) => fs.readFile(path.join(evDir, 'steps', 'rebase', '1', 'outputs', `${key}.md`), 'utf8');
      assert.equal(await rebaseOut('conflicts'), 'shared.txt\n');
      assert.equal(await rebaseOut('new_base'), `${main}\n`);
      assert.deepEqual(resolved, ['shared.txt']);
      // the patch changed, so review ran, briefed with the rebase's range_diff and new_base
      assert.equal(statusOf(ev.state, 'review'), 'pass');
      assert.ok(e.ran.includes('event:review'));
      const brief = await fs.readFile(path.join(evDir, 'steps', 'review', '1', 'task.md'), 'utf8');
      for (const key of ['range_diff', 'new_base']) {
        assert.ok(brief.includes(`${key} (from rebase): ${path.join(evDir, 'steps', 'rebase', '1', 'outputs', `${key}.md`)}`), brief);
      }
      assert.equal(statusOf(ev.state, 'verify'), 'pass');
      // pushed with the lease on the head it rebased from: origin has the resolved commit on the new main
      assert.equal(await git(e.bare, 'show', `${p2}:shared.txt`), 'merged two');
      assert.deepEqual(await subjects(e, `main..${p2}`), [TITLES[1]]);
      assert.equal(await git(e.bare, 'merge-base', 'main', p2), main);
      assert.equal(await git(e.bare, 'rev-parse', `${p2}@{1}`), from);
      assert.deepEqual(calls(e, 'retargetPr').map((c) => c.args), [[REPO, 2, 'main']]);
      const pr2 = e.deps.gh.prs[1]!;
      assert.deepEqual({ base: pr2.base, draft: pr2.draft }, { base: 'main', draft: false });
      const rec = (await readStack(runDir(e.home, meta.runId)))!.prs.find((p) => p.number === 2)!;
      assert.deepEqual(
        { onto: rec.onto, head: rec.head, promote: rec.promote },
        { onto: main, head: await git(e.bare, 'rev-parse', p2), promote: 'approved' },
      );
    } finally {
      await e.cleanup();
    }
  });

  /** PR 1's review asks for a change to shared.txt once, so PR 1's implement commits it and PR 2's commit then conflicts. */
  function conflictScripts(e: Env, o: { continue: boolean }): void {
    e.scripts.p1 = {
      review: async (_t, out, n) => {
        if (n === 1 && !e.ran.includes('p1:implement')) {
          await write(out, 'findings.md', 'shared.txt should say fixed.\n');
          return 1;
        }
        await write(out, 'findings.md', 'Looks good.\n');
      },
      implement: async (t, out) => {
        await commit(t.cwd, { 'shared.txt': 'fixed\n' }, 'Fix shared.txt');
        await write(out, 'summary.md', 'Fixed shared.txt.\n');
      },
    };
    e.scripts.p2 = {
      implement: async (t, out) => {
        await write(t.cwd, 'shared.txt', 'fixed two\n');
        await git(t.cwd, 'add', '--', 'shared.txt');
        if (o.continue) await git(t.cwd, '-c', 'core.editor=true', 'cherry-pick', '--continue');
        await write(out, 'summary.md', 'Resolved the conflict in shared.txt.\n');
      },
    };
  }

  test("a seed conflict is resolved by PR 2's implement, and PR 2 opens once the cherry-pick is done", async () => {
    const e = await setup();
    try {
      conflictScripts(e, { continue: true });
      const { meta, state } = await runStack(e);
      assert.equal(state.status, 'completed', state.pausedReason);
      const p2 = await loadState(runDir(e.home, `${meta.runId}-p2`));
      assert.equal(statusOf(p2, 'implement'), 'pass');
      // the seed handed the conflict to implement as findings
      const seedFindings = await fs.readFile(path.join(runDir(e.home, `${meta.runId}-p2`), 'steps', 'intake', '1', 'outputs', 'findings.md'), 'utf8');
      assert.match(seedFindings, /^## Cherry-pick conflict\n\nCherry-picking PR 2's commits onto percolator\/.+-p1 stopped on a conflict in shared\.txt\./);
      assert.equal(e.deps.gh.prs.length, 3);
      assert.deepEqual(await subjects(e, `${branchOf(e, 1)}..${branchOf(e, 2)}`), [TITLES[1]]);
      assert.equal(await git(e.bare, 'show', `${branchOf(e, 2)}:shared.txt`), 'fixed two');
      assert.deepEqual(await subjects(e, `main..${branchOf(e, 1)}`), ['Fix shared.txt', TITLES[0]]);
    } finally {
      await e.cleanup();
    }
  });

  test('a seed conflict whose cherry-pick is left unfinished never opens PR 2', async () => {
    const e = await setup();
    try {
      conflictScripts(e, { continue: false });
      const { meta, state } = await runStack(e);
      const p2Id = `${meta.runId}-p2`;
      const p2Meta = await readRunMeta(runDir(e.home, p2Id));
      const p2 = await loadState(runDir(e.home, p2Id));
      assert.equal(p2.status, 'paused');
      assert.equal(p2.currentStep, 'deliver');
      assert.equal(
        p2.pausedReason,
        `github.open_pr: a cherry-pick is still in progress in ${p2Meta.worktree}; finish it (git cherry-pick --continue), then perc resume ${p2Id}`,
      );
      assert.equal(state.status, 'paused');
      assert.equal(
        state.pausedReason,
        `percolator.stack: PR run ${p2Id} paused; answer it (perc status ${p2Id}), then perc resume ${meta.runId}`,
      );
      assert.deepEqual(e.deps.gh.prs.map((p) => p.head), [branchOf(e, 1)]);
      await assert.rejects(git(e.bare, 'rev-parse', '--verify', `refs/heads/${branchOf(e, 2)}`));

      // the owner finishes the cherry-pick and resumes PR 2's run, then the parent: PR 2 opens, then PR 3
      await git(p2Meta.worktree, '-c', 'core.editor=true', 'cherry-pick', '--continue');
      assert.equal((await drive(p2Id, e.deps)).status, 'completed');
      assert.equal((await drive(meta.runId, e.deps)).status, 'completed');
      assert.deepEqual(e.deps.gh.prs.map((p) => [p.head, p.base]), [[branchOf(e, 1), 'main'], [branchOf(e, 2), branchOf(e, 1)], [branchOf(e, 3), branchOf(e, 2)]]);
      assert.deepEqual(await subjects(e, `${branchOf(e, 1)}..${branchOf(e, 2)}`), [TITLES[1]]);
    } finally {
      await e.cleanup();
    }
  });

  test('resume at every step opens no second PR and pushes nothing twice', async () => {
    const e = await setup();
    try {
      const { meta } = await runStack(e);
      const pushed = await pushes(e);
      for (const k of [1, 2, 3]) assert.equal(pushed[`refs/heads/${branchOf(e, k)}`], 1);
      const edits = calls(e, 'editPr').length;
      for (const k of [1, 2, 3]) {
        const id = `${meta.runId}-p${k}`;
        const wt = (await readRunMeta(runDir(e.home, id))).worktree;
        const head = await git(wt, 'rev-parse', 'HEAD');
        for (const step of ['intake', 'deliver']) {
          const again = await rerun(e, id, step);
          assert.equal(again.status, 'pass', `${id} ${step}: ${again.reason}`);
        }
        assert.equal(await git(wt, 'rev-parse', 'HEAD'), head);
      }
      const stackAgain = await rerun(e, meta.runId, 'stack');
      assert.equal(stackAgain.status, 'pass', stackAgain.reason);
      assert.equal(calls(e, 'createPr').length, 3);
      assert.deepEqual(await pushes(e), pushed);
      // the re-runs only rewrote the same bodies
      assert.equal(calls(e, 'editPr').length, edits + 6);
      const urls = e.deps.gh.prs.map((p) => p.url);
      assert.deepEqual(e.deps.gh.prs.map((p) => p.body), [1, 2, 3].map((k) => expectedBody(e, k, urls)));

      // the watch's restack of PR 2, each of its steps run once more
      await squashMergePr1(e);
      const ledger: Ledger = { version: 1, fired: {}, lastPoll: {} };
      const ev = await driveFiring(e, (await poll(e, ledger))[0]!);
      assert.equal(ev.state.status, 'completed', ev.state.pausedReason);
      const restacked = await pushes(e);
      // the restack pushed PR 2 once more
      assert.equal(restacked[`refs/heads/${branchOf(e, 2)}`], 2);
      const comments = e.deps.gh.issues.get(`${REPO}#5`)!.comments.length;
      for (const step of ['rebase', 'push', 'promote']) {
        const again = await rerun(e, ev.meta.runId, step);
        assert.equal(again.status, 'pass', `${step}: ${again.reason}`);
      }
      assert.deepEqual(await pushes(e), restacked);
      assert.equal(calls(e, 'retargetPr').length, 1);
      assert.equal(calls(e, 'readyPr').length, 1);
      assert.equal(e.deps.gh.issues.get(`${REPO}#5`)!.comments.length, comments);
      assert.equal(calls(e, 'createPr').length, 3);
    } finally {
      await e.cleanup();
    }
  });
});
