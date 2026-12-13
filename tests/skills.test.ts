import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { stubText } from '../src/skill/install.ts';
import { skillVersion } from '../src/skill/skill.ts';
import { versionAtLeast } from '../src/tracker/gh-stack.ts';
import { EXITS, EXIT_KINDS } from '../src/tracker/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('percolator-config skill has frontmatter and drives perc', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  assert.ok(text.startsWith('---\nname: percolator-config\ndescription: '), 'frontmatter must open with name and description');
  assert.match(text.slice(0, text.indexOf('\n---\n')), /^version: \d+\.\d+\.\d+$/m, 'frontmatter must carry the skill version');
  assert.ok(text.includes('perc init'), 'skill must tell the agent to run perc init');
  assert.ok(text.includes('perc validate'), 'skill must tell the agent to run perc validate');
});

test('percolator-config skill covers local development, the tracker kind and the approval gate', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  assert.ok(text.includes('## Local development'), 'skill must have a local development section');
  assert.ok(text.includes('node src/cli.ts'), 'local development must say how to run perc from a checkout');
  assert.ok(text.includes('tracker: { kind: github, approvers:'), 'approvers must be shown with the required tracker kind');
  assert.ok(text.includes('approve-groom'), 'the skill shows approve-groom as an ordinary gate');
  assert.ok(text.includes('required_nodes: [{ name: approve-groom, after: groom }]'), 'the skill enforces approve-groom by position, so pipelines without groom still validate');
  assert.ok(!text.includes('built into `feature`'), 'approve-groom is not built into feature');
});

test('percolator-config skill keeps the rules agents needed most', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  const cannot = text.split('## What the config cannot do')[1]?.split('\n## ')[0];
  assert.ok(cannot !== undefined, 'skill must have a "What the config cannot do" section');
  assert.ok(!cannot.includes('approve-groom'), 'the groom approval can be turned off, so the cannot-do section does not list it');
  assert.ok(text.includes('extends:'), 'skill must show extends for "same as my normal setup, except…"');
  assert.ok(text.includes('perc validate --config <file> --profile <name>'), 'validate must always name the profile');
  assert.ok(text.includes('do not change git settings'), 'skill must forbid working around a failed ground fetch');
  assert.ok(
    text.includes('ask the user which repo (and ref) to add; do not pick one yourself'),
    'skill must make the agent ask before adding a git ground the user did not name',
  );
});

test('the config skill covers pipelines and inputs', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  assert.ok(text.includes('pipelines:'), 'skill must show where pipelines go');
  assert.ok(text.includes('ticket: none'), 'skill must explain ticket: none');
  assert.ok(text.includes('--input'), 'skill must say how a run gets its inputs');
});

test('the config skill covers routers, triggers and fan-out', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  const routers = text.split('## Routers')[1]?.split('\n## ')[0];
  assert.ok(routers !== undefined, 'skill must have a "Routers" section');
  for (const key of ['router: true', 'routes:', 'choose:', 'fallback:', 'confirm:', 'pick-pipeline', 'perc approve <run-id> --pipeline <name>', 'next:']) {
    assert.ok(routers.includes(key), `the Routers section must cover ${key}`);
  }
  const triggers = text.split('## Triggers')[1]?.split('\n## ')[0];
  assert.ok(triggers !== undefined, 'skill must have a "Triggers" section');
  for (const key of ['triggers:', 'schedule:', 'timezone:', 'label:', 'pr_opened:', 'dependabot:', 'check_failed:', 'perc watch']) {
    assert.ok(triggers.includes(key), `the Triggers section must cover ${key}`);
  }
  const fanOut = text.split('## Fan-out')[1]?.split('\n## ')[0];
  assert.ok(fanOut !== undefined, 'skill must have a "Fan-out" section');
  for (const key of ['fan_out:', 'stage:', 'slices:', 'from:', 'output:', 'max_parallel:', '## ']) {
    assert.ok(fanOut.includes(key), `the Fan-out section must cover ${key}`);
  }
  assert.ok(!text.includes('cannot start it yet'), 'ticket: none pipelines can be started now');
});

