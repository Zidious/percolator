import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { main } from '../../src/cli.ts';
import { ConfigError } from '../../src/config/load.ts';
import { RuleViolationError } from '../../src/graph/rules.ts';
import { EXIT_KINDS, EXITS } from '../../src/tracker/index.ts';
import { groundVersion, inspectConfig, profileFragment, repoLayerFile, validate, validateAll, validateEach, validateText } from '../../src/validate.ts';
import { GraphFragmentSchema } from '../../src/config/schema.ts';
import type { Profile } from '../../src/config/schema.ts';
import type { ResolvedGround } from '../../src/grounds/resolve.ts';
import { mappingsFor } from '../../src/grounds/mappings.ts';
import { FakeGit } from '../helpers/fake-git.ts';
import { UsageError } from '../../src/util/errors.ts';

const fx = (p: string) => path.resolve(import.meta.dirname, '..', 'fixtures', p);

let tmpHome: string;
before(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-home-'));
});
after(async () => {
  await fs.rm(tmpHome, { recursive: true, force: true, maxRetries: 5 });
});

const opts = () => ({
  configFile: fx('e2e/config.yaml'),
  cwd: fx('e2e/repo'),
  profile: 'work',
  home: tmpHome,
  git: new FakeGit(),
});

const trusted = () => ({ ...opts(), configFile: fx('e2e/config-trusted.yaml') });

test('e2e fixture validates and lists steps (relative ground paths resolve against the config file)', async () => {
  const r = await validate(opts());
  assert.equal(r.profile, 'work');
  assert.ok(r.graph.steps.map((s) => s.id).includes('approve-groom'));
  assert.match(r.mappings.find((m) => m.as === 'policy')!.absPath, /policies[\\/]sdlc\.md$/);
  assert.deepEqual(r.groundVersions, { company: 'local', team: 'local' });
  assert.equal('violations' in r, false);
});

const groomConfig = (nodes: string, rules = '') => `version: 1
profiles:
  work:
    match: { path: "*" }
    pipelines:
      feature:
        bindings:
          intake: { builtin: github.intake }
          groom: { agent: claude }
          plan: { agent: claude }
          implement: { agent: claude }
          review: { agent: claude }
          deliver: { builtin: github.open_pr }
${nodes}${rules}`;

