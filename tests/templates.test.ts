import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadUserConfig } from '../src/config/load.ts';
import { selectProfile } from '../src/config/profile.ts';
import { STAGES } from '../src/config/schema.ts';
import { groomGates } from '../src/run/reuse-groom.ts';
import { validate, validateAll, validateText } from '../src/validate.ts';

const TEMPLATE = path.resolve(import.meta.dirname, '..', 'templates', 'config.yaml');

async function withTemplate<T>(fn: (tmp: string, configFile: string) => Promise<T>): Promise<T> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-template-'));
  try {
    const configFile = path.join(tmp, 'config.yaml');
    await fs.copyFile(TEMPLATE, configFile);
    return await fn(tmp, configFile);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

test('template validates through the full pipeline', async () => {
  await withTemplate(async (tmp, configFile) => {
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp });
    assert.equal(r.profile, 'default');
    const slots = new Set(r.graph.steps.filter((s) => s.role === 'slot').map((s) => s.stage));
    for (const stage of STAGES) assert.ok(slots.has(stage), `missing slot stage ${stage}`);
  });
});

test("the template's feature pipeline validates as the default", async () => {
  await withTemplate(async (tmp, configFile) => {
    const config = await loadUserConfig(configFile);
    const feature = config.profiles['default']!.pipelines?.['feature'];
    assert.ok(feature, 'profiles.default.pipelines has feature');
    assert.equal(feature.default, true);
    assert.equal(config.profiles['default']!.bindings, undefined, 'the bindings live inside pipelines.feature');
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp });
    assert.equal(r.pipeline.name, 'feature');
    assert.equal(r.pipeline.default, true);
  });
});

test('perc validate prints stack-init after plan and stack-open before deliver', async () => {
  await withTemplate(async (tmp, configFile) => {
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp });
    const text = validateText([r]);
    assert.ok(text.includes('\n4. plan: claude, model opus, skills superpowers:writing-plans\n5. stack-init (after plan): builtin stack.init\n'), text);
    assert.match(text, /\n6\. implement: [^\n]*\n7\. layer-checks \(after implement\): claude, model sonnet[^\n]*\n8\. review: /, text);
    assert.ok(text.includes('\n10. stack-open (before deliver): builtin stack.open\n11. deliver: builtin github.open_pr\n'), text);
  });
});

test("template's default profile matches GitHub remotes", async () => {
  await withTemplate(async (tmp, configFile) => {
    const config = await loadUserConfig(configFile);
    for (const remoteUrl of ['git@github.com:o/r.git', 'https://github.com/o/r']) {
      assert.equal(selectProfile(config, { cwd: tmp, remoteUrl }).name, 'default');
    }
  });
});

test('template binds agent stages to claude on opus, each with a skill', async () => {
  await withTemplate(async (_tmp, configFile) => {
    const config = await loadUserConfig(configFile);
    const b = config.profiles['default']!.pipelines!['feature']!.bindings!;
    type Agent = { agent: string; model: string; effort?: string; skill?: string; skills?: string[]; prompt?: unknown; max_rounds?: number };
    const agent = (s: string) => (b as Record<string, unknown>)[s] as Agent;
    for (const s of ['groom', 'plan', 'implement', 'review']) {
      assert.equal(agent(s).agent, 'claude');
      assert.equal(agent(s).model, 'opus');
      assert.ok(agent(s).skill !== undefined || (agent(s).skills ?? []).length > 0, `${s} names a skill`);
    }
    assert.equal(agent('review').effort, 'medium');
    assert.equal(agent('review').max_rounds, 3);
    // groom keeps a prompt: it stops brainstorming before it moves on to planning
    assert.match(agent('groom').prompt as string, /then stop: no plan and no code/);
  });
});

test('the recommended implement binding uses subagent-driven-development', async () => {
  await withTemplate(async (_tmp, configFile) => {
    const config = await loadUserConfig(configFile);
    const b = config.profiles['default']!.pipelines!['feature']!.bindings as unknown as Record<string, { skills?: string[] }>;
    assert.deepEqual(b['implement']!.skills, ['superpowers:subagent-driven-development', 'superpowers:test-driven-development']);
  });
});

