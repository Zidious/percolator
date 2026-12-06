import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, loadLocated } from './config/load.ts';
import type { Located } from './config/load.ts';
import { locate } from './config/locate.ts';
import type { Locator, Where } from './config/locate.ts';
import { checkGlobalStages, checkPipelines, pickPipeline, pipelineSpecs } from './config/pipelines.ts';
import type { PipelineSpec } from './config/pipelines.ts';
import { effectiveKind, GraphFragmentSchema, UserConfigSchema } from './config/schema.ts';
import type { GraphFragment, GroundSpec, NodeDef, Profile, UserConfig } from './config/schema.ts';
import type { LineIndex } from './config/locate.ts';
import { selectProfile } from './config/profile.ts';
import { buildGraph } from './graph/build.ts';
import type { Graph } from './graph/build.ts';
import { CORE_STAGES } from './graph/core.ts';
import { mergePipelines } from './graph/merge.ts';
import type { MergedPipeline } from './graph/merge.ts';
import { checkRules, RuleViolationError } from './graph/rules.ts';
import { cliGit } from './grounds/git.ts';
import type { Git } from './grounds/git.ts';
import { checkAgents } from './adapters/check.ts';
import { collectLayers } from './grounds/layers.ts';
import type { LayerRoot } from './grounds/layers.ts';
import { appliesToNames, checkGraphReferences } from './grounds/mappings.ts';
import type { AppliesToScope, Layer, ResolvedMapping } from './grounds/mappings.ts';
import type { ResolvedGround } from './grounds/resolve.ts';
import { resolveGrounds } from './grounds/resolve.ts';

export type ValidateOptions = {
  configFile: string;
  cwd: string;
  profile?: string;
  /** The pipeline to validate (default: the profile's default pipeline). */
  pipeline?: string;
  /** Build one fan-out slice's graph, from this stage on (a fan-out child run); default the whole (or parent) graph. */
  sliceFrom?: string;
  /** Build one PR's run of a stacking pipeline (a stack child run); default the whole graph with its stack step. */
  stackChild?: boolean;
  update?: boolean;
  home?: string;
  git?: Git;
  /** Test hook: loads the repo layer (default loadLocated with the fragment schema). */
  loadRepoLayer?: (file: string) => Promise<Located<GraphFragment>>;
  /** Test hook: stats the repo layer (default fs.lstat); only ENOENT means absent. */
  lstatRepoLayer?: (file: string) => Promise<unknown>;
};

export type ValidateResult = {
  profile: string;
  graph: Graph;
  /** A fan-out pipeline's slice-run graph (from fan_out.stage on), beside the parent's `graph`; else undefined. */
  slice?: Graph;
  /** A stacking pipeline's PR-run graph (from implement on), beside the parent's `graph`; else undefined. */
  stackChild?: Graph;
  mappings: ResolvedMapping[];
  grounds: Record<string, ResolvedGround>;
  groundVersions: Record<string, string>;
  /** The selected profile's blocks as written (undefined when absent). */
  runtime: Profile['runtime'];
  tracker: Profile['tracker'];
  /** The validated pipeline. */
  pipeline: PipelineSpec;
  /** Every pipeline of the profile. */
  pipelines: Record<string, PipelineSpec>;
  /** The validated pipeline after every layer merged, each value with its source and lock. */
  merged: MergedPipeline;
  /** The layers merged for it, in merge order (the pipeline's own use included). */
  layers: Layer[];
};

/** Validates one pipeline of the selected profile: `opts.pipeline`, or the profile's default. */
export async function validate(opts: ValidateOptions): Promise<ValidateResult> {
  const l = await load(opts);
  const part = opts.sliceFrom !== undefined ? { sliceFrom: opts.sliceFrom } : opts.stackChild === true ? { stackChild: true as const } : undefined;
  return validatePipeline(l, pickPipeline(l.specs, opts.pipeline, l.name, l.pipelinesWhere).name, part);
}

