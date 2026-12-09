import { CORE_GROOM_GATE, FEATURE } from '../graph/core.ts';
import type { PipelineHeader } from '../graph/core.ts';
import type { MergedPipeline } from '../graph/merge.ts';
import { appliesTo } from '../graph/rules.ts';
import type { Violation } from '../graph/rules.ts';
import { exitTail } from '../tracker/index.ts';
import type { ExitKind } from '../tracker/index.ts';
import { checkRequest } from '../run/request.ts';
import { knownTimeZone, parseCron } from '../util/cron.ts';
import { STACK_EVENT_KEYS } from './schema.ts';
import type { Trigger } from './schema.ts';
import { onTrigger } from './triggers.ts';
import type { TriggerKind } from './triggers.ts';
import { ConfigError } from './load.ts';
import { locate } from './locate.ts';
import type { Where } from './locate.ts';

/** A pipeline's header with every default filled in: what a run request is checked against. */
export type PipelineSpec = PipelineHeader & {
  name: string;
  ticket: 'required' | 'optional' | 'none';
  inputs: Record<string, { required: boolean; description?: string }>;
  default: boolean;
};

const fail = (message: string, where: Where): ConfigError => new ConfigError(message, where.file, where.line, where.path);

/** The profile's default pipeline: the one marked `default: true`, else feature. */
export function defaultPipeline(specs: Record<string, PipelineSpec>, profile: string, where: Where): string {
  const marked = Object.values(specs).filter((s) => s.default);
  if (marked.length > 1) {
    throw fail(`profile "${profile}" marks more than one default pipeline (${marked.map((s) => s.name).join(', ')}); keep default: true on one`, where);
  }
  if (marked.length === 1) return marked[0]!.name;
  if (specs.feature !== undefined) return 'feature';
  throw fail(`profile "${profile}" has no default pipeline; mark one with default: true`, where);
}

/** The pipeline named `name`, or the profile's default when no name is given. */
export function pickPipeline(specs: Record<string, PipelineSpec>, name: string | undefined, profile: string, where: Where): PipelineSpec {
  const picked = specs[name ?? defaultPipeline(specs, profile, where)];
  if (picked === undefined) {
    throw fail(
      `unknown pipeline "${name}" in profile "${profile}" (pipelines: ${Object.keys(specs).join(', ')}); pass one of those to --pipeline`,
      where,
    );
  }
  return picked;
}

/**
 * Top-level require_skills entries naming a stage that no pipeline of the profile has. checkRules skips
 * those per pipeline (a global rule need not fit every pipeline), so this catches the typo across them.
 */
export function checkGlobalStages(merged: Record<string, MergedPipeline>, specs: Record<string, PipelineSpec>, profile: string): Violation[] {
  const stages = new Set(Object.values(specs).flatMap((s) => s.stages ?? []));
  const out: Violation[] = [];
  // every pipeline carries the same copy of the top-level rule sets; feature always exists
  for (const { value, source, locator, scope } of merged.feature?.rules ?? []) {
    if (scope !== 'global') continue;
    for (const [k, req] of (value.require_skills ?? []).entries()) {
      if (req.stage === '*' || stages.has(req.stage)) continue;
      out.push({
        rule: 'require_skills',
        source,
        target: `rules.require_skills.${k}`,
        message: `names stage "${req.stage}", which no pipeline in profile "${profile}" has; use one of their stages or *`,
        where: locate(locator, source, `rules.require_skills.${k}.stage`),
      });
    }
    // checkRules skips an entry a pipeline cannot have; one that concerns none of them is a mistake
    for (const [k, req] of (value.required_nodes ?? []).entries()) {
      const name = typeof req === 'string' ? req : req.name;
      const concerned = Object.values(specs).some(
        (s) => merged[s.name]?.nodes[name] !== undefined || appliesTo(req, s.stages ?? FEATURE.stages ?? []),
      );
      if (concerned) continue;
      // the core gate's entry is wrong whatever its stage; another entry's stage is what no pipeline has
      const positioned = typeof req !== 'string' && name !== CORE_GROOM_GATE.name;
      const point = positioned && req.before !== undefined ? 'before' : 'after';
      const at = positioned ? (req.before ?? req.after) : undefined;
      out.push({
        rule: 'required_nodes',
        source,
        target: `rules.required_nodes.${k}`,
        message:
          at !== undefined
            ? `names stage "${at}", which no pipeline in profile "${profile}" has; use one of their stages or all`
            : `node "${name}" is required by required_nodes, but no pipeline in profile "${profile}" has it; remove this required_nodes entry`,
        where: locate(locator, source, `rules.required_nodes.${k}${at !== undefined ? `.${point}` : ''}`),
      });
    }
  }
  return out;
}