test('template adds a pr-description agent hook before deliver', async () => {
  await withTemplate(async (tmp, configFile) => {
    const config = await loadUserConfig(configFile);
    const node = (config.profiles['default']!.pipelines!['feature']!.nodes as Record<string, { agent: string; model: string; before: string; prompt: string }> | undefined)?.['pr-description'];
    assert.ok(node, 'profiles.default.pipelines.feature.nodes has pr-description');
    assert.equal(node.agent, 'claude');
    assert.equal(node.model, 'opus');
    assert.equal(node.before, 'deliver');
    assert.match(node.prompt, /pr_body\.md/);
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp });
    const steps = r.graph.steps;
    const deliver = steps.findIndex((s) => s.role === 'slot' && s.stage === 'deliver');
    assert.ok(deliver > 0);
    // stack-open runs between the PR description and deliver
    assert.equal(steps[deliver - 1]!.id, 'stack-open');
    assert.equal(steps[deliver - 2]!.id, 'pr-description');
    assert.equal(steps[deliver - 2]!.role, 'hook');
  });
});

test('the pr-description prompt uses only known template variables', async () => {
  await withTemplate(async (_tmp, configFile) => {
    const config = await loadUserConfig(configFile);
    const node = (config.profiles['default']!.pipelines!['feature']!.nodes as Record<string, { prompt: string }> | undefined)?.['pr-description'];
    assert.ok(node, 'profiles.default.pipelines.feature.nodes has pr-description');
    const known = new Set(['run_id', 'ticket', 'step', 'stage', 'round', 'max_rounds', 'worktree', 'branch', 'base', 'run_dir', 'outputs_dir']);
    const names = [...node.prompt.matchAll(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g)].map((m) => m[1]!);
    assert.ok(names.length > 0);
    for (const n of names) assert.ok(known.has(n), `unknown template variable {{${n}}}`);
  });
});

test("#103: the template's feature prompts carry the method perc's task text no longer gives", async () => {
  await withTemplate(async (_tmp, configFile) => {
    const config = await loadUserConfig(configFile);
    const pipelines = config.profiles['default']!.pipelines!;
    const prompt = (pipeline: string, stage: string) =>
      ((pipelines[pipeline]!.bindings as Record<string, { prompt?: unknown }>)[stage]!.prompt ?? '') as string;
    const granted =
      'In a round the owner granted at the cap, check only that each ticked finding is fixed and that its fix broke nothing nearby';
    const review = prompt('feature', 'review');
    assert.ok(review.includes('Review the branch diff (git diff {{base}}...HEAD) against the plan.'), review);
    assert.ok(review.includes(granted), review);
    assert.ok(prompt('stack-restack', 'review').includes(granted));
    const groom = prompt('feature', 'groom');
    assert.ok(groom.includes("If the inputs include a previous groomed ticket (previous_groom), start from it: keep what still holds, change what the ticket, its comments or the feedback changed; don't start over."), groom);
    assert.ok(groom.includes('Record in the groomed ticket every decision or clarification the owner gave you in the terminal.'), groom);
    assert.ok(groom.includes('each ending with "Recommended: <your recommendation>"'), groom);
    const plan = prompt('feature', 'plan');
    assert.ok(plan.includes('Record in plan.md every decision or clarification the owner gave you in the terminal.'), plan);
    assert.ok(plan.includes('each ending with "Recommended: <your recommendation>"'), plan);
    // plan cuts the layers now; perc's stack brief tells implement where each goes
    const implement = prompt('feature', 'implement');
    assert.doesNotMatch(implement, /stack\.md|cherry-pick/, implement);
  });
});

