import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGraph, GraphError } from '../../src/graph/build.ts';
import { mergeLayers, mergePipelines } from '../../src/graph/merge.ts';
import type { Pipeline } from '../../src/config/schema.ts';

/** Pipeline `name`, merged from one profile layer at c.yaml (prefix profiles.default). */
function pipe(p: Pipeline, name = 'x') {
  return mergePipelines([
    { source: 'profile:default', fragment: { pipelines: { [name]: p } }, locator: { file: 'c.yaml', lines: {}, prefix: 'profiles.default' } },
  ])[name]!;
}

function throwsAt(fn: () => unknown, message: string, p: string) {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof GraphError);
    assert.equal(e.message, `c.yaml: ${p}: ${message}`);
    assert.equal(e.path, p);
    return true;
  });
}

const REPRODUCED = { output: 'outcome', is: 'reproduced' };
const BUGFIX: Pipeline = {
  stages: ['intake', 'reproduce', 'fix', 'verify', 'deliver'],
  outputs: { reproduce: ['outcome'] },
  bindings: {
    reproduce: { agent: 'claude' },
    fix: { agent: 'claude', when: REPRODUCED },
    verify: { command: ['t'], on_fail: { back_to: 'fix', max_rounds: 2 } },
  },
  exit: 'pr',
};

test('a when on intake is refused', () => {
  throwsAt(
    () => buildGraph(pipe({ ...BUGFIX, bindings: { ...BUGFIX.bindings, intake: { builtin: 'github.intake', when: { output: 'x' } } } })),
    'stage "intake" cannot have a when: nothing runs before it; remove when',
    'profiles.default.pipelines.x.bindings.intake.when',
  );
});

const EPIC: Pipeline = {
  stages: ['intake', 'plan', 'implement', 'review', 'deliver'],
  outputs: { plan: ['plan'] },
  bindings: { plan: { agent: 'claude' }, implement: { agent: 'claude' }, review: { agent: 'claude' } },
  exit: 'pr',
  fan_out: { stage: 'implement', slices: { from: 'plan', output: 'slices' } },
};

test('a when on the fan-out stage is refused', () => {
  throwsAt(
    () => buildGraph(pipe({ ...EPIC, bindings: { ...EPIC.bindings, implement: { agent: 'claude', when: { output: 'plan' } } } }, 'epic')),
    'stage "implement" cannot have a when: it fans out into slices; remove when',
    'profiles.default.pipelines.epic.bindings.implement.when',
  );
});

test('guards on the steps of a slice build', () => {
  const epic = pipe({ ...EPIC, bindings: { ...EPIC.bindings, review: { agent: 'claude', when: { output: 'slice' } } } }, 'epic');
  assert.deepEqual(buildGraph(epic).steps.map((s) => s.id), ['intake', 'plan', 'implement']);
  const child = buildGraph(epic, undefined, { part: { sliceFrom: 'implement' } });
  assert.deepEqual(child.steps.find((s) => s.id === 'review')!.def.when, { output: 'slice' });
});

test("a guarded hook next to a router's route stage builds", () => {
  const triage = pipe(
    {
      router: true,
      stages: ['intake', 'route'],
      routes: [{ label: 'bug', to: 'hotfix' }],
      fallback: 'feature',
      nodes: { look: { command: ['x'], before: 'route', when: { output: 'ticket' } } },
    },
    'triage',
  );
  assert.deepEqual(buildGraph(triage).steps.map((s) => s.id), ['intake', 'look', 'route.0', 'route.3']);
});

test('a guard on an undeclared input is refused', () => {
  throwsAt(
    () => buildGraph(pipe({ ...BUGFIX, bindings: { ...BUGFIX.bindings, reproduce: { agent: 'claude', when: { not: { input: 'sev', is: 'low' } } } } })),
    'when reads input "sev", which pipeline "x" does not declare; declare it under pipelines.x.inputs',
    'profiles.default.pipelines.x.bindings.reproduce.when',
  );
  const declared = pipe({ ...BUGFIX, inputs: { sev: { required: false } }, bindings: { ...BUGFIX.bindings, fix: { agent: 'claude' }, reproduce: { agent: 'claude', when: { input: 'sev' } } } });
  assert.deepEqual(buildGraph(declared).exits, ['pr']);
});

