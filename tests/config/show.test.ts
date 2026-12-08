import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { keyHelp } from '../../src/config/keys.ts';
import { configShow, configShowText } from '../../src/config/show.ts';
import { configFlow, readConfig } from '../../herdr/mods/percolator/model.js';
import type { ConfigShowJson, ConfigValue } from '../../src/config/show.ts';
import { UsageError } from '../../src/util/errors.ts';
import { validate, validateAll } from '../../src/validate.ts';
import { FakeGit } from '../helpers/fake-git.ts';

const fx = (p: string) => path.resolve(import.meta.dirname, '..', 'fixtures', p);
const COMMIT = 'c0123456789abcdef0123456789abcdef0123456';
const GROUND = 'ground:policy/graph.yaml@c0123456789a';
const REPO = 'repo:.percolator/percolator.yaml';

// the expectations below use these line numbers
const SHOW_CONFIG = `version: 1
grounds:
  policy: { git: https://example.com/policy.git, ref: main }
profiles:
  base:
    tracker: { kind: github, approvers: [alice] }
    bindings:
      intake: { builtin: github.intake }
  work:
    extends: base
    trust_repo_config: true
    match: { path: "~/never/**" }
    use:
      - { from: policy, file: graph.yaml, as: graph }
    bindings:
      groom: { agent: claude }
      plan: { agent: claude, model: opus }
      implement: { agent: claude }
      deliver: { builtin: github.open_pr }
    nodes:
      lint: { command: [echo, lint], after: implement }
    rules:
      allowed_agents: [claude]
    pipelines:
      bugfix:
        stages: [intake, fix, deliver]
        exit: pr
        bindings:
          intake: { builtin: github.intake }
          fix: { agent: claude, prompt: "Fix the bug the ticket describes." }
        rules:
          allowed_agents: [claude]
`;

let home: string;
let dir: string;
let repoDir: string;
let configFile: string;
let repoFile: string;
before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-show-home-'));
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-show-cfg-'));
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-show-repo-'));
  // the config sits in a temp dir: resolving its grounds writes percolator.lock beside it
  configFile = path.join(dir, 'config.yaml');
  await fs.writeFile(configFile, SHOW_CONFIG);
  repoFile = path.join(repoDir, '.percolator', 'percolator.yaml');
  await fs.mkdir(path.dirname(repoFile));
  await fs.writeFile(repoFile, 'nodes:\n  repo-check:\n    command: [echo, hi]\n    after: plan\n');
});
after(async () => {
  for (const d of [home, dir, repoDir]) await fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
});

function showGit(): FakeGit {
  const git = new FakeGit();
  git.setRef('main', COMMIT);
  git.onClone = async (_url, d) => {
    if (d.endsWith('.mirror')) return;
    await fs.cp(fx('config-show/grounds/policy'), d, { recursive: true });
  };
  return git;
}

const groundFile = () => path.join(home, '.percolator', 'grounds', 'policy@c0123456789a', 'graph.yaml');

/** A value with its help from the schema, as every value carries it. */
function v(o: Omit<ConfigValue, 'help'>): ConfigValue {
  const help = keyHelp(o.key);
  return { ...o, ...(help !== undefined ? { help } : {}) };
}

function featureValues(): ConfigValue[] {
  const core = { source: 'core', file: null, locked: false, pipeline: 'feature' } as const;
  const work = { source: 'profile:work', file: configFile, locked: false, pipeline: 'feature' } as const;
  return [
    v({ key: 'pipelines.feature.stages', value: ['intake', 'groom', 'plan', 'implement', 'review', 'deliver'], ...core }),
    v({ key: 'pipelines.feature.exit', value: 'pr', ...core }),
    v({ key: 'pipelines.feature.ticket', value: 'required', ...core }),
    v({ key: 'pipelines.feature.inputs', value: {}, ...core }),
    v({ key: 'bindings.intake', value: { builtin: 'github.intake' }, source: 'profile:base', file: configFile, line: 8, locked: false, pipeline: 'feature' }),
    v({ key: 'bindings.groom', value: { agent: 'claude' }, ...work, line: 16 }),
    v({ key: 'bindings.plan', value: { agent: 'claude', model: 'opus' }, ...work, line: 17 }),
    v({ key: 'bindings.implement', value: { agent: 'claude' }, ...work, line: 18 }),
    v({
      key: 'bindings.review',
      value: { agent: 'claude', max_rounds: 3, required: true },
      source: GROUND,
      file: groundFile(),
      line: 2,
      locked: true,
      lockedBy: GROUND,
      pipeline: 'feature',
    }),
    v({ key: 'bindings.deliver', value: { builtin: 'github.open_pr' }, ...work, line: 19 }),
    v({
      key: 'nodes.approve-groom',
      value: { kind: 'gate', after: 'groom', required: true, on_fail: { back_to: 'groom', max_rounds: 3 } },
      source: 'core',
      file: null,
      locked: true,
      lockedBy: 'core',
      pipeline: 'feature',
    }),
    v({ key: 'nodes.lint', value: { command: ['echo', 'lint'], after: 'implement' }, ...work, line: 21 }),
    v({ key: 'nodes.repo-check', value: { command: ['echo', 'hi'], after: 'plan' }, source: REPO, file: repoFile, line: 2, locked: false, pipeline: 'feature' }),
  ];
}

