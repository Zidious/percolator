import { locate } from './locate.ts';
import type { Locator } from './locate.ts';
import { checkConfigKey, keyHelp, normalizeKey } from './keys.ts';
import { STAGES } from './schema.ts';
import type { Profile } from './schema.ts';
import { CORE_STAGES, FEATURE } from '../graph/core.ts';
import { withDefaultBindings } from '../graph/build.ts';
import { HEADER_KEYS, withPrefix } from '../graph/merge.ts';
import { boardColumns } from '../tracker/board.ts';
import type { BoardConfig } from '../tracker/board.ts';
import type { Git } from '../grounds/git.ts';
import type { Layer, ResolvedMapping } from '../grounds/mappings.ts';
import { groundVersion, inspectConfig } from '../validate.ts';
import type { ConfigInspection, ValidateResult } from '../validate.ts';

/** One value of the effective config: where it came from and whether it is locked. */
export type ConfigValue = {
  key: string;
  value: unknown;
  source: string;
  file: string | null;
  line?: number;
  locked: boolean;
  lockedBy?: string;
  pipeline?: string;
  help?: string;
};

/** What `perc config show --json` prints (the panel's Config tab reads only this). */
export type ConfigShowJson = {
  schema: 1;
  profile: string;
  configFile: string;
  repo: string;
  /** The profile's default pipeline. */
  default: string;
  /** Every profile in the config. */
  profiles: string[];
  /** The pipelines shown, config order. */
  pipelines: string[];
  /** Each shown pipeline's layers in its merge order (`core` first for feature), pipeline after pipeline, each source once. */
  layers: { source: string; file: string | null }[];
  values: ConfigValue[];
};

/** A value and how to locate it: `path` is relative to the locator's prefix. */
type Entry = { value: ConfigValue; locator?: Locator; path: string };

const PROFILE_BLOCKS = ['extends', 'match', 'trust_repo_config', 'tracker', 'runtime'] as const;

function entry(
  o: { key: string; value: unknown; source: string; locked: boolean; pipeline?: string },
  locator: Locator | undefined,
  path: string,
  lockedBy?: string,
): Entry {
  const line = locator !== undefined ? locate(locator, o.source, path).line : undefined;
  const help = keyHelp(o.key);
  return {
    value: {
      key: o.key,
      value: o.value,
      source: o.source,
      file: locator?.file ?? null,
      ...(line !== undefined ? { line } : {}),
      locked: o.locked,
      ...(o.locked ? { lockedBy: lockedBy ?? o.source } : {}),
      ...(o.pipeline !== undefined ? { pipeline: o.pipeline } : {}),
      ...(help !== undefined ? { help } : {}),
    },
    ...(locator !== undefined ? { locator } : {}),
    path,
  };
}

/** Where each header key of pipeline `name` was last set, replaying the layers as mergePipelines does. */
function headerSources(layers: Layer[], name: string): { sources: Record<string, { source: string; locator?: Locator }>; lockedBy?: string } {
  const sources: Record<string, { source: string; locator?: Locator }> = {};
  if (name === 'feature') for (const k of Object.keys(FEATURE)) if (k !== 'name') sources[k] = { source: 'core' };
  let lockedBy: string | undefined;
  for (const { source, fragment, locator } of layers) {
    const p = fragment.pipelines?.[name];
    if (p === undefined || lockedBy !== undefined) continue;
    const inner = withPrefix(locator, name);
    for (const k of HEADER_KEYS) if (p[k] !== undefined) sources[k] = { source, ...(inner !== undefined ? { locator: inner } : {}) };
    if (p.required === true) lockedBy = source;
  }
  return lockedBy !== undefined ? { sources, lockedBy } : { sources };
}

const mappingId = (m: ResolvedMapping): string => `${m.source}|${m.locator?.file ?? ''}|${m.locator?.prefix ?? ''}|${m.path ?? ''}`;

function mappingEntry(m: ResolvedMapping, pipeline?: string): Entry {
  const { absPath: _a, ground: _g, commit: _c, source, locator, path: p, ...value } = m;
  const rel = p ?? '';
  const key = pipeline !== undefined && (locator?.prefix ?? '').split('.').slice(-2).join('.') === `pipelines.${pipeline}` ? `pipelines.${pipeline}.${rel}` : rel;
  return entry({ key, value, source, locked: m.required === true, ...(pipeline !== undefined ? { pipeline } : {}) }, locator, rel);
}

/** Which layer a value came from: a pipeline's own graph mappings add layers the profile's base does not have. */
const layerId = (l: { source: string; locator?: Locator | undefined }): string => `${l.source}|${l.locator?.file ?? ''}|${l.locator?.prefix ?? ''}`;