test('a feature with groom and no approve-groom validates and goes from groom to plan', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-cfg-'));
  try {
    const cfg = path.join(dir, 'config.yaml');
    await fs.writeFile(cfg, groomConfig(''));
    const r = await validate({ ...opts(), configFile: cfg });
    const ids = r.graph.steps.map((s) => s.id);
    assert.equal(ids[ids.indexOf('groom') + 1], 'plan');
    assert.equal(ids.includes('approve-groom'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('required_nodes: [approve-groom] without the node is a rule violation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-cfg-'));
  try {
    const cfg = path.join(dir, 'config.yaml');
    await fs.writeFile(cfg, groomConfig('', '    rules:\n      required_nodes: [approve-groom]\n'));
    const err = await validate({ ...opts(), configFile: cfg }).catch((e) => e);
    assert.ok(err instanceof RuleViolationError, String(err));
    assert.equal(err.violations.length, 1, JSON.stringify(err.violations));
    assert.equal(err.violations[0].message, 'node "approve-groom" is required by required_nodes but is not defined; add it under nodes:');
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('approve-groom over max_rounds_ceiling is a rule violation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-cfg-'));
  try {
    const cfg = path.join(dir, 'config.yaml');
    const nodes = '        nodes:\n          approve-groom: { kind: gate, after: groom, on_fail: { back_to: groom, max_rounds: 5 } }\n';
    await fs.writeFile(cfg, groomConfig(nodes, '    rules:\n      max_rounds_ceiling: 3\n'));
    const err = await validate({ ...opts(), configFile: cfg }).catch((e) => e);
    assert.ok(err instanceof RuleViolationError, String(err));
    const v = err.violations.find((x) => x.target === 'nodes.approve-groom.on_fail');
    assert.ok(v, JSON.stringify(err.violations));
    assert.match(v.message, /allows 5 rounds, over max_rounds_ceiling 3 .*; set on_fail\.max_rounds to 3 or less/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a renamed groom gate with show and findings validates', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-cfg-'));
  try {
    const cfg = path.join(dir, 'config.yaml');
    const nodes = '        nodes:\n          groom-ok: { kind: gate, after: groom, show: [groomed_ticket], findings: groomed_ticket }\n';
    await fs.writeFile(cfg, groomConfig(nodes));
    let err = '';
    const sink = { stdout: () => {}, stderr: (s: string) => (err += s) };
    assert.equal(await main(['validate', '--config', cfg, '--profile', 'work'], sink, { home: tmpHome }), 0, err);
    let out = '';
    const code = await main(
      ['pipelines', '--json', '--repo', dir, '--config', cfg, '--profile', 'work'],
      { stdout: (s) => (out += s), stderr: (s) => (err += s) },
      { home: tmpHome },
    );
    assert.equal(code, 0, err);
    const feature = JSON.parse(out).pipelines.find((p: { name: string }) => p.name === 'feature');
    const step = feature.steps.find((s: { id: string }) => s.id === 'groom-ok');
    assert.equal(step.kind, 'gate');
    assert.deepEqual(step.show, ['groomed_ticket']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a config file that does not exist is a usage error naming it and perc init', async () => {
  const configFile = path.join(tmpHome, 'no-such', 'config.yaml');
  await assert.rejects(validate({ ...opts(), configFile }), (e: unknown) => {
    assert.ok(e instanceof UsageError, String(e));
    assert.equal(e.message, `${configFile} does not exist; write the recommended config there with perc init --config ${configFile}`);
    return true;
  });
});

test('profile overriding locked review fails with locking ground named', async () => {
  await assert.rejects(validate({ ...opts(), configFile: fx('e2e/config-override.yaml') }), {
    message: `${fx('e2e/config-override.yaml')}:13: profiles.work.bindings.review: locked by ${fx('e2e/grounds/company/percolator.yaml')}:2 (required: true); remove this binding or restate it exactly`,
  });
});

test('a repo layer changing a locked binding names the repo file', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-repo-'));
  try {
    const repoFile = path.join(cwd, '.percolator', 'percolator.yaml');
    await fs.mkdir(path.dirname(repoFile));
    await fs.writeFile(repoFile, 'bindings:\n  review: { agent: codex }\n');
    await assert.rejects(validate({ ...trusted(), cwd }), {
      message: `${repoFile}:2: bindings.review: locked by ${fx('e2e/grounds/company/percolator.yaml')}:2 (required: true); remove this binding or restate it exactly`,
    });
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('unbound stages propagate as an error', async () => {
  await assert.rejects(validate({ ...opts(), configFile: fx('e2e/unbound.yaml') }), {
    name: 'GraphError',
    file: fx('e2e/unbound.yaml'),
    line: 4,
    message: `${fx('e2e/unbound.yaml')}:4: profile "work" leaves stages unbound: groom, plan, implement, review, deliver; bind each under bindings:`,
  });
});

test('a profile with no bindings and no pipelines is told its stages are unbound', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-empty-'));
  try {
    const configFile = path.join(dir, 'config.yaml');
    await fs.writeFile(configFile, 'version: 1\nprofiles:\n  work:\n    tracker: { kind: github }\n');
    await assert.rejects(validate({ ...opts(), configFile }), {
      name: 'GraphError',
      message: `${configFile}:3: profile "work" leaves stages unbound: intake, groom, plan, implement, review, deliver; bind each under bindings:`,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a trusted repo layer is merged as the last layer', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-repo-'));
  try {
    await fs.mkdir(path.join(cwd, '.percolator'));
    await fs.writeFile(
      path.join(cwd, '.percolator', 'percolator.yaml'),
      'nodes:\n  repo-check:\n    command: [echo, hi]\n    after: plan\n',
    );
    const r = await validate({ ...trusted(), cwd });
    assert.ok(r.graph.steps.map((s) => s.id).includes('repo-check'));
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('an untrusted repo layer is refused', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-repo-'));
  try {
    const repoFile = path.join(cwd, '.percolator', 'percolator.yaml');
    await fs.mkdir(path.dirname(repoFile));
    await fs.writeFile(repoFile, 'nodes:\n  repo-check:\n    command: [echo, hi]\n    after: plan\n');
    const err = await validate({ ...opts(), cwd }).catch((e) => e);
    assert.ok(err instanceof ConfigError);
    assert.equal(err.file, fx('e2e/config.yaml'));
    assert.equal(err.line, 6);
    assert.equal(
      err.message,
      `${fx('e2e/config.yaml')}:6: profiles.work: ${repoFile} exists, but profile "work" does not trust repo config (it can add nodes that run commands); set trust_repo_config: true in that profile to use it`,
    );
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('the repo layer is found at the git toplevel when run from a subdirectory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-repo-'));
  try {
    await fs.mkdir(path.join(root, '.percolator'));
    await fs.mkdir(path.join(root, 'src', 'deep'), { recursive: true });
    await fs.writeFile(
      path.join(root, '.percolator', 'percolator.yaml'),
      'nodes:\n  repo-check:\n    command: [echo, hi]\n    after: plan\n',
    );
    const git = new FakeGit();
    const cwd = path.join(root, 'src', 'deep');
    git.toplevels.set(cwd, root);
    const r = await validate({ ...trusted(), git, cwd });
    assert.ok(r.graph.steps.map((s) => s.id).includes('repo-check'));
    assert.ok(git.calls.includes(`toplevel ${cwd}`));
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a repo layer whose existence cannot be checked is an error, not an absent layer', async () => {
  const denied = Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
  const lstatRepoLayer = async () => {
    throw denied;
  };
  await assert.rejects(validate({ ...trusted(), lstatRepoLayer }), (e) => e === denied);
});

test('a repo layer that cannot be read for a reason other than absence is an error', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-repo-'));
  try {
    const repoFile = path.join(cwd, '.percolator', 'percolator.yaml');
    await fs.mkdir(path.dirname(repoFile));
    await fs.writeFile(repoFile, 'nodes: {}\n');
    const denied = Object.assign(new Error(`EACCES: permission denied, open '${repoFile}'`), { code: 'EACCES' });
    const loadRepoLayer = async (file: string) => {
      assert.equal(file, repoFile);
      throw denied;
    };
    await assert.rejects(validate({ ...trusted(), cwd, loadRepoLayer }), (e) => e === denied);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('rule violations are thrown as one RuleViolationError against the config file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-cfg-'));
  try {
    const cfg = path.join(dir, 'config.yaml');
    const base = await fs.readFile(fx('e2e/config.yaml'), 'utf8');
    const groundsDir = fx('e2e/grounds');
    const abs = (name: string) => JSON.stringify(path.join(groundsDir, name));
    await fs.writeFile(
      cfg,
      `${base.replace('./grounds/company', abs('company')).replace('./grounds/team', abs('team'))}    rules:\n      allowed_agents: [codex]\n`,
    );
    const err = await validate({ ...opts(), configFile: cfg }).catch((e) => e);
    assert.ok(err instanceof RuleViolationError);
    assert.ok(err instanceof ConfigError);
    assert.equal(err.name, 'RuleViolationError');
    assert.equal(err.file, cfg);
    assert.deepEqual(
      err.violations.map((v) => v.target),
      ['bindings.groom', 'bindings.plan', 'bindings.implement', 'bindings.review'],
    );
    assert.equal(err.line, 12);
    const fix = `allowed_agents (from ${cfg}:22) allows: codex; use one of those`;
    assert.deepEqual(err.message.split('\n'), [
      `${cfg}:12: profiles.work.bindings.groom: uses agent "claude", but ${fix}`,
      `${cfg}:13: profiles.work.bindings.plan: uses agent "claude", but ${fix}`,
      `${cfg}:14: profiles.work.bindings.implement: uses agent "claude", but ${fix}`,
      `${fx('e2e/grounds/company/percolator.yaml')}:2: bindings.review: uses agent "claude", but ${fix}`,
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function withConfig(body: (abs: (ground: string) => string) => string, fn: (cfg: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-cfg-'));
  try {
    const cfg = path.join(dir, 'config.yaml');
    await fs.writeFile(cfg, body((g) => JSON.stringify(path.join(fx('e2e/grounds'), g))));
    await fn(cfg);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

const promptConfig = (abs: (g: string) => string, extra: { applies?: string; plan?: string; implement?: string; lint?: string }) => `version: 1
grounds:
  company: { path: ${abs('company')} }
  team: { path: ${abs('team')} }
profiles:
  work:
    use:
      - { from: company, file: percolator.yaml, as: graph }
      - { from: team, file: policies/sdlc.md, as: policy, applies_to: ${extra.applies ?? '["*"]'} }
    bindings:
      intake: { builtin: github.intake }
      groom: { agent: claude, prompt: { from: team, file: policies/sdlc.md } }
      plan: ${extra.plan ?? '{ agent: claude }'}
      implement: ${extra.implement ?? '{ agent: claude }'}
      deliver: { command: [echo, deliver] }
    nodes:
      lint: ${extra.lint ?? '{ agent: claude, after: implement }'}
      approve-groom: { kind: gate, after: groom }
`;

test('every node prompt file is resolved inside its ground before start, all problems at once', async () => {
  await withConfig(
    (abs) =>
      promptConfig(abs, {
        plan: '{ agent: claude, prompt: { from: company, file: prompts/missing.md } }',
        implement:
          '[{ agent: claude, prompt: { from: nope, file: x.md } }, { agent: codex, prompt: { from: company, file: "../team/policies/sdlc.md" } }]',
        lint: '{ agent: claude, after: implement, prompt: { from: team, file: "C:x" } }',
      }),
    async (cfg) => {
      const err = await validate({ ...opts(), configFile: cfg }).catch((e) => e);
      assert.ok(err instanceof ConfigError);
      assert.equal(err.file, cfg);
      assert.deepEqual(err.message.split('\n'), [
        `${cfg}:13: profiles.work.bindings.plan.prompt.file: ground "company": prompts/missing.md does not exist; fix the path or add it to the ground`,
        `${cfg}:14: profiles.work.bindings.implement.0.prompt.from: ground "nope" is not declared; add it under grounds:`,
        `${cfg}:14: profiles.work.bindings.implement.1.prompt.file: ground "company": ../team/policies/sdlc.md is outside the ground; use a path inside the ground`,
        `${cfg}:17: profiles.work.nodes.lint.prompt.file: ground "team": C:x must not contain ":"; remove the ":"`,
      ]);
    },
  );
});

test('a valid prompt file passes', async () => {
  await withConfig(
    (abs) => promptConfig(abs, { plan: '{ agent: claude, prompt: { from: company, file: percolator.yaml } }' }),
    async (cfg) => {
      const r = await validate({ ...opts(), configFile: cfg });
      assert.equal(r.graph.steps.find((s) => s.id === 'plan')!.def.agent, 'claude');
    },
  );
});

test('mapping applies_to entries must name a stage, a node or "*"', async () => {
  await withConfig(
    (abs) => promptConfig(abs, { applies: '["*", review, lint, approve-groom, reveiw, nope]' }),
    async (cfg) => {
      const err = await validate({ ...opts(), configFile: cfg }).catch((e) => e);
      assert.ok(err instanceof ConfigError);
      assert.deepEqual(err.message.split('\n'), [
        `${cfg}:9: profiles.work.use.1.applies_to.4: "reveiw" names no stage or node that any pipeline in profile "work" has; use "*", a stage or a node name`,
        `${cfg}:9: profiles.work.use.1.applies_to.5: "nope" names no stage or node that any pipeline in profile "work" has; use "*", a stage or a node name`,
      ]);
    },
  );
});

test('validate returns resolved grounds', async () => {
  const r = await validate(opts());
  assert.deepEqual(Object.keys(r.grounds).sort(), ['company', 'team']);
  assert.ok(path.isAbsolute(r.grounds.company!.dir));
});
test('validate rejects an unknown agent before any agent starts', async () => {
  await withConfig(
    (abs) =>
      promptConfig(abs, {})
        .replace('      - { from: company, file: percolator.yaml, as: graph }\n', '')
        .replace('      deliver:', '      review: { agent: gemini }\n      deliver:'),
    async (cfg) => {
      await assert.rejects(validate({ ...opts(), configFile: cfg }), {
        message: `${cfg}:14: profiles.work.bindings.review.agent: unknown agent "gemini" (known: claude, codex, command); use one of those`,
      });
    },
  );
});

test('an agent problem in the repo layer names the repo file and line', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-repo-'));
  try {
    const repoFile = path.join(cwd, '.percolator', 'percolator.yaml');
    await fs.mkdir(path.dirname(repoFile));
    await fs.writeFile(repoFile, 'nodes:\n  rc:\n    agent: nope\n    after: plan\n');
    await assert.rejects(validate({ ...trusted(), cwd }), {
      message: `${repoFile}:3: nodes.rc.agent: unknown agent "nope" (known: claude, codex, command); use one of those`,
    });
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('validate walks fragment use', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-cfg-'));
  try {
    const company = path.join(dir, 'company');
    await fs.mkdir(company);
    await fs.writeFile(
      path.join(company, 'percolator.yaml'),
      `bindings:\n  review: { agent: claude, skills: [code-review], max_rounds: 3 }\nuse:\n  - { from: team, file: policies/sdlc.md, as: policy, applies_to: ['*'] }\n`,
    );
    const cfg = path.join(dir, 'config.yaml');
    const base = await fs.readFile(fx('e2e/config.yaml'), 'utf8');
    await fs.writeFile(
      cfg,
      base
        .replace('./grounds/company', JSON.stringify(company))
        .replace('./grounds/team', JSON.stringify(fx('e2e/grounds/team')))
        .replace('      - { from: team, file: policies/sdlc.md, as: policy }\n', ''),
    );
    const r = await validate({ ...opts(), configFile: cfg });
    const m = r.mappings.find((x) => x.as === 'policy')!;
    assert.match(m.absPath, /policies[\\/]sdlc\.md$/);
    assert.equal(m.source, 'ground:company/percolator.yaml@local');
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('groundVersion is "<ref> (<commit12>)" for git grounds and "local" for path grounds', () => {
  const commit = 'c0123456789abcdef0123456789abcdef0123456';
  const git: ResolvedGround = { name: 'x', dir: '/d', commit, source: { git: 'https://example.com/x.git', ref: 'v2.3.1' } };
  const local: ResolvedGround = { name: 'y', dir: '/d', commit: 'local', source: { path: '/d' } };
  assert.equal(groundVersion(git), 'v2.3.1 (c0123456789a)');
  assert.equal(groundVersion(local), 'local');
});

test('validate records a git ground version with its ref', async () => {
  const git = new FakeGit();
  const commit = 'c0123456789abcdef0123456789abcdef0123456';
  git.setRef('main', commit);
  git.onClone = async (_url, dir) => {
    if (dir.endsWith('.mirror')) return;
    await fs.cp(fx('e2e/grounds/company'), dir, { recursive: true });
  };
  await withConfig(
    (abs) => `version: 1
grounds:
  x: { git: https://example.com/x.git, ref: main }
  team: { path: ${abs('team')} }
profiles:
  work:
    use:
      - { from: x, file: percolator.yaml, as: graph }
      - { from: team, file: policies/sdlc.md, as: policy, applies_to: ["*"] }
    bindings:
      intake: { builtin: github.intake }
      groom: { agent: claude }
      plan: { agent: claude }
      implement: { agent: claude }
      deliver: { command: [echo, deliver] }
`,
    async (cfg) => {
      const r = await validate({ ...opts(), configFile: cfg, git });
      assert.equal(r.groundVersions.x, 'main (c0123456789a)');
      assert.equal(r.groundVersions.team, 'local');
    },
  );
});

test('validate exposes the selected profile runtime and tracker blocks (undefined when absent)', async () => {
  const r = await validate(opts());
  assert.equal(r.runtime, undefined);
  assert.equal(r.tracker, undefined);
});

test('validate passes the selected profile runtime and tracker blocks through as written', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-vrt-'));
  try {
    const text = (await fs.readFile(fx('e2e/config.yaml'), 'utf8'))
      .replaceAll('./grounds', JSON.stringify(fx('e2e/grounds')).slice(1, -1))
      .replace(
        '  work:\n',
        '  work:\n    tracker: { kind: github, approvers: [bob] }\n    runtime: { worktree_root: ~/wt, base: origin/dev, keep_terminals: true, space: false }\n',
      );
    const cfg = path.join(dir, 'config.yaml');
    await fs.writeFile(cfg, text);
    const r = await validate({ ...opts(), configFile: cfg });
    assert.deepEqual(r.runtime, { worktree_root: '~/wt', base: 'origin/dev', keep_terminals: true, space: false });
    assert.deepEqual(r.tracker, { kind: 'github', approvers: ['bob'] });
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

// A base profile and a child that extends it, written to a temp config; `child` is spliced in under `acme:`.
async function withExtends(
  child: string,
  fn: (cfg: string) => Promise<void>,
  base = '',
  plan = '      plan: { agent: claude, model: opus }',
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-ext-'));
  try {
    const cfg = path.join(dir, 'config.yaml');
    await fs.writeFile(
      cfg,
      [
        'version: 1',
        'grounds:',
        `  team: { path: ${JSON.stringify(fx('e2e/grounds/team'))} }`,
        'profiles:',
        '  base:',
        '    match: { remote: "github.com/*/*" }',
        '    tracker: { kind: github, approvers: [alice] }',
        '    runtime: { space: false }',
        '    use:',
        '      - { from: team, file: policies/sdlc.md, as: policy }',
        '    bindings:',
        '      intake: { builtin: github.intake }',
        '      groom: { agent: claude, model: opus }',
        plan,
        '      implement: { agent: claude, model: opus }',
        '      review: { agent: claude, model: opus }',
        '      deliver: { builtin: github.open_pr }',
        '    nodes:',
        '      lint: { command: [pnpm, lint], after: implement }',
        ...(base ? [base] : []),
        '  acme:',
        child,
        '',
      ].join('\n'),
    );
    await fn(cfg);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('a profile that extends another starts from its bindings, nodes, use, tracker and runtime', async () => {
  await withExtends(
    ['    extends: base', '    bindings:', '      implement: { agent: codex, model: gpt-5.5 }'].join('\n'),
    async (cfg) => {
      const r = await validate({ ...opts(), configFile: cfg, profile: 'acme' });
      const def = (id: string) => r.graph.steps.find((s) => s.id === id)!.def;
      assert.deepEqual(def('implement'), { agent: 'codex', model: 'gpt-5.5' });
      assert.deepEqual(def('plan'), { agent: 'claude', model: 'opus' });
      assert.deepEqual(def('lint').command, ['pnpm', 'lint']);
      assert.deepEqual(r.mappings.map((m) => m.as), ['policy']);
      assert.deepEqual(r.tracker, { kind: 'github', approvers: ['alice'] });
      assert.deepEqual(r.runtime, { space: false });
    },
  );
});

test('an extending profile replaces tracker and runtime as whole blocks and adds to use', async () => {
  await withExtends(
    [
      '    extends: base',
      '    tracker: { kind: github }',
      '    runtime: { keep_terminals: true }',
      '    use:',
      '      - { from: team, dir: policies, as: context }',
    ].join('\n'),
    async (cfg) => {
      const r = await validate({ ...opts(), configFile: cfg, profile: 'acme' });
      assert.deepEqual(r.tracker, { kind: 'github' });
      assert.deepEqual(r.runtime, { keep_terminals: true });
      assert.deepEqual(r.mappings.map((m) => m.as), ['policy', 'context']);
    },
  );
});

test('an extending profile does not inherit match: it is picked only by its own', async () => {
  await withExtends('    extends: base\n    match: { remote: "github.com/acme/*" }', async (cfg) => {
    const git = new FakeGit();
    git.urls.set(fx('e2e/repo'), 'https://github.com/other/repo.git');
    const { profile: _picked, ...auto } = opts();
    const r = await validate({ ...auto, configFile: cfg, git });
    assert.equal(r.profile, 'base');
  });
});

test('an extending profile does not inherit trust_repo_config', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-repo-'));
  try {
    const repoFile = path.join(cwd, '.percolator', 'percolator.yaml');
    await fs.mkdir(path.dirname(repoFile));
    await fs.writeFile(repoFile, 'nodes:\n  repo-check:\n    command: [echo, hi]\n    after: plan\n');
    await withExtends(
      '    extends: base',
      async (cfg) => {
        await assert.rejects(validate({ ...opts(), cwd, configFile: cfg, profile: 'acme' }), {
          message: `${cfg}:21: profiles.acme: ${repoFile} exists, but profile "acme" does not trust repo config (it can add nodes that run commands); set trust_repo_config: true in that profile to use it`,
        });
      },
      '    trust_repo_config: true',
    );
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('an extending profile cannot change a binding its base locked', async () => {
  await withExtends(
    '    extends: base\n    bindings:\n      plan: { agent: codex }',
    async (cfg) => {
      await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'acme' }), {
        message: `${cfg}:23: profiles.acme.bindings.plan: locked by ${cfg}:14 (required: true); remove this binding or restate it exactly`,
      });
    },
    '',
    '      plan: { agent: claude, model: opus, required: true }',
  );
});

test('extends must name another existing profile', async () => {
  await withExtends('    extends: nope', async (cfg) => {
    await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'acme' }), {
      message: `${cfg}:21: profiles.acme.extends: unknown profile "nope" (profiles: base, acme); extend one of those`,
    });
  });
  await withExtends('    extends: acme', async (cfg) => {
    await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'acme' }), {
      message: `${cfg}:21: profiles.acme.extends: a profile cannot extend itself; extend another profile or remove extends`,
    });
  });
});

test('extends is one level only', async () => {
  await withExtends(
    '    extends: mid',
    async (cfg) => {
      await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'acme' }), {
        message: `${cfg}:23: profiles.acme.extends: profile "mid" extends "base" itself; extends is one level only, so extend "base" directly`,
      });
    },
    '  mid:\n    extends: base',
  );
});

test('a broken extends is reported even when another profile is selected', async () => {
  await withExtends('    extends: nope', async (cfg) => {
    await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'base' }), {
      message: `${cfg}:21: profiles.acme.extends: unknown profile "nope" (profiles: base, acme); extend one of those`,
    });
  });
});

// profile `default`: bare feature bindings plus a hotfix pipeline (and `more` lines after its bindings)
const pipelinesConfig = (abs: (g: string) => string, more = '') => `version: 1
grounds:
  team: { path: ${abs('team')} }
profiles:
  default:
    bindings:
      intake: { builtin: github.intake }
      groom: { agent: claude }
      plan: { agent: claude }
      implement: { agent: claude }
      review: { agent: claude }
      deliver: { builtin: github.open_pr }
    pipelines:
      hotfix:
        stages: [intake, implement, deliver]
        exit: pr
        ticket: optional
        inputs:
          why: { required: true, description: what broke }
        bindings:
          implement: { agent: claude }
${more}`;

test('validate --pipeline hotfix builds the hotfix graph', async () => {
  await withConfig(pipelinesConfig, async (cfg) => {
    const r = await validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'hotfix' });
    assert.equal(r.graph.pipeline, 'hotfix');
    assert.equal(r.pipeline.name, 'hotfix');
    assert.equal(r.pipeline.ticket, 'optional');
    assert.deepEqual(r.pipeline.inputs, { why: { required: true, description: 'what broke' } });
    assert.deepEqual(Object.keys(r.pipelines), ['feature', 'hotfix']);
  });
});

test('validate without a pipeline builds the default one', async () => {
  await withConfig(pipelinesConfig, async (cfg) => {
    const r = await validate({ ...opts(), configFile: cfg, profile: 'default' });
    assert.equal(r.graph.pipeline, 'feature');
    assert.equal(r.pipeline.default, true);
  });
});

test("validate of an unknown pipeline points at the profile's pipelines line", async () => {
  await withConfig(pipelinesConfig, async (cfg) => {
    await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'nope' }), {
      name: 'ConfigError',
      message: `${cfg}:13: unknown pipeline "nope" in profile "default" (pipelines: feature, hotfix); pass one of those to --pipeline`,
    });
  });
});

test('validate of an unknown pipeline points at the profile line when it has no pipelines', async () => {
  await assert.rejects(validate({ ...opts(), pipeline: 'nope' }), {
    message: `${fx('e2e/config.yaml')}:6: unknown pipeline "nope" in profile "work" (pipelines: feature); pass one of those to --pipeline`,
  });
});

test('validateAll validates every pipeline of the profile, in order', async () => {
  await withConfig(pipelinesConfig, async (cfg) => {
    const all = await validateAll({ ...opts(), configFile: cfg, profile: 'default' });
    assert.deepEqual(
      all.map((r) => r.graph.pipeline),
      ['feature', 'hotfix'],
    );
    assert.deepEqual(
      all.map((r) => r.pipeline.default),
      [true, false],
    );
  });
});

test('validateAll throws the first pipeline error', async () => {
  await withConfig(
    (abs) => pipelinesConfig(abs, '      broken:\n        stages: [intake, fix, deliver]\n'),
    async (cfg) => {
      await assert.rejects(validateAll({ ...opts(), configFile: cfg, profile: 'default' }), {
        message: `${cfg}:22: profiles.default.pipelines.broken: pipeline "broken" has no exit: bind its last stage "deliver" to one of ${EXIT_KINDS.map((k) => EXITS[k].builtin).join(', ')} or set exit:`,
      });
    },
  );
});

test("a pipeline's own use maps into that pipeline only", async () => {
  await withConfig(
    (abs) => pipelinesConfig(abs, '        use:\n          - { from: team, file: policies/sdlc.md, as: context }\n'),
    async (cfg) => {
      const hotfix = await validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'hotfix' });
      assert.deepEqual(
        hotfix.mappings.map((m) => m.as),
        ['context'],
      );
      const feature = await validate({ ...opts(), configFile: cfg, profile: 'default' });
      assert.deepEqual(feature.mappings, []);
    },
  );
});

test("a pipeline's rules are checked against that pipeline's stages", async () => {
  await withConfig(
    (abs) =>
      pipelinesConfig(
        abs,
        [
          '      alert:',
          '        stages: [intake, triage, deliver]',
          '        exit: pr',
          '        bindings:',
          '          triage: { agent: claude, skills: [ops] }',
          '        rules:',
          '          require_skills: [{ stage: triage, skills: [ops] }]',
          '',
        ].join('\n'),
      ),
    async (cfg) => {
      const r = await validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'alert' });
      assert.deepEqual(r.graph.stages, ['intake', 'triage', 'deliver']);
    },
  );
});

const triageLines = (from: string) =>
  ['      triage:', '        router: true', '        stages: [intake, route]', `        choose: { agent: claude, from: [${from}] }`, ''].join('\n');
/** hotfix's input why made optional: a router cannot pass a required one */
const routable = (config: string) => config.replace('why: { required: true', 'why: { required: false');

test('validate refuses a router that routes to an unknown pipeline, whichever pipeline is validated', async () => {
  await withConfig(
    (abs) => routable(pipelinesConfig(abs, triageLines('hotfix, nope'))),
    async (cfg) => {
      await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'hotfix' }), {
        name: 'ConfigError',
        message: `${cfg}:25: profiles.default.pipelines.triage.choose.from.1: route to "nope" names no pipeline in profile "default" (pipelines: feature, hotfix, triage); use one of those`,
      });
    },
  );
});