test('#103: every agent prompt in the template, commented examples included, asks for "Recommended:" on each question', async () => {
  await withTemplate(async (tmp, configFile) => {
    await fs.writeFile(configFile, uncommentExamples(await fs.readFile(TEMPLATE, 'utf8')));
    const rs = await validateAll({ configFile, cwd: tmp, profile: 'default', home: tmp });
    const missing: string[] = [];
    for (const r of rs) {
      for (const s of r.graph.steps) {
        // the router's choose agent runs perc's built-in pick prompt (it asks through unsure and the pick-pipeline gate)
        if (s.def?.agent === undefined || (r.pipeline.router && s.id === 'route.1')) continue;
        if (!String(s.def.prompt ?? '').includes('"Recommended: <your recommendation>"')) missing.push(`${r.pipeline.name}.${s.id}`);
      }
    }
    assert.deepEqual(missing, []);
  });
});

test('#103: the commented examples\' review and plan bindings carry the review scope, the granted round and the record rule', async () => {
  await withTemplate(async (tmp, configFile) => {
    await fs.writeFile(configFile, uncommentExamples(await fs.readFile(TEMPLATE, 'utf8')));
    const config = await loadUserConfig(configFile);
    const pipelines = config.profiles['default']!.pipelines!;
    const prompt = (pipeline: string, stage: string) =>
      ((pipelines[pipeline]!.bindings as Record<string, { prompt?: unknown }>)[stage]!.prompt ?? '') as string;
    for (const p of ['hotfix', 'epic']) {
      const review = prompt(p, 'review');
      assert.ok(review.includes('Review the branch diff (git diff {{base}}...HEAD) against the'), `${p}: ${review}`);
      assert.ok(review.includes('In a round the owner granted at the cap, check only that each ticked finding is fixed and that its fix broke nothing nearby'), `${p}: ${review}`);
    }
    const plan = prompt('epic', 'plan');
    assert.ok(plan.includes('Record in plan.md every decision or clarification the owner gave you in the terminal.'), plan);
  });
});

test('the pr-description prompt does not point at review rounds and always finishes with pass', async () => {
  await withTemplate(async (_tmp, configFile) => {
    const config = await loadUserConfig(configFile);
    const node = (config.profiles['default']!.pipelines!['feature']!.nodes as Record<string, { prompt: string }> | undefined)?.['pr-description'];
    assert.ok(node, 'profiles.default.pipelines.feature.nodes has pr-description');
    assert.doesNotMatch(node.prompt, /\brounds\b/);
    assert.match(node.prompt, /Finish with status pass/);
  });
});

/** The template with its commented example pipelines uncommented: lines after a `# ` that start with a key or are indented. */
function uncommentExamples(text: string): string {
  return text.replace(/^(\s*)# ((?:[a-z][a-z0-9_-]*:|  ).*)$/gm, '$1$2');
}

test('the commented example pipelines validate once uncommented', async () => {
  await withTemplate(async (tmp, configFile) => {
    await fs.writeFile(configFile, uncommentExamples(await fs.readFile(TEMPLATE, 'utf8')));
    const rs = await validateAll({ configFile, cwd: tmp, profile: 'default', home: tmp });
    assert.deepEqual(rs.map((r) => r.pipeline.name), ['feature', 'stack-restack', 'stack-checks', 'dd-alert', 'hotfix', 'triage', 'epic', 'pr-review']);
    const triage = rs.find((r) => r.pipeline.name === 'triage')!;
    assert.equal(triage.pipeline.router, true);
    assert.deepEqual(triage.pipeline.choose?.from, ['feature', 'hotfix']);
    assert.deepEqual(triage.pipeline.triggers, [{ label: 'triage' }]);
    assert.deepEqual(triage.graph.steps.map((s) => s.id).slice(-4), ['route.0', 'route.1', 'pick-pipeline', 'route.3']);
  });
});

test('the commented fan-out example validates as a parent and as a slice', async () => {
  await withTemplate(async (tmp, configFile) => {
    await fs.writeFile(configFile, uncommentExamples(await fs.readFile(TEMPLATE, 'utf8')));
    const parent = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp, pipeline: 'epic' });
    assert.deepEqual(parent.pipeline.fan_out, { stage: 'implement', slices: { from: 'plan', output: 'slices' }, max_parallel: 3 });
    const last = parent.graph.steps.at(-1)!;
    assert.deepEqual([last.id, last.def], ['implement', { builtin: 'percolator.fan_out' }]);
    const slice = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp, pipeline: 'epic', sliceFrom: 'implement' });
    assert.deepEqual(slice.graph.steps[0]!.def, { builtin: 'percolator.seed' });
    assert.equal(slice.graph.steps.at(-1)!.stage, 'deliver');
  });
});