function pipelineEntries(r: ValidateResult, base: { layers: Layer[]; mappings: ResolvedMapping[] }): Entry[] {
  const name = r.pipeline.name;
  // feature's core stages and its nodes are written top-level; a stage of its own only under pipelines.feature
  const scoped = (k: string) =>
    name === 'feature' && !(k.startsWith('bindings.') && !(STAGES as readonly string[]).includes(k.slice('bindings.'.length)))
      ? k
      : `pipelines.${name}.${k}`;
  const out: Entry[] = [];
  const { sources, lockedBy } = headerSources(r.layers, name);
  const header = r.merged.header.value as Record<string, unknown>;
  for (const k of HEADER_KEYS) {
    if (header[k] === undefined) continue;
    const s = sources[k] ?? { source: r.merged.header.source };
    const value = k === 'board' ? boardColumns(header.board as BoardConfig) : header[k];
    out.push(entry({ key: `pipelines.${name}.${k}`, value, source: s.source, locked: lockedBy !== undefined, pipeline: name }, s.locator, k, lockedBy));
  }
  const stages = r.pipeline.stages ?? CORE_STAGES;
  const bindings = withDefaultBindings(r.merged.bindings, {
    isFeature: name === 'feature',
    exitStage: stages[stages.length - 1]!,
    exit: r.merged.header.value.exit,
  });
  for (const stage of stages) {
    const b = bindings[stage];
    if (b === undefined) continue;
    const value = b.value.length === 1 ? b.value[0] : b.value;
    out.push(entry({ key: scoped(`bindings.${stage}`), value, source: b.source, locked: b.locked, pipeline: name }, b.locator, `bindings.${stage}`));
  }
  for (const [n, node] of Object.entries(r.merged.nodes)) {
    out.push(entry({ key: scoped(`nodes.${n}`), value: node.value, source: node.source, locked: node.locked, pipeline: name }, node.locator, `nodes.${n}`));
  }
  const baseLayers = new Set(base.layers.map(layerId));
  for (const rs of r.merged.rules) {
    // top-level rules of a layer only this pipeline maps (its own use) apply to it alone
    if (rs.scope !== 'pipeline' && baseLayers.has(layerId(rs))) continue;
    out.push(entry({ key: `pipelines.${name}.rules`, value: rs.value, source: rs.source, locked: false, pipeline: name }, rs.locator, 'rules'));
  }
  const inBase = new Set(base.mappings.map(mappingId));
  for (const m of r.mappings) if (!inBase.has(mappingId(m))) out.push(mappingEntry(m, name));
  return out;
}

function profileEntries(ins: ConfigInspection): Entry[] {
  const out: Entry[] = [];
  const cfg: Locator = { file: ins.configFile, lines: ins.lines };
  for (const l of ins.base.layers) {
    if (l.fragment.rules) out.push(entry({ key: 'rules', value: l.fragment.rules, source: l.source, locked: false }, l.locator, 'rules'));
  }
  for (const m of ins.base.mappings) out.push(mappingEntry(m));
  for (const g of Object.values(ins.results[0]?.grounds ?? {})) {
    out.push(entry({ key: `grounds.${g.name}`, value: { ...g.source, version: groundVersion(g) }, source: 'config', locked: false }, cfg, `grounds.${g.name}`));
  }
  for (const block of PROFILE_BLOCKS) {
    const inherits = block === 'tracker' || block === 'runtime';
    const from: { name: string; profile: Profile } | undefined =
      ins.profileDef[block] !== undefined
        ? { name: ins.profile, profile: ins.profileDef }
        : inherits && ins.parent?.profile[block] !== undefined
          ? ins.parent
          : undefined;
    if (from === undefined) continue;
    out.push(entry({ key: block, value: from.profile[block], source: `profile:${from.name}`, locked: false }, cfg, `profiles.${from.name}.${block}`));
  }
  return out;
}

/** The effective config of the selected profile: every pipeline (or `o.pipeline`), each value with its source and lock. */
export async function configShow(o: {
  repoDir: string;
  configFile: string;
  profile?: string;
  pipeline?: string;
  key?: string;
  home: string;
  git?: Git;
}): Promise<ConfigShowJson> {
  // checked as written (pipelines.feature.bindings.<own stage> has no top-level form); narrow matches its other forms
  if (o.key !== undefined) checkConfigKey(o.key);
  const ins = await inspectConfig({
    configFile: o.configFile,
    cwd: o.repoDir,
    home: o.home,
    ...(o.profile !== undefined ? { profile: o.profile } : {}),
    ...(o.pipeline !== undefined ? { pipeline: o.pipeline } : {}),
    ...(o.git !== undefined ? { git: o.git } : {}),
  });
  const layers: { source: string; file: string | null }[] = [];
  const seen = new Set<string>();
  const add = (source: string, file: string | null) => {
    if (seen.has(source)) return;
    seen.add(source);
    layers.push({ source, file });
  };
  for (const r of ins.results) {
    if (r.pipeline.name === 'feature') add('core', null);
    for (const l of r.layers) add(l.source, l.locator?.file ?? null);
  }
  const entries = [...ins.results.flatMap((r) => pipelineEntries(r, ins.base)), ...profileEntries(ins)];
  return {
    schema: 1,
    profile: ins.profile,
    configFile: ins.configFile,
    repo: o.repoDir,
    default: Object.values(ins.specs).find((s) => s.default)?.name ?? 'feature',
    profiles: ins.profiles,
    pipelines: ins.results.map((r) => r.pipeline.name),
    layers,
    values: o.key === undefined ? entries.map((e) => e.value) : narrow(entries, o.key),
  };
}

