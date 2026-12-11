import type { StackFile, StackPr } from './file.ts';
import type { StackGit } from './git.ts';
import type { FailedRun, Gh, PrState, PrView } from '../tracker/gh.ts';

export type StackObservation = {
  at: string;
  issueState: string;
  /** by PR number, every PR of the stack that has one */
  prs: Record<number, PrView>;
  /** `origin/<stack base>`, undefined when the branch is not on origin */
  baseHead?: string;
  /** by PR number, open PRs only */
  failures: Record<number, FailedRun[]>;
  /** promoteRun ids whose run dir no longer exists */
  goneRuns: string[];
};

export const STACK_EVENTS = ['merged', 'promote', 'base_moved', 'updated', 'checks_failed'] as const;
export type StackEvent = (typeof STACK_EVENTS)[number];
export type StackAction =
  | { kind: 'end'; reason: 'merged' | 'ticket closed' | 'closed' }
  | { kind: 'ask-closed'; k: number }
  /** the top open PR was closed with nothing open above it: record it closed and keep following the rest */
  | { kind: 'mark-closed'; k: number }
  /** the top open PR was pushed by hand: nothing above it to restack, so the head is only recorded as `seen` */
  | { kind: 'record-head'; k: number; head: string }
  /** closedAsk pending: no event fires */
  | { kind: 'wait-closed' }
  | { kind: 'event'; event: StackEvent; k: number; key: string; detail: string };

/** The newest failed run of each workflow (gh lists newest first) on `head`; a run gh gave no head for counts as on it. */
export function latestOnHead(runs: FailedRun[], head: string | undefined): FailedRun[] {
  const seen = new Set<string>();
  const out: FailedRun[] = [];
  for (const r of runs) {
    if (r.headSha !== undefined && head !== undefined && head !== '' && r.headSha !== head) continue;
    if (seen.has(r.workflowName)) continue;
    seen.add(r.workflowName);
    out.push(r);
  }
  return out;
}

/** Reads a stack's state on GitHub (issue, PRs, failed runs) and origin (the base head). Never writes. */
export async function observeStack(o: {
  gh: Gh; git: StackGit; repoRoot: string; stack: StackFile; now: Date; runExists: (runId: string) => Promise<boolean>;
}): Promise<StackObservation> {
  const { gh, stack } = o;
  const issueState = (await gh.issue(stack.repo, stack.issue)).state;
  const prs: Record<number, PrView> = {};
  const failures: Record<number, FailedRun[]> = {};
  const goneRuns: string[] = [];
  for (const p of stack.prs) {
    if (p.number === undefined) continue;
    const v = await gh.prView(stack.repo, p.number);
    prs[p.number] = v;
    if (v.state === 'OPEN') {
      const runs = await gh.failedRuns(stack.repo, { branch: p.branch });
      if (runs.length > 0) failures[p.number] = runs;
    }
  }
  for (const p of stack.prs) {
    if (p.promote === 'asked' && p.promoteRun !== undefined && !(await o.runExists(p.promoteRun))) goneRuns.push(p.promoteRun);
  }
  const baseHead = await o.git.remoteHead(o.repoRoot, stack.base);
  return { at: o.now.toISOString(), issueState, prs, ...(baseHead === undefined ? {} : { baseHead }), failures, goneRuns };
}

/**
 * The keys of the merged events of a stack (`keyPrefix`) that fired as a run that still exists and has `ended`: those
 * merges were handled. A run deleted, or never started, leaves its merge unhandled, so it fires again.
 */
export async function handledMerges(
  fired: Record<string, { runId: string }>, keyPrefix: string, ended: (runId: string) => Promise<boolean>,
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const [key, f] of Object.entries(fired)) {
    if (key.startsWith(`${keyPrefix}:merged:`) && f.runId !== '' && (await ended(f.runId))) out.add(key);
  }
  return out;
}

/**
 * What the watcher should do next, in priority order; the caller acts on the first it can.
 * Reads only PR states and recorded heads, never how a PR was merged (squash, merge commit or rebase read the same).
 */
