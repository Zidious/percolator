import { ConfigError } from '../config/load.ts';
import { locate, slotKey } from '../config/locate.ts';
import type { Locator, Where } from '../config/locate.ts';
import { effectiveKind } from '../config/schema.ts';
import type { NodeDef, Stage } from '../config/schema.ts';
import { EXITS, EXIT_KINDS, exitTail } from '../tracker/index.ts';
import type { ExitKind } from '../tracker/index.ts';
import { CORE_GROOM_GATE, DEFAULT_MAX_ROUNDS, FEATURE, PICK_GATE, ROUTE_CHOOSE, STACK_STEP, STAGE_CONTRACTS } from './core.ts';
import type { PipelineHeader } from './core.ts';
import { checkGuards, checkLockedStages } from './guards.ts';
import type { Merged, MergedPipeline, Sourced } from './merge.ts';

export type Step = {
  id: string;
  name: string;
  stage: Stage | 'before-all' | 'after-all';
  role: 'hook' | 'slot';
  def: NodeDef;
  /** last node of a stage slot: the stage contract is checked here */
  slotLast: boolean;
  /** layer source of the binding or node this step came from (`core` for the groom gate) */
  source: string;
  /** index of the layer that set the binding or node (`-1` for core; not fingerprinted) */
  layer: number;
  /** the binding or node is a `required: true` lock */
  locked: boolean;
  /** where the binding or node was written, for errors */
  locator?: Locator;
  /** key path of this step's node in its layer (`bindings.review.0`, `nodes.audit`); see stepKey */
  key?: string;
  /** a router's pick-pipeline gate: the pipelines it may pick (not fingerprinted) */
  choices?: string[];
};

/** Key path of the step's node, for errors: its recorded key, else `bindings.<id>` / `nodes.<id>`. */
export function stepKey(step: Step): string {
  return step.key ?? `${step.role === 'hook' ? 'nodes' : 'bindings'}.${step.id}`;
}

export type BackEdge = {
  id: string;
  fromStepId: string;
  toStepIndex: number;
  /** the engine performs the jump after running the step at this index */
  jumpAfterIndex: number;
  maxRounds: number;
  /**
   * `continue`: a stage loop (review, `max_rounds`); at its cap the run pauses and asks the owner which findings to fix.
   * The name predates that and is kept so the graph fingerprints of runs in flight still match.
   * `escalate`: an `on_fail` back-edge; at its cap the run pauses until the owner grants a round.
   */
  onCap: 'continue' | 'escalate';
};

export type Graph = {
  /** the pipeline this graph runs */
  pipeline: string;
  /** the pipeline's stages, in order; the last ones (the exit tail) are its exit stages */
  stages: string[];
  /** stage → output keys its last slot node must write */
  contracts: Record<string, string[]>;
  /** the first exit of the tail; `route` on a router */
  exit: ExitKind | 'route';
  /** the exit tail's kinds in stage order; [] on a router */
  exits: ExitKind[];
  /** the exit tail's step ids in order: the first whose guard holds runs (not fingerprinted) */
  exitSteps: string[];
  /** stages whose last slot loops back to the stage before them (review, and any with max_rounds) */
  loopStages: string[];
  steps: Step[];
  regionStart: Record<Stage, number>;
  backEdges: Record<string, BackEdge>;
  /** stepId → id of the back-edge its `fail` triggers; a step with no route fails the run */
  failRoutes: Record<string, string>;
};

/** A graph that cannot be built; reported at `where` (the offending key), or `config` when that is unknown. */
export class GraphError extends ConfigError {
  constructor(message: string, where?: Where) {
    super(message, where?.file ?? 'config', where?.line, where?.path);
    this.name = 'GraphError';
  }
}

/**
 * Output keys each stage of a pipeline must write. feature keeps the core contracts; other pipelines
 * take their `outputs`, falling back to the core contract of a stage named like a feature stage, and
 * each exit's own output on its exit stage (`tail`, else `exit:` on the last stage).
 */
export function contractsFor(header: PipelineHeader, name: string, tail?: readonly ExitStage[]): Record<string, string[]> {
  const stages = header.stages ?? [];
  const out: Record<string, string[]> = {};
  const exitAt = (stage: string, i: number): ExitKind | undefined =>
    tail !== undefined ? tail.find((e) => e.stage === stage)?.kind : i === stages.length - 1 ? header.exit : undefined;
  stages.forEach((stage, i) => {
    const core = (STAGE_CONTRACTS as Record<string, { requiredOutputs: readonly string[] }>)[stage]?.requiredOutputs;
    if (name === 'feature') {
      out[stage] = [...(core ?? [])];
      return;
    }
    const own = header.outputs?.[stage];
    if (stage === 'intake') out[stage] = [...new Set(['ticket', ...(own ?? [])])];
    else if (i === stages.length - 1 && header.router === true) out[stage] = [...new Set(['route', ...(own ?? [])])];
    else if (exitAt(stage, i) !== undefined) out[stage] = [...new Set([...exitOutputs(exitAt(stage, i)!), ...(own ?? [])])];
    else out[stage] = [...(own ?? core ?? [])];
  });
  return out;
}

/** A stage of the exit tail and the exit it runs. */
type ExitStage = { stage: string; kind: ExitKind };

function exitOutputs(kind: ExitKind): string[] {
  const output = EXITS[kind].output;
  return output === undefined ? [] : [output];
}

function isExitNode(d: NodeDef): boolean {
  return EXIT_KINDS.some((k) => EXITS[k].builtin === d.builtin);
}

function describeNode(d: NodeDef): string {
  if (d.builtin !== undefined) return `builtin ${d.builtin}`;
  if (d.kind === 'gate') return 'a gate';
  if (d.agent !== undefined) return `agent ${d.agent}`;
  return 'a command';
}