/**
 * The forms of `written` a value's key may take: as written, normalised (feature's core stages and nodes in their
 * top-level form), and feature's form of a top-level bindings or nodes key (its own stages are keyed there).
 */
function keyForms(written: string): string[] {
  const key = normalizeKey(written);
  const feature = /^(bindings|nodes)(\.|$)/.test(key) ? [`pipelines.feature.${key}`] : [];
  return [...new Set([written, key, ...feature])];
}

/**
 * The values at `written`: a value of that key, every value under it, or the part of a value it points into
 * (located at the deeper path; a one-node binding reads a leading `0` as itself). `pipelines` alone is every pipeline's.
 */
function narrow(entries: Entry[], written: string): ConfigValue[] {
  const forms = keyForms(written);
  const key = normalizeKey(written);
  const pipeline = /^pipelines\.([^.]+)$/.exec(key)?.[1];
  const out: ConfigValue[] = [];
  for (const e of entries) {
    const own = e.value.key;
    const under = forms.some((k) => own === k || own.startsWith(`${k}.`));
    if (under || (pipeline !== undefined && e.value.pipeline === pipeline) || (key === 'pipelines' && e.value.pipeline !== undefined)) {
      out.push(e.value);
      continue;
    }
    if (!key.startsWith(`${own}.`)) continue;
    const rest = key.slice(own.length + 1).split('.');
    const oneNode = /(^|\.)bindings\.[^.]+$/.test(own) && !Array.isArray(e.value.value) && rest[0] === '0';
    let value: unknown = e.value.value;
    for (const seg of oneNode ? rest.slice(1) : rest) {
      value = value !== null && typeof value === 'object' && Object.hasOwn(value, seg) ? (value as Record<string, unknown>)[seg] : undefined;
      if (value === undefined) break;
    }
    if (value === undefined) continue;
    const line = e.locator !== undefined ? locate(e.locator, e.value.source, `${e.path}.${rest.join('.')}`).line : undefined;
    const help = keyHelp(key);
    const { line: _line, help: _help, ...base } = e.value;
    out.push({ ...base, key, value, ...(line !== undefined ? { line } : {}), ...(help !== undefined ? { help } : {}) });
  }
  return out;
}

const PIPELINE_GROUPS = ['settings', 'stages', 'nodes', 'rules', 'mappings'] as const;
const PROFILE_GROUPS = ['rules (every pipeline)', 'mappings', 'grounds', 'blocks'] as const;

/** The group of `show` a value is printed in. */
function groupOf(v: ConfigValue): string {
  if (v.pipeline !== undefined) {
    const scope = `pipelines.${v.pipeline}.`;
    const first = (v.key.startsWith(scope) ? v.key.slice(scope.length) : v.key).split('.')[0];
    return first === 'bindings' ? 'stages' : first === 'nodes' ? 'nodes' : first === 'rules' ? 'rules' : first === 'use' ? 'mappings' : 'settings';
  }
  const first = v.key.split('.')[0];
  return first === 'rules' ? 'rules (every pipeline)' : first === 'use' ? 'mappings' : first === 'grounds' ? 'grounds' : 'blocks';
}

function valueLines(v: ConfigValue): string[] {
  const where = v.file === null ? '' : `  ${v.line !== undefined ? `${v.file}:${v.line}` : v.file}`;
  const lock = v.locked ? `  locked by ${v.lockedBy ?? v.source}` : '';
  return [`    ${v.key} = ${JSON.stringify(v.value)}`, `      ${v.source}${where}${lock}`];
}

function groupLines(values: ConfigValue[], groups: readonly string[]): string[] {
  return groups.flatMap((g) => {
    const of = values.filter((v) => groupOf(v) === g);
    return of.length === 0 ? [] : [`  ${g}`, ...of.flatMap(valueLines)];
  });
}

/** What `perc config show` prints: the profile and its layers, then each pipeline's values by group, then the profile's. */
export function configShowText(j: ConfigShowJson, key?: string): string {
  if (key !== undefined && j.values.length === 0) return `${key}: not set\n`;
  const blocks: string[][] = [[`profile ${j.profile}  ${j.configFile}`, `layers: ${j.layers.map((l) => l.source).join(', ')}`]];
  for (const p of j.pipelines) {
    const lines = groupLines(j.values.filter((v) => v.pipeline === p), PIPELINE_GROUPS);
    if (lines.length > 0) blocks.push([`pipeline ${p}${p === j.default ? ' (default)' : ''}`, ...lines]);
  }
  const profile = groupLines(j.values.filter((v) => v.pipeline === undefined), PROFILE_GROUPS);
  if (profile.length > 0) blocks.push(['profile', ...profile]);
  return `${blocks.map((b) => b.join('\n')).join('\n\n')}\n`;
}
