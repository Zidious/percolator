import fs from 'node:fs/promises';
import path from 'node:path';
import type { NodeOutcome, RunContext } from '../../engine/runtime.ts';

export const escalate = (reason: string): NodeOutcome => ({ status: 'escalate', outputs: {}, reason });

/** The run-relative path of the latest step's output `key` (graph order), or undefined when no step wrote it. */
export function latestOutputRel(ctx: RunContext, key: string): string | undefined {
  const last = ctx.graph.steps.findLast((s) => ctx.previousOutputs[s.id]?.[key]);
  return last ? ctx.previousOutputs[last.id]?.[key] || undefined : undefined;
}

/** Text of the latest step's output `key` (graph order), or undefined when no step wrote it or its file is gone. */
export async function latestOutput(ctx: RunContext, runDir: string, key: string): Promise<string | undefined> {
  const rel = latestOutputRel(ctx, key);
  if (!rel) return undefined;
  try {
    return await fs.readFile(path.join(runDir, rel), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