const chooseLines = (choose: string) =>
  ['      triage:', '        router: true', '        stages: [intake, route]', `        choose: { agent: command, ${choose}from: [hotfix] }`, ''].join('\n');

test('validate refuses a router choose agent: command without a program, or one starting with -, at choose', async () => {
  const needs = 'agent "command" needs "command" (the program to run); add command: [program, ...args]';
  const cases: [string, string][] = [
    ['', `profiles.default.pipelines.triage.choose: ${needs}`],
    ['command: [], ', `profiles.default.pipelines.triage.choose: ${needs}`],
    ['command: [-x], ', 'profiles.default.pipelines.triage.choose.command: command must not start with "-"; put the program first'],
  ];
  for (const [choose, message] of cases) {
    await withConfig(
      (abs) => routable(pipelinesConfig(abs, chooseLines(choose))),
      async (cfg) => {
        await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'triage' }), {
          name: 'ConfigError',
          message: `${cfg}:25: ${message}`,
        });
      },
    );
  }
});

test('validate accepts a router choose agent: command and builds it into route.1', async () => {
  await withConfig(
    (abs) => routable(pipelinesConfig(abs, chooseLines('command: [node, pick.js], '))),
    async (cfg) => {
      const r = await validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'triage' });
      assert.deepEqual(r.graph.steps.find((s) => s.id === 'route.1')!.def.command, ['node', 'pick.js']);
    },
  );
});

