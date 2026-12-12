import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkGlobalStages, checkPipelines, defaultPipeline, pickPipeline, pipelineSpecs, stackPipelines } from '../../src/config/pipelines.ts';
import type { PipelineSpec } from '../../src/config/pipelines.ts';
import { mergePipelines } from '../../src/graph/merge.ts';
import { UserConfigSchema } from '../../src/config/schema.ts';

const where = { file: 'c.yaml', line: 7 };

const spec = (name: string, over: Partial<PipelineSpec> = {}): PipelineSpec => ({
  name,
  stages: ['intake', 'deliver'],
  ticket: 'required',
  inputs: {},
  default: false,
  ...over,
});

const specs = (...list: PipelineSpec[]): Record<string, PipelineSpec> => Object.fromEntries(list.map((s) => [s.name, s]));

test('defaultPipeline picks the one marked default', () => {
  assert.equal(defaultPipeline(specs(spec('feature'), spec('hotfix', { default: true })), 'work', where), 'hotfix');
});

test('two defaults are refused', () => {
  assert.throws(() => defaultPipeline(specs(spec('a', { default: true }), spec('b', { default: true })), 'work', where), {
    name: 'ConfigError',
    message: 'c.yaml:7: profile "work" marks more than one default pipeline (a, b); keep default: true on one',
  });
});

test('feature is the default when none is marked', () => {
  assert.equal(defaultPipeline(specs(spec('feature'), spec('hotfix')), 'work', where), 'feature');
});

test('no default and no feature pipeline is refused', () => {
  assert.throws(() => defaultPipeline(specs(spec('hotfix')), 'work', where), {
    name: 'ConfigError',
    message: 'c.yaml:7: profile "work" has no default pipeline; mark one with default: true',
  });
});

test('unknown pipeline lists the profile\'s pipelines', () => {
  assert.throws(() => pickPipeline(specs(spec('feature'), spec('hotfix')), 'nope', 'default', where), {
    name: 'ConfigError',
    message: 'c.yaml:7: unknown pipeline "nope" in profile "default" (pipelines: feature, hotfix); pass one of those to --pipeline',
  });
});

test('pickPipeline returns the named pipeline, or the default without a name', () => {
  const s = specs(spec('feature'), spec('hotfix'));
  assert.equal(pickPipeline(s, 'hotfix', 'work', where).name, 'hotfix');
  assert.equal(pickPipeline(s, undefined, 'work', where).name, 'feature');
});

test('pipelineSpecs fills header defaults and marks the default pipeline', () => {
  const merged = mergePipelines([
    {
      source: 'profile:work',
      fragment: {
        bindings: { intake: { builtin: 'github.intake' } },
        pipelines: {
          hotfix: { stages: ['intake', 'implement', 'deliver'], inputs: { why: { required: true, description: 'reason' } } },
        },
      },
    },
  ]);
  const s = pipelineSpecs(merged, 'work', where);
  assert.deepEqual(Object.keys(s), ['feature', 'hotfix']);
  assert.deepEqual(s.hotfix, {
    name: 'hotfix',
    stages: ['intake', 'implement', 'deliver'],
    inputs: { why: { required: true, description: 'reason' } },
    ticket: 'required',
    default: false,
  });
  assert.equal(s.feature!.default, true);
  assert.equal(s.feature!.exit, 'pr');
  assert.deepEqual(s.feature!.inputs, {});
});

test('pipelineSpecs leaves feature out when it has no bindings and is not defined', () => {
  const merged = mergePipelines([
    { source: 'profile:work', fragment: { pipelines: { alert: { default: true, stages: ['intake', 'deliver'], ticket: 'none' } } } },
  ]);
  const s = pipelineSpecs(merged, 'work', where);
  assert.deepEqual(Object.keys(s), ['alert']);
  assert.equal(s.alert!.ticket, 'none');
  assert.equal(s.alert!.default, true);
});

test('pipelineSpecs lists feature when it is defined under pipelines', () => {
  const merged = mergePipelines([
    { source: 'profile:work', locator: { file: 'c.yaml', lines: {} }, fragment: { pipelines: { feature: { description: 'the usual' }, alert: { stages: ['intake', 'deliver'] } } } },
  ]);
  assert.deepEqual(Object.keys(pipelineSpecs(merged, 'work', where)), ['feature', 'alert']);
});