test('a script command placeholder for an undeclared input is refused', () => {
  const quick: Pipeline = { stages: ['intake', 'fix', 'deliver'], bindings: { fix: { agent: 'claude' } }, exit: 'pr' };
  throwsAt(
    () => buildGraph(pipe({ ...quick, bindings: { fix: { command: ['gh', 'pr', 'view', '--', '{input_pr}'] } } })),
    'command uses {input_pr}, which pipeline "x" does not declare; declare it under pipelines.x.inputs',
    'profiles.default.pipelines.x.bindings.fix.command',
  );
  throwsAt(
    () => buildGraph(pipe({ ...quick, inputs: { pr: { required: true } }, nodes: { lint: { command: ['lint', '--repo={input_repo}'], after: 'fix' } } })),
    'command uses {input_repo}, which pipeline "x" does not declare; declare it under pipelines.x.inputs',
    'profiles.default.pipelines.x.nodes.lint.command',
  );
  const declared = pipe({ ...quick, inputs: { pr: { required: false } }, bindings: { fix: { command: ['gh', 'pr', 'view', '--', '{input_pr}'] } } });
  assert.deepEqual(buildGraph(declared).exits, ['pr']);
});

test('a loop back to a guarded stage needs the same guard', () => {
  throwsAt(
    () => buildGraph(pipe(BUGFIX)),
    'verify loops back to fix, which has a when (output outcome is reproduced); give verify the same when, or loop back elsewhere',
    'profiles.default.pipelines.x.bindings.verify.when',
  );
  const same = pipe({ ...BUGFIX, bindings: { ...BUGFIX.bindings, verify: { ...BUGFIX.bindings!.verify, when: REPRODUCED } as never } });
  assert.deepEqual(buildGraph(same).backEdges.verify?.fromStepId, 'verify');
});

test('the review loop back to a guarded stage needs the same guard on review', () => {
  const p: Pipeline = {
    stages: ['intake', 'reproduce', 'fix', 'review', 'deliver'],
    outputs: { reproduce: ['outcome'] },
    bindings: { reproduce: { agent: 'claude' }, fix: { agent: 'claude', when: REPRODUCED }, review: { agent: 'claude' } },
    exit: 'pr',
  };
  throwsAt(
    () => buildGraph(pipe(p)),
    'review loops back to fix, which has a when (output outcome is reproduced); give review the same when, or loop back elsewhere',
    'profiles.default.pipelines.x.bindings.review.when',
  );
  assert.deepEqual(buildGraph(pipe({ ...p, bindings: { ...p.bindings, review: { agent: 'claude', when: REPRODUCED } } })).loopStages, ['review']);
});

test('a guard on groom asks approve-groom for the same when, like any gate', () => {
  const groomed = (gateWhen?: Record<string, unknown>) =>
    mergeLayers([
      {
        source: 'profile:default',
        fragment: {
          bindings: {
            intake: { builtin: 'github.intake' },
            groom: { agent: 'claude', when: { output: 'ticket' } },
            plan: { agent: 'claude' },
            implement: { agent: 'claude' },
            review: { agent: 'claude' },
            deliver: { builtin: 'github.open_pr' },
          },
          nodes: { 'approve-groom': { kind: 'gate', after: 'groom', ...(gateWhen && { when: gateWhen }) } as never },
        },
        locator: { file: 'c.yaml', lines: {}, prefix: 'profiles.default' },
      },
    ]);
  throwsAt(
    () => buildGraph(groomed()),
    'approve-groom loops back to groom, which has a when (output ticket); give approve-groom the same when, or loop back elsewhere',
    'profiles.default.nodes.approve-groom.when',
  );
  assert.ok(buildGraph(groomed({ output: 'ticket' })).backEdges['approve-groom']);
});