test("the template's commented pr-review pipeline validates when uncommented", async () => {
  await withTemplate(async (tmp, configFile) => {
    await fs.writeFile(configFile, uncommentExamples(await fs.readFile(TEMPLATE, 'utf8')));
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp, pipeline: 'pr-review' });
    assert.equal(r.pipeline.ticket, 'none');
    assert.deepEqual(r.graph.exits, ['pr_review', 'none']);
    assert.deepEqual(r.graph.exitSteps, ['post', 'done']);
    const def = (id: string) => r.graph.steps.find((s) => s.id === id)!.def;
    assert.deepEqual(def('reviewers').command, ['gh', 'pr', 'view', '{input_pr}', '--json', 'reviews', '--jq', '[.reviews[].author.login] | unique | length']);
    assert.equal(def('reviewers').stdout, 'reviewers');
    assert.deepEqual(def('assess').when, { output: 'reviewers', lt: 2 });
    assert.deepEqual(def('post').when, { output: 'reviewers', lt: 2 });
    assert.equal(def('done').when, undefined);
  });
});

test("the template's commented approve-plan example validates once uncommented", async () => {
  await withTemplate(async (tmp, configFile) => {
    await fs.writeFile(configFile, uncommentExamples(await fs.readFile(TEMPLATE, 'utf8')));
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp, pipeline: 'feature' });
    const ids = r.graph.steps.map((s) => s.id);
    const plan = ids.indexOf('plan');
    assert.deepEqual(ids.slice(plan, plan + 3), ['plan', 'plan-advice', 'approve-plan']);
    const def = (id: string) => r.graph.steps.find((s) => s.id === id)!.def!;
    assert.equal(def('plan-advice').after, 'plan');
    assert.match(def('plan-advice').prompt as string, /triage each concern/);
    assert.match(def('plan-advice').prompt as string, /evidence/);
    assert.match(def('plan-advice').prompt as string, /plan_review\.md/);
    const gate = def('approve-plan');
    assert.equal(gate.kind, 'gate');
    assert.equal(gate.findings, 'plan_review');
    assert.deepEqual(gate.show, ['plan_review', 'plan']);
    assert.equal(gate.verify_only, true);
  });
});

test("the template's feature pipeline stacks big changes and perc watch follows its stacks", async () => {
  await withTemplate(async (tmp, configFile) => {
    const config = await loadUserConfig(configFile);
    const feature = config.profiles['default']!.pipelines!['feature']!;
    assert.deepEqual(feature.stack, {
      max_prs: 5,
      first_pr: 'ready',
      promote: 'ask',
      on: { merged: 'stack-restack', base_moved: 'stack-restack', updated: 'stack-restack', checks_failed: 'stack-checks', closed: 'ask' },
    });
    assert.deepEqual(feature.triggers, [{ stack: true }]);
    assert.deepEqual(feature.outputs, { plan: ['layers'] });
    const prompt = (stage: string) => ((feature.bindings as Record<string, { prompt?: unknown }>)[stage]!.prompt ?? '') as string;
    assert.match(prompt('plan'), /layers\.md/);
    assert.match(prompt('plan'), /merge on its own without changing existing behaviour/);
    assert.match(prompt('plan'), /maps each acceptance criterion to the layer that delivers it/);
    assert.match(prompt('plan'), /groundwork: no behaviour change/);
    // #109: prompts state facts, not coaching
    assert.doesNotMatch(prompt('plan'), /Cut where a reviewer/);
    const review = prompt('review');
    assert.match(review, /commit the fix on the layer it belongs to, then run gh stack rebase --upstack/);
    assert.match(review, /every acceptance criterion of the ticket/);
    assert.match(review, /a groundwork layer changes no behaviour/);
    assert.match(review, /did not stack and the change is one pull request too big to review well, do not raise that as a finding/);
    const description = (feature.nodes as Record<string, { prompt: string }>)['pr-description']!.prompt;
    assert.match(description, /did not stack and the change is too big to review well as one pull request, note where it could be split/);
    assert.match(description, /stacked, write one "## <layer title>" section per layer, with the exact layer titles/);
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp });
    assert.deepEqual(r.graph.stack, { layersStage: 'plan', buildStage: 'implement' });
  });
});