/**
 * The specs of the merged pipelines, defaults filled in and the default pipeline marked. feature is
 * listed only when it has bindings, some layer defines it under `pipelines:`, or no other pipeline exists.
 */
export function pipelineSpecs(merged: Record<string, MergedPipeline>, profile: string, where: Where): Record<string, PipelineSpec> {
  const specs: Record<string, PipelineSpec> = {};
  for (const [name, p] of Object.entries(merged)) {
    const h = p.header;
    const defined = Object.keys(p.bindings).length > 0 || h.source !== 'core' || h.locator !== undefined;
    // with no other pipeline, an undefined feature stays listed, so building it reports its unbound stages
    if (name === 'feature' && !defined && Object.keys(merged).length > 1) continue;
    const base: PipelineHeader = name === 'feature' ? { ...FEATURE } : {};
    const { name: _n, ...header } = { ...base, ...h.value } as PipelineHeader & { name?: string };
    specs[name] = {
      ...structuredClone(header),
      name,
      ticket: header.ticket ?? 'required',
      inputs: structuredClone(header.inputs ?? {}),
      default: header.default === true,
    };
  }
  const def = defaultPipeline(specs, profile, where);
  specs[def]!.default = true;
  // a router's fallback: the profile default, or feature when the default is a router (checkPipelines refuses none)
  const fallback = specs[def]!.router === true ? (specs.feature !== undefined ? 'feature' : undefined) : def;
  for (const s of Object.values(specs)) {
    if (s.router === true && s.fallback === undefined && fallback !== undefined) s.fallback = fallback;
  }
  return specs;
}

/** The pipeline's exits: as written, else the kinds of its exit tail (exitTail). */
function exitKinds(spec: PipelineSpec, merged: MergedPipeline): ExitKind[] {
  if (spec.exit !== undefined) return [spec.exit];
  return exitTail(spec.stages ?? [], (stage) => merged.bindings[stage]?.value).map((e) => e.kind);
}

/** One trigger fits its pipeline: a schedule parses and runs ticketless, the others get the ticket or inputs they pass. */
function checkTrigger(spec: PipelineSpec, t: Trigger, at: (key: string) => Where): void {
  const p = spec.name;
  const has = (k: string): boolean => Object.hasOwn(spec.inputs, k);
  /** A trigger that starts runs without a ticket: refused by a pipeline that needs one. */
  const ticketless = (kind: TriggerKind): void => {
    if (spec.ticket === 'required') {
      throw fail(`a ${kind} trigger starts runs without a ticket; set ticket: none or ticket: optional`, at(''));
    }
  };
  const prTrigger = (kind: TriggerKind): void => {
    ticketless(kind);
    if (!has('pr')) throw fail(`trigger ${kind} passes input pr; declare it under pipelines.${p}.inputs`, at(''));
    passes(kind, ['pr']);
  };
  onTrigger(t, {
    schedule: (s) => {
      try {
        parseCron(s.schedule);
      } catch (err) {
        throw fail((err as Error).message, at('.schedule'));
      }
      if (s.timezone !== undefined && !knownTimeZone(s.timezone)) {
        throw fail(`timezone "${s.timezone}" is not known; use an IANA name like Europe/London`, at('.timezone'));
      }
      if (spec.ticket === 'required') {
        throw fail(`a schedule trigger starts runs without a ticket, but pipeline "${p}" needs one; set ticket: none or optional`, at(''));
      }
      try {
        checkRequest(spec, undefined, s.inputs ?? {});
      } catch (err) {
        throw fail(`schedule trigger: ${(err as Error).message}`, at('.inputs'));
      }
    },
    label: () => {
      if (spec.ticket === 'none') {
        throw fail(`a label trigger starts runs on issues, but pipeline "${p}" has ticket: none; set ticket: required or optional`, at(''));
      }
      passes('label', []);
    },
    pr_opened: () => prTrigger('pr_opened'),
    dependabot: () => prTrigger('dependabot'),
    stack: () => {
      if (spec.stack === undefined) {
        throw fail(`a stack trigger follows the stacks of pipeline "${p}", which has no stack:; add stack: or drop the trigger`, at(''));
      }
    },
    check_failed: () => {
      ticketless('check_failed');
      if (!has('branch') || !has('run_url')) {
        throw fail(`trigger check_failed passes inputs branch and run_url; declare them under pipelines.${p}.inputs`, at(''));
      }
      passes('check_failed', ['branch', 'run_url']);
    },
  });

  /** The run request a firing makes fits the pipeline: every required input is one the trigger passes. */
  function passes(kind: string, given: string[]): void {
    try {
      checkRequest(spec, kind === 'label' ? '#0' : undefined, Object.fromEntries(given.map((k) => [k, ''])));
    } catch {
      const missing = requiredInputs(spec).find((k) => !given.includes(k))!;
      const what = given.length === 0 ? 'no inputs' : `only ${given.length === 1 ? 'input' : 'inputs'} ${given.join(' and ')}`;
      throw fail(`a ${kind} trigger passes ${what}, but pipeline "${p}" needs input ${missing}; make it optional or drop the trigger`, at(''));
    }
  }
}

