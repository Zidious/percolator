import path from 'node:path';
import { STAGES } from '../config/schema.ts';
import type { FeatureStage } from '../config/schema.ts';
import type { LoopRound, RunContext, VerifyRound } from '../engine/runtime.ts';
import { gateVerifyOf } from '../engine/engine.ts';
import type { Step } from '../graph/build.ts';
import type { MaterializedMapping } from '../workspace/run-dir.ts';

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

/** Replace `{{ name }}` (whitespace allowed inside the braces); unknown names throw `TemplateError`. */
export function renderTemplate(text: string, vars: Record<string, string>): string {
  const unknown: string[] = [];
  const out = text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_m, name: string) => {
    if (Object.hasOwn(vars, name)) return vars[name]!;
    if (!unknown.includes(name)) unknown.push(name);
    return '';
  });
  if (unknown.length > 0) throw new TemplateError(`unknown template variable(s): ${unknown.join(', ')}`);
  return out;
}

export const STAGE_BRIEFS: Readonly<Record<Exclude<FeatureStage, 'deliver'>, string>> = Object.freeze({
  intake: 'Read ticket {{ticket}} and write its title, body and existing comments to ticket.md.',
  groom:
    'Groom the ticket in the inputs into a ready-to-plan ticket and write it to groomed_ticket.md. Percolator posts it on the issue for approval. If the inputs include findings from an approval gate, revise the groomed ticket to address them. A previous groomed ticket (previous_groom) in the inputs is one an earlier run wrote that was not approved. The next step sees only your outputs, not this conversation.',
  plan: 'Write an implementation plan for the approved groomed ticket to plan.md. The next step sees only your outputs, not this conversation.',
  implement:
    'Implement the plan in the worktree and commit on the current branch. If the inputs include review findings, address them. Write a short summary of your changes to summary.md.',
  review:
    'Write your findings to findings.md, one "## <title>" section per finding, with its detail under it; keep this format even when a skill suggests another, so Percolator can number the findings. If there are none, write "No findings." and finish with status pass; otherwise finish with status fail.',
});

/** What a stacking run tells its stages: the stage that writes layers.md and the cap; once the stack is set up, the stage that builds it. */
export type StackTask = {
  layersStage: string;
  maxPrs: number;
  build?: { buildStage: string; layers: { k: number; title: string; branch: string }[] };
};
/** One run of a `layers: each` node. */
export type LayerTask = { k: number; n: number; title: string; branch: string };

/** The stack briefs for a step of `stage`: the layers text, then the build text (#109: facts and formats only). */
function stackBriefs(stack: StackTask, stage: string): string[] {
  const out: string[] = [];
  if (stage === stack.layersStage) out.push(layersBrief(stack));
  if (stack.build !== undefined && stage === stack.build.buildStage) out.push(buildBrief(stack.build));
  return out;
}

/** The layers.md format, the cap and the rules a stack follows; once set up, its layer count. */
function layersBrief(stack: StackTask): string {
  const n = stack.build?.layers.length;
  const setUp = n === undefined ? '' : ` The stack is set up with ${n} ${n === 1 ? 'layer' : 'layers'}; stack.init refuses a layers.md that changes their number, titles or criteria.`;
  return `After this stage, Percolator reads layers.md, if you write one, and makes a stack of pull requests from it: one per layer, in order, each on the one before it. layers.md has one "## <title>" section per layer, in the order they merge; each section holds the layer's scope and a line "Criteria: 1, 3" naming the numbers of the acceptance criteria the layer delivers, or "Criteria: none" for groundwork that delivers none; each criterion is named by one layer, the one where it starts to hold. layers.md lists at most ${stack.maxPrs} layers.${setUp} A change expected under about 600 changed lines writes one layer or none, and opens as one pull request. Each layer merges on its own without changing existing behaviour.`;
}

/** The layer branches and the gh stack commands allowed on them. */
function buildBrief(build: NonNullable<StackTask['build']>): string {
  const layers = build.layers.map((l) => `- ${l.k} "${l.title}": ${l.branch}`).join('\n');
  return (
    `This change is a stack of ${build.layers.length} layers, each on its own branch, each branch on the one before it; each layer's scope is its section of layers.md in the inputs:\n\n${layers}\n\n` +
    'The layers are built bottom-up: each layer\'s commits go on its own branch, starting with layer 1. A change a lower layer needs is committed on that layer\'s branch, followed by gh stack rebase --upstack, which rebases the branches above it. ' +
    'The only gh stack commands allowed are gh stack rebase --upstack, GIT_EDITOR=true gh stack rebase --continue and GIT_EDITOR=true gh stack rebase --abort; moving between layers is a plain git checkout <branch> of a layer branch. Never run gh stack modify, gh stack switch or gh stack submit.'
  );
}