const TAIL: Pipeline = {
  stages: ['intake', 'review', 'post', 'done'],
  inputs: { pr: { required: true } },
  outputs: { review: ['review'] },
  bindings: {
    review: { agent: 'claude', when: { input: 'pr' } },
    post: { builtin: 'github.pr_review' },
    done: { builtin: 'percolator.report', when: { input: 'pr' } },
  },
};

test('only the last exit may be unguarded', () => {
  throwsAt(
    () => buildGraph(pipe(TAIL)),
    'exit "post" has no when but is not the last exit; give it a when or move it last',
    'profiles.default.pipelines.x.bindings.post.when',
  );
});

test('an exit fed only by guarded steps must be guarded', () => {
  const last: Pipeline = { ...TAIL, stages: ['intake', 'review', 'post'], bindings: { review: TAIL.bindings!.review, post: TAIL.bindings!.post } };
  throwsAt(
    () => buildGraph(pipe(last)),
    'exit "post" needs output review, which only the guarded stage "review" writes; give post a when (like review\'s) or put an unguarded exit after it',
    'profiles.default.pipelines.x.bindings.post.when',
  );
  // guarded, with an unguarded exit after it
  const guarded = pipe({ ...TAIL, bindings: { ...TAIL.bindings, post: { builtin: 'github.pr_review', when: { input: 'pr' } }, done: { builtin: 'percolator.report' } } });
  assert.deepEqual(buildGraph(guarded).exitSteps, ['post', 'done']);
  // no stage declares the output
  assert.deepEqual(buildGraph(pipe({ ...last, outputs: {} })).exitSteps, ['post']);
});

test('feature with no guards still builds', () => {
  const g = buildGraph(
    mergeLayers([
      {
        source: 'test',
        fragment: {
          bindings: {
            intake: { agent: 'claude' },
            groom: { agent: 'claude' },
            plan: { agent: 'claude' },
            implement: { agent: 'claude' },
            review: { agent: 'claude' },
            deliver: { builtin: 'github.open_pr' },
          },
        },
      },
    ]),
  );
  assert.deepEqual(g.exitSteps, ['deliver']);
});

// ---- a locked exit cannot be skipped by an exit a later layer adds ----

const LOCKED_DELIVER = { builtin: 'github.open_pr', required: true };
const SKIP_IT = { when: { input: 'skip' }, builtin: 'percolator.report' };

/** Pipeline x: a ground binds `ground`, then a profile lists the stages, declares input skip and binds `profile`. */
function layered(ground: Pipeline['bindings'], profile: Pipeline['bindings']) {
  return mergePipelines([
    { source: 'ground:co', fragment: { pipelines: { x: { bindings: ground } } }, locator: { file: 'g.yaml', lines: { 'pipelines.x.bindings.deliver': 3 } } },
    {
      source: 'profile:default',
      fragment: {
        pipelines: {
          x: { stages: ['intake', 'implement', 'skip-it', 'deliver'], inputs: { skip: { required: false } }, bindings: { implement: { agent: 'claude' }, ...profile } },
        },
      },
      locator: { file: 'c.yaml', lines: { 'profiles.default.pipelines.x.stages': 8 }, prefix: 'profiles.default' },
    },
  ]).x!;
}

test('a later layer cannot put an exit ahead of a locked exit', () => {
  const message =
    'exit "skip-it" runs before "deliver", which g.yaml:3 locked (required: true); a locked exit cannot be skipped by another exit; move skip-it after deliver or remove it';
  for (const skipIt of [SKIP_IT, { ...SKIP_IT, required: true }]) {
    assert.throws(
      () => buildGraph(layered({ deliver: LOCKED_DELIVER }, { 'skip-it': skipIt })),
      (e: unknown) => {
        assert.ok(e instanceof GraphError);
        assert.equal(e.message, `c.yaml:8: profiles.default.pipelines.x.stages: ${message}`);
        assert.equal(e.path, 'profiles.default.pipelines.x.stages');
        return true;
      },
    );
  }
});