test('a top-level require_skills stage must belong to some pipeline of the profile', () => {
  const locator = { file: 'c.yaml', lines: { 'profiles.work.rules.require_skills.1.stage': 9 }, prefix: 'profiles.work' };
  const merged = mergePipelines([
    {
      source: 'profile:work',
      locator,
      fragment: {
        bindings: { intake: { builtin: 'github.intake' } },
        rules: {
          require_skills: [
            { stage: 'triage', skills: ['a'] },
            { stage: 'tirage', skills: ['a'] },
            { stage: '*', skills: ['a'] },
          ],
        },
        pipelines: {
          alert: { stages: ['intake', 'triage', 'deliver'], rules: { require_skills: [{ stage: 'nowhere', skills: ['a'] }] } },
        },
      },
    },
  ]);
  assert.deepEqual(checkGlobalStages(merged, pipelineSpecs(merged, 'work', where), 'work'), [
    {
      rule: 'require_skills',
      source: 'profile:work',
      target: 'rules.require_skills.1',
      message: 'names stage "tirage", which no pipeline in profile "work" has; use one of their stages or *',
      where: { file: 'c.yaml', line: 9, path: 'profiles.work.rules.require_skills.1.stage' },
    },
  ]);
});

test('a top-level required_nodes entry that concerns no pipeline of the profile is reported once', () => {
  const locator = {
    file: 'c.yaml',
    lines: { 'profiles.work.rules.required_nodes.1.after': 9, 'profiles.work.rules.required_nodes.2.after': 10 },
    prefix: 'profiles.work',
  };
  const merged = mergePipelines([
    {
      source: 'profile:work',
      locator,
      fragment: {
        rules: {
          required_nodes: [
            { name: 'audit', after: 'triage' },
            { name: 'approve-groom', after: 'groom' },
            { name: 'scan', after: 'tirage' },
          ],
        },
        pipelines: { alert: { stages: ['intake', 'triage', 'deliver'], exit: 'comment', default: true } },
      },
    },
  ]);
  assert.deepEqual(
    checkGlobalStages(merged, pipelineSpecs(merged, 'work', where), 'work').map((v) => [v.target, v.message, v.where]),
    [
      [
        'rules.required_nodes.1',
        'names stage "groom", which no pipeline in profile "work" has; use one of their stages or all',
        { file: 'c.yaml', line: 9, path: 'profiles.work.rules.required_nodes.1.after' },
      ],
      [
        'rules.required_nodes.2',
        'names stage "tirage", which no pipeline in profile "work" has; use one of their stages or all',
        { file: 'c.yaml', line: 10, path: 'profiles.work.rules.required_nodes.2.after' },
      ],
    ],
  );
});

// cross-pipeline checks: a profile `work` at c.yaml, its pipeline keys indexed at known lines
const lines: Record<string, number> = {
  'profiles.work.pipelines': 3,
  'profiles.work.pipelines.triage': 4,
  'profiles.work.pipelines.triage.ticket': 5,
  'profiles.work.pipelines.triage.routes.0.to': 6,
  'profiles.work.pipelines.triage.routes.1.to': 7,
  'profiles.work.pipelines.triage.choose.from.0': 8,
  'profiles.work.pipelines.triage.choose.from.1': 9,
  'profiles.work.pipelines.triage.fallback': 10,
  'profiles.work.pipelines.split': 11,
  'profiles.work.pipelines.split.next': 12,
  'profiles.work.pipelines.nightly': 13,
  'profiles.work.pipelines.nightly.triggers.0': 14,
  'profiles.work.pipelines.nightly.triggers.1': 15,
  'profiles.work.pipelines.nightly.triggers.1.schedule': 16,
  'profiles.work.pipelines.nightly.triggers.1.timezone': 17,
  'profiles.work.pipelines.nightly.triggers.1.inputs': 18,
  'profiles.work.pipelines.triage.stack': 20,
  'profiles.work.pipelines.epic.stack': 21,
  'profiles.work.pipelines.docs.stack': 22,
  'profiles.work.pipelines.x.stack': 23,
  'profiles.work.pipelines.feature.stack.on.merged': 24,
  'profiles.work.pipelines.feature.stack.on.updated': 25,
  'profiles.work.pipelines.hotfix.triggers.0': 26,
  'profiles.work.pipelines.x.outputs': 27,
};
const layer = (pipelines: Record<string, unknown>, withFeature = true) =>
  mergePipelines([
    {
      source: 'profile:work',
      locator: { file: 'c.yaml', lines, prefix: 'profiles.work' },
      fragment: { ...(withFeature ? { bindings: { intake: { builtin: 'github.intake' } } } : {}), pipelines: pipelines as never },
    },
  ]);
