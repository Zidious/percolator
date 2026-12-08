import assert from 'node:assert/strict';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { loadState, newState, saveState } from '../../src/engine/state.ts';
import { main } from '../../src/cli.ts';
import { drive, stackTask } from '../../src/run/drive.ts';
import { checkResumable } from '../../src/run/resumable.ts';
import { writeRunMeta } from '../../src/run/meta.ts';
import type { RunMeta } from '../../src/run/meta.ts';
import { prepareRun } from '../../src/run/prepare.ts';
import { statusJson } from '../../src/run/status.ts';
import { terminalName } from '../../src/runtime/herdr-runtime.ts';
import { readWaiting, writeDecision } from '../../src/tracker/gate-store.ts';
import { GATE_MARKER } from '../../src/tracker/markers.ts';
import { boardCard, FakeGh } from '../helpers/fake-gh.ts';
import { FakeHc } from '../helpers/fake-hc.ts';
import type { FakeTerminal } from '../helpers/fake-hc.ts';
import { git } from '../helpers/git-repo.ts';
import { NOW, setupRunEnv } from '../helpers/run-env.ts';
import type { RunEnv } from '../helpers/run-env.ts';
import { concurrentTests } from '../helpers/concurrent.ts';

// Git-heavy: each test builds its own run env, so the tests run concurrently (AGENTS.md); end() closes the file.
const { test, end } = concurrentTests('drive');

const REPO = 'github.com/o/r';
const BINDINGS = [
  '      intake: { builtin: github.intake }',
  '      groom: { agent: command, command: [groom-agent] }',
  "      plan: { command: [plan-script, '{outputs_dir}'] }",
  "      implement: { command: [implement-script, '{outputs_dir}'] }",
  "      review: { command: [review-script, '{outputs_dir}'] }",
  '      deliver: { builtin: github.open_pr }',
];
const TRACKER = '    tracker: { kind: github, approvers: [alice] }';
const SCRIPT_OUTPUT: Record<string, string> = { plan: 'plan', implement: 'summary', review: 'findings', triage: 'triage' };

type Env = RunEnv & {
  out: string[];
  /** comments alice posts, one after each time a gate posts or edits its comment */
  decisions: string[];
  /** set by a test to change one wait's behaviour; return true when it handled the wait */
  onWait: { fn: (t: FakeTerminal, n: number) => boolean | Promise<boolean> };
  /** runs before each sleep resolves */
  onSleep: { fn: () => void | Promise<void> };
  clock: { t: number };
  runDir(meta: RunMeta): string;
  prepare(): Promise<RunMeta>;
};

/**
 * Groom is an agent (`agent: command`): each wait writes its groomed ticket and done.json.
 * Plan, implement and review are scripts: each wait writes the output named by the stage contract and exits 0.
 */
async function setup(extra = TRACKER): Promise<Env> {
  const onWait = { fn: (_t: FakeTerminal, _n: number): boolean | Promise<boolean> => false };
  const hc = new FakeHc(async (t, n) => {
    if (await onWait.fn(t, n)) return;
    const step = t.labels['percolator.step']!;
    if (step === 'groom') {
      const dir = path.dirname(hc.taskFileOf(t));
      await fs.mkdir(path.join(dir, 'outputs'), { recursive: true });
      await fs.writeFile(path.join(dir, 'outputs', 'groomed_ticket.md'), 'Groomed.\n');
      await fs.writeFile(path.join(dir, 'done.json'), JSON.stringify({ status: 'pass' }));
      return;
    }
    await fs.writeFile(path.join(t.argv.at(-1)!, `${SCRIPT_OUTPUT[step]}.md`), `${step} output\n`);
    t.state = 'finished';
    t.exitCode = 0;
  });
  const gh = new FakeGh({ readFile: (f) => fsSync.readFileSync(f, 'utf8') });
  gh.addIssue(REPO, 5, { title: 'Fix the thing', body: 'It is broken.' });
  const base = await setupRunEnv({ hc, gh, bindings: BINDINGS, extra });
  const out: string[] = [];
  const decisions: string[] = [];
  const clock = { t: NOW.getTime() };
  const onSleep = { fn: (): void | Promise<void> => {} };
  // a gate posts once and edits its comment each round: count its writes, not the comments
  // a decision edit rewrites the round it answers: only a new round header (or the post) is a new wait
  const gateWrites = () => new Set(gh.bodies.filter((b) => b.startsWith(GATE_MARKER)).map((b) => b.split('\n')[1])).size;
  let replied = 0;
  Object.assign(base.deps, {
    out: (s: string) => out.push(s),
    now: () => new Date(clock.t),
    sleep: async () => {
      clock.t += 30000;
      await onSleep.fn();
      if (decisions.length > 0 && gateWrites() > replied) {
        replied++;
        gh.addComment(REPO, 5, 'alice', decisions.shift()!);
      }
    },
  });
  return {
    ...base,
    out,
    decisions,
    onWait,
    onSleep,
    clock,
    runDir: (meta) => path.join(base.home, '.percolator', 'runs', meta.runId),
    prepare: () => prepareRun({ ticket: '#5', repoDir: base.root, configFile: base.configFile, profile: 'work' }, base.deps),
  };
}

const exists = (p: string) => fs.lstat(p).then(() => true, () => false);
const gateComments = (e: Env) => e.deps.gh.issues.get(`${REPO}#5`)!.comments.filter((c) => c.body.includes(GATE_MARKER));
const calls = (e: Env, method: string) => e.deps.gh.calls.filter((c) => c.method === method);
const name = (meta: RunMeta, step: string, attempt = 1) => terminalName(meta.runId, meta.ticket ?? meta.pipeline, step, attempt);
const runs = (e: Env, step: string) => e.deps.hc.calls.filter((c) => c[0] === 'run' && (c[1] as { labels: Record<string, string> }).labels['percolator.step'] === step);

test('drive runs a ticket to a PR', async () => {
  const e = await setup(`${TRACKER}\n    runtime: { keep_terminals: true }`);
  try {
    const meta = await e.prepare();
    const driver = e.deps.hc.add({ name: meta.driver, labels: { 'percolator.run': meta.runId, 'percolator.role': 'driver' } });
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, { ...e.deps, selfTerminal: driver.address });
    assert.equal(state.status, 'completed');
    assert.equal(gateComments(e).length, 1);
    assert.equal(calls(e, 'createPr').length, 1);
    const pr = e.deps.gh.prs[0]!;
    assert.match(pr.body, /^Closes #5$/m);
    assert.equal(pr.head, meta.branch);
    assert.match(await git(e.bare, 'rev-parse', '--verify', `refs/heads/${meta.branch}`), /^[0-9a-f]{40}$/);
    const lastList = e.deps.hc.calls.findLastIndex((c) => c[0] === 'list');
    const swept = e.deps.hc.calls.slice(lastList).filter((c) => c[0] === 'rm').map((c) => c[1]);
    for (const step of ['groom', 'plan', 'implement', 'review']) assert.ok(swept.includes(name(meta, step)), `${step} swept: ${swept}`);
    assert.equal(swept.includes(meta.driver), false);
    assert.deepEqual([...e.deps.hc.terminals.keys()], [meta.driver]);
    assert.equal(e.out.at(-1), `run ${meta.runId} completed: ${pr.url}`);
  } finally {
    await e.cleanup();
  }
});

const claudeGroom = (e: Env) => e.writeConfig(TRACKER, BINDINGS.map((b) => (b.includes('groom:') ? '      groom: { agent: claude }' : b)));
const groomHomes = async (e: Env, meta: RunMeta) =>
  (JSON.parse(await fs.readFile(path.join(e.runDir(meta), 'steps', 'groom', '1', 'sessions.json'), 'utf8')) as { claudeHome?: string }[]).map((s) => s.claudeHome);
const percMain = async (argv: string[], deps: Env['deps']) => main(argv, { stdout: () => {}, stderr: () => {} }, deps);

test("#88 perc drive, in the driver terminal Herdr starts the agents from, records Claude's home from its env, a relative CLAUDE_CONFIG_DIR under the worktree", async () => {
  const e = await setup();
  try {
    await claudeGroom(e);
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    assert.equal(await percMain(['drive', meta.runId], { ...e.deps, env: { CLAUDE_CONFIG_DIR: 'cfg' } }), 0);
    assert.deepEqual(await groomHomes(e, meta), [path.resolve(meta.worktree, 'cfg')]);
  } finally {
    await e.cleanup();
  }
});

