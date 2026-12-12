import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { main } from '../../src/cli.ts';
import { readPipelines } from '../../herdr/mods/percolator/status.js';
import type { Trigger } from '../../src/config/schema.ts';
import { pipelinesJson } from '../../src/run/pipelines-json.ts';
import { triggerId } from '../../src/watch/poll.ts';

const fixture = path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'pipelines.json');

let tmp: string;
before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-pipelines-'));
});
after(async () => {
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

async function run(argv: string[]) {
  let out = '';
  let err = '';
  const code = await main(argv, { stdout: (s) => (out += s), stderr: (s) => (err += s) }, { home: tmp });
  return { code, out, err };
}

const FEATURE_BINDINGS = [
  '    bindings:',
  '      intake: { builtin: github.intake }',
  '      groom: { agent: claude }',
  '      plan: { agent: claude }',
  '      implement: { agent: claude }',
  '      review: { agent: claude }',
  '      deliver: { builtin: github.open_pr }',
];
// after the pipelines, so the lines the tests name do not move
const GROOM_GATE = ['    nodes:', '      approve-groom: { kind: gate, after: groom }'];

async function config(name: string, pipelines: string[]): Promise<string> {
  const cfg = path.join(tmp, `${name}.yaml`);
  await fs.writeFile(cfg, ['version: 1', 'profiles:', '  default:', ...FEATURE_BINDINGS, '    pipelines:', ...pipelines, ...GROOM_GATE, ''].join('\n'));
  return cfg;
}

const HOTFIX = [
  '      hotfix:',
  '        stages: [intake, fix, deliver]',
  '        exit: pr',
  '        bindings:',
  '          fix: { agent: claude }',
];
const SPIKE = [
  '      spike:',
  '        default: true',
  '        description: Research a question',
  '        stages: [intake, research, deliver]',
  '        exit: pr',
  '        ticket: optional',
  '        inputs:',
  '          question: { required: true, description: What to find out }',
  '          depth: {}',
  '        bindings:',
  '          research: { agent: claude }',
];

test('perc pipelines --json lists the repo\'s pipelines', async () => {
  const cfg = await config('ok', [...HOTFIX, ...SPIKE]);
  const r = await run(['pipelines', '--json', '--repo', tmp, '--config', cfg, '--profile', 'default']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  const data = JSON.parse(r.out);
  assert.equal(data.schema, 2);
  assert.equal(data.repo, path.resolve(tmp));
  assert.equal(data.profile, 'default');
  assert.deepEqual(
    data.pipelines.map((p: { name: string }) => p.name),
    ['spike', 'feature', 'hotfix'],
  );
  const [spike, feature, hotfix] = data.pipelines;
  assert.deepEqual(spike, {
    name: 'spike',
    default: true,
    router: false,
    ticket: 'optional',
    inputs: [
      { name: 'question', required: true, description: 'What to find out' },
      { name: 'depth', required: false },
    ],
    exit: 'pr',
    exits: ['pr'],
    description: 'Research a question',
    steps: [
      { id: 'intake', stage: 'intake', role: 'core', kind: 'builtin' },
      { id: 'research', stage: 'research', role: 'core', kind: 'agent' },
      { id: 'deliver', stage: 'deliver', role: 'core', kind: 'builtin', exit: true },
    ],
    loops: [],
    triggers: [],
  });
  assert.equal(feature.default, false);
  assert.equal(feature.ticket, 'required');
  assert.equal(feature.exit, 'pr');
  assert.deepEqual(
    feature.steps.map((s: { id: string }) => s.id),
    ['intake', 'groom', 'approve-groom', 'plan', 'implement', 'review', 'deliver'],
  );
  assert.deepEqual(feature.loops.find((l: { id: string }) => l.id === 'review'), {
    id: 'review',
    from: 'review',
    to: 'implement',
    max: 3,
    atCap: 'continue',
  });
  assert.equal(hotfix.description, undefined);
  assert.deepEqual(hotfix.inputs, []);
});

test('a broken pipeline is listed with its error', async () => {
  const cfg = await config('broken', [...HOTFIX, '      broken:', '        stages: [intake, work, deliver]', '        exit: pr']);
  const r = await run(['pipelines', '--json', '--repo', tmp, '--config', cfg, '--profile', 'default']);
  assert.equal(r.code, 0, r.err);
  const data = JSON.parse(r.out);
  assert.deepEqual(
    data.pipelines.map((p: { name: string }) => p.name),
    ['feature', 'hotfix', 'broken'],
  );
  assert.deepEqual(data.pipelines[2], {
    name: 'broken',
    error: `${cfg}:17: pipeline "broken" in profile "default" leaves stages unbound: work; bind each under pipelines.broken.bindings:`,
    triggers: [],
  });
});

const WATCHED = [
  '      triage:',
  '        stages: [intake, fix, deliver]',
  '        exit: pr',
  '        triggers:',
  '          - { label: triage }',
  '          - { schedule: "0 6 * * 1-5", timezone: Europe/London }',
  '        bindings:',
  '          fix: { agent: claude }',
];

test('perc pipelines --json lists each pipeline\'s triggers in words', async () => {
  const cfg = await config('triggers', WATCHED);
  const r = await run(['pipelines', '--json', '--repo', tmp, '--config', cfg, '--profile', 'default']);
  assert.equal(r.code, 0, r.err);
  const data = JSON.parse(r.out);
  const triage = data.pipelines.find((p: { name: string }) => p.name === 'triage');
  assert.deepEqual(
    triage.triggers.map((t: { kind: string; text: string }) => [t.kind, t.text]),
    [
      ['label', 'issues labelled triage'],
      ['schedule', 'weekdays at 06:00 Europe/London'],
    ],
  );
  assert.equal(typeof triage.triggers[1].next, 'string');
  assert.equal('next' in triage.triggers[0], false);
});

test('pipelinesJson works out a schedule\'s next time from now', async () => {
  const cfg = await config('triggers-now', WATCHED);
  const j = await pipelinesJson({ repoDir: tmp, configFile: cfg, profile: 'default', home: tmp, now: new Date('2026-11-28T10:00:00Z') });
  const triage = j.pipelines.find((p) => p.name === 'triage')!;
  const label: Trigger = { label: 'triage' };
  const schedule: Trigger = { schedule: '0 6 * * 1-5', timezone: 'Europe/London' };
  assert.deepEqual(triage.triggers, [
    { id: triggerId(label), kind: 'label', text: 'issues labelled triage' },
    { id: triggerId(schedule), kind: 'schedule', text: 'weekdays at 06:00 Europe/London', next: '2026-11-30T06:00:00.000Z', nextText: 'Mon 30 Nov 06:00' },
  ]);
});

test('a broken pipeline is listed with its error and its triggers', async () => {
  const cfg = await config('broken-triggers', [
    '      broken:',
    '        stages: [intake, work, deliver]',
    '        exit: pr',
    '        triggers:',
    '          - { label: triage }',
  ]);
  const j = await pipelinesJson({ repoDir: tmp, configFile: cfg, profile: 'default', home: tmp });
  const broken = j.pipelines.find((p) => p.name === 'broken')!;
  assert.ok('error' in broken);
  assert.deepEqual(broken.triggers, [{ id: triggerId({ label: 'triage' }), kind: 'label', text: 'issues labelled triage' }]);
});

for (const [what, trigger, text] of [
  ['an out-of-range schedule', '{ schedule: "61 * * * *" }', 'schedule 61 * * * *'],
  ['an unknown time zone', '{ schedule: "0 6 * * *", timezone: Mars/Base }', 'every day at 06:00 Mars/Base'],
] as const) {
  test(`a pipeline with ${what} is listed with its error and its trigger, with the other pipelines`, async () => {
    const cfg = await config(`bad-schedule-${what.length}`, [
      ...HOTFIX,
      '      nightly:',
      '        stages: [intake, fix, deliver]',
      '        exit: pr',
      '        triggers:',
      `          - ${trigger}`,
      '        bindings:',
      '          fix: { agent: claude }',
    ]);
    const r = await run(['pipelines', '--json', '--repo', tmp, '--config', cfg, '--profile', 'default']);
    assert.equal(r.code, 0, r.err);
    const ps = JSON.parse(r.out).pipelines as { name: string; error?: string; triggers: { kind: string; text: string; next?: string }[] }[];
    const nightly = ps.find((p) => p.name === 'nightly')!;
    assert.equal(typeof nightly.error, 'string');
    assert.deepEqual(nightly.triggers.map((t) => [t.kind, t.text, t.next]), [['schedule', text, undefined]]);
    assert.ok(ps.some((p) => p.name === 'hotfix'));
  });
}

test('a pipeline with several rule violations is listed with the first only', async () => {
  const cfg = path.join(tmp, 'rules.yaml');
  await fs.writeFile(
    cfg,
    [
      'version: 1',
      'profiles:',
      '  default:',
      ...FEATURE_BINDINGS,
      '    pipelines:',
      ...HOTFIX,
      '        rules:',
      '          require_skills:',
      '            - { stage: nope, skills: [a] }',
      '            - { stage: nada, skills: [b] }',
      '',
    ].join('\n'),
  );
  const r = await run(['pipelines', '--json', '--repo', tmp, '--config', cfg, '--profile', 'default']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).pipelines[1], {
    name: 'hotfix',
    error: `${cfg}:19: profiles.default.pipelines.hotfix.rules.require_skills.0.stage: names stage "nope", which pipeline "hotfix" does not have (stages: intake, fix, deliver); use one of those or *`,
    triggers: [],
  });
});

test('a config-level error exits 1', async () => {
  const cfg = path.join(tmp, 'bad.yaml');
  await fs.writeFile(cfg, 'version: 1\nprofiles: 3\n');
  const r = await run(['pipelines', '--json', '--repo', tmp, '--config', cfg, '--profile', 'default']);
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.equal(r.err, `${cfg}:2: profiles: Invalid input: expected record, received number\n`);
});

test('text output lists one line per pipeline', async () => {
  const cfg = await config('text', [...HOTFIX, ...SPIKE, '      broken:', '        stages: [intake, work, deliver]', '        exit: pr']);
  const r = await run(['pipelines', '--repo', tmp, '--config', cfg, '--profile', 'default']);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.split('\n');
  assert.equal(lines.length, 5, r.out);
  assert.equal(lines[0], 'spike (default)  ticket optional  exit pr  inputs question, depth');
  assert.equal(lines[1], 'feature  ticket required  exit pr  inputs -');
  assert.equal(lines[2], 'hotfix  ticket required  exit pr  inputs -');
  assert.equal(
    lines[3],
    `broken  error ${cfg}:28: pipeline "broken" in profile "default" leaves stages unbound: work; bind each under pipelines.broken.bindings:`,
  );
  assert.equal(lines[4], '');
});

test('the panel reads the JSON, and it has the fixture\'s keys', async () => {
  const cfg = await config('contract', [...HOTFIX, ...SPIKE]);
  const r = await run(['pipelines', '--json', '--repo', tmp, '--config', cfg, '--profile', 'default']);
  assert.equal(r.code, 0, r.err);
  const read = readPipelines(r.out);
  assert.ok(read.ok, read.ok ? '' : read.error);
  const fx = JSON.parse(await fs.readFile(fixture, 'utf8'));
  assert.deepEqual(Object.keys(read.data).sort(), Object.keys(fx).sort());
  const keys = (p: object) => Object.keys(p).sort();
  // spike has a description, as the fixture's feature does
  assert.deepEqual(keys(read.data.pipelines[0]), keys(fx.pipelines[0]));
  for (const p of read.data.pipelines as { description?: string }[]) {
    const fxMatch = (fx.pipelines as object[]).find((f) => ('description' in f) === (p.description !== undefined))!;
    assert.deepEqual(keys(p), keys(fxMatch));
  }
});

test('usage lists perc pipelines', async () => {
  const r = await run(['--help']);
  assert.ok(r.out.includes('  pipelines [--repo <dir>] [--config <file>] [--profile <name>] [--json]\n'), r.out);
});

test('perc pipelines lists every exit', async () => {
  const cfg = await config('exits', [
    '      pr-review:',
    '        ticket: none',
    '        stages: [intake, review, post, done]',
    '        inputs:',
    '          pr: { required: true }',
    '        bindings:',
    '          review: { agent: claude }',
    '          post: { when: { output: reviewers, lt: 2 }, builtin: github.pr_review }',
    '          done: { builtin: percolator.report }',
  ]);
  const args = ['pipelines', '--repo', tmp, '--config', cfg, '--profile', 'default'];
  const text = await run(args);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /^pr-review {2}ticket none {2}exit pr_review\|none {2}inputs pr$/m);
  const json = await run([...args, '--json']);
  const p = JSON.parse(json.out).pipelines.find((x: { name: string }) => x.name === 'pr-review');
  assert.equal(p.exit, 'pr_review');
  assert.deepEqual(p.exits, ['pr_review', 'none']);
  assert.equal(p.steps.find((s: { id: string }) => s.id === 'post').when, 'output reviewers < 2');
});

test('perc pipelines marks the exit steps; a fan-out pipeline, which ends at its fan-out step, has none', async () => {
  const cfg = await config('exit-flags', [
    '      pr-review:',
    '        ticket: none',
    '        stages: [intake, review, post, done]',
    '        inputs:',
    '          pr: { required: true }',
    '        bindings:',
    '          review: { agent: claude }',
    '          post: { when: { output: reviewers, lt: 2 }, builtin: github.pr_review }',
    '          done: { builtin: percolator.report }',
    '      epic:',
    '        ticket: none',
    '        stages: [intake, plan, implement, post, done]',
    '        inputs:',
    '          pr: { required: true }',
    '        bindings:',
    '          plan: { agent: claude }',
    '          implement: { agent: claude }',
    '          post: { when: { output: reviewers, lt: 2 }, builtin: github.pr_review }',
    '          done: { builtin: percolator.report }',
    '        fan_out: { stage: implement, slices: { from: plan, output: slices } }',
  ]);
  const json = await run(['pipelines', '--json', '--repo', tmp, '--config', cfg, '--profile', 'default']);
  assert.equal(json.code, 0, json.err);
  const ps = JSON.parse(json.out).pipelines as { name: string; error?: string; exits: string[]; steps: { id: string; exit?: true }[] }[];
  const flagged = (name: string) => ps.find((p) => p.name === name)!.steps.filter((s) => s.exit === true).map((s) => s.id);
  assert.deepEqual(flagged('pr-review'), ['post', 'done']);
  assert.deepEqual(flagged('feature'), ['deliver']);
  const epic = ps.find((p) => p.name === 'epic')!;
  assert.equal(epic.error, undefined);
  assert.deepEqual([epic.steps.map((s) => s.id), epic.exits], [['intake', 'plan', 'implement'], ['pr_review', 'none']]);
  assert.deepEqual(flagged('epic'), []);
});