export function stackActions(o: {
  stack: StackFile; obs: StackObservation; keyPrefix: string;
  /** stack.on.closed: with 'ask', a PR closed below open ones asks the owner; without it the stack ends ('closed') */
  closed?: 'ask';
  /** keys of the merged events whose run ended (handledMerges): no longer events */
  handled?: ReadonlySet<string>;
}): StackAction[] {
  const { stack, obs, keyPrefix } = o;
  const prs = [...stack.prs].sort((a, b) => a.k - b.k);
  const view = (p: StackPr): PrView | undefined => (p.number === undefined ? undefined : obs.prs[p.number]);
  const state = (p: StackPr): PrState | undefined => view(p)?.state;
  const isOpen = (p: StackPr): boolean => state(p) === 'OPEN';
  const open = prs.filter(isOpen);
  const event = (e: StackEvent, p: StackPr, suffix: string, detail: string): Extract<StackAction, { kind: 'event' }> => (
    { kind: 'event', event: e, k: p.k, key: `${keyPrefix}:${e}:#${p.number}${suffix}`, detail }
  );

  if (open.length === 0) {
    const merged = prs.every((p) => state(p) === 'MERGED');
    return [{ kind: 'end', reason: merged ? 'merged' : 'closed' }];
  }
  if (obs.issueState === 'CLOSED') return [{ kind: 'end', reason: 'ticket closed' }];

  if (stack.closedAsk !== undefined) return [{ kind: 'wait-closed' }];
  const actions: StackAction[] = [];
  for (const p of prs) {
    if (state(p) !== 'CLOSED') continue;
    if (open.some((a) => a.k > p.k)) return [o.closed === 'ask' ? { kind: 'ask-closed', k: p.k } : { kind: 'end', reason: 'closed' }];
    if (p.state !== 'closed') actions.push({ kind: 'mark-closed', k: p.k });
  }
  // what GitHub had for a PR last time: perc's push, or a push by hand to the top PR the watcher saw since
  const known = (p: StackPr): string | undefined => p.seen ?? p.head;
  const top = open.at(-1)!;
  const topHead = view(top)!.headRefOid;
  if (top.head !== undefined && topHead !== known(top)) actions.push({ kind: 'record-head', k: top.k, head: topHead });

  // merged: on the bottom open PR, keyed by the highest PR merged below it, until its run ended (GitHub merges stacked
  // PRs only into the base, so a PR merged above an open one starts nothing)
  const bottom = open[0]!;
  const merged = prs.filter((p) => p.k < bottom.k && state(p) === 'MERGED').at(-1);
  const restack = merged && event('merged', bottom, `:${merged.number}`, `PR #${merged.number} merged; PR #${bottom.number} goes onto ${stack.base}`);
  const restackDue = restack !== undefined && !(o.handled?.has(restack.key) ?? false);
  if (restackDue) actions.push(restack);

  const bottomView = view(bottom)!;
  // a draft the merge left at the bottom is promoted by the merged run; asked here only once that run ended
  if (bottomView.isDraft && !restackDue) {
    const detail = `PR #${bottom.number} is a draft at the bottom of the stack`;
    if (bottom.promote === undefined) actions.push(event('promote', bottom, '', detail));
    else if (bottom.promote === 'asked' && bottom.promoteRun !== undefined && obs.goneRuns.includes(bottom.promoteRun)) {
      actions.push(event('promote', bottom, `:${bottom.promoteRun}`, `${detail}; run ${bottom.promoteRun} that asked was deleted`));
    }
  }

  if (bottomView.mergeable === 'CONFLICTING' && obs.baseHead !== undefined) {
    actions.push(event('base_moved', bottom, `:${obs.baseHead}`, `PR #${bottom.number} conflicts with ${stack.base} at ${obs.baseHead}`));
  }

  // updated: an open PR below the top whose head is not the one known (a push by hand to it)
  for (const p of open.slice(0, -1)) {
    const head = view(p)!.headRefOid;
    if (p.head !== undefined && head !== known(p)) actions.push(event('updated', p, `:${head}`, `PR #${p.number} changed to ${head}`));
  }

  for (const p of open) {
    for (const r of latestOnHead(obs.failures[p.number!] ?? [], view(p)?.headRefOid)) {
      const id = r.attempt > 1 ? `${r.databaseId}.${r.attempt}` : `${r.databaseId}`;
      actions.push(event('checks_failed', p, `:${id}`, `${r.workflowName} failed on PR #${p.number}: ${r.url}`));
    }
  }
  return actions;
}