// a foreground drive runs in the user's shell, whose env need not be the one Herdr gives the agents
test('#88 a foreground drive (perc resume --foreground) records no Claude home', async () => {
  const e = await setup();
  try {
    await claudeGroom(e);
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    assert.equal(await percMain(['resume', meta.runId, '--foreground'], { ...e.deps, env: { CLAUDE_CONFIG_DIR: 'cfg' } }), 0);
    assert.deepEqual(await groomHomes(e, meta), [undefined]);
  } finally {
    await e.cleanup();
  }
});

test('#88 a foreground drive (perc answer --foreground) records no Claude home', async () => {
  const e = await setup();
  try {
    await claudeGroom(e);
    const meta = await e.prepare();
    // groom's first attempt asks a question and its agent exits; the answer re-runs it as attempt 2
    e.onWait.fn = async (t) => {
      if (t.labels['percolator.step'] !== 'groom') return false;
      const dir = path.dirname(e.deps.hc.taskFileOf(t));
      if (path.basename(dir) !== '1') return false;
      await fs.writeFile(path.join(dir, 'done.json'), JSON.stringify({ status: 'escalate', questions: ['Which parser?'] }));
      t.state = 'finished';
      return true;
    };
    await drive(meta.runId, e.deps);
    assert.equal((await loadState(e.runDir(meta))).asking?.kind, 'questions');
    e.decisions.push('/percolator approve');
    const argv = ['answer', meta.runId, '--answer', '1=PEG', '--foreground'];
    assert.equal(await percMain(argv, { ...e.deps, env: { CLAUDE_CONFIG_DIR: 'cfg' } }), 0);
    const sessions = JSON.parse(await fs.readFile(path.join(e.runDir(meta), 'steps', 'groom', '2', 'sessions.json'), 'utf8')) as { claudeHome?: string }[];
    assert.deepEqual(sessions.map((s) => s.claudeHome), [undefined]);
  } finally {
    await e.cleanup();
  }
});

test('#51 perc answer sends the answers to the escalated agent, which finishes the step in its own terminal', async () => {
  const e = await setup();
  try {
    await claudeGroom(e);
    const meta = await e.prepare();
    const hc = e.deps.hc as FakeHc;
    const sends = () => hc.calls.filter((c) => c[0] === 'send');
    // groom asks a question and waits for the answer in its terminal; once it arrives, the default behaviour passes
    e.onWait.fn = async (t) => {
      if (t.labels['percolator.step'] !== 'groom' || sends().length > 0) return false;
      await fs.writeFile(path.join(path.dirname(hc.taskFileOf(t)), 'done.json'), JSON.stringify({ status: 'escalate', questions: ['Which parser?'] }));
      return true;
    };
    await drive(meta.runId, e.deps);
    assert.equal((await loadState(e.runDir(meta))).asking?.kind, 'questions');
    e.decisions.push('/percolator approve');
    assert.equal(await percMain(['answer', meta.runId, '--answer', '1=PEG', '--foreground'], e.deps), 0);

    const groomRuns = hc.calls.filter((c) => c[0] === 'run' && (c[1] as { labels: Record<string, string> }).labels['percolator.step'] === 'groom');
    assert.equal(groomRuns.length, 1);
    const groomTerminal = (groomRuns[0]![1] as { name: string }).name;
    assert.deepEqual(sends().map((c) => c[1]), [groomTerminal]);
    assert.match(sends()[0]![2] as string, /^The owner answered your questions in .*answers\.md\. /);
    const state = await loadState(e.runDir(meta));
    assert.equal(state.status, 'completed', state.pausedReason);
    const groomed = state.history.filter((r) => r.stepId === 'groom');
    assert.deepEqual(groomed.map((r) => [r.attempt, r.status]), [[1, 'escalate'], [2, 'pass']]);
    assert.deepEqual(groomed[1]!.outputs, { groomed_ticket: 'steps/groom/1/outputs/groomed_ticket.md' });
  } finally {
    await e.cleanup();
  }
});

test('#88 a foreground drive (perc run --foreground) records no Claude home', async () => {
  const e = await setup();
  try {
    await claudeGroom(e);
    e.decisions.push('/percolator approve');
    const argv = ['run', '#5', '--repo', e.root, '--config', e.configFile, '--profile', 'work', '--foreground'];
    assert.equal(await percMain(argv, { ...e.deps, env: { CLAUDE_CONFIG_DIR: 'cfg' } }), 0);
    const [runId] = await fs.readdir(path.join(e.home, '.percolator', 'runs'));
    const sessions = JSON.parse(await fs.readFile(path.join(e.home, '.percolator', 'runs', runId!, 'steps', 'groom', '1', 'sessions.json'), 'utf8')) as { claudeHome?: string }[];
    assert.deepEqual(sessions.map((s) => s.claudeHome), [undefined]);
  } finally {
    await e.cleanup();
  }
});

test('the driver prints each step as it starts and ends, and where a gate waits', async () => {
  const e = await setup(TRACKER);
  try {
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    await drive(meta.runId, e.deps);
    const gateUrl = gateComments(e)[0]!.url;
    const at = (line: string) => {
      const i = e.out.indexOf(line);
      assert.ok(i >= 0, `missing "${line}" in ${JSON.stringify(e.out)}`);
      return i;
    };
    const lines = [
      'intake: started',
      'intake: pass',
      'groom: started',
      'groom: pass',
      'approve-groom: started',
      `approve-groom: waiting for approval: ${gateUrl}`,
      'approve-groom: pass',
      'plan: started',
      'deliver: pass',
    ];
    const idx = lines.map(at);
    assert.deepEqual(idx, [...idx].sort((a, b) => a - b));
  } finally {
    await e.cleanup();
  }
});

test('keepTerminals comes from run.json, not the config at resume', async () => {
  const e = await setup(`${TRACKER}\n    runtime: { keep_terminals: true }`);
  try {
    const meta = await e.prepare();
    await e.writeConfig(TRACKER, BINDINGS);
    e.decisions.push('/percolator approve');
    await drive(meta.runId, e.deps);
    // kept: the runtime never removed the plan terminal after its step, so only the end sweep did
    const planRm = e.deps.hc.calls.findIndex((c) => c[0] === 'rm' && c[1] === name(meta, 'plan'));
    const lastList = e.deps.hc.calls.findLastIndex((c) => c[0] === 'list');
    assert.ok(planRm > lastList, `plan removed at ${planRm}, sweep listed at ${lastList}`);
  } finally {
    await e.cleanup();
  }
});

test('a rejected groom goes back to groom with the feedback as input', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    e.decisions.push('/percolator reject tighten the scope', '/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(runs(e, 'groom').length, 2);
    // one gate comment per run and step: the approved round edited the rejected one's
    assert.equal(gateComments(e).length, 1);
    // the rejection, round 2, then the approval
    assert.equal(calls(e, 'editComment').length, 3);
    const task = await fs.readFile(path.join(e.runDir(meta), 'steps', 'groom', '2', 'task.md'), 'utf8');
    const findings = path.join(e.runDir(meta), 'steps', 'approve-groom', '1', 'outputs', 'findings.md');
    assert.ok(task.includes(`findings (from approve-groom): ${findings}`), task);
    assert.equal(await fs.readFile(findings, 'utf8'), 'Rejected by @alice: tighten the scope\n');
  } finally {
    await e.cleanup();
  }
});

test('resume after a driver crash at the gate re-posts nothing', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const waiting = path.join(e.runDir(meta), 'waiting.json');
    e.onSleep.fn = async () => {
      if (await exists(waiting)) throw new Error('driver killed');
    };
    await assert.rejects(drive(meta.runId, e.deps), { message: 'driver killed' });
    assert.equal(gateComments(e).length, 1);
    const crashed = await loadState(e.runDir(meta));
    assert.equal(crashed.status, 'running');
    assert.equal(crashed.currentStep, 'approve-groom');

    e.onSleep.fn = () => {};
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(gateComments(e).length, 1);
    assert.equal(calls(e, 'comment').length, 1);
  } finally {
    await e.cleanup();
  }
});

test('resume after a crash in deliver opens one PR', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const url = `https://${REPO}/pull/9`;
    e.deps.gh.prs.push({ number: 9, url, repo: REPO, base: 'main', head: meta.branch, title: 'Fix the thing', body: '' });
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(calls(e, 'createPr').length, 0);
    assert.equal(calls(e, 'editPr').length, 1);
    const rel = state.history.findLast((h) => h.stepId === 'deliver')!.outputs['pr_url']!;
    assert.equal(await fs.readFile(path.join(e.runDir(meta), rel), 'utf8'), `${url}\n`);
    assert.equal(e.out.at(-1), `run ${meta.runId} completed: ${url}`);
  } finally {
    await e.cleanup();
  }
});