test("a later layer's stages cannot put an exit ahead of a locked exit when the lock's layer set no stages", () => {
  assert.throws(
    () => buildGraph(layered({ deliver: LOCKED_DELIVER, 'skip-it': SKIP_IT }, {})),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'c.yaml:8: profiles.default.pipelines.x.stages: exit "skip-it" runs before "deliver", which g.yaml:3 locked (required: true); a locked exit cannot be skipped by another exit; move skip-it after deliver or remove it',
      );
      assert.equal(e.path, 'profiles.default.pipelines.x.stages');
      return true;
    },
  );
});

test('the layer that locks an exit may set stages that put its own guarded exit first', () => {
  const g = buildGraph(
    mergePipelines([
      {
        source: 'ground:co',
        fragment: {
          pipelines: {
            x: {
              stages: ['intake', 'implement', 'skip-it', 'deliver'],
              inputs: { skip: { required: false } },
              bindings: { implement: { agent: 'claude' }, deliver: LOCKED_DELIVER, 'skip-it': SKIP_IT },
            },
          },
        },
        locator: { file: 'g.yaml', lines: { 'pipelines.x.bindings.deliver': 3 } },
      },
      { source: 'profile:default', fragment: { pipelines: { x: { description: 'later' } } } },
    ]).x!,
  );
  assert.deepEqual(g.exitSteps, ['skip-it', 'deliver']);
});

// ---- a later layer cannot reorder stages to skip a locked exit ----

const GROUND_STAGES = ['intake', 'implement', 'skip-it', 'deliver'];

/**
 * Pipeline x: a ground lists `groundStages`, declares input skip and binds a locked deliver and its own
 * skip-it; a profile at c.yaml lists `profileStages`; a last layer at p.yaml only sets a description.
 */
function reordered(groundStages: string[], profileStages: string[], profileBindings: Pipeline['bindings'] = {}) {
  return mergePipelines([
    {
      source: 'ground:co',
      fragment: {
        pipelines: {
          x: {
            stages: groundStages,
            inputs: { skip: { required: false } },
            bindings: { implement: { agent: 'claude' }, deliver: { ...LOCKED_DELIVER, when: { not: { input: 'skip' } } }, 'skip-it': SKIP_IT },
          },
        },
      },
      locator: { file: 'g.yaml', lines: { 'pipelines.x.bindings.deliver': 3 } },
    },
    {
      source: 'profile:default',
      fragment: { pipelines: { x: { stages: profileStages, bindings: profileBindings } } },
      locator: { file: 'c.yaml', lines: { 'profiles.default.pipelines.x.stages': 8 }, prefix: 'profiles.default' },
    },
    {
      source: 'profile:extra',
      fragment: { pipelines: { x: { description: 'later' } } },
      locator: { file: 'p.yaml', lines: { 'pipelines.x.description': 2 } },
    },
  ]).x!;
}

test('a later layer cannot reorder stages to put an exit ahead of a locked exit', () => {
  assert.throws(
    () => buildGraph(reordered(['intake', 'implement', 'deliver', 'skip-it'], GROUND_STAGES)),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'c.yaml:8: profiles.default.pipelines.x.stages: exit "skip-it" runs before "deliver", which g.yaml:3 locked (required: true); a locked exit cannot be skipped by another exit; move skip-it after deliver or remove it',
      );
      assert.equal(e.path, 'profiles.default.pipelines.x.stages');
      return true;
    },
  );
});

test('a later layer may restate the stages of the locked exit\'s layer', () => {
  const g = buildGraph(reordered(GROUND_STAGES, GROUND_STAGES));
  assert.deepEqual(g.exitSteps, ['skip-it', 'deliver']);
});

// ---- a later layer cannot leave a locked binding's stage out of stages (#71) ----