const profileWith = (pipelines: Record<string, unknown>) =>
  layer({
    hotfix: { description: 'fix a bug fast', stages: ['intake', 'implement', 'deliver'], exit: 'pr' },
    alert: { stages: ['intake', 'deliver'], exit: 'pr', ticket: 'none' },
    ...pipelines,
  });
const triage = (over: Record<string, unknown> = {}) => ({ triage: { router: true, stages: ['intake', 'route'], ...over } });
const check = (merged: ReturnType<typeof mergePipelines>) => checkPipelines(merged, pipelineSpecs(merged, 'work', where), 'work');
const known = '(pipelines: feature, hotfix, alert, triage); use one of those';

test('a valid router passes the cross-pipeline checks', () => {
  assert.doesNotThrow(() =>
    check(profileWith(triage({ routes: [{ label: 'bug', to: 'hotfix' }], choose: { agent: 'claude', from: ['hotfix', 'feature'] }, fallback: 'feature' }))),
  );
});

test('a route to an unknown pipeline is refused at its to', () => {
  assert.throws(() => check(profileWith(triage({ routes: [{ label: 'bug', to: 'hotfix' }, { label: 'x', to: 'nope' }] }))), {
    name: 'ConfigError',
    message: `c.yaml:7: profiles.work.pipelines.triage.routes.1.to: route to "nope" names no pipeline in profile "work" ${known}`,
  });
});

test('choose.from naming an unknown pipeline is refused at its entry', () => {
  assert.throws(() => check(profileWith(triage({ choose: { agent: 'claude', from: ['hotfix', 'hotfx'] } }))), {
    message: `c.yaml:9: profiles.work.pipelines.triage.choose.from.1: route to "hotfx" names no pipeline in profile "work" ${known}`,
  });
});

test('a fallback naming an unknown pipeline is refused at fallback', () => {
  assert.throws(() => check(profileWith(triage({ fallback: 'nope' }))), {
    message: `c.yaml:10: profiles.work.pipelines.triage.fallback: route to "nope" names no pipeline in profile "work" ${known}`,
  });
});

test('a router cannot route to a router', () => {
  assert.throws(
    () => check(profileWith({ ...triage({ routes: [{ label: 'bug', to: 'inner' }] }), inner: { router: true, stages: ['intake', 'route'] } })),
    {
      message:
        'c.yaml:6: profiles.work.pipelines.triage.routes.0.to: router "triage" cannot route to router "inner"; route to a pipeline that does the work',
    },
  );
});

test('a router cannot route to itself', () => {
  assert.throws(() => check(profileWith(triage({ fallback: 'triage' }))), {
    message:
      'c.yaml:10: profiles.work.pipelines.triage.fallback: router "triage" cannot route to router "triage"; route to a pipeline that does the work',
  });
});

test('a router cannot route to a pipeline with ticket: none', () => {
  assert.throws(() => check(profileWith(triage({ choose: { agent: 'claude', from: ['alert'] } }))), {
    message:
      'c.yaml:8: profiles.work.pipelines.triage.choose.from.0: router "triage" routes tickets, but pipeline "alert" has ticket: none; route to a pipeline that takes a ticket',
  });
});

test('a router needs ticket: required', () => {
  assert.throws(() => check(profileWith(triage({ ticket: 'optional' }))), {
    message:
      'c.yaml:5: profiles.work.pipelines.triage.ticket: router "triage" hands its ticket to another pipeline, so it needs one; set ticket: required or remove ticket',
  });
});

