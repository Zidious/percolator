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

export type StackEvent = 'merged' | 'promote' | 'base_moved' | 'updated' | 'checks_failed';
export type StackAction =
  | { kind: 'end'; reason: 'merged' | 'ticket closed' | 'closed' }
  | { kind: 'fold'; into: number /* k of the PR merged into */; merged: number /* k of the merged PR */ }
  | { kind: 'ask-closed'; k: number }
  /** the top open PR was closed with nothing open above it: record it closed and keep following the rest */
  | { kind: 'mark-closed'; k: number }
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
 * What the watcher should do next, in priority order; the caller acts on the first it can.
 * Reads only PR states and recorded heads and bases, never how a PR was merged (squash, merge commit or rebase read the same).
 */
export function stackActions(o: {
  stack: StackFile; obs: StackObservation; keyPrefix: string;
  /** stack.on.closed: with 'ask', a PR closed below open ones asks the owner; without it the stack ends ('closed') */
  closed?: 'ask';
}): StackAction[] {
  const { stack, obs, keyPrefix } = o;
  const prs = [...stack.prs].sort((a, b) => a.k - b.k);
  const view = (p: StackPr): PrView | undefined => (p.number === undefined ? undefined : obs.prs[p.number]);
  const state = (p: StackPr): PrState | undefined => view(p)?.state;
  const isOpen = (p: StackPr): boolean => state(p) === 'OPEN';
  const open = prs.filter(isOpen);
  const event = (e: StackEvent, p: StackPr, suffix: string, detail: string): StackAction => (
    { kind: 'event', event: e, k: p.k, key: `${keyPrefix}:${e}:#${p.number}${suffix}`, detail }
  );

  if (open.length === 0) {
    const merged = prs.every((p) => p.dropped === true || state(p) === 'MERGED');
    return [{ kind: 'end', reason: merged ? 'merged' : 'closed' }];
  }
  if (obs.issueState === 'CLOSED') return [{ kind: 'end', reason: 'ticket closed' }];

  for (let i = 1; i < prs.length; i++) {
    const below = prs[i - 1]!;
    const p = prs[i]!;
    if (state(p) === 'MERGED' && view(p)?.baseRefName === below.branch && isOpen(below)) return [{ kind: 'fold', into: below.k, merged: p.k }];
  }

  if (stack.closedAsk !== undefined) return [{ kind: 'wait-closed' }];
  const actions: StackAction[] = [];
  for (const p of prs) {
    if (state(p) !== 'CLOSED' || p.dropped === true) continue;
    if (open.some((a) => a.k > p.k)) return [o.closed === 'ask' ? { kind: 'ask-closed', k: p.k } : { kind: 'end', reason: 'closed' }];
    if (p.state !== 'closed') actions.push({ kind: 'mark-closed', k: p.k });
  }

  const openBelow = (p: StackPr): StackPr | undefined => open.filter((b) => b.k < p.k).at(-1);
  const wantedBase = (p: StackPr): string => openBelow(p)?.branch ?? stack.base;

  // merged: the PR right below was merged (or dropped) and this one was not restacked onto what it should target now
  for (let i = 1; i < prs.length; i++) {
    const below = prs[i - 1]!;
    const p = prs[i]!;
    if (!isOpen(p) || p.base === wantedBase(p)) continue;
    if (state(below) === 'MERGED' || below.dropped === true) {
      const what = below.dropped === true ? 'was dropped' : 'merged';
      actions.push(event('merged', p, `:${wantedBase(p)}`, `PR #${below.number} ${what}; PR #${p.number} goes onto ${wantedBase(p)}`));
      break;
    }
  }

  const bottom = open[0]!;
  const bottomView = view(bottom)!;
  if (bottomView.isDraft && bottom.base === stack.base) {
    const detail = `PR #${bottom.number} is a draft at the bottom of the stack`;
    if (bottom.promote === undefined) actions.push(event('promote', bottom, '', detail));
    else if (bottom.promote === 'asked' && bottom.promoteRun !== undefined && obs.goneRuns.includes(bottom.promoteRun)) {
      actions.push(event('promote', bottom, `:${bottom.promoteRun}`, `${detail}; run ${bottom.promoteRun} that asked was deleted`));
    }
  }

  if (bottomView.mergeable === 'CONFLICTING' && obs.baseHead !== undefined) {
    actions.push(event('base_moved', bottom, `:${obs.baseHead}`, `PR #${bottom.number} conflicts with ${stack.base} at ${obs.baseHead}`));
  }

  // updated: an open PR built on an older head of the open PR below it (one already waiting for a merged restack is left to that)
  for (const p of open) {
    const below = openBelow(p);
    if (below === undefined || p.base !== below.branch) continue;
    const head = view(below)!.headRefOid;
    if (p.onto !== head) {
      actions.push(event('updated', p, `:${head}`, `PR #${below.number} below PR #${p.number} changed to ${head}`));
      break;
    }
  }

  for (const p of open) {
    for (const r of latestOnHead(obs.failures[p.number!] ?? [], view(p)?.headRefOid)) {
      const id = r.attempt > 1 ? `${r.databaseId}.${r.attempt}` : `${r.databaseId}`;
      actions.push(event('checks_failed', p, `:${id}`, `${r.workflowName} failed on PR #${p.number}: ${r.url}`));
    }
  }
  return actions;
}