/** Pipeline x: a ground lists its stages and binds `ground`; a profile at c.yaml lists `profileStages` and binds `profile`. */
function dropped(ground: Pipeline['bindings'], profileStages: string[], profile: Pipeline['bindings']) {
  return mergePipelines([
    {
      source: 'ground:co',
      fragment: { pipelines: { x: { stages: ['intake', 'implement', 'review', 'deliver'], bindings: { implement: { agent: 'claude' }, review: { agent: 'claude' }, ...ground } } } },
      locator: { file: 'g.yaml', lines: { 'pipelines.x.bindings.deliver': 3, 'pipelines.x.bindings.review': 4 } },
    },
    {
      source: 'profile:default',
      fragment: { pipelines: { x: { stages: profileStages, bindings: profile } } },
      locator: { file: 'c.yaml', lines: { 'profiles.default.pipelines.x.stages': 8 }, prefix: 'profiles.default' },
    },
  ]).x!;
}

test("a later layer's stages cannot leave out a locked exit's stage and end the pipeline another way", () => {
  assert.throws(
    () => buildGraph(dropped({ deliver: LOCKED_DELIVER }, ['intake', 'implement', 'review', 'done'], { done: { builtin: 'percolator.report' } })),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'c.yaml:8: profiles.default.pipelines.x.stages: leaves out stage "deliver", whose binding g.yaml:3 locked (required: true); keep deliver in stages, or ask the ground\'s owner to change it',
      );
      assert.equal(e.path, 'profiles.default.pipelines.x.stages');
      return true;
    },
  );
});

test("a later layer's stages cannot leave out a locked stage binding's stage", () => {
  assert.throws(
    () => buildGraph(dropped({ review: { agent: 'claude', required: true }, deliver: { builtin: 'github.open_pr' } }, ['intake', 'implement', 'deliver'], {})),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'c.yaml:8: profiles.default.pipelines.x.stages: leaves out stage "review", whose binding g.yaml:4 locked (required: true); keep review in stages, or ask the ground\'s owner to change it',
      );
      assert.equal(e.path, 'profiles.default.pipelines.x.stages');
      return true;
    },
  );
});

test("a later layer's stages cannot leave out the stage a locked node attaches to", () => {
  const merged = mergePipelines([
    {
      source: 'ground:co',
      fragment: {
        pipelines: {
          x: {
            stages: ['intake', 'implement', 'review', 'deliver'],
            bindings: { implement: { agent: 'claude' }, review: { agent: 'claude' }, deliver: { builtin: 'github.open_pr' } },
            nodes: { audit: { agent: 'claude', after: 'review', required: true } },
          },
        },
      },
      locator: { file: 'g.yaml', lines: { 'pipelines.x.nodes.audit': 5 } },
    },
    {
      source: 'profile:default',
      fragment: { pipelines: { x: { stages: ['intake', 'implement', 'deliver'] } } },
      locator: { file: 'c.yaml', lines: { 'profiles.default.pipelines.x.stages': 8 }, prefix: 'profiles.default' },
    },
  ]).x!;
  assert.throws(
    () => buildGraph(merged),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'c.yaml:8: profiles.default.pipelines.x.stages: leaves out stage "review", which node "audit" runs after and g.yaml:5 locked (required: true); keep review in stages, or ask the ground\'s owner to change it',
      );
      assert.equal(e.path, 'profiles.default.pipelines.x.stages');
      return true;
    },
  );
});

test("a later layer's stages cannot leave out a stage a profile locked; the message says to remove that lock", () => {
  const merged = mergePipelines([
    {
      source: 'profile:default',
      fragment: { pipelines: { x: { stages: ['intake', 'implement', 'deliver'], bindings: { implement: { agent: 'claude' }, deliver: LOCKED_DELIVER } } } },
      locator: { file: 'c.yaml', lines: { 'profiles.default.pipelines.x.bindings.deliver': 4 }, prefix: 'profiles.default' },
    },
    {
      source: 'repo',
      fragment: { pipelines: { x: { stages: ['intake', 'implement', 'done'], bindings: { done: { builtin: 'percolator.report' } } } } },
      locator: { file: 'r.yaml', lines: { 'pipelines.x.stages': 2 } },
    },
  ]).x!;
  assert.throws(
    () => buildGraph(merged),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'r.yaml:2: pipelines.x.stages: leaves out stage "deliver", whose binding c.yaml:4 locked (required: true); keep deliver in stages, or remove required: true there',
      );
      return true;
    },
  );
});