test("a router's fallback defaults to the profile default", () => {
  const merged = profileWith({ ...triage(), hotfix: { default: true, stages: ['intake', 'implement', 'deliver'], exit: 'pr' } });
  assert.equal(pipelineSpecs(merged, 'work', where).triage!.fallback, 'hotfix');
});

test("a router's fallback defaults to feature when the profile default is the router", () => {
  const s = pipelineSpecs(profileWith(triage({ default: true })), 'work', where);
  assert.equal(s.triage!.fallback, 'feature');
  assert.equal(s.hotfix!.fallback, undefined);
});

test('a default router with no feature pipeline needs a fallback', () => {
  const merged = layer({ ...triage({ default: true }), hotfix: { stages: ['intake', 'deliver'], exit: 'pr' } }, false);
  assert.throws(() => check(merged), {
    message:
      'c.yaml:4: profiles.work.pipelines.triage: router "triage" has no fallback: the profile default "triage" is a router and there is no feature pipeline; set fallback to a pipeline that does the work',
  });
});

test('a defaulted fallback is checked like a written one', () => {
  const merged = profileWith({ ...triage(), alert: { default: true, stages: ['intake', 'deliver'], exit: 'pr', ticket: 'none' } });
  assert.throws(() => check(merged), {
    message:
      'c.yaml:4: profiles.work.pipelines.triage: router "triage" routes tickets, but pipeline "alert" has ticket: none; route to a pipeline that takes a ticket',
  });
});

const split = (over: Record<string, unknown>) => ({ split: { stages: ['intake', 'plan', 'deliver'], next: 'hotfix', ...over } });

test('next requires an issue exit', () => {
  assert.throws(() => check(profileWith(split({ exit: 'pr' }))), {
    name: 'ConfigError',
    message: 'c.yaml:12: profiles.work.pipelines.split.next: next only applies to an issue exit; remove it or set exit: issue',
  });
});

test('next is accepted on an issue exit, written or implied by the binding', () => {
  assert.doesNotThrow(() => check(profileWith(split({ exit: 'issue' }))));
  assert.doesNotThrow(() => check(profileWith(split({ bindings: { deliver: { builtin: 'github.open_issues' } } }))));
});

test('next needs an issue exit somewhere in the tail', () => {
  const tail = (open: string) => ({
    stages: ['intake', 'plan', 'open', 'done'],
    bindings: { open: { when: { output: 'issues' }, builtin: open }, done: { builtin: 'percolator.report' } },
  });
  assert.doesNotThrow(() => check(profileWith(split(tail('github.open_issues')))));
  assert.throws(() => check(profileWith(split(tail('github.open_pr')))), {
    name: 'ConfigError',
    message: 'c.yaml:12: profiles.work.pipelines.split.next: next only applies to an issue exit; remove it, or add an issue exit to the tail',
  });
});

test('next may name a router', () => {
  assert.doesNotThrow(() => check(profileWith({ ...triage(), ...split({ exit: 'issue', next: 'triage' }) })));
});

test('next must name a pipeline of the profile', () => {
  assert.throws(() => check(profileWith(split({ exit: 'issue', next: 'nope' }))), {
    message: `c.yaml:12: profiles.work.pipelines.split.next: route to "nope" names no pipeline in profile "work" (pipelines: feature, hotfix, alert, split); use one of those`,
  });
});

test('next must name a pipeline that takes a ticket', () => {
  assert.throws(() => check(profileWith(split({ exit: 'issue', next: 'alert' }))), {
    message:
      'c.yaml:12: profiles.work.pipelines.split.next: pipeline "split" routes tickets, but pipeline "alert" has ticket: none; route to a pipeline that takes a ticket',
  });
});

// triggers: pipeline nightly, its second trigger (index 1) is the one under test
const nightly = (trigger: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  nightly: {
    stages: ['intake', 'deliver'],
    exit: 'none',
    ticket: 'none',
    inputs: { pr: {}, branch: {}, run_url: {}, scope: { required: true } },
    triggers: [{ schedule: '0 3 * * *', inputs: { scope: 'all' } }, trigger],
    ...over,
  },
});
const N = 'profiles.work.pipelines.nightly.triggers.1';