const epicLines = [
  '      epic:',
  '        stages: [intake, plan, implement, deliver]',
  '        exit: pr',
  '        bindings:',
  '          plan: { agent: claude }',
  '          implement: { agent: claude }',
  '        fan_out: { stage: implement, slices: { from: plan, output: slices } }',
  '',
].join('\n');

test('validate with sliceFrom builds the slice child graph of a fan-out pipeline', async () => {
  await withConfig(
    (abs) => pipelinesConfig(abs, epicLines),
    async (cfg) => {
      const parent = await validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'epic' });
      assert.deepEqual(parent.graph.steps.map((s) => s.id), ['intake', 'plan', 'implement']);
      const child = await validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'epic', sliceFrom: 'implement' });
      assert.deepEqual(child.graph.steps.map((s) => s.id), ['intake', 'implement', 'deliver']);
      assert.deepEqual(child.graph.steps[0]!.def, { builtin: 'percolator.seed' });
    },
  );
});

test("a router's default choose prompt lists the pipelines' descriptions", async () => {
  await withConfig(
    (abs) => routable(pipelinesConfig(abs, triageLines('hotfix, feature'))).replace('        exit: pr\n        ticket: optional', '        exit: pr\n        description: fix a bug fast\n        ticket: optional'),
    async (cfg) => {
      const r = await validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'triage' });
      const choose = r.graph.steps.find((s) => s.id === 'route.1')!;
      assert.match(String(choose.def.prompt), /^Pick the pipeline for this ticket from: hotfix: fix a bug fast; feature\. Write pick\.md/);
      assert.equal(r.pipeline.fallback, 'feature');
    },
  );
});