/**
 * Builds the run graph of one pipeline from merged layers (a plain Merged is the feature pipeline).
 * `home` is the selected profile and where it is written: unbound stages are reported there, because
 * that is where a binding is added.
 */
export type BuildOptions = {
  /** pipeline name → description, for the choose agent's default prompt of a router */
  descriptions?: Readonly<Record<string, string | undefined>>;
  /**
   * Which part of a fan-out pipeline to build: `parent` (the default when fan_out is set) runs up to the
   * fanned stage and ends in its fan-out step; `{ sliceFrom }` is one slice's run, from that stage on.
   * `{ stackChild }` is one PR's run of a stacking pipeline, from implement on.
   */
  part?: 'parent' | { sliceFrom: string } | { stackChild: true };
};

/** The default task of a router's choose agent. */
function pickPrompt(from: readonly string[], descriptions: BuildOptions['descriptions']): string {
  const list = from.map((p) => (descriptions?.[p] !== undefined ? `${p}: ${descriptions[p]}` : p)).join('; ');
  return `Pick the pipeline for this ticket from: ${list}. Write pick.md: first line "pipeline: <name>", second line "unsure: true" or "unsure: false", then your reasons. Feedback from an earlier pick, if any, is in the inputs.`;
}

/** The step id of a router's pick gate; perc status shows it by this name. */

export function buildGraph(
  merged: Readonly<Merged | MergedPipeline>,
  home?: { profile: string; locator: Locator },
  o: BuildOptions = {},
): Graph {
  const { graph, fanStage, stack } = buildWhole(merged, home, o);
  if (typeof o.part === 'object' && 'stackChild' in o.part) {
    if (!stack) throw new GraphError(`pipeline "${graph.pipeline}" has no stack; add stack: to the pipeline`);
    return withStackGuards(sliceChild(graph, 'implement', STACK_CUT));
  }
  if (typeof o.part === 'object') return sliceChild(graph, o.part.sliceFrom);
  if (stack) {
    // a PR run's loops are checked with the parent, so validate refuses them before any run starts
    sliceChild(graph, 'implement', STACK_CUT);
    return withStackStep(graph);
  }
  if (fanStage === undefined) return graph;
  // a slice's loops are checked whichever part is built, so validate refuses them before any run starts
  sliceChild(graph, fanStage);
  return sliceParent(graph, fanStage);
}

/** What the phases of buildWhole share; each phase adds its part. */
type BuildCtx = {
  merged: Readonly<Merged | MergedPipeline>;
  home: { profile: string; locator: Locator } | undefined;
  o: BuildOptions;
  name: string;
  isFeature: boolean;
  headerSourced: Sourced<PipelineHeader>;
  header: PipelineHeader;
  at: (key: string) => Where;
  stages: string[];
  exitStage: string;
  fan: PipelineHeader['fan_out'];
  router: boolean;
  /** what runs each stage (resolveBindings) */
  bindings: Record<string, Sourced<NodeDef[]>>;
  /** the exit kind: exit:, or implied by the exit stage's binding (checkExit); undefined builds as pr (route on a router) */
  exit: ExitKind | undefined;
  /** the exit tail of a named pipeline that is not a router (checkExit); [] otherwise */
  tail: ExitStage[];
  /** the laid-out steps and where each stage's region starts (layoutSteps) */
  steps: Step[];
  regionStart: Record<Stage, number>;
};
type HeaderCtx = Omit<BuildCtx, 'bindings' | 'exit' | 'tail' | 'steps' | 'regionStart'>;
type BoundCtx = Omit<BuildCtx, 'tail' | 'steps' | 'regionStart'>;
type CheckedCtx = Omit<BuildCtx, 'steps' | 'regionStart'>;

/** The whole pipeline's graph, and the stage it fans out at (if any). */
function buildWhole(
  merged: Readonly<Merged | MergedPipeline>,
  home: { profile: string; locator: Locator } | undefined,
  o: BuildOptions,
): { graph: Graph; fanStage?: string; stack: boolean } {
  const head = checkHeader({ merged, home, o });
  if ('stagesHistory' in merged) checkLockedStages(merged, head.name, merged.stagesHistory);
  const bound = { ...head, ...resolveBindings(head) };
  const checked: CheckedCtx = { ...bound, ...checkExit(bound) };
  const ctx: BuildCtx = { ...checked, ...layoutSteps(checked) };
  const { loopStages, backEdges, failRoutes } = deriveEdges(ctx);
  const { name, isFeature, header, at, stages, fan, router, exit, tail, steps, regionStart } = ctx;

  const contracts = contractsFor({ ...header, stages, ...(exit !== undefined ? { exit } : {}) }, name, isFeature ? undefined : tail);
  if (fan !== undefined) contracts[fan.slices.from] = [...new Set([...contracts[fan.slices.from]!, fan.slices.output])];
  const graph: Graph = {
    pipeline: name,
    stages,
    contracts,
    exit: router ? 'route' : (exit ?? 'pr'),
    exits: router ? [] : isFeature ? [exit ?? 'pr'] : tail.map((e) => e.kind),
    // feature's exit stage may hold more than one node: the exit is its last
    exitSteps: router ? [] : isFeature ? [steps.findLast((s) => s.role === 'slot' && s.stage === stages.at(-1))!.id] : tail.map((e) => e.stage),
    loopStages,
    steps,
    regionStart,
    backEdges,
    failRoutes,
  };
  const stack = header.stack !== undefined;
  if (stack) refuseStackWhen(steps);
  checkGuards(graph, header, name, at('.stages'), 'stagesHistory' in merged ? merged.stagesHistory : []);
  return fan === undefined ? { graph, stack } : { graph, fanStage: fan.stage, stack };
}