test('resume refuses a changed config', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    await e.writeConfig(TRACKER, BINDINGS.map((l) => l.replace('groom-agent', 'other-agent')));
    await assert.rejects(drive(meta.runId, e.deps), {
      message: `run ${meta.runId} was started with a different graph (its config or the Percolator version changed since); start a new run`,
    });
    assert.deepEqual(e.deps.hc.calls, [['get', meta.driver]]);
  } finally {
    await e.cleanup();
  }
});

test('resume refuses changed grounds', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const state = await loadState(e.runDir(meta));
    state.groundVersions = { team: 'main (0123456789ab)' };
    await saveState(e.runDir(meta), state);
    await assert.rejects(drive(meta.runId, e.deps), {
      message: `grounds changed since run ${meta.runId} started: team main (0123456789ab) → local; start a new run`,
    });
  } finally {
    await e.cleanup();
  }
});

test('resume refuses changed mappings, naming them', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const state = await loadState(e.runDir(meta));
    assert.match(state.mappingsFingerprint!, /^[0-9a-f]{64}$/);
    const text = await fs.readFile(e.configFile, 'utf8');
    await fs.writeFile(e.configFile, text.replace('as: policy }', 'as: context }'));
    await assert.rejects(checkResumable(meta.runId, e.deps), {
      message: `mappings changed since run ${meta.runId} started: +context team:policies/sdlc.md, -policy team:policies/sdlc.md; start a new run`,
    });
  } finally {
    await e.cleanup();
  }
});

test('a state without mappingsFingerprint (older run) skips the mappings check', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const state = await loadState(e.runDir(meta));
    delete state.mappingsFingerprint;
    delete state.mappingKeys;
    await saveState(e.runDir(meta), state);
    const text = await fs.readFile(e.configFile, 'utf8');
    await fs.writeFile(e.configFile, text.replace('as: policy }', 'as: context }'));
    const r = await checkResumable(meta.runId, e.deps);
    assert.equal(r.meta.runId, meta.runId);
  } finally {
    await e.cleanup();
  }
});

test('resume at a cap grants one round', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    e.decisions.push('/percolator reject a', '/percolator reject b', '/percolator reject c');
    const paused = await drive(meta.runId, e.deps);
    assert.equal(paused.status, 'paused');
    assert.deepEqual(e.out.slice(-2), [
      `run ${meta.runId} paused at approve-groom: cap: reached 3 rounds`,
      `resume with: perc resume ${meta.runId}`,
    ]);
    // three rounds, one comment: rounds 2 and 3 edited it
    assert.equal(gateComments(e).length, 1);

    e.out.length = 0;
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(e.out[0], 'granted one more round on approve-groom');
    assert.equal(state.status, 'completed');
    assert.equal(runs(e, 'groom').length, 4);
    assert.equal(gateComments(e).length, 1);
    // per round: its edit and the rejection, then the approval
    assert.equal(calls(e, 'editComment').length, 7);
  } finally {
    await e.cleanup();
  }
});

test('a live driver elsewhere is refused', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    e.deps.hc.add({ name: meta.driver, labels: { 'percolator.run': meta.runId, 'percolator.role': 'driver' } });
    await assert.rejects(drive(meta.runId, e.deps), {
      message: `run ${meta.runId} is already being driven by terminal ${meta.driver}`,
    });
    await assert.rejects(drive(meta.runId, { ...e.deps, selfTerminal: 'w9:p9' }), {
      message: `run ${meta.runId} is already being driven by terminal ${meta.driver}`,
    });
    assert.equal(e.deps.gh.calls.length, 0);
  } finally {
    await e.cleanup();
  }
});

test('a completed run is refused', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    await drive(meta.runId, e.deps);
    await assert.rejects(drive(meta.runId, e.deps), {
      message: `run ${meta.runId} already completed: https://${REPO}/pull/1`,
    });
  } finally {
    await e.cleanup();
  }
});

test('a failed run is refused', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const state = await loadState(e.runDir(meta));
    state.status = 'failed';
    state.currentStep = 'plan';
    await saveState(e.runDir(meta), state);
    await assert.rejects(drive(meta.runId, e.deps), {
      message: `run ${meta.runId} failed at plan; start a new run`,
    });
  } finally {
    await e.cleanup();
  }
});

test('a failing step fails the run and sweeps its terminals', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    e.onWait.fn = (t) => {
      if (t.labels['percolator.step'] !== 'plan') return false;
      t.state = 'finished';
      t.exitCode = 1;
      return true;
    };
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'failed');
    assert.equal(e.out.at(-1), `run ${meta.runId} failed at plan`);
    assert.deepEqual(e.deps.hc.calls.at(-1), ['list', { labels: { 'percolator.run': meta.runId }, all: true }]);
  } finally {
    await e.cleanup();
  }
});

test('a deleted worktree is re-created on its branch', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    await fs.rm(meta.worktree, { recursive: true, force: true, maxRetries: 5 });
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(await git(meta.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), meta.branch);
  } finally {
    await e.cleanup();
  }
});

test('attention is printed, recorded in attention.json and cleared after the step', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const file = path.join(e.runDir(meta), 'attention.json');
    const groom = name(meta, 'groom');
    e.onWait.fn = (t, n) => {
      if (t.labels['percolator.step'] !== 'groom' || n !== 1) return false;
      t.status = 'blocked';
      t.turn = 1;
      return true;
    };
    let seen: unknown;
    e.onSleep.fn = async () => {
      if (seen !== undefined || !(await exists(file))) return;
      seen = JSON.parse(await fs.readFile(file, 'utf8'));
      e.deps.hc.terminals.get(groom)!.status = 'working';
    };
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.ok(e.out.includes(`groom: blocked — attend terminal ${groom}`), e.out.join('\n'));
    assert.deepEqual(seen, { stepId: 'groom', terminal: groom, kind: 'blocked', at: (seen as { at: string }).at });
    assert.match((seen as { at: string }).at, /^2026-03-04T05:\d\d:\d\d\.000Z$/);
    assert.equal(await exists(file), false);
  } finally {
    await e.cleanup();
  }
});

test('attention.json is removed and status has no your-turn once the agent works again', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const file = path.join(e.runDir(meta), 'attention.json');
    const groom = name(meta, 'groom');
    let idlePolls = 0;
    let checked = false;
    e.onWait.fn = async (t, n) => {
      if (t.labels['percolator.step'] !== 'groom') return false;
      if (n === 1) {
        t.status = 'idle';
        t.turn = 1;
        return true;
      }
      // working again: the runtime has cleared the attention before this wait
      for (let i = 0; i < 100 && (await exists(file)); i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(await exists(file), false);
      assert.ok(e.out.includes('groom: working again'), e.out.join('\n'));
      const run = (await statusJson(e.deps)).runs[0];
      assert.ok(run !== undefined && run.status !== 'unreadable');
      assert.notEqual(run.attention?.kind, 'agent');
      checked = true;
      return false;
    };
    e.onSleep.fn = async () => {
      const t = e.deps.hc.terminals.get(groom);
      if (t?.status !== 'idle' || ++idlePolls < 3) return;
      for (let i = 0; i < 100 && !(await exists(file)); i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(await exists(file), true);
      t.status = 'working';
    };
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(checked, true);
  } finally {
    await e.cleanup();
  }
});

test('after perc answer --agree, status shows the step the granted round goes back to while it runs', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const dir = e.runDir(meta);
    const s = await loadState(dir);
    s.status = 'paused';
    s.cursor = 5;
    s.currentStep = 'review';
    s.rounds = { review: 3 };
    s.asking = { kind: 'findings', stepId: 'review', attempt: 3, edgeId: 'review', items: ['## Missing test', '## Typo'] };
    await saveState(dir, s);
    const r = await main(['answer', meta.runId, '--agree', '1'], { stdout: () => {}, stderr: () => {} }, e.deps);
    assert.equal(r, 0);
    let seen: { currentStep?: string; implement?: string } | undefined;
    e.onWait.fn = async (t) => {
      if (t.labels['percolator.step'] !== 'implement' || seen !== undefined) return false;
      const run = (await statusJson(e.deps)).runs.find((x) => x.id === meta.runId);
      assert.ok(run !== undefined && run.status !== 'unreadable');
      seen = { ...(run.currentStep !== undefined ? { currentStep: run.currentStep } : {}), implement: run.steps.find((x) => x.id === 'implement')?.status };
      return false;
    };
    const driver = e.deps.hc.terminals.get(meta.driver)!;
    await drive(meta.runId, { ...e.deps, selfTerminal: driver.address }).catch(() => {});
    assert.deepEqual(seen, { currentStep: 'implement', implement: 'running' });
  } finally {
    await e.cleanup();
  }
});