test('a top-level require_skills naming a stage no pipeline has is a violation', async () => {
  await withConfig(
    (abs) => pipelinesConfig(abs, '    rules:\n      require_skills: [{ stage: tirage, skills: [ops] }]\n'),
    async (cfg) => {
      await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'hotfix' }), {
        name: 'RuleViolationError',
        message: `${cfg}:23: profiles.default.rules.require_skills.0.stage: names stage "tirage", which no pipeline in profile "default" has; use one of their stages or *`,
      });
    },
  );
});

const profileUse = (applies: string) => `    use:\n      - { from: team, file: policies/sdlc.md, as: policy, applies_to: ${applies} }\n`;

test('a profile mapping may name stages from different pipelines; each run gets the named steps of its own pipeline', async () => {
  // groom is only in feature, implement in both; hotfix has no groom
  await withConfig(
    (abs) => pipelinesConfig(abs, profileUse('[groom, implement]')),
    async (cfg) => {
      const all = await validateAll({ ...opts(), configFile: cfg, profile: 'default' });
      const reached = Object.fromEntries(
        all.map((r) => [r.pipeline.name, r.graph.steps.filter((s) => mappingsFor(s, r.mappings).length > 0).map((s) => s.id)]),
      );
      assert.deepEqual(reached, { feature: ['groom', 'implement'], hotfix: ['implement'] });
    },
  );
});