/** The pipeline header: its stages, fan_out and router settings. */
function checkHeader({ merged, home, o }: Pick<BuildCtx, 'merged' | 'home' | 'o'>): HeaderCtx {
  const named = 'header' in merged ? (merged as MergedPipeline) : undefined;
  const name = named?.name ?? 'feature';
  const isFeature = name === 'feature';
  const { name: _f, ...featureHeader } = FEATURE;
  const headerSourced: Sourced<PipelineHeader> = named?.header ?? { value: featureHeader as PipelineHeader, source: 'core', layer: -1, locked: false };
  const header = headerSourced.value;
  const at = (key: string) => locate(headerSourced.locator, 'config', `pipelines.${name}${key}`);

  if (header.stages === undefined) {
    if (!isFeature) {
      throw new GraphError(`pipeline "${name}" needs stages: list them, starting with intake and ending with its exit stage`, at(''));
    }
  }
  const stages = [...(header.stages ?? FEATURE.stages ?? [])];
  if (stages[0] !== 'intake') {
    throw new GraphError(`pipeline "${name}" must start with intake; add intake as its first stage`, at('.stages'));
  }
  stages.forEach((s, i) => {
    if (stages.indexOf(s) !== i) {
      throw new GraphError(`stage "${s}" is listed twice in pipeline "${name}"; list each stage once`, at(`.stages.${i}`));
    }
  });
  const exitStage = stages.at(-1)!;
  const fan = header.fan_out;
  if (fan !== undefined) {
    if (!stages.includes(fan.stage)) {
      throw new GraphError(
        `fan_out.stage "${fan.stage}" is not a stage of pipeline "${name}"; use one of ${stages.join(', ')}`,
        at('.fan_out.stage'),
      );
    }
    if (fan.stage === 'intake' || fan.stage === exitStage) {
      throw new GraphError('fan_out.stage cannot be intake or the exit stage', at('.fan_out.stage'));
    }
    const from = stages.indexOf(fan.slices.from);
    if (from < 0 || from >= stages.indexOf(fan.stage)) {
      throw new GraphError(`fan_out.slices.from must be a stage before ${fan.stage}`, at('.fan_out.slices.from'));
    }
  }
  const router = header.router === true;
  if (router) {
    if (exitStage !== 'route') {
      throw new GraphError(`router pipeline "${name}" must end with stage route; make route its last stage`, at('.stages'));
    }
    if (header.exit !== undefined) {
      throw new GraphError(
        `router pipeline "${name}" cannot set exit: its route stage hands the ticket to another pipeline; remove exit`,
        at('.exit'),
      );
    }
    const bound = merged.bindings.route;
    if (bound !== undefined) {
      throw new GraphError(
        'stage "route" of a router is built in; configure it with routes, choose and fallback',
        locate(bound.locator, 'config', 'bindings.route'),
      );
    }
  }
  return { merged, home, o, name, isFeature, headerSourced, header, at, stages, exitStage, fan, router };
}

/**
 * The merged bindings plus the defaults core gives a named pipeline (not feature): `github.intake` for an unbound
 * intake, and the exit's builtin for an unbound exit stage when the pipeline sets `exit`.
 */
export function withDefaultBindings(
  merged: Record<string, Sourced<NodeDef[]>>,
  o: { isFeature: boolean; exitStage: string; exit: ExitKind | undefined },
): Record<string, Sourced<NodeDef[]>> {
  const bindings: Record<string, Sourced<NodeDef[]>> = { ...merged };
  if (o.isFeature) return bindings;
  bindings.intake ??= { value: [{ builtin: 'github.intake' }], source: 'core', layer: -1, locked: false };
  if (bindings[o.exitStage] === undefined && o.exit !== undefined) {
    bindings[o.exitStage] = { value: [{ builtin: EXITS[o.exit].builtin }], source: 'core', layer: -1, locked: false };
  }
  return bindings;
}

/** What runs each stage; refuses a missing exit and unbound stages. */
function resolveBindings(ctx: HeaderCtx): Pick<BuildCtx, 'bindings' | 'exit'> {
  const { merged, home, name, isFeature, header, at, stages, exitStage, router } = ctx;
  const bindings = withDefaultBindings(merged.bindings, { isFeature, exitStage, exit: header.exit });
  let exit: ExitKind | undefined = header.exit;

  const unbound = stages.filter((s) => bindings[s] === undefined && !(router && s === exitStage));
  if (!isFeature && unbound.includes(exitStage) && exit === undefined) {
    throw new GraphError(
      `pipeline "${name}" has no exit: bind its last stage "${exitStage}" to one of ${EXIT_KINDS.map((k) => EXITS[k].builtin).join(', ')} or set exit:`,
      at(''),
    );
  }
  if (unbound.length > 0) {
    if (isFeature) {
      if (home === undefined) throw new GraphError(`stages unbound: ${unbound.join(', ')}; bind each under bindings:`);
      const { path: _path, ...where } = locate(home.locator, 'config', 'bindings');
      throw new GraphError(`profile "${home.profile}" leaves stages unbound: ${unbound.join(', ')}; bind each under bindings:`, where);
    }
    const message = `pipeline "${name}" in profile "${home?.profile ?? 'default'}" leaves stages unbound: ${unbound.join(', ')}; bind each under pipelines.${name}.bindings:`;
    if (home === undefined) throw new GraphError(message, at(''));
    const { path: _path, ...where } = locate(home.locator, 'config', `pipelines.${name}.bindings`);
    throw new GraphError(message, where);
  }
  return { bindings, exit };
}

/**
 * The exit kind and the exit tail (the trailing stages bound to an exit builtin), once the exit stages' bindings are
 * checked against `exit:` and what each exit needs.
 */