const priorGate = (run: string, text: string) =>
  [
    `${GATE_MARKER} run=${run} step=approve-groom round=1 -->`,
    `**Percolator** needs approval to continue run \`${run}\` (step \`approve-groom\`).`,
    '',
    '### groomed_ticket',
    '',
    text,
    '',
    'Reply `/percolator approve` to continue, or `/percolator reject <what to change>` to send it back.',
    '',
  ].join('\n');

test('an approved groomed ticket from an earlier run is reused: no groom agent, no new gate comment', async () => {
  const e = await setup();
  try {
    e.deps.gh.addComment(REPO, 5, 'perc-bot', priorGate('old-run', '# Reused\n\nthe approved ticket'));
    const ok = e.deps.gh.addComment(REPO, 5, 'alice', '/percolator approve');
    const meta = await e.prepare();
    // only used if the gate (wrongly) posts a new comment: the run then ends and the asserts say why
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(runs(e, 'groom').length, 0);
    assert.equal(gateComments(e).length, 1);
    const groomed = state.history.find((h) => h.stepId === 'groom')!.outputs['groomed_ticket']!;
    assert.equal(await fs.readFile(path.join(e.runDir(meta), groomed), 'utf8'), '# Reused\n\nthe approved ticket\n');
    const approval = state.history.find((h) => h.stepId === 'approve-groom')!.outputs['approval']!;
    assert.match(await fs.readFile(path.join(e.runDir(meta), approval), 'utf8'), new RegExp(`^Approved earlier by @alice: ${ok.url} `));
  } finally {
    await e.cleanup();
  }
});

test('an unapproved groomed ticket from an earlier run is given to groom to refine', async () => {
  const e = await setup();
  try {
    e.deps.gh.addComment(REPO, 5, 'perc-bot', priorGate('old-run', 'the draft'));
    e.deps.gh.addComment(REPO, 5, 'alice', 'not quite');
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(runs(e, 'groom').length, 1);
    const task = await fs.readFile(path.join(e.runDir(meta), 'steps', 'groom', '1', 'task.md'), 'utf8');
    const prev = path.join(e.runDir(meta), 'steps', 'intake', '1', 'outputs', 'previous_groom.md');
    assert.ok(task.includes(`previous_groom (from intake): ${prev}`), task);
  } finally {
    await e.cleanup();
  }
});

const DD_ALERT = [
  TRACKER,
  '    pipelines:',
  '      dd-alert:',
  '        stages: [intake, triage, deliver]',
  '        exit: pr',
  '        ticket: none',
  '        inputs:',
  '          alert_url: { required: true }',
  '        bindings:',
  "          triage: { command: [triage-script, '{outputs_dir}'] }",
].join('\n');

test('a ticketless run drives to its PR', async () => {
  const e = await setup(DD_ALERT);
  try {
    const meta = await prepareRun(
      { pipeline: 'dd-alert', inputs: { alert_url: 'https://dd/x' }, repoDir: e.root, configFile: e.configFile, profile: 'work' },
      e.deps,
    );
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    assert.deepEqual(state.history.map((h) => h.stepId), ['intake', 'triage', 'deliver']);
    const ticket = await fs.readFile(path.join(e.runDir(meta), state.history[0]!.outputs['ticket']!), 'utf8');
    assert.equal(ticket, `# dd-alert run ${meta.runId}\n\n## Inputs\n\n- alert_url: https://dd/x\n`);
    const pr = e.deps.gh.prs[0]!;
    assert.deepEqual({ repo: pr.repo, title: pr.title, head: pr.head }, { repo: REPO, title: `dd-alert: ${meta.runId}`, head: meta.branch });
    assert.doesNotMatch(pr.body, /Closes/);
    assert.deepEqual(calls(e, 'issue'), []);
    assert.equal(e.out.at(-1), `run ${meta.runId} completed: ${pr.url}`);
    // the triage terminal is named after the pipeline, as the run has no ticket
    assert.equal(runs(e, 'triage').length, 1);
    assert.equal((runs(e, 'triage')[0]![1] as { name: string }).name, name(meta, 'triage'));
  } finally {
    await e.cleanup();
  }
});

test('drive passes inputs and an output reader to the engine', async () => {
  const e = await setup(
    DD_ALERT.replace('          alert_url: { required: true }', '          alert_url: { required: true }\n          mode: { required: false }').replace(
      "          triage: { command: [triage-script, '{outputs_dir}'] }",
      [
        "          triage: { command: [triage-script, '{outputs_dir}'] }",
        '        nodes:',
        '          deep: { command: [deep-script], after: triage, when: { input: mode, is: deep } }',
        "          confirm: { command: [confirm-script], after: triage, when: { output: triage, is: 'triage output' } }",
      ].join('\n'),
    ),
  );
  e.onWait.fn = (t) => {
    if (!['deep', 'confirm'].includes(t.labels['percolator.step']!)) return false;
    t.state = 'finished';
    t.exitCode = 0;
    return true;
  };
  try {
    const meta = await prepareRun(
      { pipeline: 'dd-alert', inputs: { alert_url: 'https://dd/x', mode: 'quick' }, repoDir: e.root, configFile: e.configFile, profile: 'work' },
      e.deps,
    );
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    assert.deepEqual(
      state.history.map((h) => [h.stepId, h.status]),
      [['intake', 'pass'], ['triage', 'pass'], ['deep', 'skipped'], ['confirm', 'pass'], ['deliver', 'pass']],
    );
    assert.equal(state.history[2]!.skipReason, 'mode is "quick", needs "deep"');
    assert.equal(runs(e, 'deep').length, 0);
  } finally {
    await e.cleanup();
  }
});

test("a script step with stdout runs through the driver's perc entry", async () => {
  const e = await setup(
    DD_ALERT.replace("          triage: { command: [triage-script, '{outputs_dir}'] }", "          triage: { command: [triage-script, '{input_alert_url}', '{outputs_dir}'], stdout: verdict }"),
  );
  try {
    const meta = await prepareRun(
      { pipeline: 'dd-alert', inputs: { alert_url: 'https://dd/x' }, repoDir: e.root, configFile: e.configFile, profile: 'work' },
      e.deps,
    );
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    const outputsDir = path.join(e.runDir(meta), 'steps', 'triage', '1', 'outputs');
    assert.deepEqual((runs(e, 'triage')[0]![1] as { argv: string[] }).argv, [
      process.execPath, e.deps.entry, 'capture', path.join(outputsDir, 'verdict.md'), '--', 'triage-script', 'https://dd/x', outputsDir,
    ]);
  } finally {
    await e.cleanup();
  }
});

test("an agent prompt naming a declared optional input the run was not given renders it empty", async () => {
  const e = await setup(
    DD_ALERT.replace('          alert_url: { required: true }', '          alert_url: { required: true }\n          note: { required: false }').replace(
      "          triage: { command: [triage-script, '{outputs_dir}'] }",
      "          triage: { agent: command, command: [triage-agent], prompt: 'note={{input_note}}.' }",
    ),
  );
  e.onWait.fn = async (t) => {
    if (t.labels['percolator.step'] !== 'triage') return false;
    const dir = path.dirname(e.deps.hc.taskFileOf(t));
    await fs.mkdir(path.join(dir, 'outputs'), { recursive: true });
    await fs.writeFile(path.join(dir, 'outputs', 'triage.md'), 'Triaged.\n');
    await fs.writeFile(path.join(dir, 'done.json'), JSON.stringify({ status: 'pass' }));
    return true;
  };
  try {
    const meta = await prepareRun(
      { pipeline: 'dd-alert', inputs: { alert_url: 'https://dd/x' }, repoDir: e.root, configFile: e.configFile, profile: 'work' },
      e.deps,
    );
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state));
    assert.match(await fs.readFile(path.join(e.runDir(meta), 'steps', 'triage', '1', 'task.md'), 'utf8'), /## Task\n\nnote=\./);
  } finally {
    await e.cleanup();
  }
});

test('a gate on a ticketless run waits locally and says how to answer it', async () => {
  const e = await setup(DD_ALERT.replace("          triage: { command: [triage-script, '{outputs_dir}'] }", "          triage: { command: [triage-script, '{outputs_dir}'] }\n        nodes:\n          sign-off: { kind: gate, after: triage, on_fail: { back_to: triage, max_rounds: 3 } }"));
  try {
    const meta = await prepareRun(
      { pipeline: 'dd-alert', inputs: { alert_url: 'https://dd/x' }, repoDir: e.root, configFile: e.configFile, profile: 'work' },
      e.deps,
    );
    e.onSleep.fn = async () => {
      if (await exists(path.join(e.runDir(meta), 'waiting.json'))) await writeDecision(e.runDir(meta), { decision: 'approve', by: 'bob' });
    };
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    assert.ok(e.out.includes(`sign-off: waiting for approval: perc approve ${meta.runId} | perc reject ${meta.runId} <feedback>`), e.out.join('\n'));
    assert.deepEqual(calls(e, 'comment'), []);
  } finally {
    await e.cleanup();
  }
});