function bugfixValues(): ConfigValue[] {
  const work = { source: 'profile:work', file: configFile, locked: false, pipeline: 'bugfix' } as const;
  return [
    v({ key: 'pipelines.bugfix.stages', value: ['intake', 'fix', 'deliver'], ...work, line: 26 }),
    v({ key: 'pipelines.bugfix.exit', value: 'pr', ...work, line: 27 }),
    v({ key: 'pipelines.bugfix.bindings.intake', value: { builtin: 'github.intake' }, ...work, line: 29 }),
    v({ key: 'pipelines.bugfix.bindings.fix', value: { agent: 'claude', prompt: 'Fix the bug the ticket describes.' }, ...work, line: 30 }),
    v({ key: 'pipelines.bugfix.bindings.deliver', value: { builtin: 'github.open_pr' }, source: 'core', file: null, locked: false, pipeline: 'bugfix' }),
    v({ key: 'pipelines.bugfix.rules', value: { allowed_agents: ['claude'] }, ...work, line: 31 }),
  ];
}

function profileValues(): ConfigValue[] {
  const work = { source: 'profile:work', file: configFile, locked: false } as const;
  return [
    v({ key: 'rules', value: { allowed_agents: ['claude'] }, ...work, line: 22 }),
    v({ key: 'use.0', value: { from: 'policy', file: 'graph.yaml', as: 'graph', applies_to: ['*'], required: false }, ...work, line: 14 }),
    v({
      key: 'grounds.policy',
      value: { git: 'https://example.com/policy.git', ref: 'main', version: 'main (c0123456789a)' },
      source: 'config',
      file: configFile,
      line: 3,
      locked: false,
    }),
    v({ key: 'extends', value: 'base', ...work, line: 10 }),
    v({ key: 'match', value: { path: '~/never/**' }, ...work, line: 12 }),
    v({ key: 'trust_repo_config', value: true, ...work, line: 11 }),
    v({ key: 'tracker', value: { kind: 'github', approvers: ['alice'] }, source: 'profile:base', file: configFile, line: 6, locked: false }),
  ];
}

const show = (o: { profile?: string; pipeline?: string; key?: string } = {}) =>
  configShow({ repoDir, configFile, home, git: showGit(), profile: 'work', ...o });

test("configShow reports every value's source, file, line and lock", async () => {
  const expected: ConfigShowJson = {
    schema: 1,
    profile: 'work',
    configFile,
    repo: repoDir,
    default: 'feature',
    profiles: ['base', 'work'],
    pipelines: ['feature', 'bugfix'],
    layers: [
      { source: 'core', file: null },
      { source: 'profile:base', file: configFile },
      { source: GROUND, file: groundFile() },
      { source: 'profile:work', file: configFile },
      { source: REPO, file: repoFile },
    ],
    values: [...featureValues(), ...bugfixValues(), ...profileValues()],
  };
  assert.deepEqual(await show(), expected);
});

test('configShow carries the schema help of each value', async () => {
  const j = await show();
  assert.equal(j.values.find((x) => x.key === 'tracker')!.help, 'Issue tracker used for tickets, gates and pull requests.');
  assert.equal(j.values.find((x) => x.key === 'bindings.review')!.help, 'The node that runs this stage, or a list of nodes run in order.');
});