function checkExit(ctx: BoundCtx): Pick<BuildCtx, 'exit' | 'tail'> {
  const { name, isFeature, header, at, stages, exitStage, fan, router, bindings } = ctx;
  let { exit } = ctx;
  let tail: ExitStage[] = [];
  // the exit stage: never an agent; on a named pipeline its binding and exit: agree
  if (!router) {
    const exitBinding = bindings[exitStage]!;
    const exitAt = () => locate(exitBinding.locator, 'config', `bindings.${exitStage}`);
    if (exitBinding.value.some((d) => d.kind === 'agent' || d.agent !== undefined)) {
      const kind = exit ?? 'pr';
      throw new GraphError(
        `${exitStage} cannot be an agent node: Percolator ${EXITS[kind].verb} itself (use { builtin: ${EXITS[kind].builtin} })`,
        exitAt(),
      );
    }
    // an exit runs alone in its stage (feature's exit stage keeps its own rules: its exit is its last node)
    for (const stage of isFeature ? stages.slice(0, -1) : stages) {
      const binding = bindings[stage];
      if (binding === undefined || binding.value.length < 2 || !binding.value.some(isExitNode)) continue;
      throw new GraphError(
        `stage "${stage}" binds an exit builtin among other nodes; bind the exit alone`,
        locate(binding.locator, 'config', `bindings.${stage}`),
      );
    }
    if (!isFeature) {
      tail = exitTail(stages, (s) => bindings[s]?.value);
      // only the tail holds exits: one before a stage that is not an exit is refused
      const first = stages.length - tail.length;
      stages.slice(0, Math.max(0, first - 1)).forEach((stage, i) => {
        const binding = bindings[stage]!;
        if (!binding.value.some(isExitNode)) return;
        const next = stages.slice(i + 1).find((s) => !bindings[s]!.value.some(isExitNode))!;
        throw new GraphError(
          `stage "${stage}" is bound to an exit builtin, but "${next}" after it is not; exits go last`,
          locate(binding.locator, 'config', `bindings.${stage}`),
        );
      });
      if (fan !== undefined && tail.some((e) => e.stage === fan.stage)) {
        throw new GraphError('fan_out.stage cannot be intake or the exit stage', at('.fan_out.stage'));
      }
      if (tail.length > 1 && header.exit !== undefined) {
        throw new GraphError(
          `pipeline "${name}" has ${tail.length} exit stages (${tail.map((e) => e.stage).join(', ')}); remove exit: each exit stage's binding names its builtin`,
          at('.exit'),
        );
      }
    }
    if (!isFeature && tail.length <= 1) {
      const only = exitBinding.value.length === 1 ? exitBinding.value[0]! : undefined;
      if (exit === undefined) {
        exit = EXIT_KINDS.find((k) => only?.builtin === EXITS[k].builtin);
        if (exit === undefined) {
          throw new GraphError(
            `pipeline "${name}" has no exit: bind its last stage "${exitStage}" to one of ${EXIT_KINDS.map((k) => EXITS[k].builtin).join(', ')} or set exit:`,
            at(''),
          );
        }
      } else if (only?.builtin !== EXITS[exit].builtin) {
        const wrong = exitBinding.value.find((d) => d.builtin !== EXITS[exit!].builtin) ?? exitBinding.value[0]!;
        throw new GraphError(
          `exit ${exit} runs ${EXITS[exit].builtin}, but stage "${exitStage}" is bound to ${describeNode(wrong)}; bind it to { builtin: ${EXITS[exit].builtin} } or change exit`,
          exitAt(),
        );
      }
      tail = [{ stage: exitStage, kind: exit }];
    }
    // what each exit needs from the pipeline: a ticket, an input, or (release) a tag
    for (const { stage: own, kind: exit } of tail) {
      const needs = EXITS[exit].needs;
      if (needs?.ticket && header.ticket !== undefined && header.ticket !== 'required') {
        throw new GraphError(
          `exit ${exit} posts on the run's issue, but pipeline "${name}" has ticket: ${header.ticket}; set ticket: required or pick another exit`,
          at(''),
        );
      }
      const input = needs?.input;
      if (input !== undefined && header.inputs?.[input.name] === undefined) {
        throw new GraphError(
          `exit ${exit} needs input "${input.name}" (${input.is}); declare it under pipelines.${name}.inputs`,
          at(''),
        );
      }
      if (input !== undefined && header.inputs?.[input.name]?.required !== true) {
        throw new GraphError(
          `exit ${exit} needs input "${input.name}" (${input.is}) on every run, but pipeline "${name}" makes it optional; set required: true on pipelines.${name}.inputs.${input.name}`,
          at(''),
        );
      }
      if (needs?.tag && header.inputs?.tag === undefined && !stages.slice(0, stages.indexOf(own)).some((s) => header.outputs?.[s]?.includes('tag'))) {
        throw new GraphError(`exit ${exit} needs a tag: declare input "tag" or list "tag" under outputs of an earlier stage`, at(''));
      }
    }
  }
  return { exit: tail[0]?.kind ?? exit, tail };
}