/** stack.open puts each layer's section of pr_body.md on that layer's PR. */
function prBodyBrief(build: NonNullable<StackTask['build']>): string {
  const titles = build.layers.map((l) => `"${l.title}"`).join(', ');
  return `This change opens as a stack of ${build.layers.length} pull requests; pr_body.md has one "## <title>" section per layer, in layer order, with these exact titles: ${titles}. Each section is the description of that layer's pull request.`;
}

const layerBrief = (l: LayerTask): string => `This run checks layer ${l.k} of ${l.n}, "${l.title}", on branch ${l.branch}, which is checked out.`;

export type TaskInput = {
  step: Step;
  ctx: RunContext;
  runId: string;
  ticket: string;
  worktree: string;
  branch: string;
  base: string;
  runDir: string;
  outputsDir: string;
  /** the step's dir for supplementary files (full reports, logs) its outputs link to */
  artifactsDir: string;
  doneFile: string;
  prompt?: string;
  mappings: MaterializedMapping[];
  skills: { native: string[] } | { files: string[] };
  parentTerminal?: string;
  /** the run's pipeline: the feature stages of `feature` get their own brief */
  pipeline: string;
  /** run inputs, available to prompts as {{input_<name>}} */
  inputs: Record<string, string>;
  /** the inputs the pipeline declares: one the run was not given renders as '' */
  declaredInputs?: readonly string[];
  /** a stacking pipeline's run: the layers stage's brief gives the layers.md format, the build stage's the layer branches */
  stack?: StackTask;
  /** one run of a `layers: each` node: the layer it checks */
  layer?: LayerTask;
  /** {{reviewed_head}}: the HEAD the step's previous finished round started from; '' in round 1 */
  reviewedHead?: string;
};

const bullets = (items: string[]): string => items.map((i) => `- ${i}`).join('\n');

const hasBrief = (pipeline: string, stage: string): stage is Exclude<FeatureStage, 'deliver'> =>
  pipeline === 'feature' && stage !== 'deliver' && (STAGES as readonly string[]).includes(stage);

function customBrief(stage: string, pipeline: string, required: string[]): string {
  const brief = `Carry out the "${stage}" stage of pipeline ${pipeline}.`;
  if (required.length === 0) return brief;
  return `${brief} Write ${required.map((k) => `${k}.md`).join(', ')} to the outputs directory.`;
}

/** The stage contract of a round the owner granted at a findings loop's cap: only the ticked findings count. */
export function verifyBrief(stage: string, v: VerifyRound): string {
  return `This round was granted by the owner at the cap of ${stage} (round ${v.round}, after cap ${v.maxRounds}). The findings the owner ticked are the findings inputs from the ${stage} stage (an empty findings file means none of that step's findings were ticked). Only they count in this round: write to findings.md only a ticked finding that is not fixed or a regression its fix caused, one "## <title>" section per finding, with its detail under it. If there are none, write "No findings." and finish with status pass; otherwise finish with status fail. Any other problem you notice goes to notes.md, never to findings.md: notes are not ticked and do not start another round. notes.md holds only problems you noticed and neither fixed nor reported as findings, never what you verified. Leave it out if there are none.`;
}

/** The stage contract of the round after an owner's fix at a verify_only gate: only the ticked items count. */
export function gateVerifyBrief(gate: string, key: string): string {
  return `This round follows the owner's fix at gate ${gate}. The items the owner ticked are findings (from ${gate}) in the inputs. Only they count in this round: write to ${key}.md only a ticked item that is not addressed or a regression its fix caused, one "## <title>" section per item. If there are none, write "No findings.". Any other problem you notice goes to notes.md, never to ${key}.md: notes are not ticked and do not start another round. Leave notes.md out if there are none.`;
}

/**
 * The header's round: `round r/cap` (`round r (g granted after cap cap)` past it) of the one loop around the step;
 * with nested loops the outermost's, named by its step, then each inner one past round 1.
 */