/** Validates every pipeline of the selected profile in order (grounds resolved once); throws the first error. */
export async function validateAll(opts: ValidateOptions): Promise<ValidateResult[]> {
  const l = await load(opts);
  const out: ValidateResult[] = [];
  for (const name of Object.keys(l.specs)) out.push(await validatePipeline(l, name));
  return out;
}

/**
 * Validates every pipeline of the selected profile, keeping each pipeline's own error instead of throwing it.
 * A config-level error (loading, profile, grounds, default pipeline) still throws.
 */
export async function validateEach(
  opts: ValidateOptions,
): Promise<{ profile: string; pipelines: Record<string, PipelineSpec>; results: Record<string, ValidateResult | Error> }> {
  const l = await load(opts);
  const results: Record<string, ValidateResult | Error> = {};
  for (const name of Object.keys(l.specs)) {
    try {
      results[name] = await validatePipeline(l, name);
    } catch (err) {
      results[name] = err instanceof Error ? err : new Error(String(err));
    }
  }
  return { profile: l.name, pipelines: l.specs, results };
}

/** What `perc config show` reads: the selected profile, and each validated pipeline with its merge. */
export type ConfigInspection = {
  profile: string;
  configFile: string;
  /** Every profile name in the config, in order. */
  profiles: string[];
  profileDef: Profile;
  parent?: { name: string; profile: Profile };
  /** The config file's line index. */
  lines: LineIndex;
  base: { layers: Layer[]; mappings: ResolvedMapping[] };
  specs: Record<string, PipelineSpec>;
  results: ValidateResult[];
};

/**
 * Validates `opts.pipeline`, or every pipeline of the selected profile (config order), as validate and
 * validateAll do (same errors), and keeps what they merged.
 */
export async function inspectConfig(opts: ValidateOptions): Promise<ConfigInspection> {
  const l = await load(opts);
  const names = opts.pipeline !== undefined ? [pickPipeline(l.specs, opts.pipeline, l.name, l.pipelinesWhere).name] : Object.keys(l.specs);
  const results: ValidateResult[] = [];
  for (const name of names) results.push(await validatePipeline(l, name));
  return {
    profile: l.name,
    configFile: l.configFile,
    profiles: l.profileNames,
    profileDef: l.profile,
    ...(l.parent !== undefined ? { parent: l.parent } : {}),
    lines: l.lines,
    base: l.base,
    specs: l.specs,
    results,
  };
}

/** The repo layer's file: `.percolator/percolator.yaml` at the git toplevel of `cwd`, else in `cwd`. */
export async function repoLayerFile(cwd: string, git: Git): Promise<string> {
  const repoRoot = (await git.toplevel(cwd)) ?? cwd;
  return path.join(repoRoot, '.percolator', 'percolator.yaml');
}

type Loaded = {
  configFile: string;
  /** The config file's line index. */
  lines: LineIndex;
  profileNames: string[];
  name: string;
  profile: Profile;
  parent: { name: string; profile: Profile } | undefined;
  grounds: Record<string, ResolvedGround>;
  roots: LayerRoot[];
  profileLocator: { file: string; lines: LineIndex; prefix: string };
  /** Where errors about the profile's pipelines point: its `pipelines:` line, else the profile's. */
  pipelinesWhere: Where;
  /** The layers and mappings without any pipeline's own `use`. */
  base: { layers: Layer[]; mappings: ResolvedMapping[] };
  specs: Record<string, PipelineSpec>;
  /** mergeOf, per pipeline. */
  merges: Map<string, Promise<PipelineMerge>>;
  /** namesOf, per pipeline. */
  names: Map<string, Promise<Set<string> | undefined>>;
};

/** A pipeline's layers and mappings (its own use included) and their merge. */
type PipelineMerge = { layers: Layer[]; mappings: ResolvedMapping[]; merged: Record<string, MergedPipeline>; pipelines: Record<string, PipelineSpec> };

