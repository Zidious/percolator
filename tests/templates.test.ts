import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadUserConfig } from '../src/config/load.ts';
import { selectProfile } from '../src/config/profile.ts';
import { STAGES } from '../src/config/schema.ts';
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

test('perc validate prints the stack step after implement', async () => {
  await withTemplate(async (tmp, configFile) => {
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp });
    const text = validateText([r]);
    assert.ok(text.includes('\n6. stack (after implement): builtin percolator.stack\n'), text);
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
    assert.equal(steps[deliver - 1]!.id, 'pr-description');
    assert.equal(steps[deliver - 1]!.role, 'hook');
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
    const implement = prompt('feature', 'implement');
    // only a run whose contract reads stack.md splits: not a stack's PR runs, nor a copy of feature without stack:
    assert.ok(implement.includes('When the stage contract says Percolator reads stack.md and the change is big, split it into a stack of pull requests (stack.md).'), implement);
    assert.doesNotMatch(implement, /^If the change is big/m);
    assert.ok(implement.includes('In a PR of a stack, fix only what belongs to that PR; if you cannot finish a cherry-pick, escalate.'), implement);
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

test("the docs' example config is exactly what perc init writes", async () => {
  const doc = await fs.readFile(path.resolve(import.meta.dirname, '..', 'docs', 'configuration.md'), 'utf8');
  const example = doc.split('## Example config')[1]?.split('```yaml\n')[1]?.split('```\n')[0];
  assert.ok(example !== undefined, 'docs/configuration.md has a yaml block under "## Example config"');
  assert.equal(example, await fs.readFile(TEMPLATE, 'utf8'));
});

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
      first_pr: 'ready',
      promote: 'ask',
      on: { merged: 'stack-restack', base_moved: 'stack-restack', updated: 'stack-restack', checks_failed: 'stack-checks', closed: 'ask' },
    });
    assert.deepEqual(feature.triggers, [{ stack: true }]);
    const implement = (feature.bindings as Record<string, { prompt?: unknown }>)['implement']!;
    assert.match(implement.prompt as string, /Aim for about 500 net changed lines per pull request\./);
    assert.match(implement.prompt as string, /Every PR must merge cleanly on the one below it\. Small work stays one PR\./);
    const r = await validate({ configFile, cwd: tmp, profile: 'default', home: tmp });
    assert.ok(r.graph.steps.some((s) => s.def.builtin === 'percolator.stack'), 'the feature graph has the stack step');
    assert.deepEqual(r.stackChild?.steps[0]!.def, { builtin: 'percolator.stack_seed' });
  });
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
    assert.match(def('review').prompt as string, /git diff <new_base>\.\.\.HEAD/);
    assert.deepEqual(def('verify').command, ['pnpm', 'test']);
    assert.deepEqual(def('verify').on_fail, { back_to: 'resolve', max_rounds: 3 });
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
  });
});