/**
 * Profile `work` with pipeline `x`: intake, a `draft` script that writes `files` to its outputs, then the
 * exit stage `ship` bound by `exit: <kind>`. `header` adds lines to the pipeline (ticket, inputs).
 */
async function exitRun(kind: string, header: string[], files: Record<string, string>, request: { ticket?: string; inputs?: Record<string, string> }) {
  const e = await setup(
    [
      TRACKER,
      '    pipelines:',
      '      x:',
      '        stages: [intake, draft, ship]',
      `        exit: ${kind}`,
      ...header.map((l) => `        ${l}`),
      '        bindings:',
      "          draft: { command: [draft-script, '{outputs_dir}'] }",
    ].join('\n'),
  );
  e.onWait.fn = async (t) => {
    if (t.labels['percolator.step'] !== 'draft') return false;
    for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(t.argv.at(-1)!, f), text);
    t.state = 'finished';
    t.exitCode = 0;
    return true;
  };
  const meta = await prepareRun({ ...request, pipeline: 'x', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
  return { e, meta };
}

/** The output `key` the exit step `ship` recorded, as text. */
async function shipOutput(e: Env, meta: RunMeta, state: Awaited<ReturnType<typeof drive>>, key: string): Promise<string> {
  const rel = state.history.findLast((h) => h.stepId === 'ship')!.outputs[key]!;
  return (await fs.readFile(path.join(e.runDir(meta), rel), 'utf8')).trim();
}

test('a pipeline with exit comment runs github.comment', async () => {
  const { e, meta } = await exitRun('comment', ['ticket: required'], { 'comment.md': 'Looks fine.\n' }, { ticket: '#5' });
  try {
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    const posted = e.deps.gh.issues.get(`${REPO}#5`)!.comments.at(-1)!;
    assert.equal(posted.body, `Looks fine.\n\n<!-- percolator:exit run=${meta.runId} step=ship -->\n`);
    assert.equal(await shipOutput(e, meta, state, 'comment_url'), posted.url);
  } finally {
    await e.cleanup();
  }
});

test('a pipeline with exit issue runs github.open_issues', async () => {
  const { e, meta } = await exitRun('issue', ['ticket: none'], { 'issues.md': '## First\n\nOne.\n\n## Second\n\nTwo.\n' }, {});
  try {
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    assert.deepEqual(calls(e, 'createIssue').map((c) => (c.args[1] as { title: string }).title), ['First', 'Second']);
    assert.equal((await shipOutput(e, meta, state, 'issue_urls')).split('\n').length, 2);
  } finally {
    await e.cleanup();
  }
});

test('a pipeline with exit none runs percolator.report', async () => {
  const { e, meta } = await exitRun('none', ['ticket: none'], { 'report.md': 'All quiet.\n' }, {});
  try {
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    assert.deepEqual(state.history.at(-1), { ...state.history.at(-1)!, stepId: 'ship', status: 'pass', outputs: {} });
    assert.deepEqual(e.deps.gh.calls, []);
  } finally {
    await e.cleanup();
  }
});

test('a pipeline with exit release runs github.release', async () => {
  const { e, meta } = await exitRun(
    'release',
    ['ticket: none', 'inputs:', '  tag: { required: true }'],
    { 'release_notes.md': 'Notes.\n' },
    { inputs: { tag: 'v1.2.3' } },
  );
  try {
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    const head = await git(meta.worktree, 'rev-parse', 'HEAD');
    assert.deepEqual(e.deps.gh.releases.map((r) => [r.repo, r.tag, r.target, r.notes]), [[REPO, 'v1.2.3', head, `Notes.\n\n<!-- percolator:release run=${meta.runId} -->\n`]]);
    assert.equal(await git(e.bare, 'rev-parse', `refs/heads/${meta.branch}`), head);
    assert.equal(await shipOutput(e, meta, state, 'release_url'), `https://${REPO}/releases/tag/v1.2.3`);
  } finally {
    await e.cleanup();
  }
});

test('a pipeline with exit pr_review runs github.pr_review', async () => {
  const { e, meta } = await exitRun(
    'pr_review',
    ['ticket: none', 'inputs:', '  pr: { required: true }'],
    { 'review.md': 'Nice change.\n' },
    { inputs: { pr: '#3' } },
  );
  try {
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    assert.deepEqual(e.deps.gh.reviews.map((r) => [r.repo, r.number, r.body]), [
      [REPO, 3, `Nice change.\n\n<!-- percolator:review run=${meta.runId} -->\n`],
    ]);
    assert.equal(await shipOutput(e, meta, state, 'review_url'), e.deps.gh.reviews[0]!.url);
  } finally {
    await e.cleanup();
  }
});

test('a pipeline with exit private_fork_pr runs github.private_fork_pr', async () => {
  const ghsa = 'GHSA-2345-6789-cfgh';
  const { e, meta } = await exitRun(
    'private_fork_pr',
    ['ticket: none', 'inputs:', '  advisory: { required: true }'],
    { 'pr_body.md': 'Fixes the hole.\n' },
    { inputs: { advisory: ghsa } },
  );
  try {
    // the fork's clone url pushes to the local bare repo, so no network is touched
    const forkUrl = `https://github.com/o/r-${ghsa.toLowerCase()}.git`;
    await git(e.root, 'config', `url.${e.bare}.pushInsteadOf`, forkUrl);
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    assert.deepEqual(e.deps.gh.forks.map((f) => [f.repo, f.ghsa]), [[REPO, ghsa]]);
    const pr = e.deps.gh.prs[0]!;
    assert.deepEqual([pr.repo, pr.title, pr.body, pr.head], [`github.com/o/r-${ghsa.toLowerCase()}`, `Fix for ${ghsa}`, 'Fixes the hole.\n', meta.branch]);
    assert.equal(await shipOutput(e, meta, state, 'pr_url'), pr.url);
  } finally {
    await e.cleanup();
  }
});

/** Pipeline `audit` (ticketless) drafts two issues and files them; `next: fix` starts a fix run on each. */
async function nextRun() {
  const e = await setup(
    [
      TRACKER,
      '    pipelines:',
      '      fix:',
      '        stages: [intake, implement, deliver]',
      '        exit: pr',
      '        bindings:',
      '          implement: { command: [echo, implement] }',
      '      audit:',
      '        stages: [intake, draft, file]',
      '        exit: issue',
      '        ticket: none',
      '        next: fix',
      '        bindings:',
      "          draft: { command: [draft-script, '{outputs_dir}'] }",
    ].join('\n'),
  );
  e.onWait.fn = async (t) => {
    if (t.labels['percolator.step'] !== 'draft') return false;
    await fs.writeFile(path.join(t.argv.at(-1)!, 'issues.md'), '## First\n\nOne.\n\n## Second\n\nTwo.\n');
    t.state = 'finished';
    t.exitCode = 0;
    return true;
  };
  const meta = await prepareRun({ pipeline: 'audit', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
  const drivers = () =>
    e.deps.hc.calls
      .filter((c) => c[0] === 'run' && (c[1] as { labels: Record<string, string> }).labels['percolator.role'] === 'driver')
      .map((c) => (c[1] as { argv: string[] }).argv.at(-1)!)
      .sort();
  return { e, meta, drivers };
}

/** `<pipeline> <run id>` of each run linked to `parent`, by ticket. */
async function linkedRuns(e: Env, parent: RunMeta): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const id of await fs.readdir(path.join(e.home, '.percolator', 'runs'))) {
    const m = JSON.parse(await fs.readFile(path.join(e.home, '.percolator', 'runs', id, 'run.json'), 'utf8')) as RunMeta;
    if (m.parent === parent.runId) out[m.ticket!] = `${m.pipeline} ${m.runId}`;
  }
  return out;
}

const linkedIds = (linked: Record<string, string>) => Object.values(linked).map((v) => v.split(' ')[1]!).sort();

test('issue exit with next starts a linked run per new issue', async () => {
  const { e, meta, drivers } = await nextRun();
  try {
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    const linked = await linkedRuns(e, meta);
    assert.deepEqual(Object.keys(linked).sort(), [`${REPO}#6`, `${REPO}#7`]);
    for (const v of Object.values(linked)) assert.match(v, /^fix t[67]-fix-\d{8}-\d{6}-[0-9a-f]{4}$/);
    assert.deepEqual(drivers(), linkedIds(linked));
  } finally {
    await e.cleanup();
  }
});

test('issue exit with next starts only the missing runs after a crash', async () => {
  const { e, meta, drivers } = await nextRun();
  try {
    // the first fix run's driver starts, then this run's driver dies before it records the step
    const run = e.deps.hc.run.bind(e.deps.hc);
    let crash = true;
    e.deps.hc.run = async (o) => {
      const r = await run(o);
      if (crash && o.labels?.['percolator.role'] === 'driver') {
        crash = false;
        throw new Error('driver killed');
      }
      return r;
    };
    assert.equal((await drive(meta.runId, e.deps)).status, 'paused');
    assert.equal(drivers().length, 1);
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    assert.equal(calls(e, 'createIssue').length, 2);
    const linked = await linkedRuns(e, meta);
    assert.deepEqual(Object.keys(linked).sort(), [`${REPO}#6`, `${REPO}#7`]);
    assert.deepEqual(drivers(), linkedIds(linked));
  } finally {
    await e.cleanup();
  }
});

test('a v1 run resumes against the same feature graph', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const state = await loadState(e.runDir(meta));
    assert.ok(state.graphFingerprint !== undefined, 'prepare records the graph fingerprint');
    // run.json as a v1 run wrote it: no pipeline, no inputs
    const { pipeline: _p, inputs: _i, ...rest } = meta;
    await fs.writeFile(path.join(e.runDir(meta), 'run.json'), JSON.stringify({ ...rest, version: 1 }, null, 2));
    const r = await checkResumable(meta.runId, e.deps);
    assert.equal(r.meta.pipeline, 'feature');
    assert.equal(r.v.graph.pipeline, 'feature');
  } finally {
    await e.cleanup();
  }
});

