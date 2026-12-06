import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { main } from '../../src/cli.ts';
import type { DriverDeps } from '../../src/run/prepare.ts';
import { runSubagent } from '../../src/run/subagent-view.ts';
import { fakeRunDir } from '../helpers/fake-run.ts';

const FIXTURE = path.join(import.meta.dirname, '..', 'fixtures', 'claude', 'projects', 'p');
const U1 = '00000000-0000-4000-8000-000000000001';
const U2 = '00000000-0000-4000-8000-000000000002';
const RUN = 'r-1';
const PAST = new Date('2026-01-01T00:00:00Z');

type Env = { home: string; out: string[]; deps: DriverDeps; attempt(step: string, n: number): string };

/** A temp home with run r-1: groom attempt 1 launched U2 (no sub-agents), groom attempt 2 launched U1 (the C1 fixture session). */
async function setup(): Promise<Env> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'perc-subagent-')));
  const attempt = (step: string, n: number) => path.join(home, '.percolator', 'runs', RUN, 'steps', step, String(n));
  const sessions = async (dir: string, ids: string[]) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'sessions.json'), JSON.stringify(ids.map((id) => ({ id, at: '2026-11-30T10:00:00.000Z' }))));
  };
  await sessions(attempt('groom', 1), [U2]);
  await sessions(attempt('groom', 2), [U1]);
  const project = path.join(home, '.claude', 'projects', 'p');
  await fs.mkdir(path.join(project, U1, 'subagents'), { recursive: true });
  await fs.writeFile(path.join(project, `${U2}.jsonl`), '{}\n');
  await fs.copyFile(path.join(FIXTURE, 'u-1.jsonl'), path.join(project, `${U1}.jsonl`));
  for (const f of (await fs.readdir(path.join(FIXTURE, 'u-1', 'subagents'))).sort()) {
    const to = path.join(project, U1, 'subagents', f);
    await fs.copyFile(path.join(FIXTURE, 'u-1', 'subagents', f), to);
    await fs.utimes(to, PAST, PAST);
  }
  const out: string[] = [];
  const deps = { home, env: {}, out: (s: string) => out.push(s) } as unknown as DriverDeps;
  return { home, out, deps, attempt };
}

const subLog = (e: Env, id: string) => path.join(e.home, '.claude', 'projects', 'p', U1, 'subagents', `agent-${id}.jsonl`);

test("runSubagent: writes the sub-agent's view in its attempt dir and prints its path", async () => {
  const e = await setup();
  assert.equal(await runSubagent([RUN, 'a1'], e.deps), 0);
  const file = path.join(e.attempt('groom', 2), 'subagents', 'a1.md');
  assert.deepEqual(e.out, [file]);
  const text = await fs.readFile(file, 'utf8');
  assert.ok(text.startsWith('# Review the diff\n\ngeneral-purpose · done · started '), text);
  assert.ok(text.includes('\n## Tool calls\n\n- Bash: git diff main\n- Read: src/a.ts\n'), text);
  assert.ok(text.endsWith(`\nRaw log: ${subLog(e, 'a1')}\n`), text);
});

test('runSubagent: the view is what renderSubagent gives for the listed sub-agent', async () => {
  const e = await setup();
  await runSubagent([RUN, 'a3'], e.deps);
  const text = await fs.readFile(path.join(e.attempt('groom', 2), 'subagents', 'a3.md'), 'utf8');
  assert.ok(text.startsWith('# digger\n\nExplore · running'), text);
  assert.ok(text.includes('## Task\n\nDig deeper\n'), text);
});

test('runSubagent: every call renders the view again while the log exists, even one newer than the log', async () => {
  const e = await setup();
  await runSubagent([RUN, 'a1'], e.deps);
  const file = path.join(e.attempt('groom', 2), 'subagents', 'a1.md');
  // a view newer than the log, marked so a rewrite shows
  const rendered = new Date('2026-06-01T00:00:00Z');
  await fs.writeFile(file, 'stale');
  await fs.utimes(file, rendered, rendered);
  assert.equal(await runSubagent([RUN, 'a1'], e.deps), 0);
  assert.ok((await fs.readFile(file, 'utf8')).startsWith('# Review the diff\n\ngeneral-purpose · done'));
  assert.deepEqual(e.out, [file, file]);
});