test('the config skill covers every exit', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  const exits = text.split('## Exits')[1]?.split('\n## ')[0];
  assert.ok(exits !== undefined, 'skill must have an "Exits" section');
  for (const kind of EXIT_KINDS) {
    assert.ok(exits.includes(`| \`${kind}\` | \`${EXITS[kind].builtin}\` |`), `the Exits section must have a row for ${kind}`);
  }
});

test('the config skill answers what smoke agents got wrong about routes, hooks and fan-out', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  const section = (name: string) => text.split(`\n## ${name}`)[1]?.split('\n## ')[0] ?? '';
  const keys = section('Where keys go');
  assert.ok(keys.includes('edit them where they already are'), 'feature bindings stay where an existing config has them');
  assert.ok(keys.includes('a new `pipelines:` block can sit beside them'), 'a new pipelines block may sit beside top-level bindings');
  assert.ok(
    section('Recipes').includes('`after: implement` and `before: review` both place a node between implement and review'),
    'the hook recipe must say before/after of neighbouring stages are the same place',
  );
  const routers = section('Routers');
  assert.ok(routers.includes('A matching `routes:` rule skips the pick-pipeline gate'), 'label routes never stop at the gate');
  assert.ok(routers.includes("`confirm` only covers the agent's pick"), 'confirm is about the agent only');
  const fanOut = section('Fan-out');
  assert.ok(fanOut.includes('Put `fan_out:` on a pipeline of its own'), 'fan_out goes on a named pipeline');
  assert.ok(fanOut.includes('routes:'), 'fan-out must say how a router sends big tickets there');
  assert.ok(fanOut.includes('slice runs (fan-out of implement, at most 3 at a time):'), 'fan-out must show the validate block for slice runs');
  assert.ok(
    fanOut.includes('the fanned stage cannot be one that loops (`review`, or a stage with `max_rounds`)'),
    'fan-out must say a looping stage cannot be the fanned stage',
  );
  assert.ok(
    text.includes('max_rounds_ceiling caps every loop (review, any stage with max_rounds, on_fail.max_rounds)'),
    'max_rounds_ceiling caps every loop, not only review',
  );
});

test('the config skill says which pipelines triggers need', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  const triggers = text.split('\n## Triggers')[1]?.split('\n## ')[0] ?? '';
  for (const name of ['review-pr', 'fix-ci']) {
    const example = triggers.split(`  ${name}:\n`)[1]?.split(/\n {2}\S/)[0] ?? '';
    assert.ok(example.includes('ticket: none'), `the ${name} example must set ticket: none`);
  }
  assert.ok(
    triggers.includes('`pr_opened`, `dependabot` and `check_failed` start runs without a ticket, so they need `ticket: none` or `optional`'),
    'the Triggers section must say PR and check triggers need a ticketless pipeline',
  );
  assert.ok(triggers.includes('only within the last 7 days'), 'a schedule makes up its latest missed time only within 7 days');
  assert.ok(
    triggers.includes(
      'each time it starts, its first poll of a `pr_opened`, `dependabot` or `check_failed` trigger records what is already open or failed (including what appeared while it was stopped)',
    ),
    'a new or restarted watcher does not backfill PR and check triggers',
  );
  assert.ok(triggers.includes('A run you deleted is not started again'), 'deleted runs are not refired');
});