test('configShow with pipeline bugfix lists only bugfix and the profile values', async () => {
  const j = await show({ pipeline: 'bugfix' });
  assert.deepEqual(j.pipelines, ['bugfix']);
  assert.deepEqual(j.layers, [
    { source: 'profile:base', file: configFile },
    { source: GROUND, file: groundFile() },
    { source: 'profile:work', file: configFile },
    { source: REPO, file: repoFile },
  ]);
  assert.deepEqual(j.values, [...bugfixValues(), ...profileValues()]);
});

test("configShow on an unknown pipeline fails with validate --pipeline's message", async () => {
  const expected = await validate({ configFile, cwd: repoDir, home, git: showGit(), profile: 'work', pipeline: 'nope' }).then(
    () => assert.fail('validate should fail'),
    (e: Error) => e.message,
  );
  assert.match(expected, /unknown pipeline "nope"/);
  await assert.rejects(show({ pipeline: 'nope' }), { message: expected });
});

test("configShow without --profile outside any matching repo fails with validate's message", async () => {
  await assert.rejects(configShow({ repoDir, configFile, home, git: showGit() }), {
    message: `${configFile}:4: profiles: no profile matches this repository (profiles: base, work); add a match (remote or path) to one of them, or pass --profile`,
  });
});

test('configShow fails as validate does when one pipeline is broken', async () => {
  const broken = path.join(dir, 'broken.yaml');
  await fs.writeFile(broken, SHOW_CONFIG.replace('          fix: { agent: claude, prompt: "Fix the bug the ticket describes." }\n', ''));
  const expected = await validateAll({ configFile: broken, cwd: repoDir, home, git: showGit(), profile: 'work' }).then(
    () => assert.fail('validateAll should fail'),
    (e: Error) => e.message,
  );
  assert.match(expected, /fix/);
  await assert.rejects(configShow({ repoDir, configFile: broken, home, git: showGit(), profile: 'work' }), { message: expected });
});