/** `pipelineName`'s merge, built once per load: validating it and checking another pipeline's mappings share it. */
function mergeOf(l: Loaded, pipelineName: string): Promise<PipelineMerge> {
  let merge = l.merges.get(pipelineName);
  if (merge === undefined) {
    merge = (async () => {
      // a pipeline's own use maps like its layer's use, located under pipelines.<p>, just before that layer
      const roots = l.roots.flatMap((r): LayerRoot[] => {
        const use = r.fragment.pipelines?.[pipelineName]?.use ?? [];
        if (use.length === 0) return [r];
        const prefix = [r.locator?.prefix, 'pipelines', pipelineName].filter((x) => x !== undefined && x !== '').join('.');
        return [{ source: r.source, use, fragment: {}, ...(r.locator ? { locator: { ...r.locator, prefix } } : {}) }, r];
      });
      const { layers, mappings } =
        roots.length === l.roots.length ? l.base : await collectLayers({ roots, grounds: l.grounds, configFile: l.configFile });
      const merged = mergePipelines(layers);
      return { layers, mappings, merged, pipelines: pipelineSpecs(merged, l.name, l.pipelinesWhere) };
    })();
    l.merges.set(pipelineName, merge);
  }
  return merge;
}

async function validatePipeline(l: Loaded, pipelineName: string, part?: { sliceFrom: string } | { stackChild: true }): Promise<ValidateResult> {
  const { layers, mappings, merged, pipelines } = await mergeOf(l, pipelineName);
  const pipeline = pickPipeline(pipelines, pipelineName, l.name, l.pipelinesWhere);
  const selected = merged[pipelineName]!;
  // the header's stages are the graph's; rules are checked first, as before pipelines
  const violations = [...checkGlobalStages(merged, pipelines, l.name), ...checkRules(selected, pipeline.stages ?? CORE_STAGES)];
  if (violations.length > 0) throw new RuleViolationError(violations, l.configFile);
  checkPipelines(merged, pipelines, l.name);
  const descriptions = Object.fromEntries(Object.values(pipelines).map((s) => [s.name, s.description]));
  const home = { profile: l.name, locator: l.profileLocator };
  const graph = buildGraph(selected, home, { descriptions, ...(part !== undefined ? { part } : {}) });
  const ownNames = await namesOf(l, pipelineName);
  const own: AppliesToScope | undefined = ownNames && { names: ownNames, of: `pipeline "${pipelineName}"` };
  // the profile's mappings reach every pipeline of the profile: a name any of them has is fine, and reaches only its
  // steps; a pipeline only another pipeline's own fragment declares is not one of the profile's
  const profilePipelines = Object.keys(l.specs);
  const all: Set<string>[] = [];
  for (const name of profilePipelines) {
    const names = await namesOf(l, name);
    if (names !== undefined) all.push(names);
  }
  // while a pipeline does not build, its names are unknown: nothing is refused for lack of them (its own error says why)
  const profileWide: AppliesToScope | undefined =
    all.length === profilePipelines.length ? { names: new Set(all.flatMap((s) => [...s])), of: `any pipeline in profile "${l.name}"` } : undefined;
  const shared = new Set(
    mappings
      .filter((m) =>
        l.base.layers.some(
          (layer) => layer.source === m.source && layer.locator?.file === m.locator?.file && layer.locator?.prefix === m.locator?.prefix,
        ),
      )
      .map(declaredAt),
  );
  await checkGraphReferences(graph, mappings, l.grounds, l.configFile, (m) => (shared.has(declaredAt(m)) ? profileWide : own));
  await checkAgents(graph, mappings, l.configFile);
  const fan = pipeline.fan_out;
  const slice = fan !== undefined && part === undefined ? buildGraph(selected, home, { descriptions, part: { sliceFrom: fan.stage } }) : undefined;
  const stackChild = pipeline.stack !== undefined && part === undefined ? buildGraph(selected, home, { descriptions, part: { stackChild: true } }) : undefined;
  return {
    profile: l.name,
    graph,
    ...(slice !== undefined ? { slice } : {}),
    ...(stackChild !== undefined ? { stackChild } : {}),
    mappings,
    grounds: l.grounds,
    groundVersions: Object.fromEntries(Object.values(l.grounds).map((g) => [g.name, groundVersion(g)])),
    runtime: l.profile.runtime ?? l.parent?.profile.runtime,
    tracker: l.profile.tracker ?? l.parent?.profile.tracker,
    pipeline,
    pipelines,
    merged: selected,
    layers,
  };
}