const cli = async (home: string, argv: string[], env: NodeJS.ProcessEnv = {}) => {
  let out = '';
  let err = '';
  const code = await main(argv, { stdout: (s) => (out += s), stderr: (s) => (err += s) }, { home, env });
  return { code, out, err };
};

test('perc subagent: prints the path of the view', async () => {
  const e = await setup();
  const r = await cli(e.home, ['subagent', RUN, 'a1']);
  assert.deepEqual(r, { code: 0, out: `${path.join(e.attempt('groom', 2), 'subagents', 'a1.md')}\n`, err: '' });
});

test('perc subagent: an unknown sub-agent says where they are listed, exit 1', async () => {
  const e = await setup();
  const r = await cli(e.home, ['subagent', RUN, 'zz9']);
  assert.deepEqual(r, { code: 1, out: '', err: `run ${RUN} has no sub-agent zz9; perc status ${RUN} lists them\n` });
});

test('perc subagent: a run with no steps has no sub-agents, exit 1', async () => {
  const e = await setup();
  const r = await cli(e.home, ['subagent', 'r-9', 'a1']);
  assert.deepEqual(r, { code: 1, out: '', err: 'run r-9 has no sub-agent a1; perc status r-9 lists them\n' });
});

test('perc subagent: opens a sub-agent whose id has hyphens', async () => {
  const e = await setup();
  const id = 'actl-e-pr-ef356ba2d64788ce';
  const r = await cli(e.home, ['subagent', RUN, id]);
  const file = path.join(e.attempt('groom', 2), 'subagents', `${id}.md`);
  assert.deepEqual(r, { code: 0, out: `${file}\n`, err: '' });
  assert.ok((await fs.readFile(file, 'utf8')).startsWith('# pr-opener\n\nteammate · done'));
});

test('perc subagent: a view saved before Claude pruned its logs is still printed, not rewritten', async () => {
  const e = await setup();
  await runSubagent([RUN, 'a1'], e.deps);
  const file = path.join(e.attempt('groom', 2), 'subagents', 'a1.md');
  await fs.writeFile(file, 'saved');
  await fs.rm(path.join(e.home, '.claude', 'projects'), { recursive: true });
  const r = await cli(e.home, ['subagent', RUN, 'a1']);
  assert.deepEqual(r, { code: 0, out: `${file}\n`, err: '' });
  assert.equal(await fs.readFile(file, 'utf8'), 'saved');
});

test('#88 perc subagent: a session recorded without its Claude home is looked for under CLAUDE_CONFIG_DIR when it is set', async () => {
  const e = await setup();
  const claudeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-claude-config-'));
  try {
    await fs.rename(path.join(e.home, '.claude', 'projects'), path.join(claudeHome, 'projects'));
    const r = await cli(e.home, ['subagent', RUN, 'a1'], { CLAUDE_CONFIG_DIR: claudeHome });
    assert.deepEqual(r, { code: 0, out: `${path.join(e.attempt('groom', 2), 'subagents', 'a1.md')}\n`, err: '' });
  } finally {
    await fs.rm(claudeHome, { recursive: true, force: true });
  }
});

test('#88 perc subagent: a session recorded without its Claude home and a relative CLAUDE_CONFIG_DIR is looked for under the run worktree', async () => {
  const e = await setup();
  const m = await fakeRunDir(e.home, { runId: RUN });
  await fs.mkdir(path.join(m.worktree, 'cfg'), { recursive: true });
  await fs.rename(path.join(e.home, '.claude', 'projects'), path.join(m.worktree, 'cfg', 'projects'));
  const r = await cli(e.home, ['subagent', RUN, 'a1'], { CLAUDE_CONFIG_DIR: 'cfg' });
  assert.deepEqual(r, { code: 0, out: `${path.join(e.attempt('groom', 2), 'subagents', 'a1.md')}\n`, err: '' });
});

test('#88 perc subagent: a session from before perc recorded Claude homes is still found under ~/.claude once CLAUDE_CONFIG_DIR is set', async () => {
  const e = await setup();
  await fakeRunDir(e.home, { runId: RUN });
  const r = await cli(e.home, ['subagent', RUN, 'a1'], { CLAUDE_CONFIG_DIR: path.join(e.home, 'elsewhere') });
  assert.deepEqual(r, { code: 0, out: `${path.join(e.attempt('groom', 2), 'subagents', 'a1.md')}\n`, err: '' });
});