test('config show lists board columns', async () => {
  const withBoard = path.join(dir, 'board.yaml');
  await fs.writeFile(withBoard, SHOW_CONFIG.replace('    pipelines:\n      bugfix:', '    pipelines:\n      feature:\n        board: { waiting: Needs input }\n      bugfix:'));
  const j = await configShow({ repoDir, configFile: withBoard, home, git: showGit(), profile: 'work', key: 'pipelines.feature.board' });
  assert.deepEqual(j.values.map((x) => x.value), [
    {
      started: ['In Progress', 'Doing', 'WIP'],
      waiting: 'Needs input',
      pr_opened: ['Has PR', 'In review', 'Code review'],
      merged: ['Done', 'Closed', 'Released'],
    },
  ]);
  assert.match(
    configShowText(j),
    /^ {4}pipelines\.feature\.board = \{"started":\["In Progress","Doing","WIP"\],"waiting":"Needs input",/m,
  );
});

const reviewRounds = (key: string): ConfigValue =>
  v({ key, value: 3, source: GROUND, file: groundFile(), line: 4, locked: true, lockedBy: GROUND, pipeline: 'feature' });

test('key bindings.review.max_rounds shows the one value, located at its line, locked by the ground', async () => {
  const j = await show({ key: 'bindings.review.max_rounds' });
  assert.deepEqual(j.values, [reviewRounds('bindings.review.max_rounds')]);
  assert.equal(j.values[0]!.help, 'Round cap for the review loop, read from the last node bound to review; default 3.');
});

test('key pipelines.feature.bindings.review.max_rounds is the same value', async () => {
  const j = await show({ key: 'pipelines.feature.bindings.review.max_rounds' });
  assert.deepEqual(j.values, [reviewRounds('bindings.review.max_rounds')]);
});

test('bindings.plan.0.model on a one-node binding narrows into it', async () => {
  const j = await show({ key: 'bindings.plan.0.model' });
  assert.deepEqual(j.values, [
    v({ key: 'bindings.plan.0.model', value: 'opus', source: 'profile:work', file: configFile, line: 17, locked: false, pipeline: 'feature' }),
  ]);
});

test('key pipelines.bugfix shows every bugfix value', async () => {
  assert.deepEqual((await show({ key: 'pipelines.bugfix' })).values, bugfixValues());
});

test('key tracker shows the inherited block', async () => {
  assert.deepEqual((await show({ key: 'tracker' })).values, profileValues().filter((x) => x.key === 'tracker'));
});

test('a valid key that is not set gives no values', async () => {
  const j = await show({ key: 'runtime.base' });
  assert.deepEqual(j.values, []);
  assert.equal(configShowText(j, 'runtime.base'), 'runtime.base: not set\n');
  assert.deepEqual((await show({ key: 'bindings.review.model' })).values, []);
});

test('an unknown key is a usage error naming it', async () => {
  await assert.rejects(show({ key: 'bindings.bogus' }), (e: unknown) => {
    assert.ok(e instanceof UsageError);
    assert.equal(
      e.message,
      'unknown config key "bindings.bogus"; keys are paths in a profile, such as bindings.review.max_rounds, pipelines.<name>.stages or tracker.approvers',
    );
    return true;
  });
});

test('configShowText prints the groups of show', async () => {
  const j = await show({ pipeline: 'bugfix' });
  const at = (line: number) => `profile:work  ${configFile}:${line}`;
  assert.equal(
    configShowText(j),
    [
      `profile work  ${configFile}`,
      `layers: profile:base, ${GROUND}, profile:work, ${REPO}`,
      '',
      'pipeline bugfix',
      '  settings',
      '    pipelines.bugfix.stages = ["intake","fix","deliver"]',
      `      ${at(26)}`,
      '    pipelines.bugfix.exit = "pr"',
      `      ${at(27)}`,
      '  stages',
      '    pipelines.bugfix.bindings.intake = {"builtin":"github.intake"}',
      `      ${at(29)}`,
      '    pipelines.bugfix.bindings.fix = {"agent":"claude","prompt":"Fix the bug the ticket describes."}',
      `      ${at(30)}`,
      '    pipelines.bugfix.bindings.deliver = {"builtin":"github.open_pr"}',
      '      core',
      '  rules',
      '    pipelines.bugfix.rules = {"allowed_agents":["claude"]}',
      `      ${at(31)}`,
      '',
      'profile',
      '  rules (every pipeline)',
      '    rules = {"allowed_agents":["claude"]}',
      `      ${at(22)}`,
      '  mappings',
      '    use.0 = {"from":"policy","file":"graph.yaml","as":"graph","applies_to":["*"],"required":false}',
      `      ${at(14)}`,
      '  grounds',
      '    grounds.policy = {"git":"https://example.com/policy.git","ref":"main","version":"main (c0123456789a)"}',
      `      config  ${configFile}:3`,
      '  blocks',
      '    extends = "base"',
      `      ${at(10)}`,
      '    match = {"path":"~/never/**"}',
      `      ${at(12)}`,
      '    trust_repo_config = true',
      `      ${at(11)}`,
      '    tracker = {"kind":"github","approvers":["alice"]}',
      `      profile:base  ${configFile}:6`,
      '',
    ].join('\n'),
  );
});

test('configShowText marks the default pipeline, core values and locks', async () => {
  const text = configShowText(await show({ key: 'bindings' }));
  assert.ok(text.includes('pipeline feature (default)\n  stages\n'), text);
  assert.ok(text.includes(`      ${GROUND}  ${groundFile()}:2  locked by ${GROUND}\n`), text);
  const nodes = configShowText(await show({ key: 'nodes.approve-groom' }));
  assert.ok(nodes.includes('\n      core  locked by core\n'), nodes);
});

test("the panel reads configShow's JSON: readConfig takes it and configFlow draws each pipeline's stages", async () => {
  const read = readConfig(JSON.stringify(await show()));
  assert.ok(read.ok);
  assert.deepEqual(read.data.pipelines, ['feature', 'bugfix']);
  const names = (p: string) => configFlow(read.data, p, { changedOnly: false }).stages.map((s) => s.name);
  assert.deepEqual(names('feature'), ['intake', 'groom', 'plan', 'implement', 'review', 'deliver']);
  assert.deepEqual(names('bugfix'), ['intake', 'fix', 'deliver']);
});

// ---- review fixes

async function writeConfig(name: string, text: string): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, text);
  return file;
}

const FEATURE_SIX = `    bindings:
      intake: { builtin: github.intake }
      groom: { agent: claude }
      plan: { agent: claude }
      implement: { agent: claude }
      review: { agent: claude }
      deliver: { builtin: github.open_pr }
`;