test('a valid trigger list passes the checks', () => {
  assert.doesNotThrow(() =>
    check(profileWith(nightly({ schedule: '30 6 * * 1-5', timezone: 'Europe/London', inputs: { scope: 'deps' } }))),
  );
  // scope optional: only a schedule passes it
  const inputs = { pr: {}, branch: {}, run_url: {}, scope: {} };
  for (const t of [{ pr_opened: true }, { pr_opened: { not_author: ['bot'] } }, { dependabot: true }, { check_failed: { branch: 'main' } }]) {
    assert.doesNotThrow(() => check(profileWith(nightly(t, { inputs }))));
  }
  assert.doesNotThrow(() => check(profileWith(nightly({ label: 'nightly' }, { ticket: 'optional', inputs }))));
});

test('a schedule trigger needs a cron that parses', () => {
  assert.throws(() => check(profileWith(nightly({ schedule: '0 3 * *', inputs: { scope: 'all' } }))), {
    name: 'ConfigError',
    message: `c.yaml:16: ${N}.schedule: cron "0 3 * *": needs 5 fields, got 4; use five fields: minute hour day-of-month month day-of-week`,
  });
});

test('a schedule trigger needs a known time zone', () => {
  assert.throws(() => check(profileWith(nightly({ schedule: '0 3 * * *', timezone: 'Mars/Olympus', inputs: { scope: 'all' } }))), {
    message: `c.yaml:17: ${N}.timezone: timezone "Mars/Olympus" is not known; use an IANA name like Europe/London`,
  });
});

test('a schedule trigger needs a pipeline that runs without a ticket', () => {
  assert.throws(() => check(profileWith(nightly({ schedule: '0 3 * * *', inputs: { scope: 'all' } }, { ticket: 'required', inputs: { scope: {} }, triggers: [{ label: 'x' }, { schedule: '0 3 * * *', inputs: { scope: 'all' } }] }))), {
    message: `c.yaml:15: ${N}: a schedule trigger starts runs without a ticket, but pipeline "nightly" needs one; set ticket: none or optional`,
  });
});

test("a schedule trigger's inputs must fit the pipeline", () => {
  assert.throws(() => check(profileWith(nightly({ schedule: '0 3 * * *' }))), {
    message: `c.yaml:18: ${N}.inputs: schedule trigger: pipeline "nightly" needs input scope; pass --input scope=<value>`,
  });
  assert.throws(() => check(profileWith(nightly({ schedule: '0 3 * * *', inputs: { scope: 'a', nope: 'b' } }))), {
    message: `c.yaml:18: ${N}.inputs: schedule trigger: pipeline "nightly" has no input "nope" (inputs: pr, branch, run_url, scope); drop it or declare it under pipelines.nightly.inputs`,
  });
});

test('a label trigger needs a pipeline that takes a ticket', () => {
  assert.throws(() => check(profileWith(nightly({ label: 'nightly' }))), {
    message: `c.yaml:15: ${N}: a label trigger starts runs on issues, but pipeline "nightly" has ticket: none; set ticket: required or optional`,
  });
});

test('pr_opened and dependabot triggers need input pr', () => {
  const inputs = { branch: {}, run_url: {}, scope: { required: true } };
  assert.throws(() => check(profileWith(nightly({ pr_opened: true }, { inputs }))), {
    message: `c.yaml:15: ${N}: trigger pr_opened passes input pr; declare it under pipelines.nightly.inputs`,
  });
  assert.throws(() => check(profileWith(nightly({ dependabot: true }, { inputs }))), {
    message: `c.yaml:15: ${N}: trigger dependabot passes input pr; declare it under pipelines.nightly.inputs`,
  });
});

test('a check_failed trigger needs inputs branch and run_url', () => {
  assert.throws(() => check(profileWith(nightly({ check_failed: { branch: 'main' } }, { inputs: { branch: {}, scope: { required: true } } }))), {
    message: `c.yaml:15: ${N}: trigger check_failed passes inputs branch and run_url; declare them under pipelines.nightly.inputs`,
  });
});