/** The steps in run order (hooks, slots, a router's route slot) and where each stage's region starts. */
function layoutSteps(ctx: BoundCtx): Pick<BuildCtx, 'steps' | 'regionStart'> {
  const { merged, o, name, headerSourced, header, stages, exitStage, router, bindings } = ctx;
  const hooks = Object.entries(merged.nodes).map(([nodeName, sourced]) => {
    const def = sourced.value;
    if (def.before === undefined && def.after === undefined) {
      throw new GraphError(
        `extension node "${nodeName}" needs "before" or "after"; attach it to a stage or all`,
        locate(sourced.locator, 'config', `nodes.${nodeName}`),
      );
    }
    for (const point of ['before', 'after'] as const) {
      const target = def[point];
      if (target !== undefined && target !== 'all' && !stages.includes(target)) {
        throw new GraphError(
          `"${point}: ${target}" names no stage of pipeline "${name}" (stages: ${stages.join(', ')}); attach it to one of those or all`,
          locate(sourced.locator, 'config', `nodes.${nodeName}.${point}`),
        );
      }
    }
    return { name: nodeName, def, source: sourced.source, layer: sourced.layer, locked: sourced.locked, ...(sourced.locator ? { locator: sourced.locator } : {}) };
  });

  const steps: Step[] = [];
  const regionStart = {} as Record<Stage, number>;
  const pushHook = (h: (typeof hooks)[number], stage: Step['stage']) =>
    steps.push({ id: h.name, name: h.name, stage, role: 'hook', def: h.def, slotLast: false, source: h.source, layer: h.layer, locked: h.locked, ...(h.locator ? { locator: h.locator } : {}) });

  for (const h of hooks.filter((h) => h.def.before === 'all')) pushHook(h, 'before-all');
  for (const stage of stages) {
    const before = hooks.filter((h) => h.def.before === stage);
    regionStart[stage] = steps.length;
    for (const h of before) pushHook(h, stage);
    if (router && stage === exitStage) {
      steps.push(...routeSlot());
      for (const h of hooks.filter((h) => h.def.after === stage)) pushHook(h, stage);
      continue;
    }
    const binding = bindings[stage]!;
    const slot = binding.value;
    slot.forEach((def, i) => {
      steps.push({
        id: slot.length > 1 ? `${stage}.${i}` : stage,
        name: stage,
        stage,
        role: 'slot',
        def,
        slotLast: i === slot.length - 1,
        source: binding.source,
        layer: binding.layer,
        locked: binding.locked,
        ...(binding.locator ? { locator: binding.locator } : {}),
        key: slotKey(binding.locator, stage, i, slot.length),
      });
    });
    for (const h of hooks.filter((h) => h.def.after === stage)) pushHook(h, stage);
  }
  for (const h of hooks.filter((h) => h.def.after === 'all')) pushHook(h, 'after-all');

  /** A router's route stage: label rules, the choose agent and its pick gate (when choose is set), then the handoff. */
  function routeSlot(): Step[] {
    const { choose } = header;
    const where = { source: headerSourced.source, layer: headerSourced.layer, locked: headerSourced.locked, ...(headerSourced.locator ? { locator: headerSourced.locator } : {}) };
    // ids keep their place whether or not choose is set, so route.3 is always the handoff
    const defs: { id: string; def: NodeDef; key: string }[] = [{ id: 'route.0', def: { builtin: 'percolator.route_rules' }, key: 'router' }];
    if (choose !== undefined) {
      const { from, confirm: _c, prompt, ...agent } = choose;
      defs.push({ id: ROUTE_CHOOSE, def: { ...agent, prompt: prompt ?? pickPrompt(from, o.descriptions) }, key: 'choose' });
      defs.push({ id: PICK_GATE, def: { kind: 'gate', on_fail: { back_to: 'route', max_rounds: 3 } }, key: 'choose' });
    }
    defs.push({ id: 'route.3', def: { builtin: 'percolator.route' }, key: 'router' });
    return defs.map((d, i) => ({
      id: d.id,
      name: d.id === PICK_GATE ? PICK_GATE : 'route',
      stage: 'route',
      role: 'slot' as const,
      def: d.def,
      slotLast: i === defs.length - 1,
      ...where,
      key: `pipelines.${name}.${d.key}`,
      ...(d.id === PICK_GATE && choose !== undefined ? { choices: [...choose.from] } : {}),
    }));
  }

  const seen = new Set<string>();
  for (const s of steps) {
    if (seen.has(s.id)) {
      // the hook is the one to rename, whichever of the two comes first
      const hook = s.role === 'hook' ? s : steps.find((x) => x.id === s.id && x.role === 'hook');
      throw new GraphError(`node "${s.id}" clashes with a core step id; rename it`, locate(hook?.locator, 'config', `nodes.${s.id}`));
    }
    seen.add(s.id);
  }
  return { steps, regionStart };
}

