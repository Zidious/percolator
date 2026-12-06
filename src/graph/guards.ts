import { isDeepStrictEqual } from 'node:util';
import { locate, place } from '../config/locate.ts';
import type { Where } from '../config/locate.ts';
import type { Guard } from '../config/schema.ts';
import { describeGuard, guardOf } from '../engine/guard.ts';
import { EXITS } from '../tracker/index.ts';
import { GraphError, stepKey } from './build.ts';
import type { Graph, Step } from './build.ts';
import { FEATURE } from './core.ts';
import type { PipelineHeader } from './core.ts';
import type { Merged, Sourced, StagesSetting } from './merge.ts';

/** The inputs a guard reads. */
function inputsOf(g: Guard): string[] {
  if ('not' in g) return inputsOf(g.not);
  return 'input' in g ? [g.input] : [];
}

/**
 * Refuses the final stages when they come from a layer after a lock and leave out the stage of a locked binding,
 * or the stage a locked node runs before or after, which the lock's layer, or a layer after it, listed. If no layer
 * up to the lock set stages, core's count for feature; for any other pipeline, every locked stage counts.
 * Reported at that layer's stages key.
 */
export function checkLockedStages(merged: Readonly<Merged>, name: string, stagesHistory: readonly StagesSetting[]): void {
  const effective = stagesHistory.at(-1);
  if (effective === undefined) return;
  const refuseDrop = (stage: string, what: string, lock: Sourced<unknown>, key: string): never => {
    const fix = lock.source.startsWith('ground:') ? "ask the ground's owner to change it" : 'remove required: true there';
    throw new GraphError(
      `leaves out stage "${stage}", ${what} ${place(locate(lock.locator, lock.source, key))} locked (required: true); keep ${stage} in stages, or ${fix}`,
      locate(effective.locator, 'config', `pipelines.${name}.stages`),
    );
  };
  // the stages as the lock's layer left them; core's for feature if no layer had set them, unknown otherwise
  const asOf = (lock: Sourced<unknown>) => stagesHistory.findLast((h) => h.layer <= lock.layer)?.value ?? (name === 'feature' ? FEATURE.stages : undefined);
  const dropped = (lock: Sourced<unknown>, stage: string) => {
    if (!lock.locked || effective.layer <= lock.layer || effective.value.includes(stage)) return false;
    const known = asOf(lock);
    return known === undefined || known.includes(stage) || stagesHistory.some((h) => h.layer > lock.layer && h.value.includes(stage));
  };
  for (const [stage, binding] of Object.entries(merged.bindings)) {
    if (dropped(binding, stage)) refuseDrop(stage, 'whose binding', binding, `bindings.${stage}`);
  }
  for (const [node, sourced] of Object.entries(merged.nodes)) {
    for (const point of ['before', 'after'] as const) {
      const target = sourced.value[point];
      if (target !== undefined && target !== 'all' && dropped(sourced, target)) {
        refuseDrop(target, `which node "${node}" runs ${point} and`, sourced, `nodes.${node}`);
      }
    }
  }
}

/** `{input_<name>}` in a script's argv */
export const INPUT_PLACEHOLDER = /\{input_([a-z][a-z0-9_]*)\}/g;

function refuse(step: Step, message: string, key = 'when'): never {
  throw new GraphError(message, locate(step.locator, 'config', `${stepKey(step)}.${key}`));
}

/**
 * Refuses a script `command` that fills in an undeclared input, and guards that could skip what a run needs: on intake or the fan-out stage, on undeclared inputs,
 * on a loop target the jumping step does not share, on an exit that is not last or whose needed output
 * only guarded stages write, and on an exit a later layer than a locked exit's puts ahead of it, by binding it
 * (located at `stagesAt`, the pipeline's stages key) or by reordering `stagesHistory`'s stages (located at that layer's stages key).
 */