test('the config skill is right about outputs, names and the feature pipeline', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  const section = (name: string) => text.split(`\n## ${name}`)[1]?.split('\n## ')[0] ?? '';
  const pipelines = section('Pipelines');
  assert.ok(
    pipelines.includes('a stage left out needs none, except groom, plan, implement and review, which keep their feature outputs unless listed'),
    'stages named like feature stages keep their contracts',
  );
  assert.ok(pipelines.includes('Names start with a lower-case letter'), 'pipeline names start with a letter');
  assert.ok(pipelines.includes('at most 32 characters'), 'input names are at most 32 characters');
  assert.ok(pipelines.includes('`all`, `before-all` and `after-all` are reserved'), 'reserved stage names');
  assert.ok(section('Exits').includes('must be declared with `required: true`'), 'exit inputs must be required');
  const ddAlert = pipelines.split('  dd-alert:\n')[1]?.split('\n```')[0] ?? '';
  assert.ok(ddAlert.includes('ticket: none'), 'the dd-alert example runs without a ticket, as in the template');
  const cannot = section('What the config cannot do');
  assert.ok(
    cannot.includes('a `feature` with its own `stages` gets no default intake or exit binding'),
    'a redefined feature binds every stage itself',
  );
  const routers = section('Routers');
  assert.ok(
    routers.includes('takes required inputs a <router|next> cannot pass; make them optional or route elsewhere'),
    'route and next targets with required inputs are refused',
  );
  assert.ok(
    routers.includes('the router ignores a `pipeline:<name>` label or `/percolator run <name>` comment'),
    'routers ignore names they cannot run',
  );
  assert.ok(routers.includes('`next` may not lead back'), 'next cycles are refused');
});

test('the percolator-config skill frontmatter is valid YAML', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  const block = text.slice('---\n'.length, text.indexOf('\n---\n'));
  const fm = parse(block);
  assert.equal(fm.name, 'percolator-config');
  assert.ok(fm.description.startsWith('Use when the user wants to create or modify a Percolator config (perc):'));
});

test('the config skill covers gates that tick findings and github.pr_reply', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  for (const key of ['findings:', 'show:', 'ticked:', 'noted:', 'verify_only:', 'github.pr_reply', 'resolve: true', 'pr_diff', '/percolator fix']) {
    assert.ok(text.includes(key), `the skill must cover ${key}`);
  }
});

test('#103: the config skill says a prompt carries the method the stage contract no longer gives', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  for (const rule of [
    'The stage contract Percolator writes carries only facts and formats',
    'a review prompt must say what to review, against what, and how a granted or verify round checks',
    'End each question you escalate with "Recommended: <your recommendation>".',
    '{{reviewed_head}}',
    // perc init's review prompt reviews the whole branch diff in every round: it does not scope later rounds
    "`perc init`'s config does all of this except scoping later rounds with `{{reviewed_head}}`, which is optional; copy its wording.",
  ]) {
    assert.ok(text.includes(rule), `the skill must say: ${rule}`);
  }
  assert.ok(!text.includes("`perc init`'s config does all of this;"), "the skill must not say perc init's config scopes later rounds");
});

test('#103: the {{reviewed_head}} advice gives the round-1 fallback, in the skill and the docs', async () => {
  // the prompt renders the same in every round: alone, `git diff {{reviewed_head}}...HEAD` is an empty diff in round 1
  const fallback = 'if no commit is given there (round 1), review git diff {{base}}...HEAD';
  for (const file of [path.join('skills', 'percolator-config', 'SKILL.md'), path.join('docs', 'configuration.md')]) {
    const text = await fs.readFile(path.join(ROOT, file), 'utf8');
    assert.ok(text.includes(fallback), `${file} must say: ${fallback}`);
  }
});

test('the config skill can configure stacked PRs on gh stack', async () => {
  const text = await fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');
  const stack = text.split('\n## Stacked PRs')[1]?.split('\n## ')[0];
  assert.ok(stack !== undefined, 'skill must have a "Stacked PRs" section');
  for (const key of ['outputs: { plan: [layers] }', 'layers.md', 'layers: each', 'layers: top', 'max_prs:', 'layer-checks:', 'acceptance:', '{layer}', 'gh extension install github/gh-stack', '0.3.0', 'perc watch']) {
    assert.ok(stack.includes(key), `the Stacked PRs section must cover ${key}`);
  }
  assert.doesNotMatch(stack, /stack\.md|commit: <sha>|onto-base/, 'the section must not describe the old stack.md cutting');
  assert.doesNotMatch(stack, /lowest changed/, 'a restack checks every open layer, not from the lowest changed one up');
});