test('a profile mapping naming a stage no pipeline in the profile has is refused, saying so', async () => {
  await withConfig(
    (abs) => pipelinesConfig(abs, profileUse('[groom, implement, nope]')),
    async (cfg) => {
      for (const pipeline of ['feature', 'hotfix']) {
        await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'default', pipeline }), {
          name: 'ConfigError',
          message: `${cfg}:23: profiles.default.use.0.applies_to.2: "nope" names no stage or node that any pipeline in profile "default" has; use "*", a stage or a node name`,
        });
      }
    },
  );
});

const pipelineUse = (pipeline: string, applies: string) =>
  `      ${pipeline}:\n        use:\n          - { from: team, file: policies/sdlc.md, as: policy, applies_to: ${applies} }\n`;

test("a pipeline's own mapping is checked against that pipeline only, saying so", async () => {
  // groom is feature's, not hotfix's: hotfix's own mapping cannot name it
  await withConfig(
    (abs) => pipelinesConfig(abs).replace('      hotfix:\n', `${pipelineUse('hotfix', '[implement, groom]')}`),
    async (cfg) => {
      await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'hotfix' }), {
        name: 'ConfigError',
        message: `${cfg}:16: profiles.default.pipelines.hotfix.use.0.applies_to.1: "groom" names no stage or node that pipeline "hotfix" has; use "*", a stage or a node name`,
      });
    },
  );
});