const EPIC = [
  TRACKER,
  '    pipelines:',
  '      epic:',
  '        stages: [intake, plan, implement, deliver]',
  '        exit: pr',
  '        bindings:',
  "          plan: { command: [plan-script, '{outputs_dir}'] }",
  "          implement: { command: [implement-script, '{outputs_dir}'] }",
  '        fan_out: { stage: implement, slices: { from: plan, output: slices }, max_parallel: 1 }',
].join('\n');

/** An epic run whose plan writes two slices; `onPoll` runs on each of the fan-out's polls. */
async function epicRun() {
  const e = await setup(EPIC);
  e.onWait.fn = async (t) => {
    if (t.labels['percolator.step'] !== 'plan') return false;
    await fs.writeFile(path.join(t.argv.at(-1)!, 'plan.md'), 'The plan.\n');
    await fs.writeFile(path.join(t.argv.at(-1)!, 'slices.md'), '## Parser\n\nParse it.\n\n## Printer\n\nPrint it.\n');
    t.state = 'finished';
    t.exitCode = 0;
    return true;
  };
  const meta = await prepareRun({ ticket: '#5', pipeline: 'epic', repoDir: e.root, configFile: e.configFile, profile: 'work' }, e.deps);
  const sliceDir = (i: number) => path.join(e.home, '.percolator', 'runs', `${meta.runId}-s${i}`);
  /** the started, unfinished slices */
  const unfinished = async () => {
    const out: number[] = [];
    for (const i of [1, 2]) {
      if (!(await exists(path.join(sliceDir(i), 'state.json')))) continue;
      const s = (await loadState(sliceDir(i))).status;
      if (s !== 'completed' && s !== 'failed') out.push(i);
    }
    return out;
  };
  return { e, meta, sliceDir, unfinished };
}

const driverRuns = (e: Env) =>
  e.deps.hc.calls
    .filter((c) => c[0] === 'run' && (c[1] as { labels: Record<string, string> }).labels['percolator.role'] === 'driver')
    .map((c) => (c[1] as { argv: string[] }).argv.at(-1));

test('a fan-out pipeline runs percolator.fan_out: it starts each slice and completes when they do', async () => {
  const { e, meta, sliceDir, unfinished } = await epicRun();
  try {
    e.onSleep.fn = async () => {
      for (const i of await unfinished()) await saveState(sliceDir(i), { ...(await loadState(sliceDir(i))), status: 'completed' });
    };
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', JSON.stringify(state.history));
    assert.deepEqual(state.history.map((h) => h.stepId), ['intake', 'plan', 'implement']);
    const done = state.history.at(-1)!.outputs['slices_done']!;
    assert.equal(await fs.readFile(path.join(e.runDir(meta), done), 'utf8'), '1. Parser → completed\n2. Printer → completed\n');
    assert.deepEqual(driverRuns(e), [`${meta.runId}-s1`, `${meta.runId}-s2`]);
  } finally {
    await e.cleanup();
  }
});

test('a fan-out slice runs percolator.seed, then its stages to a PR on its own branch', async () => {
  const { e, meta, sliceDir, unfinished } = await epicRun();
  try {
    // each started slice is driven here, in place of its driver terminal (its own sleeps pass through)
    let busy = false;
    e.onSleep.fn = async () => {
      if (busy) return;
      busy = true;
      for (const i of await unfinished()) {
        const child = JSON.parse(await fs.readFile(path.join(sliceDir(i), 'run.json'), 'utf8')) as RunMeta;
        e.deps.hc.terminals.get(child.driver)!.state = 'finished';
        const end = await drive(child.runId, e.deps);
        assert.equal(end.status, 'completed', JSON.stringify(end.history));
        assert.deepEqual(end.history.map((h) => h.stepId), ['intake', 'implement', 'deliver']);
      }
      busy = false;
    };
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed', e.out.join('\n'));
    const slice = (await loadState(sliceDir(2))).history[0]!.outputs['slice']!;
    assert.equal(await fs.readFile(path.join(sliceDir(2), slice), 'utf8'), '# Printer\n\nPrint it.\n');
    assert.deepEqual(e.deps.gh.prs.map((p) => p.head), [`percolator/${meta.runId}-s1`, `percolator/${meta.runId}-s2`]);
    // a slice PR is part of the issue: merging one must not close it while the others are open
    for (const pr of e.deps.gh.prs) assert.match(pr.body, /^Part of #5$/m);
    assert.deepEqual(e.deps.gh.prs.map((p) => p.title), ['Fix the thing: Parser', 'Fix the thing: Printer']);
    const done = state.history.at(-1)!.outputs['slices_done']!;
    assert.equal(
      await fs.readFile(path.join(e.runDir(meta), done), 'utf8'),
      `1. Parser → ${e.deps.gh.prs[0]!.url}\n2. Printer → ${e.deps.gh.prs[1]!.url}\n`,
    );
  } finally {
    await e.cleanup();
  }
});

test('checkResumable refuses a run that is asking, unless it is being answered', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    const dir = e.runDir(meta);
    const state = await loadState(dir);
    state.status = 'paused';
    state.asking = { kind: 'questions', stepId: 'plan', attempt: 1, items: ['q'] };
    await saveState(dir, state);
    await assert.rejects(checkResumable(meta.runId, e.deps), {
      message: `run ${meta.runId} is waiting for answers to questions from plan; answer with perc answer ${meta.runId} (perc status ${meta.runId} lists them)`,
    });
    await checkResumable(meta.runId, e.deps, { answering: true });
    state.asking = { kind: 'findings', stepId: 'review', attempt: 3, edgeId: 'review' };
    await saveState(dir, state);
    await assert.rejects(drive(meta.runId, e.deps), {
      message: `run ${meta.runId} is waiting for answers to findings from review; answer with perc answer ${meta.runId} (perc status ${meta.runId} lists them)`,
    });
  } finally {
    await e.cleanup();
  }
});

test('drive fills in the findings items when review pauses at its cap', async () => {
  const e = await setup();
  try {
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    e.onWait.fn = async (t) => {
      if (t.labels['percolator.step'] !== 'review') return false;
      await fs.writeFile(path.join(t.argv.at(-1)!, 'findings.md'), '## Missing test\n\nwhy\n\n## Typo\n\nwhere\n');
      t.state = 'finished';
      t.exitCode = 1;
      return true;
    };
    const end = await drive(meta.runId, e.deps);
    assert.equal(end.status, 'paused');
    const saved = await loadState(e.runDir(meta));
    assert.deepEqual(saved.asking, {
      kind: 'findings',
      stepId: 'review',
      attempt: 3,
      edgeId: 'review',
      findings: 'steps/review/3/outputs/findings.md',
      items: ['## Missing test\n\nwhy', '## Typo\n\nwhere'],
    });
    assert.deepEqual(e.out.slice(-2), [
      `run ${meta.runId} paused at review: findings: reached 3 rounds`,
      `answer with: perc answer ${meta.runId} (perc status ${meta.runId} lists them)`,
    ]);
  } finally {
    await e.cleanup();
  }
});