test('the layer that locks a binding may leave its stage out of its own stages', () => {
  const merged = mergePipelines([
    {
      source: 'ground:co',
      fragment: { pipelines: { x: { stages: ['intake', 'implement', 'deliver'], bindings: { implement: { agent: 'claude' }, review: { agent: 'claude', required: true }, deliver: { builtin: 'github.open_pr' } } } } },
      locator: { file: 'g.yaml', lines: {} },
    },
  ]).x!;
  assert.deepEqual(buildGraph(merged).stages, ['intake', 'implement', 'deliver']);
});

/** Pipeline x: a ground lists stages without review and locks `ground`, then the repo sets `repoStages`. */
function unlisted(ground: Pipeline, repoStages: string[], repo: Pipeline['bindings'] = {}) {
  return mergePipelines([
    {
      source: 'ground:co',
      fragment: { pipelines: { x: { stages: ['intake', 'implement', 'deliver'], ...ground, bindings: { implement: { agent: 'claude' }, deliver: { builtin: 'github.open_pr' }, ...ground.bindings } } } },
      locator: { file: 'g.yaml', lines: { 'pipelines.x.nodes.audit': 5 } },
    },
    { source: 'repo', fragment: { pipelines: { x: { stages: repoStages, bindings: repo } } }, locator: { file: 'r.yaml', lines: { 'pipelines.x.stages': 2 } } },
  ]).x!;
}

test("a later layer may restate the stages of a layer that locked a binding for a stage they don't list", () => {
  const g = buildGraph(unlisted({ bindings: { review: { agent: 'claude', required: true } } }, ['intake', 'implement', 'deliver']));
  assert.deepEqual(g.stages, ['intake', 'implement', 'deliver']);
});

test("a later layer may add a stage to the stages of a layer that locked a binding for a stage they don't list", () => {
  const g = buildGraph(unlisted({ bindings: { review: { agent: 'claude', required: true } } }, ['intake', 'implement', 'lint', 'deliver'], { lint: { command: ['lint'] } }));
  assert.deepEqual(g.stages, ['intake', 'implement', 'lint', 'deliver']);
});

test("a locked node on a stage its layer's stages don't list gets the node's error, not a later layer's", () => {
  assert.throws(
    () => buildGraph(unlisted({ nodes: { audit: { agent: 'claude', after: 'review', required: true } } }, ['intake', 'implement', 'deliver'])),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(e.message, 'g.yaml:5: pipelines.x.nodes.audit.after: "after: review" names no stage of pipeline "x" (stages: intake, implement, deliver); attach it to one of those or all');
      return true;
    },
  );
});

test("a later layer's feature stages cannot leave out a stage core lists and a ground locked without setting stages", () => {
  const merged = mergePipelines([
    { source: 'ground:co', fragment: { pipelines: { feature: { bindings: { review: { agent: 'claude', required: true } } } } }, locator: { file: 'g.yaml', lines: { 'pipelines.feature.bindings.review': 3 } } },
    { source: 'repo', fragment: { pipelines: { feature: { stages: ['intake', 'implement', 'deliver'] } } }, locator: { file: 'r.yaml', lines: { 'pipelines.feature.stages': 2 } } },
  ]).feature!;
  assert.throws(
    () => buildGraph(merged),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'r.yaml:2: pipelines.feature.stages: leaves out stage "review", whose binding g.yaml:3 locked (required: true); keep review in stages, or ask the ground\'s owner to change it',
      );
      return true;
    },
  );
});