/** Every pipeline some spec's stack.on names: the ones a stack's events start. */
export function stackPipelines(specs: Record<string, PipelineSpec>): Set<string> {
  const out = new Set<string>();
  for (const s of Object.values(specs)) {
    for (const key of STACK_EVENT_KEYS) {
      const name = s.stack?.on?.[key];
      if (name !== undefined) out.add(name);
    }
  }
  return out;
}

const requiredInputs = (spec: PipelineSpec): string[] => Object.entries(spec.inputs).filter(([, d]) => d.required).map(([k]) => k);

/** A pipeline's stack: one stage writes layers, a later one builds them, a pr exit opens them, and its events start pipelines that take the PR. */
function checkStack(spec: PipelineSpec, merged: MergedPipeline, specs: Record<string, PipelineSpec>, profile: string, at: (key: string) => Where): void {
  const p = spec.name;
  const stack = spec.stack!;
  if (spec.router === true) {
    throw fail(`stack: router "${p}" cannot stack PRs: a router hands its ticket on; remove stack`, at('.stack'));
  }
  if (spec.ticket !== 'required') {
    throw fail(`stack: pipeline "${p}" has ticket: ${spec.ticket}, but each PR of a stack refers to its ticket; set ticket: required or remove stack`, at('.stack'));
  }
  if (spec.fan_out !== undefined) throw fail(`pipeline "${p}" cannot set both stack and fan_out; remove one`, at('.stack'));
  const stages = spec.stages ?? [];
  const writers = stages.filter((s) => spec.outputs?.[s]?.includes('layers'));
  if (writers.length === 0) {
    throw fail(`stack: pipeline "${p}" has no stage that writes layers; add layers to one stage's outputs (for example outputs: { plan: [layers] })`, at('.stack'));
  }
  if (writers.length > 1) {
    throw fail(`stack: pipeline "${p}" lists layers in both ${writers[0]} and ${writers[1]}; keep it in one`, at('.outputs'));
  }
  const kinds = exitKinds(spec, merged);
  // the stage after the layers stage builds them, so it cannot be an exit
  if (stages.indexOf(writers[0]!) + 1 >= stages.length - Math.max(1, kinds.length)) {
    throw fail(`stack: pipeline "${p}" needs a stage after ${writers[0]} to build the layers; add one before the exit`, at('.stack'));
  }
  if (!kinds.includes('pr')) {
    throw fail(
      `stack: needs a pr exit, but pipeline "${p}" ends in ${kinds.length > 0 ? kinds.join(', ') : 'no exit'}; end it with { builtin: github.open_pr } or remove stack`,
      at('.stack'),
    );
  }
  // a stacking pipeline's exit opens the stack: a run whose guarded non-PR exit ran would complete without opening it
  if (kinds.some((k) => k !== 'pr')) {
    throw fail(
      `stack: needs a pr exit, but pipeline "${p}" ends in ${kinds.join(', ')}; a stacking pipeline's exit opens the stack, so end it only with { builtin: github.open_pr } or remove stack`,
      at('.stack'),
    );
  }
  for (const key of STACK_EVENT_KEYS) {
    const x = stack.on?.[key];
    if (x === undefined) continue;
    const where = at(`.stack.on.${key}`);
    const t = specs[x];
    if (t === undefined) {
      throw fail(`stack.on.${key} names no pipeline in profile "${profile}" (pipelines: ${Object.keys(specs).join(', ')}); use one of those`, where);
    }
    if (t.inputs.pr?.required !== true) {
      throw fail(
        `stack.on.${key}: pipeline "${x}" must take input pr (the stacked pull request); declare pr with required: true under pipelines.${x}.inputs`,
        where,
      );
    }
    const other = requiredInputs(t).find((k) => k !== 'pr');
    if (other !== undefined) {
      throw fail(`stack.on.${key}: a stack event passes only input pr, but pipeline "${x}" needs input ${other}; make it optional or name another pipeline`, where);
    }
    if (t.ticket === 'none') {
      throw fail(`stack.on.${key}: pipeline "${x}" has ticket: none, but a stack's runs carry its ticket; set ticket: required or remove ticket`, where);
    }
  }
}