test('a fan-out slice asking questions is answered by its own id, and its own driver is launched', async () => {
  const { e, meta, sliceDir, unfinished } = await epicRun();
  try {
    const slice = `${meta.runId}-s1`;
    let answered: { code: number; out: string; err: string } | undefined;
    e.onSleep.fn = async () => {
      if (answered === undefined && (await exists(path.join(sliceDir(1), 'state.json')))) {
        const child = JSON.parse(await fs.readFile(path.join(sliceDir(1), 'run.json'), 'utf8')) as RunMeta;
        e.deps.hc.terminals.get(child.driver)!.state = 'finished';
        const s = await loadState(sliceDir(1));
        await saveState(sliceDir(1), {
          ...s,
          status: 'paused',
          currentStep: 'implement',
          asking: { kind: 'questions', stepId: 'implement', attempt: 1, items: ['Which parser?'] },
        });
        let out = '';
        let err = '';
        const code = await main(['answer', slice, '--answer', '1=PEG'], { stdout: (x) => (out += x), stderr: (x) => (err += x) }, e.deps);
        answered = { code, out, err };
        return;
      }
      for (const i of await unfinished()) await saveState(sliceDir(i), { ...(await loadState(sliceDir(i))), status: 'completed' });
    };
    // the parent only polls: it treats the answered slice as it treats any slice its driver has yet to pick up
    await drive(meta.runId, e.deps);
    assert.equal(answered?.err, '');
    assert.equal(answered?.code, 0);
    assert.equal(answered?.out.split('\n')[1], `run ${slice} resumed`);
    // started once by the parent, then again by perc answer
    assert.deepEqual(driverRuns(e).filter((id) => id === slice).length, 2);
    assert.deepEqual((await loadState(sliceDir(1))).answered, { implement: { answers: 'steps/implement/1/answers.md' } });
  } finally {
    await e.cleanup();
  }
});

test('stackTask: a stack child names its part, a stacking pipeline cuts, any other run says nothing', () => {
  const stack = { parent: 'p', k: 2, n: 3, title: 'T' };
  assert.deepEqual(stackTask({ stack }, { stack: {} }), { stack: { part: { k: 2, n: 3 } } });
  assert.deepEqual(stackTask({}, { stack: {} }), { stack: { cut: true } });
  assert.deepEqual(stackTask({}, {}), {});
});

test('with another run gate waiting on the ticket a bare approve is ignored; one naming the run answers it', async () => {
  const e = await setup(TRACKER);
  try {
    const meta = await e.prepare();
    const driver = e.deps.hc.add({ name: meta.driver, labels: { 'percolator.run': meta.runId, 'percolator.role': 'driver' } });
    const otherId = 't5-stack-restack-20260101-000000-abcd';
    const other = path.join(e.deps.home, '.percolator', 'runs', otherId);
    await fs.mkdir(other, { recursive: true });
    await writeRunMeta(other, { ...meta, runId: otherId, pipeline: 'stack-restack', createdAt: '2020-01-01T00:00:00.000Z' });
    await saveState(other, { ...newState({ runId: otherId, ticket: meta.ticket!, profile: 'work', groundVersions: {} }), status: 'running' });
    await fs.writeFile(path.join(other, 'waiting.json'), JSON.stringify({ stepId: 'promote', stepDir: path.join(other, 'steps', 'promote', '1'), since: 'x' }));
    let n = 0;
    e.onSleep.fn = () => {
      if (gateComments(e).length === 0) return;
      n++;
      if (n === 1) e.deps.gh.addComment(REPO, 5, 'alice', '/percolator approve');
      if (n === 3) e.deps.gh.addComment(REPO, 5, 'alice', `/percolator approve ${meta.runId}`);
    };
    const state = await drive(meta.runId, { ...e.deps, selfTerminal: driver.address });
    assert.equal(state.status, 'completed');
    const approval = await fs.readFile(path.join(e.runDir(meta), 'steps', 'approve-groom', '1', 'outputs', 'approval.md'), 'utf8');
    const named = gateCommentsAll(e).find((c) => c.body === `/percolator approve ${meta.runId}`)!;
    assert.equal(approval, `Approved by @alice via comment ${named.url}.\n`);
    assert.match(gateComments(e)[0]!.body, new RegExp(`^Reply \`/percolator approve ${meta.runId}\` to continue`, 'm'));
  } finally {
    await e.cleanup();
  }
});
const gateCommentsAll = (e: Env) => e.deps.gh.issues.get(`${REPO}#5`)!.comments;

const COLUMNS = ['Todo', 'Needs input', 'In Progress', 'Has PR', 'Done'];
const withBoard = (board: string) => [TRACKER, '    pipelines:', '      feature:', `        board: ${board}`].join('\n');
const seedCard = (e: Env, at = 'Todo') => e.deps.gh.boards.set(`${REPO}#5`, [boardCard({ id: 'P1', title: 'Roadmap', columns: COLUMNS, at })]);
const columnOf = (e: Env) => e.deps.gh.boards.get(`${REPO}#5`)![0]!.values['P1:field']?.slice('P1:'.length);
const boardMoves = (e: Env) => calls(e, 'setBoardColumn').map((c) => (c.args[1] as { optionId: string }).optionId.slice('P1:'.length));
/** groom's first attempt asks a question and its agent exits, so the run pauses; an answer re-runs it as attempt 2 */
const groomAsks = (e: Env, onRetry: () => void = () => {}) => {
  e.onWait.fn = async (t) => {
    if (t.labels['percolator.step'] !== 'groom') return false;
    const dir = path.dirname(e.deps.hc.taskFileOf(t));
    if (path.basename(dir) !== '1') {
      onRetry();
      return false;
    }
    await fs.writeFile(path.join(dir, 'done.json'), JSON.stringify({ status: 'escalate', questions: ['Which parser?'] }));
    t.state = 'finished';
    return true;
  };
};

test('drive moves the card to In Progress at start and to Has PR when deliver opens the PR', async () => {
  const e = await setup(withBoard('{}'));
  try {
    seedCard(e);
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(columnOf(e), 'Has PR');
    assert.deepEqual(boardMoves(e), ['In Progress', 'Has PR']);
    assert.deepEqual(e.out.filter((l) => l.startsWith('board: ')), []);
  } finally {
    await e.cleanup();
  }
});

test('drive moves the card to waiting at a gate and back when it is approved', async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e);
    const meta = await e.prepare();
    const seen = new Set<string | undefined>();
    // the gate's first sleep comes after the waiting move, and alice answers in it
    e.onSleep.fn = () => void seen.add(columnOf(e));
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.ok(seen.has('Needs input'), [...seen].join(', '));
    assert.deepEqual(boardMoves(e), ['In Progress', 'Needs input', 'In Progress', 'Has PR']);
    assert.equal(columnOf(e), 'Has PR');
  } finally {
    await e.cleanup();
  }
});

test('drive moves the card to waiting when the run pauses and back on resume', async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e);
    const meta = await e.prepare();
    let atRetry: string | undefined;
    groomAsks(e, () => void (atRetry ??= columnOf(e)));
    const paused = await drive(meta.runId, e.deps);
    assert.equal(paused.status, 'paused');
    assert.equal(columnOf(e), 'Needs input');
    e.decisions.push('/percolator approve');
    assert.equal(await percMain(['answer', meta.runId, '--answer', '1=PEG', '--foreground'], e.deps), 0);
    assert.equal(atRetry, 'In Progress');
    assert.equal(columnOf(e), 'Has PR');
  } finally {
    await e.cleanup();
  }
});

/** a broken decision file ends the gate's first wait undecided, so the gate escalates and the run pauses at it */
const gateBreaks = (e: Env, meta: RunMeta) => {
  e.onSleep.fn = async () => {
    if (gateComments(e).length > 0) await fs.writeFile(path.join(e.runDir(meta), 'steps', 'approve-groom', '1', 'decision.json'), '{ broken');
  };
};