/** sha256 of the skill text and stub template per skill version; a change to either needs a bump and a new entry. */
const SKILL_TEXT: Record<string, string> = {
  '1.0.0': '17de25059aa949cf699ab5db27e4f4c315f36f3e22f52cff0dec50c931f44dde',
  '1.0.1': 'e6d8f772f773058905cc710b1e8d74ef7ae5aff349f803f711b9888898341569',
  '1.0.2': '0714aa0494fac0de3df9ddcbfdae90bdf2f895670530481e221bd73a2edc2f44',
};

/** sha256 hex of the skill text, line endings as LF and the frontmatter's version line left out, followed by the rendered stub template. */
function skillTextHash(text: string, stub = shippedStub()): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n').replace(/^version: .*\n/m, '')).update(stub.replace(/\r\n/g, '\n')).digest('hex');
}

/** The guard's failure message, or `undefined` when the text and stub template match the hash pinned for the skill's version. */
function checkSkillVersion(text: string, pins: Record<string, string>, stub = shippedStub()): string | undefined {
  const hash = skillTextHash(text, stub);
  if (pins[skillVersion(text, 'SKILL.md')] === hash) return undefined;
  return `skills/percolator-config/SKILL.md or the stub template (stubText in src/skill/install.ts) changed without a version bump: raise version: in the skill's frontmatter and add the new version's hash to SKILL_TEXT in tests/skills.test.ts (got ${hash})`;
}

/** The stub template rendered with fixed inputs, so a change to its wording changes the hash. */
const shippedStub = () => stubText({ name: 'n', description: 'd' }, '0.0.0');

const shippedSkill = () => fs.readFile(path.join(ROOT, 'skills', 'percolator-config', 'SKILL.md'), 'utf8');

test('the skill text matches the hash pinned for its version', async () => {
  const text = await shippedSkill();
  assert.equal(checkSkillVersion(text, SKILL_TEXT), undefined, checkSkillVersion(text, SKILL_TEXT));
});

test('an edit without a version bump fails and says to bump the skill version', async () => {
  const pins = { ...SKILL_TEXT, '1.0.2': skillTextHash(await shippedSkill()) };
  assert.match(checkSkillVersion(`${await shippedSkill()}\nextra\n`, pins) ?? '', /changed without a version bump: raise version: in the skill's frontmatter/);
});

test('a bump with its pinned hash passes', async () => {
  const t = `${(await shippedSkill()).replace('version: 1.0.2', 'version: 1.0.3')}\nextra\n`;
  assert.equal(checkSkillVersion(t, { ...SKILL_TEXT, '1.0.3': skillTextHash(t) }), undefined);
});

test('a stub template change without a version bump fails and names the stub template', async () => {
  const shipped = await shippedSkill();
  const variantStub = `${shippedStub()}\nreworded\n`;
  assert.match(checkSkillVersion(shipped, SKILL_TEXT, variantStub) ?? '', /SKILL\.md or the stub template \(stubText in src\/skill\/install\.ts\) changed without a version bump/);
});

test('the hash ignores CRLF and the version line', async () => {
  const shipped = await shippedSkill();
  assert.equal(skillTextHash(shipped.replace(/\n/g, '\r\n')), skillTextHash(shipped));
  assert.equal(skillTextHash(shipped, shippedStub().replace(/\n/g, '\r\n')), skillTextHash(shipped));
  assert.equal(skillTextHash(shipped.replace(/^version: .*$/m, 'version: 9.9.9')), skillTextHash(shipped));
});

test('the current version is the highest pinned', async () => {
  const current = skillVersion(await shippedSkill(), 'SKILL.md');
  for (const k of Object.keys(SKILL_TEXT)) assert.ok(versionAtLeast(current, k), `${k} is pinned but the skill is at ${current}`);
});