test('#88 perc subagent: finds the sub-agent under the Claude home its session recorded, whatever perc is run with', async () => {
  const e = await setup();
  const claudeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-claude-config-'));
  try {
    await fs.rename(path.join(e.home, '.claude', 'projects'), path.join(claudeHome, 'projects'));
    const at = '2026-11-30T10:00:00.000Z';
    await fs.writeFile(path.join(e.attempt('groom', 2), 'sessions.json'), JSON.stringify([{ id: U1, at, claudeHome }]));
    const other = path.join(e.home, 'elsewhere');
    for (const env of [{}, { CLAUDE_CONFIG_DIR: other }]) {
      const r = await cli(e.home, ['subagent', RUN, 'a1'], env);
      assert.deepEqual(r, { code: 0, out: `${path.join(e.attempt('groom', 2), 'subagents', 'a1.md')}\n`, err: '' });
      await fs.rm(path.join(e.attempt('groom', 2), 'subagents'), { recursive: true });
    }
  } finally {
    await fs.rm(claudeHome, { recursive: true, force: true });
  }
});

test('perc subagent: an agent id that is not letters, digits, - and _ (not first) is a usage error, exit 2', async () => {
  const e = await setup();
  for (const bad of ['../a1', '_a1', 'a/1', '']) {
    const r = await cli(e.home, ['subagent', RUN, bad]);
    assert.equal(r.code, 2, bad);
    assert.ok(r.err.startsWith(`invalid agent id "${bad}"\n\nusage: perc`), r.err);
  }
});