test('the template pauses after groom at approve-groom: a reject goes back to groom, 3 rounds', async () => {
  await withTemplate(async (tmp, configFile) => {
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp });
    const ids = r.graph.steps.map((s) => s.id);
    const groom = r.graph.regionStart['groom']!;
    assert.equal(r.graph.steps[groom]!.id, 'groom');
    assert.equal(ids[groom + 1], 'approve-groom');
    const edge = r.graph.backEdges['approve-groom']!;
    assert.deepEqual([edge.toStepIndex, edge.maxRounds, edge.onCap], [groom, 3, 'escalate']);
    assert.notEqual(r.graph.steps.find((s) => s.id === 'approve-groom')!.source, 'core');
    assert.deepEqual([...groomGates(r.graph)], ['approve-groom'], 'an approved earlier groom is reused at the template gate');
  });
});

test("the template's layer-checks node runs and fixes the tests on every layer, after implement", async () => {
  await withTemplate(async (tmp, configFile) => {
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp });
    const step = r.graph.steps.find((s) => s.id === 'layer-checks');
    assert.ok(step, 'feature has a layer-checks step');
    assert.equal(step.role, 'hook');
    assert.equal(step.def.after, 'implement');
    assert.equal(step.def.agent, 'claude');
    assert.equal(step.def.model, 'sonnet');
    assert.equal(step.def.layers, 'each');
    assert.equal(step.def.on_fail, undefined, 'a failure it cannot fix escalates instead of going back to implement');
    assert.match(step.def.prompt as string, /fix it on this layer, commit, and run\s+gh stack rebase --upstack/);
  });
});

test("the template's commented acceptance node checks the whole change once, after review", async () => {
  await withTemplate(async (tmp, configFile) => {
    await fs.writeFile(configFile, uncommentExamples(await fs.readFile(TEMPLATE, 'utf8')));
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp, pipeline: 'feature' });
    const step = r.graph.steps.find((s) => s.id === 'acceptance');
    assert.ok(step, 'feature has an acceptance step once uncommented');
    assert.equal(step.def.after, 'review');
    assert.equal(step.def.layers, 'top');
    assert.match(step.def.prompt as string, /acceptance criteria/);
  });
});