/** Loop stages, back-edges and fail routes. */
function deriveEdges(ctx: BuildCtx): Pick<Graph, 'loopStages' | 'backEdges' | 'failRoutes'> {
  const { merged, name, stages, router, tail, steps, regionStart } = ctx;
  // a reject must not run an exit again: feature and a router end in one exit stage
  const exitStages = tail.length > 0 ? tail.map((e) => e.stage) : [stages.at(-1)!];
  // loop stages: review always (default 3 rounds), any other stage whose last slot node sets max_rounds
  const lastSlotOf = (stage: string) => steps.findLast((s) => s.role === 'slot' && s.stage === stage)!;
  const loopStages = stages.filter((stage) => stage === 'review' || lastSlotOf(stage).def.max_rounds !== undefined);
  if (loopStages[0] === 'intake') {
    const step = lastSlotOf('intake');
    throw new GraphError(
      'stage "intake" cannot loop: there is no stage before it; remove max_rounds',
      locate(step.locator, 'config', `bindings.intake`),
    );
  }
  const loopLast = new Map(loopStages.map((stage) => [lastSlotOf(stage), stage]));

  // the user cannot change these gates' caps, so the rules' ceiling clamps them here
  const builtInGate = (step: Step) =>
    (step.role === 'hook' && step.id === CORE_GROOM_GATE.name) || (router && step.role === 'slot' && step.id === PICK_GATE);
  const ceiling = Math.min(...merged.rules.map((r) => r.value.max_rounds_ceiling ?? Infinity));
  const backEdges: Record<string, BackEdge> = {};
  for (const step of steps) {
    const onFail = step.def.on_fail;
    if (!onFail) {
      if (!loopLast.has(step) && isImplicitGate(step, loopStages, steps)) {
        const to = implicitBackTo(step, stages, exitStages, steps);
        backEdges[step.id] = {
          id: step.id,
          fromStepId: step.id,
          toStepIndex: regionStart[to]!,
          jumpAfterIndex: steps.indexOf(step),
          maxRounds: Math.min(3, ceiling),
          onCap: 'escalate',
        };
      }
      continue;
    }
    const where = (key: string) => locate(step.locator, 'config', `${stepKey(step)}.${key}`);
    const loopStage = loopLast.get(step);
    if (loopStage !== undefined) {
      throw new GraphError(
        loopStage === 'review'
          ? 'review loop is core-owned; set max_rounds on the review binding instead'
          : `${loopStage} loop is set by max_rounds on its binding; remove on_fail from its last node`,
        where('on_fail'),
      );
    }
    if (step.stage === 'before-all') {
      throw new GraphError(
        'a before-all hook cannot declare on_fail (no earlier stage to return to); remove on_fail or attach the hook to a stage',
        where('on_fail'),
      );
    }
    if (!stages.includes(onFail.back_to)) {
      throw new GraphError(
        `back_to "${onFail.back_to}" is not a stage of pipeline "${name}" (stages: ${stages.join(', ')}); use one of those`,
        where('on_fail.back_to'),
      );
    }
    // an after-all hook runs past the last stage, so it may target any stage
    const own = step.stage === 'after-all' ? stages.length - 1 : stages.indexOf(step.stage);
    if (stages.indexOf(onFail.back_to) > own) {
      throw new GraphError(
        `back_to must point to an earlier stage (got "${onFail.back_to}" at "${step.id}"); use "${stages[own]}" or an earlier stage`,
        where('on_fail.back_to'),
      );
    }
    backEdges[step.id] = {
      id: step.id,
      fromStepId: step.id,
      toStepIndex: regionStart[onFail.back_to]!,
      jumpAfterIndex: steps.indexOf(step),
      // rule checks exempt the core gate, so its cap is clamped to the ceiling here
      maxRounds: builtInGate(step) ? Math.min(onFail.max_rounds, ceiling) : onFail.max_rounds,
      onCap: 'escalate',
    };
  }

  const failRoutes: Record<string, string> = {};
  for (const stage of loopStages) {
    const last = lastSlotOf(stage);
    const previous = stages[stages.indexOf(stage) - 1]!;
    backEdges[last.id] = {
      id: last.id,
      fromStepId: last.id,
      toStepIndex: regionStart[previous]!,
      // after-hooks of the stage run every round, so the jump happens after the stage's last step
      jumpAfterIndex: steps.findLastIndex((s) => s.stage === stage),
      maxRounds: last.def.max_rounds ?? DEFAULT_MAX_ROUNDS,
      onCap: 'continue',
    };
    // any slot node's fail in a loop stage is a round of it; a step's own on_fail is more specific
    for (const s of steps) if (s.role === 'slot' && s.stage === stage) failRoutes[s.id] = last.id;
    // so is a reject of a gate without on_fail after a node of it (one opening the stage has its own edge)
    for (const s of steps) {
      if (s.stage !== stage || s === last || s.def.on_fail !== undefined || s.def.kind !== 'gate' || !followsOwnStage(s, steps)) continue;
      // its reject is a round of the loop, so the stage the loop goes back to must have an agent to act on it
      if (!hasAgent(previous, steps)) {
        throw new GraphError(
          `gate "${s.id}" runs after ${stage}, whose loop goes back to ${previous}, a stage with no agent to act on a reject; give it on_fail: { back_to: <stage>, max_rounds: <n> }, or attach it before ${stage}`,
          locate(s.locator, 'config', s.role === 'hook' ? `${stepKey(s)}.after` : stepKey(s)),
        );
      }
      failRoutes[s.id] = last.id;
    }
  }
  for (const id of Object.keys(backEdges)) failRoutes[id] = id;
  return { loopStages, backEdges, failRoutes };
}

/**
 * A gate with no on_fail that gets its own edge: a reject sends the run back to the stage it follows. One after a
 * node of a loop stage counts as a round of that loop instead; one opening a loop stage goes back at once, so a
 * rejected round does not run the stage first.
 */
function isImplicitGate(step: Step, loopStages: readonly string[], steps: readonly Step[]): boolean {
  if (step.def.on_fail !== undefined || step.def.kind !== 'gate') return false;
  return !loopStages.includes(step.stage) || !followsOwnStage(step, steps);
}

/** The gate runs after its stage's work: `after: <stage>`, or a slot gate after another node of its slot. */
function followsOwnStage(step: Step, steps: readonly Step[]): boolean {
  if (step.role === 'hook') return step.def.after === step.stage;
  return steps.some((s) => s.role === 'slot' && s.stage === step.stage && steps.indexOf(s) < steps.indexOf(step));
}

/**
 * The stage a gate without on_fail goes back to on reject: the stage it runs after (`after: X`, or a slot
 * gate after another node of its slot), else the stage before the one it opens. A stage with no agent
 * (intake, a script-only stage) could not act on the feedback, so the reject goes back to the nearest
 * earlier stage that has one. Refused when there is none.
 */
function implicitBackTo(step: Step, stages: readonly string[], exitStages: readonly string[], steps: readonly Step[]): string {
  const target = followedStage(step, stages, exitStages, steps);
  const back = stages.slice(0, stages.indexOf(target) + 1).findLast((stage) => hasAgent(stage, steps));
  if (back !== undefined) return back;
  const first = stages.find((stage) => hasAgent(stage, steps));
  const followsOwn = followsOwnStage(step, steps);
  const key = step.role === 'slot' ? stepKey(step) : `${stepKey(step)}.${followsOwn ? 'after' : 'before'}`;
  throw new GraphError(
    `gate "${step.id}" runs ${followsOwn ? 'after' : 'before'} ${step.stage}, so a reject has no earlier stage with an agent to go back to; ${first === undefined ? 'give it on_fail: { back_to: <stage>, max_rounds: <n> }' : `attach it after ${first} or a later stage`}, or remove it`,
    locate(step.locator, 'config', key),
  );
}