test('a feature stage outside the core six is keyed under pipelines.feature, and that key is accepted', async () => {
  const cfg = await writeConfig(
    'custom-feature.yaml',
    `version: 1
profiles:
  work:
    trust_repo_config: true
    pipelines:
      feature:
        stages: [intake, triage, deliver]
        bindings:
          intake: { builtin: github.intake }
          triage: { agent: claude, model: opus }
          deliver: { builtin: github.open_pr }
`,
  );
  const at = (key?: string) => configShow({ repoDir: dir, configFile: cfg, home, git: showGit(), profile: 'work', ...(key ? { key } : {}) });
  const keys = (await at()).values.map((x) => x.key);
  assert.ok(keys.includes('pipelines.feature.bindings.triage'), keys.join(', '));
  assert.ok(keys.includes('bindings.intake'), keys.join(', '));
  assert.deepEqual((await at('pipelines.feature.bindings.triage.model')).values, [
    v({ key: 'pipelines.feature.bindings.triage.model', value: 'opus', source: 'profile:work', file: cfg, line: 10, locked: false, pipeline: 'feature' }),
  ]);
  assert.deepEqual(
    (await at('pipelines.feature.bindings.intake')).values.map((x) => x.key),
    ['bindings.intake'],
  );
});

test("a named pipeline shows the intake and exit bindings core gives it", async () => {
  const j = await show({ key: 'pipelines.bugfix.bindings.deliver' });
  assert.deepEqual(j.values, [
    v({ key: 'pipelines.bugfix.bindings.deliver', value: { builtin: 'github.open_pr' }, source: 'core', file: null, locked: false, pipeline: 'bugfix' }),
  ]);
});

test("rules from a pipeline's own graph mapping show under that pipeline, never as every pipeline's", async () => {
  const cfg = await writeConfig(
    'frag-rules.yaml',
    `version: 1
grounds:
  frag: { path: ${JSON.stringify(fx('config-show/grounds/frag'))} }
profiles:
  work:
    trust_repo_config: true
${FEATURE_SIX}    pipelines:
      bugfix:
        stages: [intake, fix, deliver]
        exit: pr
        use:
          - { from: frag, file: frag.yaml, as: graph }
        bindings:
          fix: { agent: claude }
`,
  );
  const frag = 'ground:frag/frag.yaml@local';
  for (const pipeline of [undefined, 'bugfix']) {
    const j = await configShow({ repoDir: dir, configFile: cfg, home, git: showGit(), profile: 'work', ...(pipeline ? { pipeline } : {}) });
    const rules = j.values.filter((x) => x.key === 'rules' || x.key.endsWith('.rules'));
    assert.deepEqual(
      rules.map((x) => [x.key, x.source, x.pipeline]),
      [['pipelines.bugfix.rules', frag, 'bugfix']],
      `pipeline ${pipeline ?? 'all'}`,
    );
  }
});

const CUSTOM_FEATURE = `version: 1
profiles:
  work:
    trust_repo_config: true
    pipelines:
      feature:
        stages: [intake, triage, deliver]
        bindings:
          intake: { builtin: github.intake }
          triage: { agent: claude, model: opus }
          deliver: { builtin: github.open_pr }
      bugfix:
        stages: [intake, fix, deliver]
        bindings:
          fix: { agent: claude }
          deliver: { builtin: github.open_pr }
`;

for (const key of ['pipelines.feature.bindings', 'bindings']) {
  test(`key ${key} shows feature's own stages beside its core ones`, async () => {
    const cfg = await writeConfig('own-stage.yaml', CUSTOM_FEATURE);
    const j = await configShow({ repoDir: dir, configFile: cfg, home, git: showGit(), profile: 'work', key });
    assert.deepEqual(
      j.values.map((x) => x.key),
      ['bindings.intake', 'pipelines.feature.bindings.triage', 'bindings.deliver'],
    );
  });
}

test('key pipelines shows every pipeline value, feature bindings included, and no profile value', async () => {
  const cfg = await writeConfig('own-stage.yaml', CUSTOM_FEATURE);
  const all = await configShow({ repoDir: dir, configFile: cfg, home, git: showGit(), profile: 'work' });
  const j = await configShow({ repoDir: dir, configFile: cfg, home, git: showGit(), profile: 'work', key: 'pipelines' });
  assert.deepEqual(j.values, all.values.filter((x) => x.pipeline !== undefined));
  assert.ok(j.values.some((x) => x.key === 'bindings.intake'));
});