/** Where a mapping was declared: a pipeline's own `use` is told from the profile's by it. */
function declaredAt(m: ResolvedMapping): string {
  return JSON.stringify([m.source, m.locator?.file, m.locator?.prefix, m.path]);
}

/** What an applies_to entry may name across every run of a pipeline: its whole graph, and its slice or stack child runs. */
function pipelineNames(p: MergedPipeline, spec: PipelineSpec, home: { profile: string; locator: Locator }, descriptions: Record<string, string | undefined>): Set<string> {
  const parts: ({ sliceFrom: string } | { stackChild: true } | undefined)[] = [
    undefined,
    ...(spec.fan_out !== undefined ? [{ sliceFrom: spec.fan_out.stage }] : []),
    ...(spec.stack !== undefined ? [{ stackChild: true as const }] : []),
  ];
  return new Set(parts.flatMap((part) => [...appliesToNames(buildGraph(p, home, { descriptions, ...(part !== undefined ? { part } : {}) }))]));
}

/**
 * pipelineNames of `pipelineName`, from its own merge, built once per load; undefined when its config or one of its
 * graphs does not build (validating that pipeline reports why).
 */
function namesOf(l: Loaded, pipelineName: string): Promise<Set<string> | undefined> {
  let names = l.names.get(pipelineName);
  if (names === undefined) {
    names = (async () => {
      try {
        const { merged, pipelines } = await mergeOf(l, pipelineName);
        const spec = pickPipeline(pipelines, pipelineName, l.name, l.pipelinesWhere);
        const descriptions = Object.fromEntries(Object.values(pipelines).map((s) => [s.name, s.description]));
        return pipelineNames(merged[pipelineName]!, spec, { profile: l.name, locator: l.profileLocator }, descriptions);
      } catch (err) {
        if (!(err instanceof ConfigError)) throw err;
        return undefined;
      }
    })();
    l.names.set(pipelineName, names);
  }
  return names;
}

/** The graph fragment keys a profile sets, `use` aside (it is the layer's own mappings); derived from the schema so a new key is not dropped. */
export function profileFragment(p: Profile): LayerRoot['fragment'] {
  const fragment: Record<string, unknown> = {};
  for (const k of Object.keys(GraphFragmentSchema.shape)) {
    const value = (p as Record<string, unknown>)[k];
    if (k !== 'use' && value) fragment[k] = value;
  }
  return fragment as LayerRoot['fragment'];
}