/** The stage has an agent slot node, which can act on a reject's feedback. */
function hasAgent(stage: string, steps: readonly Step[]): boolean {
  return steps.some((s) => s.role === 'slot' && s.stage === stage && effectiveKind(s.def) === 'agent');
}

/** The stage a gate without on_fail follows: see implicitBackTo. */
function followedStage(step: Step, stages: readonly string[], exitStages: readonly string[], steps: readonly Step[]): string {
  const where = (key: string) => locate(step.locator, 'config', key);
  if (step.stage === 'before-all') {
    throw new GraphError(
      `gate "${step.id}" runs before all stages, so a reject has no stage to go back to; attach it before or after a stage, or remove it`,
      where(`${stepKey(step)}.before`),
    );
  }
  if (step.stage === 'after-all') {
    throw new GraphError(
      `gate "${step.id}" runs after all stages, so a reject has no stage to go back to; attach it after a stage, or give it on_fail: { back_to: <stage>, max_rounds: <n> }`,
      where(`${stepKey(step)}.after`),
    );
  }
  const stage = step.stage;
  const followsOwn = followsOwnStage(step, steps);
  if (followsOwn && exitStages.length === 1 && stage === exitStages[0]) {
    throw new GraphError(
      `gate "${step.id}" runs after ${stage}, the exit stage, so a reject would deliver again; attach it before ${stage}, or give it on_fail: { back_to: <stage>, max_rounds: <n> }`,
      where(step.role === 'hook' ? `${stepKey(step)}.after` : stepKey(step)),
    );
  }
  // with more than one exit stage: after any of them, or opening one after the first, an exit has already run
  const exitIndex = exitStages.indexOf(stage);
  if (exitStages.length > 1 && (followsOwn ? exitIndex >= 0 : exitIndex > 0)) {
    const runs = followsOwn ? `after ${stage}, an exit stage` : `before ${stage}, an exit stage after ${exitStages[0]}`;
    throw new GraphError(
      `gate "${step.id}" runs ${runs}, so a reject would deliver again; attach it before ${exitStages[0]}, or give it on_fail: { back_to: <stage>, max_rounds: <n> }`,
      where(step.role === 'hook' ? `${stepKey(step)}.${followsOwn ? 'after' : 'before'}` : stepKey(step)),
    );
  }
  if (followsOwn) return stage;
  const previous = stages[stages.indexOf(stage) - 1];
  if (previous === undefined) {
    throw new GraphError(
      `gate "${step.id}" runs before ${stage}, so a reject has no earlier stage to go back to; attach it after ${stage} or a later stage, or remove it`,
      where(step.role === 'hook' ? `${stepKey(step)}.before` : stepKey(step)),
    );
  }
  return previous;
}

/** A built-in step standing in for a stage's slot. */
function builtStep(id: string, stage: string, builtin: string): Step {
  return { id, name: id, stage, role: 'slot', def: { builtin }, slotLast: true, source: 'core', layer: -1, locked: false };
}

function refuseClash(steps: readonly Step[], id: string): void {
  const clash = steps.find((s) => s.id === id);
  if (clash !== undefined) {
    throw new GraphError(`node "${id}" clashes with a core step id; rename it`, locate(clash.locator, 'config', stepKey(clash)));
  }
}

/** Keeps the edges (and the fail routes to them) the kept steps use, with step indexes moved by `shift`. */
function keepEdges(g: Graph, keep: (e: BackEdge) => boolean, ids: Set<string>, shift: number) {
  const backEdges: Record<string, BackEdge> = {};
  for (const [id, e] of Object.entries(g.backEdges)) {
    if (keep(e)) backEdges[id] = { ...e, toStepIndex: e.toStepIndex - shift, jumpAfterIndex: e.jumpAfterIndex - shift };
  }
  const failRoutes = Object.fromEntries(Object.entries(g.failRoutes).filter(([step, edge]) => ids.has(step) && edge in backEdges));
  return { backEdges, failRoutes };
}

/** A fan-out run: every step before the fanned stage, then the fan-out step that starts and waits for the slices. */
function sliceParent(g: Graph, fanStage: string): Graph {
  const cut = g.regionStart[fanStage]!;
  const before = g.steps.slice(0, cut);
  refuseClash(before, fanStage);
  const steps = [...before, builtStep(fanStage, fanStage, 'percolator.fan_out')];
  const stages = g.stages.slice(0, g.stages.indexOf(fanStage) + 1);
  const earlier = stages.slice(0, -1);
  return {
    ...g,
    stages,
    contracts: { ...Object.fromEntries(earlier.map((s) => [s, g.contracts[s]!])), [fanStage]: ['slices_done'] },
    loopStages: g.loopStages.filter((s) => earlier.includes(s)),
    steps,
    // the parent ends at its fan-out step: each slice run runs the exit tail
    exitSteps: [],
    regionStart: Object.fromEntries(stages.map((s) => [s, g.regionStart[s]!])),
    ...keepEdges(g, (e) => e.jumpAfterIndex < cut, new Set(steps.map((s) => s.id)), 0),
  };
}

/** Where a child run is cut from its whole pipeline: its seed builtin and how errors name the cut. */
type SliceCut = {
  seed: 'percolator.seed' | 'percolator.stack_seed';
  /** the cut in an error's words, after "runs before" */
  at: (from: string) => string;
  /** the error for a stage that cannot start a child run */
  badStage: (from: string, pipeline: string) => string;
  /** the error for a stage loop crossing the cut, when it has its own wording */
  stageLoop?: (stage: string, target: string) => string;
};