test('pr_opened, dependabot and check_failed triggers need a pipeline that runs without a ticket', () => {
  const inputs = { pr: {}, branch: {}, run_url: {} };
  for (const [t, kind] of [
    [{ pr_opened: true }, 'pr_opened'],
    [{ dependabot: true }, 'dependabot'],
    [{ check_failed: { branch: 'main' } }, 'check_failed'],
  ] as const) {
    assert.throws(() => check(profileWith(nightly(t, { inputs, ticket: 'required', triggers: [{ label: 'x' }, t] }))), {
      message: `c.yaml:15: ${N}: a ${kind} trigger starts runs without a ticket; set ticket: none or ticket: optional`,
    });
  }
});

test('a trigger is refused when the pipeline needs an input it does not pass', () => {
  assert.throws(() => check(profileWith(nightly({ pr_opened: true }))), {
    message: `c.yaml:15: ${N}: a pr_opened trigger passes only input pr, but pipeline "nightly" needs input scope; make it optional or drop the trigger`,
  });
  assert.throws(() => check(profileWith(nightly({ check_failed: { branch: 'main' } }))), {
    message: `c.yaml:15: ${N}: a check_failed trigger passes only inputs branch and run_url, but pipeline "nightly" needs input scope; make it optional or drop the trigger`,
  });
  assert.throws(() => check(profileWith(nightly({ label: 'nightly' }, { ticket: 'optional' }))), {
    message: `c.yaml:15: ${N}: a label trigger passes no inputs, but pipeline "nightly" needs input scope; make it optional or drop the trigger`,
  });
});

const needsNote = { hotfix: { stages: ['intake', 'implement', 'deliver'], exit: 'pr', inputs: { note: { required: true } } } };

test('next cannot name a pipeline with required inputs', () => {
  assert.throws(() => check(profileWith({ ...needsNote, ...split({ exit: 'issue' }) })), {
    message:
      'c.yaml:12: profiles.work.pipelines.split.next: pipeline "hotfix" takes required inputs a next cannot pass; make them optional or route elsewhere',
  });
});

test('a router cannot route to a pipeline with required inputs', () => {
  assert.throws(() => check(profileWith({ ...needsNote, ...triage({ routes: [{ label: 'bug', to: 'hotfix' }] }) })), {
    message:
      'c.yaml:6: profiles.work.pipelines.triage.routes.0.to: pipeline "hotfix" takes required inputs a router cannot pass; make them optional or route elsewhere',
  });
});

test('next cannot name its own pipeline', () => {
  assert.throws(() => check(profileWith(split({ exit: 'issue', next: 'split' }))), {
    message: 'c.yaml:12: profiles.work.pipelines.split.next: next of pipeline "split" leads back to it (split → split); remove next from one of them',
  });
});

test('next cannot form a cycle', () => {
  assert.throws(() => check(profileWith({ ...split({ exit: 'issue', next: 'other' }), other: { stages: ['intake', 'deliver'], exit: 'issue', next: 'split' } })), {
    message:
      'c.yaml:12: profiles.work.pipelines.split.next: next of pipeline "split" leads back to it (split → other → split); remove next from one of them',
  });
});

// stack: one run's layers opened as stacked PRs
/** plan writes layers.md: what feature's stack needs */
const LAYERED = { outputs: { plan: ['layers'] } };
const stacker = (over: Record<string, unknown> = {}) => ({
  x: { stages: ['intake', 'plan', 'implement', 'deliver'], exit: 'pr', ...LAYERED, stack: {}, ...over },
});
const restack = (over: Record<string, unknown> = {}) => ({
  'stack-restack': { stages: ['intake', 'deliver'], exit: 'none', inputs: { pr: { required: true } }, ...over },
});
const SP = 'profiles.work.pipelines';

test('stack on a router is refused', () => {
  assert.throws(() => check(profileWith(triage({ stack: {} }))), {
    name: 'ConfigError',
    message: `c.yaml:20: ${SP}.triage.stack: stack: router "triage" cannot stack PRs: a router hands its ticket on; remove stack`,
  });
});

