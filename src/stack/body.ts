import { stackClosedMarker, stackMarker } from '../tracker/markers.ts';

/** The body of one PR of a stack: where it sits in the stack, the stack's list, its text, and the marker a resume finds it by. */
export function stackPrBody(o: {
  issue: number;
  k: number;
  n: number;
  parent: string;
  prs: { title: string; url?: string }[];
  rest: string;
}): string {
  const head = `Part ${o.k} of ${o.n} · ${o.k === o.n ? 'Closes' : 'Ref'} #${o.issue}`;
  const list = o.prs
    .map((p, i) =>
      i + 1 === o.k ? `${i + 1}. **${p.title} (this PR)**` : `${i + 1}. ${p.title}${p.url !== undefined ? ` (${p.url})` : ''}`,
    )
    .join('\n');
  const parts = [head, `**Stack**\n${list}`];
  const rest = o.rest.trim();
  if (rest !== '') parts.push(rest);
  parts.push(stackMarker(o.parent, o.k, o.n));
  return `${parts.join('\n\n')}\n`;
}

/** The question posted on the ticket when PR k was closed without merging. */
export function closedAskBody(o: { parent: string; k: number; n: number; closed: number; above: number[]; base: string; issue: number; round?: number }): string {
  const all = o.above.map((x) => `#${x}`).join(', ');
  return [
    stackClosedMarker(o.parent, o.closed, o.round),
    `PR #${o.closed} (part ${o.k} of ${o.n}) was closed without merging. What should happen to the PRs above it (${all})?`,
    '',
    `- \`/percolator stack ${o.parent} onto-base\`: move #${o.above[0]} onto ${o.base} without #${o.closed}'s commits, and carry on`,
    `- \`/percolator stack ${o.parent} drop\`: close ${all} and stop following the stack`,
    `- \`/percolator stack ${o.parent} replan\`: close ${all} and start a new run on this issue`,
    '',
    `Or locally: \`perc stack ${o.parent} onto-base|drop|replan\`.`,
    '',
  ].join('\n');
}

export type StackAnswer = 'onto-base' | 'drop' | 'replan';

/**
 * The owner's answer on the ticket: the first line of a comment, `/percolator stack [<run-id>] onto-base|drop|replan`.
 * The question names the parent run; a bare answer (older questions, or typed by hand) names none.
 */
export function parseStackCommand(body: string): { answer: StackAnswer; runId?: string } | undefined {
  const m = /^\/percolator\s+stack\s+(?:(\S+)\s+)?(onto-base|drop|replan)\s*$/.exec(body.split(/\r?\n/, 1)[0] ?? '');
  if (m === null) return undefined;
  return { answer: m[2] as StackAnswer, ...(m[1] !== undefined ? { runId: m[1] } : {}) };
}