test("a slice run keeps its pipeline's mappings that name stages before the slice", async () => {
  await withConfig(
    (abs) => pipelinesConfig(abs, epicLines.replace('      epic:\n', pipelineUse('epic', '[plan, implement]'))),
    async (cfg) => {
      const child = await validate({ ...opts(), configFile: cfg, profile: 'default', pipeline: 'epic', sliceFrom: 'implement' });
      assert.deepEqual(child.graph.steps.filter((s) => mappingsFor(s, child.mappings).length > 0).map((s) => s.id), ['implement']);
    },
  );
});

test("a profile mapping may name a node another pipeline gets from its own graph use", async () => {
  // hotfix adds audit through its own `as: graph` use; feature has no audit
  await withConfig(
    (abs) =>
      pipelinesConfig(abs, profileUse('[groom, audit]'))
        .replace('grounds:\n', 'grounds:\n  frag: { path: . }\n')
        .replace('      hotfix:\n', '      hotfix:\n        use:\n          - { from: frag, file: frag.yaml, as: graph }\n'),
    async (cfg) => {
      await fs.writeFile(path.join(path.dirname(cfg), 'frag.yaml'), 'pipelines:\n  hotfix:\n    nodes:\n      audit: { after: implement, agent: claude }\n');
      const all = await validateAll({ ...opts(), configFile: cfg, profile: 'default' });
      const reached = Object.fromEntries(
        all.map((r) => [r.pipeline.name, r.graph.steps.filter((s) => mappingsFor(s, r.mappings).some((m) => m.as === 'policy')).map((s) => s.id)]),
      );
      assert.deepEqual(reached, { feature: ['groom'], hotfix: ['audit'] });
    },
  );
});