/** Pipeline x: a ground sets no stages and binds `ground`; a profile at c.yaml lists `profileStages` and binds `profile`. */
function unstaged(ground: Pipeline, profileStages: string[], profile: Pipeline['bindings'] = {}) {
  return mergePipelines([
    { source: 'ground:co', fragment: { pipelines: { x: ground } }, locator: { file: 'g.yaml', lines: { 'pipelines.x.bindings.deliver': 3, 'pipelines.x.nodes.audit': 5 } } },
    {
      source: 'profile:default',
      fragment: { pipelines: { x: { stages: profileStages, bindings: { implement: { agent: 'claude' }, ...profile } } } },
      locator: { file: 'c.yaml', lines: { 'profiles.default.pipelines.x.stages': 8 }, prefix: 'profiles.default' },
    },
  ]).x!;
}

test("a later layer's stages cannot leave out a locked binding's stage when no layer up to the lock set stages", () => {
  assert.throws(
    () => buildGraph(unstaged({ bindings: { deliver: LOCKED_DELIVER } }, ['intake', 'implement', 'done'], { done: { builtin: 'percolator.report' } })),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'c.yaml:8: profiles.default.pipelines.x.stages: leaves out stage "deliver", whose binding g.yaml:3 locked (required: true); keep deliver in stages, or ask the ground\'s owner to change it',
      );
      assert.equal(e.path, 'profiles.default.pipelines.x.stages');
      return true;
    },
  );
});

test("a later layer's stages cannot leave out a locked node's stage when no layer up to the lock set stages", () => {
  assert.throws(
    () => buildGraph(unstaged({ nodes: { audit: { agent: 'claude', after: 'review', required: true } } }, ['intake', 'implement', 'deliver'], { deliver: { builtin: 'github.open_pr' } })),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'c.yaml:8: profiles.default.pipelines.x.stages: leaves out stage "review", which node "audit" runs after and g.yaml:5 locked (required: true); keep review in stages, or ask the ground\'s owner to change it',
      );
      return true;
    },
  );
});

test('a later layer may set stages that keep a locked binding\'s stage when no layer up to the lock set stages', () => {
  const g = buildGraph(unstaged({ bindings: { deliver: LOCKED_DELIVER } }, ['intake', 'implement', 'deliver']));
  assert.deepEqual(g.exitSteps, ['deliver']);
});

test("a layer's stages cannot leave out a locked binding's stage that a layer between it and the lock added", () => {
  const merged = mergePipelines([
    {
      source: 'ground:co',
      fragment: { pipelines: { x: { stages: ['intake', 'implement', 'deliver'], bindings: { implement: { agent: 'claude' }, review: { agent: 'claude', required: true }, deliver: { builtin: 'github.open_pr' } } } } },
      locator: { file: 'g.yaml', lines: { 'pipelines.x.bindings.review': 4 } },
    },
    { source: 'profile:default', fragment: { pipelines: { x: { stages: ['intake', 'implement', 'review', 'deliver'] } } }, locator: { file: 'c.yaml', lines: {}, prefix: 'profiles.default' } },
    { source: 'repo', fragment: { pipelines: { x: { stages: ['intake', 'implement', 'deliver'] } } }, locator: { file: 'r.yaml', lines: { 'pipelines.x.stages': 2 } } },
  ]).x!;
  assert.throws(
    () => buildGraph(merged),
    (e: unknown) => {
      assert.ok(e instanceof GraphError);
      assert.equal(
        e.message,
        'r.yaml:2: pipelines.x.stages: leaves out stage "review", whose binding g.yaml:4 locked (required: true); keep review in stages, or ask the ground\'s owner to change it',
      );
      assert.equal(e.path, 'pipelines.x.stages');
      return true;
    },
  );
});

test('a later layer may add stages that keep every locked binding\'s stage', () => {
  const g = buildGraph(dropped({ deliver: LOCKED_DELIVER }, ['intake', 'implement', 'lint', 'review', 'deliver'], { lint: { command: ['lint'] } }));
  assert.deepEqual(g.exitSteps, ['deliver']);
});

test('a later layer may add a stage before the exits without changing their order', () => {
  const g = buildGraph(reordered(GROUND_STAGES, ['intake', 'implement', 'lint', 'skip-it', 'deliver'], { lint: { command: ['lint'] } }));
  assert.deepEqual(g.exitSteps, ['skip-it', 'deliver']);
});
