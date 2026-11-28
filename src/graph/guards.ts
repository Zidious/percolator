import { isDeepStrictEqual } from 'node:util';
import { locate } from '../config/locate.ts';
import type { Guard } from '../config/schema.ts';
import { describeGuard, guardOf } from '../engine/guard.ts';
import { EXITS } from '../tracker/index.ts';
import { GraphError, stepKey } from './build.ts';
import type { Graph, Step } from './build.ts';
import type { PipelineHeader } from './core.ts';

/** The inputs a guard reads. */
function inputsOf(g: Guard): string[] {
  if ('not' in g) return inputsOf(g.not);
  return 'input' in g ? [g.input] : [];
}

function refuse(step: Step, message: string): never {
  throw new GraphError(message, locate(step.locator, 'config', `${stepKey(step)}.when`));
}

/**
 * Refuses guards that could skip what a run needs: on intake or the fan-out stage, on undeclared inputs,
 * on a loop target the jumping step does not share, on an exit that is not last or whose needed output
 * only guarded stages write.
 */
export function checkGuards(g: Graph, header: PipelineHeader, name: string): void {
  const fixed: Record<string, string> = { intake: 'nothing runs before it' };
  if (header.fan_out !== undefined) fixed[header.fan_out.stage] = 'it fans out into slices';
  for (const step of g.steps) {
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
}