test('the template says the gh stack extension is needed and how to install it', async () => {
  const text = await fs.readFile(TEMPLATE, 'utf8');
  assert.match(text, /# .*gh stack extension.*gh extension install github\/gh-stack/);
  assert.doesNotMatch(text, /lease|retarget/i);
});

test("the template's stack-restack comments say verify covers every open layer, that the push never overwrites a hand push, and what a hand push restacks", async () => {
  const text = await fs.readFile(TEMPLATE, 'utf8');
  assert.doesNotMatch(text, /lowest changed/);
  assert.match(text, /layers: each +# on every open layer of the stack, bottom up/);
  assert.doesNotMatch(text, /force-push someone made to a layer pauses/);
  assert.match(text, /when: \{ output: patch_changed, is: "true" \} +# skipped when no layer's own patch changed/);
  assert.doesNotMatch(text, /# gh stack push/);
  assert.match(text, /push: \{ builtin: stack\.push \} +# pushes every open layer at once; it never overwrites a commit someone else pushed/);
  assert.match(text, /updated: stack-restack +# a PR got new commits by hand: restacks only the PRs above it \(a push to the top PR starts nothing\)/);
});

test("the template's stack-restack pipeline rebases, resolves, reviews what changed, verifies, pushes and promotes", async () => {
  await withTemplate(async (tmp, configFile) => {
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp, pipeline: 'stack-restack' });
    assert.equal(r.pipeline.inputs['pr']?.required, true);
    assert.deepEqual(r.pipeline.stages, ['intake', 'rebase', 'resolve', 'review', 'verify', 'push', 'promote']);
    assert.deepEqual(r.graph.exits, ['stack_promote']);
    const def = (id: string) => r.graph.steps.find((s) => s.id === id)!.def;
    assert.equal(def('rebase').builtin, 'stack.rebase');
    assert.equal(def('push').builtin, 'stack.push');
    assert.equal(def('promote').builtin, 'stack.promote');
    assert.deepEqual(def('review').when, { output: 'patch_changed', is: 'true' });
    assert.equal(def('review').skill, 'deep-dive-review');
    // stack.rebase restacks every open layer: range_diff has a `## PR #<n>` section per layer whose own patch changed
    const review = def('review').prompt as string;
    assert.match(review, /each `## PR #<n>` section of the rebase's range_diff/);
    assert.match(review, /git diff <branch below>\.\.\.<that layer's branch>/);
    assert.match(review, /bottom open layer.*origin\/<trunk>/);
    assert.match(review, /git checkout <branch>.*GIT_EDITOR=true gh stack rebase --upstack/);
    assert.doesNotMatch(review, /this PR's own patch|git diff <new_base>\.\.\.HEAD/);
    const resolve = def('resolve').prompt as string;
    assert.match(resolve, /names its layer/);
    assert.match(resolve, /git checkout <branch>.*GIT_EDITOR=true gh stack rebase --upstack.*check out the PR's branch again/);
    assert.deepEqual(def('verify').command, ['pnpm', 'test']);
    assert.deepEqual(def('verify').on_fail, { back_to: 'resolve', max_rounds: 3 });
    assert.equal(def('verify').layers, 'each');
    assert.match(def('resolve').prompt as string, /GIT_EDITOR=true gh stack rebase --continue/);
    assert.doesNotMatch(def('resolve').prompt as string, /git rebase --continue/);
    // the guard reads the latest patch_changed: resolve writes it when it changed the code, so review sees its fixes
    assert.match(def('resolve').prompt as string, /patch_changed\.md/);
  });
});

test("the template's stack-checks pipeline triages a failed check, fixes it after approval when this PR caused it, and comments", async () => {
  await withTemplate(async (tmp, configFile) => {
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp, pipeline: 'stack-checks' });
    assert.equal(r.pipeline.inputs['pr']?.required, true);
    assert.deepEqual(r.pipeline.stages, ['intake', 'triage', 'investigate', 'fix', 'push', 'post']);
    assert.deepEqual(r.graph.exits, ['pr_comment']);
    const step = (id: string) => r.graph.steps.find((s) => s.id === id)!;
    const related = { output: 'cause', is: 'related' };
    assert.equal(step('approve-fix').def.kind, 'gate');
    assert.deepEqual(step('approve-fix').def.when, related);
    for (const id of ['investigate', 'fix', 'push']) assert.deepEqual(step(id).def.when, related, `${id} runs only on a related cause`);
    assert.deepEqual(step('fix').def.skill, 'superpowers:test-driven-development');
    assert.match(step('triage').def.prompt as string, /write cause: declined/);
    // the layers above must sit on the fix before stack.push pushes them
    assert.match(step('fix').def.prompt as string, /commit\. Then run gh stack rebase --upstack so the layers above sit on the fix/);
    assert.match(step('fix').def.prompt as string, /GIT_EDITOR=true gh stack rebase --continue/);
  });
});