test('perc subagent: needs a run id and an agent id, exit 2', async () => {
  const e = await setup();
  for (const argv of [['subagent'], ['subagent', RUN], ['subagent', RUN, 'a1', 'x']]) {
    const r = await cli(e.home, argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(r.err.startsWith('subagent needs <run-id> and <agent-id>\n\nusage: perc'), r.err);
  }
  const r = await cli(e.home, ['subagent', '../x', 'a1']);
  assert.equal(r.code, 2);
  assert.ok(r.err.startsWith('invalid run id "../x"\n'), r.err);
});


test('runSubagent: replaces the view in one step, never writing into the file it replaces', async () => {
  const e = await setup();
  const dir = path.join(e.attempt('groom', 2), 'subagents');
  await fs.mkdir(dir, { recursive: true });
  // the old view is a hard link of `kept`: writing in place would change kept too, a rename over it does not
  const kept = path.join(dir, 'kept');
  await fs.writeFile(kept, 'old view');
  await fs.utimes(kept, PAST, PAST);
  await fs.link(kept, path.join(dir, 'a1.md'));
  await runSubagent([RUN, 'a1'], e.deps);
  assert.equal(await fs.readFile(kept, 'utf8'), 'old view');
  assert.ok((await fs.readFile(path.join(dir, 'a1.md'), 'utf8')).startsWith('# Review the diff\n'));
  assert.deepEqual((await fs.readdir(dir)).sort(), ['a1.md', 'kept']);
});

/** Ends attempt `n` of `step` in the run's state at `endedAt`. */
async function ended(e: Env, step: string, n: number, endedAt: string): Promise<void> {
  const history = [{ stepId: step, attempt: n, startedAt: '2026-01-01T00:00:00.000Z', endedAt, status: 'fail', outputs: {} }];
  const state = { version: 1, runId: RUN, profile: 'default', groundVersions: {}, cursor: 0, rounds: {}, executed: { [step]: n }, history, status: 'failed' };
  await fs.writeFile(path.join(e.home, '.percolator', 'runs', RUN, 'state.json'), JSON.stringify(state));
}

test('runSubagent: a sub-agent of an ended attempt that never finished is unfinished, with no answer', async () => {
  const e = await setup();
  await ended(e, 'groom', 2, '2026-01-02T00:00:00.000Z');
  await runSubagent([RUN, 'a3'], e.deps);
  const text = await fs.readFile(path.join(e.attempt('groom', 2), 'subagents', 'a3.md'), 'utf8');
  assert.ok(text.startsWith('# digger\n\nExplore · unfinished'), text);
  assert.ok(text.includes('\n## Answer\n\nNone.\n'), text);
});

test('runSubagent: a view written while its attempt ran is rendered again once the attempt has ended', async () => {
  const e = await setup();
  await runSubagent([RUN, 'a3'], e.deps);
  const file = path.join(e.attempt('groom', 2), 'subagents', 'a3.md');
  assert.ok((await fs.readFile(file, 'utf8')).startsWith('# digger\n\nExplore · running'));
  const rendered = new Date('2026-03-01T00:00:00Z');
  await fs.utimes(file, rendered, rendered);
  await ended(e, 'groom', 2, '2026-04-01T00:00:00.000Z');
  await runSubagent([RUN, 'a3'], e.deps);
  assert.ok((await fs.readFile(file, 'utf8')).startsWith('# digger\n\nExplore · unfinished'));
});

/** Run r-1 live at groom attempt 2 (`status` running, attempt 1 recorded): attempt 2 adopted attempt 1's terminal unless its own dir has a session. */
async function liveAtGroom(e: Env, status: 'running' | 'failed'): Promise<void> {
  const history = [{ stepId: 'groom', attempt: 1, startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-02T00:00:00.000Z', status: 'fail', outputs: {} }];
  const state = { version: 1, runId: RUN, profile: 'default', groundVersions: {}, cursor: 1, rounds: {}, executed: { groom: 1 }, history, status, currentStep: 'groom' };
  await fs.writeFile(path.join(e.home, '.percolator', 'runs', RUN, 'state.json'), JSON.stringify(state));
}

/** Moves the C1 session (U1) to groom attempt 1 and gives attempt 2 no session of its own, as after an adoption. */
async function adopted(e: Env): Promise<void> {
  await fs.writeFile(path.join(e.attempt('groom', 1), 'sessions.json'), JSON.stringify([{ id: U1, at: '2026-11-30T10:00:00.000Z' }]));
  await fs.rm(path.join(e.attempt('groom', 2), 'sessions.json'));
}

test('runSubagent: a sub-agent of an attempt whose terminal the live attempt adopted is still running', async () => {
  const e = await setup();
  await adopted(e);
  await liveAtGroom(e, 'running');
  await runSubagent([RUN, 'a3'], e.deps);
  const text = await fs.readFile(path.join(e.attempt('groom', 1), 'subagents', 'a3.md'), 'utf8');
  assert.ok(text.startsWith('# digger\n\nExplore · running'), text);
});

test('runSubagent: once the run has ended, an adopted session\'s sub-agent that never finished is unfinished', async () => {
  const e = await setup();
  await adopted(e);
  await liveAtGroom(e, 'failed');
  await runSubagent([RUN, 'a3'], e.deps);
  const text = await fs.readFile(path.join(e.attempt('groom', 1), 'subagents', 'a3.md'), 'utf8');
  assert.ok(text.startsWith('# digger\n\nExplore · unfinished'), text);
});

test('runSubagent: an attempt a later attempt of its step relaunched in its own dir has ended, even while the run is live', async () => {
  const e = await setup();
  await adopted(e);
  await liveAtGroom(e, 'running');
  await fs.writeFile(path.join(e.attempt('groom', 2), 'sessions.json'), JSON.stringify([{ id: U2, at: '2026-11-30T11:00:00.000Z' }]));
  await runSubagent([RUN, 'a3'], e.deps);
  const text = await fs.readFile(path.join(e.attempt('groom', 1), 'subagents', 'a3.md'), 'utf8');
  assert.ok(text.startsWith('# digger\n\nExplore · unfinished'), text);
});

test('runSubagent: a view of an adopted sub-agent written while the run was live says unfinished once the run has ended', async () => {
  const e = await setup();
  await adopted(e);
  await liveAtGroom(e, 'running');
  await runSubagent([RUN, 'a3'], e.deps);
  const file = path.join(e.attempt('groom', 1), 'subagents', 'a3.md');
  assert.ok((await fs.readFile(file, 'utf8')).startsWith('# digger\n\nExplore · running'));
  await liveAtGroom(e, 'failed');
  await runSubagent([RUN, 'a3'], e.deps);
  assert.ok((await fs.readFile(file, 'utf8')).startsWith('# digger\n\nExplore · unfinished'));
});