test('stack with fan_out is refused', () => {
  const epic = { epic: { stages: ['intake', 'plan', 'implement', 'deliver'], exit: 'pr', stack: {}, fan_out: { stage: 'implement', slices: { from: 'plan', output: 'slices' } } } };
  assert.throws(() => check(profileWith(epic)), {
    message: `c.yaml:21: ${SP}.epic.stack: pipeline "epic" cannot set both stack and fan_out; remove one`,
  });
});

test('stack with no stage that writes layers is refused at stack', () => {
  assert.throws(() => check(profileWith(stacker({ outputs: { plan: ['plan'] } }))), {
    message: `c.yaml:23: ${SP}.x.stack: stack: pipeline "x" has no stage that writes layers; add layers to one stage's outputs (for example outputs: { plan: [layers] })`,
  });
});

test('stack with two stages that write layers is refused at outputs', () => {
  assert.throws(() => check(profileWith(stacker({ outputs: { plan: ['layers'], implement: ['summary', 'layers'] } }))), {
    message: `c.yaml:27: ${SP}.x.outputs: stack: pipeline "x" lists layers in both plan and implement; keep it in one`,
  });
});

test('stack with no stage between the layers stage and the exit is refused at stack', () => {
  const tail = {
    exit: undefined,
    stages: ['intake', 'plan', 'implement', 'note', 'deliver'],
    outputs: { implement: ['layers'] },
    bindings: { note: { builtin: 'github.open_pr' }, deliver: { builtin: 'github.open_pr' } },
  };
  for (const over of [{ outputs: { implement: ['layers'] } }, tail]) {
    assert.throws(() => check(profileWith(stacker(over))), {
      message: `c.yaml:23: ${SP}.x.stack: stack: pipeline "x" needs a stage after implement to build the layers; add one before the exit`,
    });
  }
});

test('a bugfix pipeline stacks from the stage that writes layers', () => {
  const bugfix = { bugfix: { stages: ['intake', 'diagnose', 'fix', 'review', 'deliver'], exit: 'pr', outputs: { diagnose: ['diagnosis', 'layers'] }, stack: {} } };
  assert.doesNotThrow(() => check(profileWith(bugfix)));
});

test('stack needs a pr exit', () => {
  assert.throws(() => check(profileWith(stacker({ exit: 'comment' }))), {
    message: `c.yaml:23: ${SP}.x.stack: stack: needs a pr exit, but pipeline "x" ends in comment; end it with { builtin: github.open_pr } or remove stack`,
  });
});

test('stack needs every exit of its tail to open the stack', () => {
  const tail = {
    exit: undefined,
    stages: ['intake', 'plan', 'implement', 'note', 'deliver'],
    bindings: { note: { when: { output: 'comment' }, builtin: 'github.comment' }, deliver: { builtin: 'github.open_pr' } },
  };
  assert.throws(() => check(profileWith(stacker(tail))), {
    message: `c.yaml:23: ${SP}.x.stack: stack: needs a pr exit, but pipeline "x" ends in comment, pr; a stacking pipeline's exit opens the stack, so end it only with { builtin: github.open_pr } or remove stack`,
  });
});

test('stack on a pipeline without ticket: required is refused', () => {
  for (const ticket of ['none', 'optional']) {
    assert.throws(() => check(profileWith(stacker({ ticket }))), {
      message: `c.yaml:23: ${SP}.x.stack: stack: pipeline "x" has ticket: ${ticket}, but each PR of a stack refers to its ticket; set ticket: required or remove stack`,
    });
  }
});

test('stack.on names an unknown pipeline', () => {
  const feature = { feature: { ...LAYERED, stack: { on: { merged: 'nope' } } } };
  assert.throws(() => check(profileWith({ ...feature, ...restack() })), {
    message: `c.yaml:24: ${SP}.feature.stack.on.merged: stack.on.merged names no pipeline in profile "work" (pipelines: feature, hotfix, alert, stack-restack); use one of those`,
  });
});

test('a stack.on pipeline without input pr is refused', () => {
  const feature = { feature: { ...LAYERED, stack: { on: { merged: 'stack-restack' } } } };
  const text = 'stack.on.merged: pipeline "stack-restack" must take input pr (the stacked pull request); declare pr with required: true under pipelines.stack-restack.inputs';
  for (const inputs of [{}, { pr: {} }]) {
    assert.throws(() => check(profileWith({ ...feature, ...restack({ inputs }) })), {
      message: `c.yaml:24: ${SP}.feature.stack.on.merged: ${text}`,
    });
  }
});