async function load(opts: ValidateOptions): Promise<Loaded> {
  const git = opts.git ?? cliGit;
  const { data: config, lines } = await loadLocated(opts.configFile, UserConfigSchema);
  const remoteUrl = opts.profile === undefined ? await git.remoteUrl(opts.cwd) : undefined;
  const { name, profile } = selectProfile(config, {
    cwd: opts.cwd,
    realCwd: await fs.realpath(opts.cwd).catch(() => opts.cwd),
    configFile: opts.configFile,
    lines,
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(opts.profile !== undefined ? { override: opts.profile } : {}),
    ...(opts.home !== undefined ? { home: opts.home } : {}),
  });

  const configDir = path.dirname(path.resolve(opts.configFile));
  const specs = Object.fromEntries(
    Object.entries(config.grounds ?? {}).map(([n, spec]): [string, GroundSpec] => [
      n,
      'path' in spec && !path.isAbsolute(spec.path) && !spec.path.startsWith('~')
        ? { path: path.resolve(configDir, spec.path) }
        : spec,
    ]),
  );
  const grounds = await resolveGrounds(specs, {
    lockFile: path.join(path.dirname(opts.configFile), 'percolator.lock'),
    cacheDir: path.join(opts.home ?? os.homedir(), '.percolator', 'grounds'),
    git,
    configFile: opts.configFile,
    lines,
    ...(opts.update !== undefined ? { update: opts.update } : {}),
    ...(opts.home !== undefined ? { home: opts.home } : {}),
  });
  const profileLocator = { file: opts.configFile, lines, prefix: `profiles.${name}` };
  const rootOf = (n: string, p: Profile): LayerRoot => ({
    source: `profile:${n}`,
    locator: { file: opts.configFile, lines, prefix: `profiles.${n}` },
    use: p.use ?? [],
    fragment: profileFragment(p),
  });
  // every profile's extends is checked, so a broken one shows up whichever profile is selected
  for (const [n, p] of Object.entries(config.profiles)) {
    if (p.extends !== undefined) extendedProfile(config, n, p.extends, opts.configFile, lines);
  }
  const parent = profile.extends === undefined ? undefined : extendedProfile(config, name, profile.extends, opts.configFile, lines);
  const profileRoot = rootOf(name, profile);
  const repoFile = await repoLayerFile(opts.cwd, git);
  let repoLayer: Located<GraphFragment> | undefined;
  const repoPresent = await (opts.lstatRepoLayer ?? fs.lstat)(repoFile).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false; // only ENOENT means absent
      throw err;
    },
  );
  if (repoPresent) {
    if (profile.trust_repo_config !== true) {
      const w = locate({ file: opts.configFile, lines }, opts.configFile, `profiles.${name}`);
      throw new ConfigError(
        `${repoFile} exists, but profile "${name}" does not trust repo config (it can add nodes that run commands); set trust_repo_config: true in that profile to use it`,
        w.file,
        w.line,
        w.path,
      );
    }
    repoLayer = await (opts.loadRepoLayer ?? ((f: string) => loadLocated(f, GraphFragmentSchema)))(repoFile).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return undefined; // vanished since the check; any other failure is real
      throw err;
    });
  }
  const roots = parent ? [rootOf(parent.name, parent.profile), profileRoot] : [profileRoot];
  if (repoLayer) {
    roots.push({
      source: 'repo:.percolator/percolator.yaml',
      use: repoLayer.data.use ?? [],
      fragment: repoLayer.data,
      locator: { file: repoFile, lines: repoLayer.lines },
    });
  }
  const base = await collectLayers({ roots, grounds, configFile: opts.configFile });
  const { path: _path, ...pipelinesWhere } = locate({ file: opts.configFile, lines }, opts.configFile, `profiles.${name}.pipelines`);
  return {
    configFile: opts.configFile,
    lines,
    profileNames: Object.keys(config.profiles),
    name,
    profile,
    parent,
    grounds,
    roots,
    profileLocator,
    pipelinesWhere,
    base,
    specs: pipelineSpecs(mergePipelines(base.layers), name, pipelinesWhere),
    merges: new Map(),
    names: new Map(),
  };
}

/** The profile `name` extends, checked: it exists, is not `name` itself, and does not extend another. */
function extendedProfile(
  config: UserConfig,
  name: string,
  parentName: string,
  configFile: string,
  lines: LineIndex,
): { name: string; profile: Profile } {
  const fail = (message: string): ConfigError => {
    const w = locate({ file: configFile, lines }, configFile, `profiles.${name}.extends`);
    return new ConfigError(message, w.file, w.line, w.path);
  };
  if (parentName === name) throw fail('a profile cannot extend itself; extend another profile or remove extends');
  const parent = config.profiles[parentName];
  if (!parent) {
    throw fail(`unknown profile "${parentName}" (profiles: ${Object.keys(config.profiles).join(', ')}); extend one of those`);
  }
  if (parent.extends !== undefined) {
    throw fail(
      `profile "${parentName}" extends "${parent.extends}" itself; extends is one level only, so extend "${parent.extends}" directly`,
    );
  }
  return { name: parentName, profile: parent };
}