test('drive leaves the card in waiting when the gate escalates, and perc resume brings it back', async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e);
    const meta = await e.prepare();
    gateBreaks(e, meta);
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'paused');
    assert.equal(state.currentStep, 'approve-groom');
    assert.equal(columnOf(e), 'Needs input');
    assert.deepEqual(boardMoves(e), ['In Progress', 'Needs input']);
    // the cause fixed: the gate waits again in a new attempt, and alice approves
    e.onSleep.fn = () => {};
    e.decisions.push('/percolator approve');
    assert.equal(await percMain(['resume', meta.runId, '--foreground'], e.deps), 0);
    // the resume starts at the undecided gate: the card stays in waiting while it waits, and comes back when it is approved
    assert.deepEqual(boardMoves(e), ['In Progress', 'Needs input', 'In Progress', 'Has PR']);
    assert.equal(columnOf(e), 'Has PR');
  } finally {
    await e.cleanup();
  }
});

test("drive leaves the card in waiting at start when it resumes at stack.promote's undecided ask", async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e);
    const meta = await e.prepare();
    gateBreaks(e, meta);
    assert.equal((await drive(meta.runId, e.deps)).status, 'paused');
    e.onSleep.fn = () => {};
    // the run escalated while stack.promote asked: stack-promote.json still names the step at the cursor, which asks
    // through the gate but is no gate step itself
    const state = await loadState(e.runDir(meta));
    await saveState(e.runDir(meta), { ...state, cursor: state.cursor + 1 });
    await fs.writeFile(path.join(e.runDir(meta), 'stack-promote.json'), JSON.stringify({ number: 2, stepId: 'plan' }));
    let atAsk: string | undefined;
    e.onWait.fn = (t) => {
      if (t.labels['percolator.step'] === 'plan') atAsk ??= columnOf(e);
      return false;
    };
    assert.equal(await percMain(['resume', meta.runId, '--foreground'], e.deps), 0);
    assert.equal(atAsk, 'Needs input');
    // the hold ends when the run goes on past that step
    assert.deepEqual(boardMoves(e), ['In Progress', 'Needs input', 'In Progress', 'Has PR']);
  } finally {
    await e.cleanup();
  }
});

test('drive brings the card back at start when the cursor has moved past the gate its state still names', async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e);
    const meta = await e.prepare();
    gateBreaks(e, meta);
    assert.equal((await drive(meta.runId, e.deps)).status, 'paused');
    e.onSleep.fn = () => {};
    // as an answer that moves the run past its loop does: the cursor moves on, currentStep still names the gate
    const state = await loadState(e.runDir(meta));
    assert.equal(state.currentStep, 'approve-groom');
    await saveState(e.runDir(meta), { ...state, cursor: state.cursor + 1 });
    let atResume: string | undefined;
    e.onWait.fn = () => {
      atResume ??= columnOf(e);
      return false;
    };
    assert.equal(await percMain(['resume', meta.runId, '--foreground'], e.deps), 0);
    assert.equal(atResume, 'In Progress');
    assert.deepEqual(boardMoves(e), ['In Progress', 'Needs input', 'In Progress', 'Has PR']);
  } finally {
    await e.cleanup();
  }
});

test('drive makes no waiting move when the gate finds its decision already made', async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e);
    const meta = await e.prepare();
    gateBreaks(e, meta);
    assert.equal((await drive(meta.runId, e.deps)).status, 'paused');
    e.onSleep.fn = () => {};
    // the owner approved while no driver ran: the gate's next attempt finds the decision and never waits
    const next = path.join(e.runDir(meta), 'steps', 'approve-groom', '2');
    await fs.mkdir(next, { recursive: true });
    await fs.writeFile(path.join(next, 'decision.json'), JSON.stringify({ decision: 'approve', by: 'bob', via: 'local' }));
    assert.equal(await percMain(['resume', meta.runId, '--foreground'], e.deps), 0);
    assert.deepEqual(boardMoves(e), ['In Progress', 'Needs input', 'In Progress', 'Has PR']);
  } finally {
    await e.cleanup();
  }
});

test('drive moves the card back to started when perc reject decides the gate', async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e);
    const meta = await e.prepare();
    // the first wait is rejected with perc reject, the second approved with perc approve
    const decided: string[] = [];
    let atReject: string | undefined;
    e.onSleep.fn = async () => {
      const waiting = await readWaiting(e.runDir(meta));
      if (waiting === undefined || decided.includes(waiting.stepDir)) return;
      decided.push(waiting.stepDir);
      if (decided.length === 1) atReject = columnOf(e);
      const argv = decided.length === 1 ? ['reject', meta.runId, 'tighten the scope'] : ['approve', meta.runId];
      assert.equal(await percMain(argv, e.deps), 0);
    };
    let atRegroom: string | undefined;
    e.onWait.fn = (t) => {
      if (t.labels['percolator.step'] === 'groom' && decided.length === 1) atRegroom ??= columnOf(e);
      return false;
    };
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(atReject, 'Needs input');
    // the rejection sends the run back to groom with the card in started
    assert.equal(atRegroom, 'In Progress');
    assert.deepEqual(boardMoves(e), ['In Progress', 'Needs input', 'In Progress', 'Needs input', 'In Progress', 'Has PR']);
  } finally {
    await e.cleanup();
  }
});

/** Another run on `meta`'s ticket, paused; with `mark`, its board.json holds that waiting mark on board P1. */
async function pausedOther(e: Env, meta: RunMeta, mark?: string): Promise<void> {
  const otherId = 't5-other-20260101-000000-abcd';
  const other = path.join(e.deps.home, '.percolator', 'runs', otherId);
  await fs.mkdir(other, { recursive: true });
  await writeRunMeta(other, { ...meta, runId: otherId, createdAt: '2020-01-01T00:00:00.000Z' });
  await saveState(other, { ...newState({ runId: otherId, ticket: meta.ticket!, profile: 'work', groundVersions: {} }), status: 'paused' });
  if (mark === undefined) return;
  const rec = { title: 'Roadmap', url: 'u', column: 'Needs input', at: 'x', waitingOption: mark };
  await fs.writeFile(path.join(other, 'board.json'), JSON.stringify({ version: 1, boards: { P1: rec }, warnings: {} }));
}

test('drive leaves the card in waiting at start while another paused run on the ticket holds its waiting mark', async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e, 'Needs input');
    const meta = await e.prepare();
    await pausedOther(e, meta, 'P1:Needs input');
    let atGate: string | undefined;
    e.onSleep.fn = () => void (atGate ??= columnOf(e));
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(atGate, 'Needs input');
    // started never takes the card out of waiting while the other run waits; the PR still moves it on
    assert.deepEqual(boardMoves(e), ['Has PR']);
  } finally {
    await e.cleanup();
  }
});

test('drive moves the card out of waiting at start when the paused run on the ticket holds no waiting mark', async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e, 'Needs input');
    const meta = await e.prepare();
    // its pipeline has no board, so it never parked the card and its resume brings nothing back
    await pausedOther(e, meta);
    e.decisions.push('/percolator approve');
    assert.equal((await drive(meta.runId, e.deps)).status, 'completed');
    assert.equal(boardMoves(e)[0], 'In Progress');
  } finally {
    await e.cleanup();
  }
});

test('drive resume moves nothing already in place', async () => {
  const e = await setup(withBoard('{ waiting: Needs input }'));
  try {
    seedCard(e, 'Has PR');
    const meta = await e.prepare();
    gateBreaks(e, meta);
    assert.equal((await drive(meta.runId, e.deps)).status, 'paused');
    e.onSleep.fn = () => {};
    e.decisions.push('/percolator approve');
    assert.equal(await percMain(['resume', meta.runId, '--foreground'], e.deps), 0);
    assert.equal((await loadState(e.runDir(meta))).status, 'completed');
    assert.ok(calls(e, 'issueBoards').length > 0);
    assert.deepEqual(boardMoves(e), []);
    assert.equal(columnOf(e), 'Has PR');
  } finally {
    await e.cleanup();
  }
});

test('drive carries on when the board read fails', async () => {
  const e = await setup(withBoard('{}'));
  try {
    seedCard(e);
    e.deps.gh.fail('issueBoards', 'HTTP 502');
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    const state = await drive(meta.runId, e.deps);
    assert.equal(state.status, 'completed');
    assert.equal(calls(e, 'createPr').length, 1);
    assert.ok(e.out.some((l) => l.startsWith(`board: could not read the project boards of ${REPO}#5`)), e.out.join('\n'));
  } finally {
    await e.cleanup();
  }
});

test('drive without board makes no board call', async () => {
  const e = await setup();
  try {
    seedCard(e);
    const meta = await e.prepare();
    e.decisions.push('/percolator approve');
    assert.equal((await drive(meta.runId, e.deps)).status, 'completed');
    assert.deepEqual(calls(e, 'issueBoards'), []);
    assert.deepEqual(calls(e, 'setBoardColumn'), []);
  } finally {
    await e.cleanup();
  }
});

end();