export function roundLabel(ctx: Pick<RunContext, 'round' | 'maxRounds' | 'loops'>): string {
  const loops = ctx.loops ?? [];
  const of = (l: LoopRound) => (l.granted > 0 ? `round ${l.round} (${l.granted} granted after cap ${l.maxRounds})` : `round ${l.round}/${l.maxRounds}`);
  const [outer, ...inner] = loops;
  if (outer === undefined) return `round ${ctx.round}/${ctx.maxRounds}`;
  if (inner.length === 0) return of(outer);
  return [outer, ...inner.filter((l) => l.round > 1)].map((l) => `${l.from} ${of(l)}`).join(', ');
}

export function buildTask(t: TaskInput): string {
  const { step, ctx } = t;
  const isSlot = step.role === 'slot';
  const vars: Record<string, string> = {
    run_id: t.runId,
    ticket: t.ticket,
    step: step.id,
    stage: step.stage,
    round: String(ctx.round),
    max_rounds: String(ctx.maxRounds),
    worktree: t.worktree,
    branch: t.branch,
    base: t.base,
    run_dir: t.runDir,
    outputs_dir: t.outputsDir,
    pipeline: t.pipeline,
    reviewed_head: t.reviewedHead ?? '',
    ...Object.fromEntries((t.declaredInputs ?? []).map((k) => [`input_${k}`, ''])),
    ...Object.fromEntries(Object.entries(t.inputs).map(([k, v]) => [`input_${k}`, v])),
  };
  const required = ctx.graph.contracts[step.stage] ?? [];
  // the step dir's number: an escalation runs the step again without moving its loop round on
  const attempt = (ctx.state.executed?.[step.id] ?? 0) + 1;

  const sections: string[] = [
    `# Percolator task: ${step.id} (${step.stage}, attempt ${attempt}, ${roundLabel(ctx)})\n\n` +
      'You are one node in a Percolator run. Work only on this task; do not start Percolator runs, open terminals or start agents outside your session. Percolator pushes the branch, opens the pull requests and posts its own comments on the tracker.',
  ];

  // a granted round at a findings cap, or the round after an owner's fix at a verify_only gate
  const gateVerify = ctx.verify === undefined ? (ctx.gateVerify ?? gateVerifyOf(step, ctx)) : undefined;
  const contract = ctx.verify ? verifyBrief(step.stage, ctx.verify) : gateVerify ? gateVerifyBrief(gateVerify.gate, gateVerify.key) : undefined;
  if (isSlot) {
    const brief =
      contract ??
      (hasBrief(t.pipeline, step.stage) ? renderTemplate(STAGE_BRIEFS[step.stage], vars) : customBrief(step.stage, t.pipeline, required));
    const stacked = t.stack !== undefined && contract === undefined ? stackBriefs(t.stack, step.stage).map((b) => `\n\n${b}`).join('') : '';
    sections.push(`## Stage contract\n\n${brief}${stacked}`);
  }

  // a hook has no stage contract: the verify brief goes before its task
  if (!isSlot && contract !== undefined && gateVerify) sections.push(`## Verify\n\n${contract}`);

  if (t.layer !== undefined) sections.push(`## Layer\n\n${layerBrief(t.layer)}`);

  // the step that writes pr_body: by its stage contract, or a hook whose prompt names it
  const writesPrBody = required.includes('pr_body') || (t.prompt ?? '').includes('pr_body');
  if (t.stack?.build !== undefined && contract === undefined && writesPrBody) sections.push(`## Stack\n\n${prBodyBrief(t.stack.build)}`);

  const fallback = isSlot ? 'Carry out the stage contract above.' : "Carry out the node's purpose.";
  sections.push(`## Task\n\n${t.prompt !== undefined ? renderTemplate(t.prompt, vars) : fallback}`);

  // a verify round checks the ticked findings only: the stage's skills would review the whole change again
  const verifying = (isSlot && ctx.verify !== undefined) || gateVerify !== undefined;
  if ('native' in t.skills) {
    if (t.skills.native.length > 0 && !verifying) sections.push(`## Skills\n\nUse these skills: ${t.skills.native.join(', ')}.`);
  } else if (t.skills.files.length > 0 && !verifying) {
    sections.push(
      `## Skills\n\nRead and follow these skill files before you start:\n\n${bullets(t.skills.files)}`,
    );
  }

  const policies = t.mappings.filter((m) => m.as === 'policy').map((m) => m.runPath);
  if (policies.length > 0) {
    const check =
      isSlot && contract
        ? ' A breach the fix caused is a finding, its own "## " section naming the policy; write any other breach to notes.md.'
        : step.stage === 'review' && isSlot
        ? ' Each breach is a finding, its own "## " section naming the policy; write nothing about the policies the change keeps.'
        : '';
    sections.push(`## Policies (binding)\n\nFollow every policy below.${check}\n\n${bullets(policies)}`);
  }

  const context = t.mappings.filter((m) => m.as === 'context').map((m) => m.runPath);
  if (context.length > 0) sections.push(`## Context (reference)\n\n${bullets(context)}`);

  const inputs: string[] = [];
  for (const s of ctx.graph.steps) {
    const outs = ctx.previousOutputs[s.id];
    if (!outs) continue;
    for (const [key, rel] of Object.entries(outs)) {
      inputs.push(`${key} (from ${s.id}): ${path.join(t.runDir, rel)}`);
    }
  }
  if (inputs.length > 0) sections.push(`## Inputs\n\n${bullets(inputs)}`);

  // gates whose latest record is a reject that sent the run back to this stage
  const rejectedBy = isSlot
    ? ctx.graph.steps.filter((g) => {
        if (g.def?.kind !== 'gate' || typeof ctx.previousOutputs[g.id]?.findings !== 'string') return false;
        const route = ctx.graph.failRoutes?.[g.id];
        const edge = route === undefined ? undefined : ctx.graph.backEdges?.[route];
        return edge !== undefined && edge.toStepIndex === ctx.graph.regionStart?.[step.stage];
      })
    : [];
  if (rejectedBy.length > 0) {
    // a fix also writes ticked; a reject writes only findings. A ticked: forward gate that failed sent its whole
    // answer back for the noted items (noted: back): the rest must survive the redo.
    const lines = rejectedBy.map((g) =>
      typeof ctx.previousOutputs[g.id]?.ticked !== 'string'
        ? `Gate ${g.id} rejected the last round. Address its feedback: findings (from ${g.id}) in the inputs.`
        : g.def?.ticked === 'forward' && g.def.findings !== undefined
          ? `Gate ${g.id} sent its answer back. Redo the items under "# Redo" in findings (from ${g.id}) in the inputs as the owner's notes ask, then write ${g.def.findings}.md again in full: keep the items under "# Approved" and "# Declined" unchanged, with the same "## " headings.`
          : `Gate ${g.id} sent back the items the owner ticked. Address exactly these, nothing else: findings (from ${g.id}) in the inputs.`,
    );
    sections.push(`## Feedback\n\n${lines.join('\n')}`);
  }

  sections.push(`## Workspace\n\nWorktree: ${t.worktree} (branch ${t.branch}, base ${t.base}).`);

  let outputs =
    `## Outputs\n\nWrite each output as a Markdown file in ${t.outputsDir}, named <key>.md.\n\n` +
    `Save supplementary files (full reports, logs) in ${t.artifactsDir} and link them from your outputs, never in a temp or scratch folder: that may be cleared.`;
  if (step.slotLast && isSlot && required.length > 0) {
    outputs += `\n\nRequired: ${required.map((k) => `${k}.md`).join(', ')}`;
  }
  if ((isSlot && ctx.verify) || gateVerify) outputs += '\n\nOptional: notes.md (problems you noticed that are neither fixed nor findings; leave it out if there are none)';
  sections.push(outputs);

  let finish =
    `## When you finish\n\nWrite ${t.doneFile} last, as one JSON object: {"status":"pass"}, {"status":"fail"} (review findings, or the step failed) or {"status":"escalate","reason":"…"} when a person is needed. Questions only the owner can answer go in an escalation, {"status":"escalate","questions":["…","…"]}, and the answers come back to you in this terminal (if it has closed, this step runs again with them as input answers); the panel's Agree answers a question with the text after its last "Recommended:". Write done.json and every output with your file-writing tool, never through a shell command (echo, Set-Content, a heredoc): a shell can turn backslashes in Windows paths into other characters. Give paths in them relative to the run dir, with /, where you can.`;
  if (t.parentTerminal !== undefined) finish += ` Then run: hc send ${t.parentTerminal} "${step.id} done"`;
  sections.push(finish);

  return `${sections.join('\n\n')}\n`;
}