/** Human-readable ground version: `<ref> (<commit12>)` for git grounds, `local` for path grounds. */
export function groundVersion(g: ResolvedGround): string {
  return 'git' in g.source ? `${g.source.ref} (${g.commit.slice(0, 12)})` : 'local';
}

/** What runs a step: `builtin <name>`, `command <argv>`, `gate`, or `<agent>, model …, effort …, skills …`. */
function runsWith(def: NodeDef): string {
  const kind = effectiveKind(def);
  if (kind === 'builtin') return `builtin ${def.builtin}`;
  if (kind === 'script') return `command ${(def.command ?? []).join(' ')}`;
  if (kind === 'gate') return 'gate';
  const skills = [...(def.skill !== undefined ? [def.skill] : []), ...(def.skills ?? [])];
  return [
    def.agent,
    ...(def.model !== undefined ? [`model ${def.model}`] : []),
    ...(def.effort !== undefined ? [`effort ${def.effort}`] : []),
    ...(skills.length > 0 ? [`skills ${skills.join(', ')}`] : []),
  ].join(', ');
}

function describe(r: ValidateResult): string {
  const approvers = r.tracker?.approvers;
  // the gate falls back to the gh user only when the list is absent; an empty list lets no GitHub comment count
  const who =
    approvers === undefined
      ? 'the gh user running perc'
      : approvers.length === 0
        ? 'none on GitHub (only local perc approve/reject)'
        : approvers.join(', ');
  const lines = [`pipeline: ${r.pipeline.name}${r.pipeline.default ? ' (default)' : ''}`, `profile: ${r.profile}`, `approvers: ${who}`];
  const runtime = Object.entries(r.runtime ?? {});
  if (runtime.length > 0) lines.push(`runtime: ${runtime.map(([k, v]) => `${k} ${String(v)}`).join(', ')}`);
  for (const [name, version] of Object.entries(r.groundVersions)) lines.push(`ground ${name} ${version}`);
  for (const m of r.mappings) {
    const scope = m.applies_to.includes('*') ? '' : ` (applies to ${m.applies_to.join(', ')})`;
    lines.push(`${m.as} ${m.absPath}${scope}`);
  }
  lines.push('', ...graphLines(r.graph));
  const fan = r.pipeline.fan_out;
  if (fan !== undefined && r.slice !== undefined) {
    lines.push('', `slice runs (fan-out of ${fan.stage}, at most ${fan.max_parallel ?? 3} at a time):`, ...graphLines(r.slice));
  }
  return `${lines.join('\n')}\n`;
}

/** A graph's numbered steps, then its back-edges. */
function graphLines(g: Graph): string[] {
  const lines = ['steps:'];
  g.steps.forEach((s, i) => {
    const pos = s.role === 'hook' ? ` (${s.def.before !== undefined ? `before ${s.def.before}` : `after ${s.def.after}`})` : '';
    lines.push(`${i + 1}. ${s.id}${pos}: ${runsWith(s.def)}`);
  });
  lines.push('', 'back-edges:');
  for (const e of Object.values(g.backEdges)) {
    const target = g.steps[e.toStepIndex]!.stage;
    lines.push(`${e.fromStepId} → ${target} (max ${e.maxRounds}, ${e.onCap === 'continue' ? 'ask' : e.onCap})`);
  }
  return lines;
}

/** What `perc validate` prints: one block per pipeline, a blank line between them. */
export function validateText(results: ValidateResult[]): string {
  return results.map(describe).join('\n');
}
