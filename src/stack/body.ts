import { stackClosedMarker, stackMarker } from '../tracker/markers.ts';
import { splitSections } from '../util/sections.ts';

/**
 * The body of PR `k` of a stack: a head line naming what the layer covers (`criteria` empty: groundwork; the last PR
 * completes the issue), its text, and the marker a resume finds it by.
 */
export function stackPrBody(o: { issue: number; k: number; n: number; parent: string; criteria: number[]; rest: string }): string {
  const covers =
    o.k === o.n
      ? `completes #${o.issue} · Closes #${o.issue}`
      : `${o.criteria.length === 0 ? 'groundwork, no behaviour change' : `delivers criteria ${o.criteria.join(', ')}`} · Ref #${o.issue}`;
  const parts = [`Part ${o.k} of ${o.n} · ${covers}`];
  const rest = o.rest.trim();
  if (rest !== '') parts.push(rest);
  parts.push(stackMarker(o.parent, o.k, o.n));
  return `${parts.join('\n\n')}\n`;
}

/**
 * Each layer's `## <title>` section of `pr_body.md`, in layer order; `''` for a layer without one. When no section
 * matches a layer title, the whole `pr_body.md` goes on the top layer.
 */
export function splitBodies(prBody: string, titles: string[]): string[] {
  const sections = splitSections(prBody);
  const bodies = titles.map((t) => sections.find((s) => s.title === t)?.body);
  if (bodies.every((b) => b === undefined)) return titles.map((_, i) => (i === titles.length - 1 ? prBody.trim() : ''));
  return bodies.map((b) => b ?? '');
}

/** The question posted on the ticket when PR k was closed without merging. */
export function closedAskBody(o: { parent: string; k: number; n: number; closed: number; above: number[]; issue: number; round?: number }): string {
  const all = o.above.map((x) => `#${x}`).join(', ');
  return [
    stackClosedMarker(o.parent, o.closed, o.round),
    `PR #${o.closed} (part ${o.k} of ${o.n}) was closed without merging. What should happen to the PRs above it (${all})?`,
    '',
    `- \`/percolator stack ${o.parent} drop\`: close ${all} and stop following the stack`,
    `- \`/percolator stack ${o.parent} replan\`: close ${all} and start a new run on this issue`,
    '',
    `Or locally: \`perc stack ${o.parent} drop|replan\`.`,
    '',
  ].join('\n');
}

export type StackAnswer = 'drop' | 'replan';

/** The answers a closed-PR question takes. */
export const STACK_ANSWERS: readonly StackAnswer[] = ['drop', 'replan'];

/**
 * The owner's answer on the ticket: the first line of a comment, `/percolator stack [<run-id>] drop|replan`.
 * The question names the parent run; a bare answer (older questions, or typed by hand) names none.
 */
export function parseStackCommand(body: string): { answer: StackAnswer; runId?: string } | undefined {
  const m = /^\/percolator\s+stack\s+(?:(\S+)\s+)?(drop|replan)\s*$/.exec(body.split(/\r?\n/, 1)[0] ?? '');
  if (m === null) return undefined;
  return { answer: m[2] as StackAnswer, ...(m[1] !== undefined ? { runId: m[1] } : {}) };
}
