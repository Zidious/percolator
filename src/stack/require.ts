import { GH_STACK_MIN, versionAtLeast } from '../tracker/gh-stack.ts';
import type { GhStack } from '../tracker/gh-stack.ts';

/** Throws unless the installed `gh stack` is at least GH_STACK_MIN; the message says how to install or upgrade it. */
export async function requireGhStack(pipeline: string, ghStack: GhStack): Promise<void> {
  const found = await ghStack.version();
  const needs = `pipeline "${pipeline}" opens stacked PRs, which needs gh stack ${GH_STACK_MIN} or later, but`;
  if (found === undefined) throw new Error(`${needs} it is not installed; run: gh extension install github/gh-stack`);
  if (!versionAtLeast(found, GH_STACK_MIN)) throw new Error(`${needs} ${found} is installed; run: gh extension upgrade stack`);
}