const FAN_OUT_CUT: SliceCut = {
  seed: 'percolator.seed',
  at: (from) => `the fan-out at ${from}`,
  badStage: (from, pipeline) => `stage "${from}" of pipeline "${pipeline}" cannot start a fan-out slice; set fan_out.stage to a stage after intake`,
  // a stage loop always returns to the stage before it, so only an earlier fan-out stage can hold it
  stageLoop: (stage, target) =>
    `${stage} loops back to ${target} every round, so it cannot start a fan-out slice; set fan_out.stage to ${target} or an earlier stage`,
};

const STACK_CUT: SliceCut = {
  seed: 'percolator.stack_seed',
  at: (from) => `${from}, where each PR of a stack starts`,
  badStage: (_from, pipeline) => `stack: pipeline "${pipeline}" needs an implement stage with a stage after it; add implement before its exit`,
};

/**
 * One child run: a seed step as its intake (the parent's outputs plus the slice), then every step from
 * `sliceFrom` on, with loop indexes moved onto the shorter step list. A loop back before `sliceFrom` is refused.
 */
function sliceChild(g: Graph, sliceFrom: string, how: SliceCut = FAN_OUT_CUT): Graph {
  if (!g.stages.includes(sliceFrom) || sliceFrom === 'intake') throw new GraphError(how.badStage(sliceFrom, g.pipeline));
  const cut = g.regionStart[sliceFrom]!;
  for (const e of Object.values(g.backEdges)) {
    if (e.jumpAfterIndex < cut || e.toStepIndex >= cut) continue;
    const step = g.steps.find((s) => s.id === e.fromStepId)!;
    const target = g.stages.find((s) => g.regionStart[s] === e.toStepIndex)!;
    const key = step.def.on_fail !== undefined ? `${stepKey(step)}.on_fail.back_to` : stepKey(step);
    if (step.def.on_fail === undefined && g.loopStages.includes(step.stage) && how.stageLoop !== undefined) {
      throw new GraphError(how.stageLoop(step.stage, target), locate(step.locator, 'config', key));
    }
    if (isImplicitGate(step, g.loopStages, g.steps)) {
      const followed = followedStage(step, g.stages, [], g.steps);
      if (g.regionStart[followed]! >= cut) {
        // it already follows a stage of the slice: the reject skips back past stages without an agent
        throw new GraphError(
          `${step.id} goes back to ${target} on reject, the nearest earlier stage with an agent, because ${followed} has no agent; ${target} runs before ${how.at(sliceFrom)}, so give it on_fail with back_to ${sliceFrom} or later, or add an agent to ${followed}`,
          locate(step.locator, 'config', key),
        );
      }
      throw new GraphError(
        `${step.id} goes back to ${target} on reject (a gate without on_fail returns to the stage it follows), which runs before ${how.at(sliceFrom)}; attach it after ${sliceFrom} or later, or give it on_fail with back_to ${sliceFrom} or later`,
        locate(step.locator, 'config', key),
      );
    }
    throw new GraphError(
      `${step.id} loops back to ${target}, which runs before ${how.at(sliceFrom)}; loop back to ${sliceFrom} or later`,
      locate(step.locator, 'config', key),
    );
  }
  const after = g.steps.slice(cut);
  refuseClash(after, 'intake');
  const steps = [builtStep('intake', 'intake', how.seed), ...after];
  const stages = ['intake', ...g.stages.slice(g.stages.indexOf(sliceFrom))];
  const shift = cut - 1;
  return {
    ...g,
    stages,
    contracts: { intake: ['ticket', 'slice'], ...Object.fromEntries(stages.slice(1).map((s) => [s, g.contracts[s]!])) },
    loopStages: g.loopStages.filter((s) => stages.includes(s)),
    steps,
    regionStart: { intake: 0, ...Object.fromEntries(stages.slice(1).map((s) => [s, g.regionStart[s]! - shift])) },
    ...keepEdges(g, (e) => e.jumpAfterIndex >= cut, new Set(steps.map((s) => s.id)), shift),
  };
}

/** Refuses a guard on implement in a stacking pipeline: each PR's run guards implement itself (withStackGuards). */
function refuseStackWhen(steps: readonly Step[]): void {
  const guarded = steps.find((s) => s.role === 'slot' && s.stage === 'implement' && s.def.when !== undefined);
  if (guarded === undefined) return;
  throw new GraphError(
    "stack: needs implement to run in every PR run's fix rounds, so its binding cannot have a when; remove when from implement",
    locate(guarded.locator, 'config', `${stepKey(guarded)}.when`),
  );
}

/** A PR run's implement runs only in a fix round: once a step wrote findings (review, a hook, a seed conflict). */
function withStackGuards(g: Graph): Graph {
  const steps = g.steps.map((s) => (s.role === 'slot' && s.stage === 'implement' ? { ...s, def: { ...s.def, when: { output: 'findings' } } } : s));
  return { ...g, steps };
}

/** The whole graph with the stack step after implement's last step (its after-hooks included), indexes moved past it. */
function withStackStep(g: Graph): Graph {
  refuseClash(g.steps, STACK_STEP);
  const at = g.steps.findLastIndex((s) => s.stage === 'implement') + 1;
  const stack: Step = {
    id: STACK_STEP,
    name: STACK_STEP,
    stage: 'implement',
    // a hook, so implement's contract is not checked on it
    role: 'hook',
    def: { builtin: 'percolator.stack', after: 'implement' },
    slotLast: false,
    source: 'core',
    layer: -1,
    locked: true,
  };
  const move = (i: number) => (i >= at ? i + 1 : i);
  return {
    ...g,
    steps: [...g.steps.slice(0, at), stack, ...g.steps.slice(at)],
    regionStart: Object.fromEntries(Object.entries(g.regionStart).map(([s, i]) => [s, move(i)])) as Record<Stage, number>,
    backEdges: Object.fromEntries(
      Object.entries(g.backEdges).map(([id, e]) => [id, { ...e, toStepIndex: move(e.toStepIndex), jumpAfterIndex: move(e.jumpAfterIndex) }]),
    ),
  };
}