/**
 * Checks that span pipelines: where a router may hand its ticket. Every routes `to`, choose `from` entry
 * and fallback must name a pipeline of the profile that is not a router and takes a ticket. Throws the
 * first problem, located at the offending key of `merged`.
 */
export function checkPipelines(merged: Record<string, MergedPipeline>, specs: Record<string, PipelineSpec>, profile: string): void {
  for (const spec of Object.values(specs)) {
    const p = spec.name;
    const h = merged[p]!.header;
    const at = (key: string): Where => locate(h.locator, h.source, `pipelines.${p}${key}`);
    const target = (x: string, where: Where): void => {
      const t = specs[x];
      if (t === undefined) {
        throw fail(`route to "${x}" names no pipeline in profile "${profile}" (pipelines: ${Object.keys(specs).join(', ')}); use one of those`, where);
      }
      if (spec.router === true && t.router === true) {
        throw fail(`router "${p}" cannot route to router "${x}"; route to a pipeline that does the work`, where);
      }
      if (t.ticket === 'none') {
        const self = spec.router === true ? 'router' : 'pipeline';
        throw fail(`${self} "${p}" routes tickets, but pipeline "${x}" has ticket: none; route to a pipeline that takes a ticket`, where);
      }
      // a handoff passes the ticket only
      if (requiredInputs(t).length > 0) {
        const by = spec.router === true ? 'router' : 'next';
        throw fail(`pipeline "${x}" takes required inputs a ${by} cannot pass; make them optional or route elsewhere`, where);
      }
    };
    if (spec.next !== undefined) {
      const kinds = exitKinds(spec, merged[p]!);
      if (!kinds.includes('issue')) {
        const fix = kinds.length > 1 ? 'remove it, or add an issue exit to the tail' : 'remove it or set exit: issue';
        throw fail(`next only applies to an issue exit; ${fix}`, at('.next'));
      }
      const chain = [p];
      for (let x: string | undefined = spec.next; x !== undefined && !chain.slice(1).includes(x); x = specs[x]?.next) {
        chain.push(x);
        if (x === p) throw fail(`next of pipeline "${p}" leads back to it (${chain.join(' → ')}); remove next from one of them`, at('.next'));
      }
      target(spec.next, at('.next'));
    }
    (spec.triggers ?? []).forEach((t, i) => checkTrigger(spec, t, (key) => at(`.triggers.${i}${key}`)));
    if (spec.stack !== undefined) checkStack(spec, merged[p]!, specs, profile, at);
    if (spec.router !== true) continue;
    if (spec.ticket !== 'required') {
      throw fail(`router "${p}" hands its ticket to another pipeline, so it needs one; set ticket: required or remove ticket`, at('.ticket'));
    }
    (spec.routes ?? []).forEach((r, i) => target(r.to, at(`.routes.${i}.to`)));
    (spec.choose?.from ?? []).forEach((x, i) => target(x, at(`.choose.from.${i}`)));
    const written = h.value.fallback !== undefined;
    if (spec.fallback === undefined) {
      const def = Object.values(specs).find((s) => s.default)?.name;
      throw fail(
        `router "${p}" has no fallback: the profile default "${def}" is a router and there is no feature pipeline; set fallback to a pipeline that does the work`,
        at(''),
      );
    }
    target(spec.fallback, at(written ? '.fallback' : ''));
  }
}