export function checkGuards(g: Graph, header: PipelineHeader, name: string, stagesAt: Where, stagesHistory: readonly StagesSetting[]): void {
  const fixed: Record<string, string> = { intake: 'nothing runs before it' };
  if (header.fan_out !== undefined) fixed[header.fan_out.stage] = 'it fans out into slices';
  for (const step of g.steps) {
    for (const [, input] of (step.def.command ?? []).flatMap((a) => [...a.matchAll(INPUT_PLACEHOLDER)])) {
      if (header.inputs?.[input!] === undefined) {
        refuse(step, `command uses {input_${input}}, which pipeline "${name}" does not declare; declare it under pipelines.${name}.inputs`, 'command');
      }
    }
    const guard = guardOf(step.def);
    if (guard === undefined) continue;
    const why = step.role === 'slot' ? fixed[step.stage] : undefined;
    if (why !== undefined) refuse(step, `stage "${step.stage}" cannot have a when: ${why}; remove when`);
    for (const input of inputsOf(guard)) {
      if (header.inputs?.[input] === undefined) {
        refuse(step, `when reads input "${input}", which pipeline "${name}" does not declare; declare it under pipelines.${name}.inputs`);
      }
    }
  }

  for (const edge of Object.values(g.backEdges)) {
    const from = g.steps.find((s) => s.id === edge.fromStepId)!;
    const stage = g.stages.find((s) => g.regionStart[s] === edge.toStepIndex)!;
    for (const target of g.steps.filter((s) => s.role === 'slot' && s.stage === stage)) {
      const guard = guardOf(target.def);
      if (guard === undefined || isDeepStrictEqual(guard, guardOf(from.def))) continue;
      // a built-in gate (approve-groom) cannot be given a when: the guard has to go
      if (from.source === 'core') {
        refuse(target, `${from.id} loops back to ${stage}, which has a when (${describeGuard(guard)}); ${from.id} is built in, so remove the when from ${stage}`);
      }
      refuse(from, `${from.id} loops back to ${stage}, which has a when (${describeGuard(guard)}); give ${from.id} the same when, or loop back elsewhere`);
    }
  }

  g.exitSteps.forEach((id, i) => {
    const exit = g.steps.find((s) => s.id === id)!;
    if (guardOf(exit.def) !== undefined) return;
    if (i < g.exitSteps.length - 1) refuse(exit, `exit "${id}" has no when but is not the last exit; give it a when or move it last`);
    const needed = EXITS[g.exits[i]!].needs?.output;
    if (needed === undefined) return;
    const before = g.steps.slice(0, g.steps.indexOf(exit));
    const producers = before.filter((s) => s.role === 'slot' && s.slotLast && g.contracts[s.stage]?.includes(needed));
    if (producers.length === 0 || producers.some((s) => guardOf(s.def) === undefined)) return;
    const stages = producers.map((s) => s.stage);
    refuse(
      exit,
      `exit "${id}" needs output ${needed}, which only the guarded stage${stages.length > 1 ? 's' : ''} ${stages.map((s) => `"${s}"`).join(', ')} write${stages.length > 1 ? '' : 's'}; give ${id} a when (like ${stages[0]}'s) or put an unguarded exit after it`,
    );
  });

  // a lock may not be skipped by an exit that only a later layer put ahead of it, by binding it or by reordering stages
  const exits = g.exitSteps.map((id) => g.steps.find((s) => s.id === id)!);
  const effective = stagesHistory.at(-1);
  exits.forEach((locked, i) => {
    if (!locked.locked) return;
    // the order as the lock's layer left it; a later layer's stages may only keep e ahead if it already was
    const asOf = stagesHistory.findLast((h) => h.layer <= locked.layer)?.value ?? [];
    const reordered = (e: Step) =>
      effective !== undefined && effective.layer > locked.layer && !(asOf.includes(e.stage) && asOf.indexOf(e.stage) < asOf.indexOf(locked.stage));
    const ahead = exits.slice(0, i).find((e) => e.layer > locked.layer || reordered(e));
    if (ahead === undefined) return;
    const lock = place(locate(locked.locator, locked.source, stepKey(locked)));
    const at = ahead.layer <= locked.layer && effective !== undefined ? locate(effective.locator, 'config', `pipelines.${name}.stages`) : stagesAt;
    throw new GraphError(
      `exit "${ahead.id}" runs before "${locked.id}", which ${lock} locked (required: true); a locked exit cannot be skipped by another exit; move ${ahead.id} after ${locked.id} or remove it`,
      at,
    );
  });
}