test("a pipeline whose own graph use declares another pipeline still has the profile's mappings checked across the profile's pipelines", async () => {
  // hotfix's own fragment declares extra, a pipeline the profile does not have: it is not one of the profile's pipelines
  await withConfig(
    (abs) =>
      pipelinesConfig(abs, profileUse('[groom, implement, nope]'))
        .replace('grounds:\n', 'grounds:\n  frag: { path: . }\n')
        .replace('      hotfix:\n', '      hotfix:\n        use:\n          - { from: frag, file: frag.yaml, as: graph }\n'),
    async (cfg) => {
      await fs.writeFile(path.join(path.dirname(cfg), 'frag.yaml'), 'pipelines:\n  extra:\n    stages: [intake, implement, deliver]\n    exit: pr\n    ticket: optional\n');
      for (const pipeline of ['feature', 'hotfix']) {
        await assert.rejects(validate({ ...opts(), configFile: cfg, profile: 'default', pipeline }), {
          name: 'ConfigError',
          message: `${cfg}:26: profiles.default.use.0.applies_to.2: "nope" names no stage or node that any pipeline in profile "default" has; use "*", a stage or a node name`,
        });
      }
    },
  );
});

test('a profile mapping is not refused for a step only a pipeline that does not build has; that pipeline reports its own error', async () => {
  // feature stacks (its graph has the built-in stack-init step) but leaves groom unbound, so its graph does not build
  await withConfig(
    (abs) =>
      pipelinesConfig(abs, `      feature:\n        outputs: { plan: [layers] }\n        stack: {}\n${profileUse('[implement, stack-init]')}`).replace('      groom: { agent: claude }\n', ''),
    async (cfg) => {
      const { results } = await validateEach({ ...opts(), configFile: cfg, profile: 'default' });
      assert.ok(results.feature instanceof ConfigError);
      assert.equal(results.feature.message, `${cfg}:6: profile "default" leaves stages unbound: groom; bind each under bindings:`);
      assert.ok(!(results.hotfix instanceof Error), String(results.hotfix));
    },
  );
});

test('profileFragment carries every graph fragment key a profile sets, but use (its layer mapping)', () => {
  const keys = Object.keys(GraphFragmentSchema.shape).filter((k) => k !== 'use');
  const profile = Object.fromEntries([...keys, 'use', 'runtime'].map((k) => [k, { marker: k }])) as unknown as Profile;
  assert.deepEqual(profileFragment(profile), Object.fromEntries(keys.map((k) => [k, { marker: k }])));
  assert.deepEqual(profileFragment({} as Profile), {});
});

test('validateText prints one block per pipeline: header, grounds, mappings, steps, back-edges', async () => {
  const r = await validate(opts());
  const block = validateText([r]);
  const lines = block.split('\n');
  assert.deepEqual(lines.slice(0, 5), ['pipeline: feature (default)', 'profile: work', 'approvers: the gh user running perc', 'ground company local', 'ground team local']);
  assert.ok(block.includes('\nsteps:\n1. intake: builtin github.intake\n2. groom: claude\n3. approve-groom (after groom): gate\n'), block);
  assert.ok(block.endsWith('\nback-edges:\napprove-groom → groom (max 3, escalate)\nreview → implement (max 3, ask)\n'), block);
  assert.equal(validateText([r, r]), `${block}\n${block}`);
});

test("inspectConfig returns every pipeline's merged bindings with their sources", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-repo-'));
  try {
    await fs.mkdir(path.join(cwd, '.percolator'));
    await fs.writeFile(
      path.join(cwd, '.percolator', 'percolator.yaml'),
      'nodes:\n  repo-check:\n    command: [echo, hi]\n    after: plan\n',
    );
    const ins = await inspectConfig({ ...trusted(), cwd });
    assert.deepEqual(
      ins.results.map((r) => r.pipeline.name),
      Object.keys(ins.specs),
    );
    assert.equal(ins.results[0]!.merged.bindings.review!.source, 'ground:company/percolator.yaml@local');
    assert.equal(ins.results[0]!.merged.bindings.review!.locked, true);
    assert.equal(ins.results[0]!.merged.nodes['repo-check']!.source, 'repo:.percolator/percolator.yaml');
    assert.ok(ins.results[0]!.layers.some((l) => l.source === 'repo:.percolator/percolator.yaml'));
    assert.deepEqual(ins.profiles, ['work']);
    assert.equal(ins.profile, 'work');
    assert.equal(ins.configFile, fx('e2e/config-trusted.yaml'));
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('inspectConfig with --pipeline validates that pipeline only', async () => {
  const ins = await inspectConfig({ ...trusted(), pipeline: 'feature' });
  assert.deepEqual(
    ins.results.map((r) => r.pipeline.name),
    ['feature'],
  );
});

test('inspectConfig on an unknown pipeline fails as validate --pipeline does', async () => {
  const expected = await validate({ ...opts(), pipeline: 'nope' }).then(
    () => assert.fail('validate should fail'),
    (e: Error) => e.message,
  );
  await assert.rejects(inspectConfig({ ...opts(), pipeline: 'nope' }), { message: expected });
});

test("inspectConfig fails with validate's message", async () => {
  await assert.rejects(inspectConfig({ ...opts(), configFile: fx('e2e/config-override.yaml') }), {
    message: `${fx('e2e/config-override.yaml')}:13: profiles.work.bindings.review: locked by ${fx('e2e/grounds/company/percolator.yaml')}:2 (required: true); remove this binding or restate it exactly`,
  });
});

test('repoLayerFile is the repo file at the git toplevel, else in the dir', async () => {
  const git = new FakeGit();
  const top = path.join(os.tmpdir(), 'perc-top');
  const cwd = path.join(top, 'src');
  git.toplevels.set(cwd, top);
  assert.equal(await repoLayerFile(cwd, git), path.join(top, '.percolator', 'percolator.yaml'));
  const other = path.join(os.tmpdir(), 'perc-other');
  assert.equal(await repoLayerFile(other, git), path.join(other, '.percolator', 'percolator.yaml'));
});
