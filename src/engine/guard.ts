import type { Guard, GuardCompare, NodeDef } from '../config/schema.ts';

export type GuardFacts = {
  /** undefined: no step that ran recorded the key; otherwise the file's text (possibly '') */
  output(key: string): Promise<string | undefined>;
  /** the run-dir-relative file `output(key)` reads, when a step recorded the key */
  outputFile(key: string): string | undefined;
  /** undefined: the run was not given this input */
  input(name: string): string | undefined;
};

export type GuardResult = { holds: boolean; reason: string } | { error: string };

const NUMERIC = [
  ['lt', '<'],
  ['lte', '<='],
  ['gt', '>'],
  ['gte', '>='],
] as const;

export function guardOf(def: NodeDef): Guard | undefined {
  return def.when ?? (def.when_output ? { output: def.when_output } : undefined);
}

function compareText(g: GuardCompare): string {
  if (g.is !== undefined) return ` is ${g.is}`;
  if (g.in !== undefined) return ` in ${g.in.join(', ')}`;
  for (const [key, sym] of NUMERIC) if (g[key] !== undefined) return ` ${sym} ${g[key]}`;
  return '';
}

export function describeGuard(g: Guard): string {
  if ('not' in g) return `not (${describeGuard(g.not)})`;
  const subject = 'output' in g ? `output ${g.output}` : `input ${g.input}`;
  return subject + compareText(g);
}

export async function evaluateGuard(g: Guard, facts: GuardFacts, stepId: string): Promise<GuardResult> {
  if ('not' in g) {
    const inner = await evaluateGuard(g.not, facts, stepId);
    if ('error' in inner) return inner;
    return inner.holds
      ? { holds: false, reason: `${describeGuard(g.not)} holds` }
      : { holds: true, reason: inner.reason };
  }
  const isOutput = 'output' in g;
  const name = isOutput ? g.output : g.input;
  const raw = isOutput ? await facts.output(name) : facts.input(name);
  const kind = isOutput ? 'output' : 'input';
  if (raw === undefined) {
    return { holds: false, reason: `${kind} ${name} was ${isOutput ? 'not written' : 'not given'}` };
  }
  const text = raw.trim();
  if (g.is !== undefined) {
    return { holds: text === g.is, reason: `${name} is "${text}", needs "${g.is}"` };
  }
  if (g.in !== undefined) {
    return { holds: g.in.includes(text), reason: `${name} is "${text}", needs one of ${g.in.join(', ')}` };
  }
  for (const [key, sym] of NUMERIC) {
    const limit = g[key];
    if (limit === undefined) continue;
    const n = Number(text);
    if (text === '' || !Number.isFinite(n)) {
      // a resume keeps the run's graph and inputs: only an output file can change under it
      const next = isOutput
        ? `edit ${facts.outputFile(name)} in the run dir and resume, or start a new run after fixing the step that writes it`
        : `start a new run with --input ${name}=<number>`;
      return { error: `${stepId}: when reads ${kind} "${name}" as a number, but it is "${text}"; ${next}` };
    }
    const holds = key === 'lt' ? n < limit : key === 'lte' ? n <= limit : key === 'gt' ? n > limit : n >= limit;
    return { holds, reason: `${name} is ${n}, needs ${sym} ${limit}` };
  }
  return { holds: true, reason: `${kind} ${name} was ${isOutput ? 'written' : 'given'}` };
}