test('a stack.on pipeline that needs an input other than pr is refused', () => {
  const feature = { feature: { ...LAYERED, stack: { on: { merged: 'stack-restack' } } } };
  const inputs = { pr: { required: true }, scope: { required: true } };
  assert.throws(() => check(profileWith({ ...feature, ...restack({ inputs }) })), {
    message: `c.yaml:24: ${SP}.feature.stack.on.merged: stack.on.merged: a stack event passes only input pr, but pipeline "stack-restack" needs input scope; make it optional or name another pipeline`,
  });
});

test('a stack.on pipeline with ticket: none is refused', () => {
  const feature = { feature: { ...LAYERED, stack: { on: { updated: 'stack-restack' } } } };
  assert.throws(() => check(profileWith({ ...feature, ...restack({ ticket: 'none' }) })), {
    message: `c.yaml:25: ${SP}.feature.stack.on.updated: stack.on.updated: pipeline "stack-restack" has ticket: none, but a stack's runs carry its ticket; set ticket: required or remove ticket`,
  });
});

test('a stack trigger needs stack:', () => {
  assert.throws(() => check(profileWith({ hotfix: { stages: ['intake', 'implement', 'deliver'], exit: 'pr', triggers: [{ stack: true }] } })), {
    message: `c.yaml:26: ${SP}.hotfix.triggers.0: a stack trigger follows the stacks of pipeline "hotfix", which has no stack:; add stack: or drop the trigger`,
  });
});

test('a valid stack config passes', () => {
  const feature = { feature: { ...LAYERED, stack: { base: 'develop', on: { merged: 'stack-restack' } }, triggers: [{ stack: true }] } };
  assert.doesNotThrow(() => check(profileWith({ ...feature, ...restack() })));
});

test('stackPipelines lists every pipeline a stack.on names', () => {
  const feature = { feature: { ...LAYERED, stack: { on: { merged: 'stack-restack', updated: 'stack-restack', checks_failed: 'stack-checks' } } } };
  const merged = profileWith({ ...feature, ...restack(), 'stack-checks': { stages: ['intake', 'deliver'], exit: 'none', inputs: { pr: { required: true } } } });
  assert.deepEqual([...stackPipelines(pipelineSpecs(merged, 'work', where))].sort(), ['stack-checks', 'stack-restack']);
  assert.deepEqual([...stackPipelines(pipelineSpecs(profileWith({}), 'work', where))], []);
});

const parsePipeline = (stack: unknown) =>
  UserConfigSchema.safeParse({ version: 1, profiles: { work: { pipelines: { x: { stack } } } } });

test('stack: first_pr other than ready or draft is a schema error naming first_pr', () => {
  const r = parsePipeline({ first_pr: 'maybe' });
  assert.equal(r.success, false);
  assert.ok(r.error!.issues.some((i) => i.path.includes('first_pr')));
  assert.equal(parsePipeline({ first_pr: 'draft', promote: 'auto', base: 'develop' }).success, true);
});

test('stack.max_prs must be an integer of at least 2', () => {
  const r = parsePipeline({ max_prs: 1 });
  assert.equal(r.success, false);
  assert.ok(r.error!.issues.some((i) => i.path.join('.').endsWith('.stack.max_prs')));
  assert.equal(parsePipeline({ max_prs: 2.5 }).success, false);
  assert.equal(parsePipeline({ max_prs: 2 }).success, true);
  assert.equal(parsePipeline({ max_prs: 8 }).success, true);
});

test('stack.on.closed accepts only ask', () => {
  assert.equal(parsePipeline({ on: { closed: 'ask' } }).success, true);
  const r = parsePipeline({ on: { closed: 'stack-restack' } });
  assert.equal(r.success, false);
  assert.ok(r.error!.issues.some((i) => i.path.includes('closed')));
  assert.equal(parsePipeline({ on: { merged: 'a', nope: 'b' } }).success, false);
});
