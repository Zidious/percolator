import fs from 'node:fs/promises';
import path from 'node:path';
import { listRuns } from '../run/meta.ts';
import type { PrView } from '../tracker/gh.ts';
import { oneLine } from '../util/errors.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { withFileLock } from '../util/lock-file.ts';
import type { LockOptions } from '../util/lock-file.ts';
import { runDir } from '../workspace/run-dir.ts';

/** An error about a stack file or its lock; its text already says what to do next. */
export class StackFileError extends Error {}

/** What a stack builtin escalates with for an error it did not expect: the error, and the next step unless its own text has one. */
export const stackFailure = (err: unknown, runId: string): string => {
  const text = oneLine(err instanceof Error ? err.message : String(err));
  return err instanceof StackFileError ? text : `${text}; fix the cause, then perc resume ${runId}`;
};

export type StackPrState = 'pending' | 'draft' | 'ready' | 'merged' | 'closed';
export type StackPr = {
  k: number;
  title: string;
  runId: string;
  branch: string;
  /** branch the PR targets, no origin/ */
  base: string;
  /** the parent's commit that ends this PR (from stack.md) */
  end: string;
  number?: number;
  url?: string;
  state: StackPrState;
  /** base commit the branch was last built on */
  onto?: string;
  /** head Percolator last pushed */
  head?: string;
  promote?: 'asked' | 'approved' | 'declined';
  /** the event run that asked (promote: 'asked'); asked again when that run is deleted */
  promoteRun?: string;
  /** closed, and the owner chose onto-base */
  dropped?: true;
  /** the head of the PR run's branch before its seed cherry-picked onto it: a branch ahead of it is seeded */
  seedFrom?: string;
};
export type StackFile = {
  version: 1;
  parent: string;
  pipeline: string;
  ticket: string;
  issue: number;
  repo: string;
  /** stack base branch, no origin/ */
  base: string;
  prs: StackPr[];
  followed: boolean;
  reason?: 'merged' | 'ticket closed' | 'dropped' | 'replanned' | 'closed';
  /**
   * `consumed`: id of the last answer comment refused as impossible, so only answers after it are read; `skipped`:
   * ids of answers naming no run, given while another stack on the ticket waited too (never taken later);
   * `replan`: the id of the run a replan answer starts, recorded before it is prepared
   */
  closedAsk?: { k: number; number: number; commentUrl?: string; at: string; consumed?: number; skipped?: number[]; replan?: string };
  /** by PR number: how many times a PR's question was dropped because the PR was reopened; each round's question has its own marker */
  closedRounds?: Record<string, number>;
  /** when the stack step cut the stack (ISO); written once, kept by every later write; absent in older files */
  cutAt?: string;
  /** GitHub work the watcher owes after changing this file (a fold, a PR marked closed), done on its next poll if it failed */
  repair?: StackRepair;
};
export type StackRepair = { retarget?: { number: number; base: string }[]; render?: true };
export type PendingEvent = {
  event: 'merged' | 'promote' | 'base_moved' | 'updated' | 'checks_failed' | 'closed';
  number: number;
  pipeline?: string;
  command: string;
};
export type StackSeen = {
  version: 1; at: string; prs: Record<string, PrView>; issueState: string; pending: PendingEvent[];
  /** a poll of this stack succeeded once: the failed checks it found then were recorded as seen */
  seeded?: true;
};

const STACK_FILE = 'stack.json';
const SEEN_FILE = 'stack-seen.json';
const PR_STATES = new Set(['pending', 'draft', 'ready', 'merged', 'closed']);
const REASONS = new Set(['merged', 'ticket closed', 'dropped', 'replanned', 'closed']);

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const optStr = (x: unknown): boolean => x === undefined || isStr(x);

function badPr(p: unknown): boolean {
  if (!isObj(p)) return true;
  if (!isNum(p.k) || !isStr(p.title) || !isStr(p.runId) || !isStr(p.branch) || !isStr(p.base) || !isStr(p.end)) return true;
  if (!isStr(p.state) || !PR_STATES.has(p.state)) return true;
  if (p.number !== undefined && !isNum(p.number)) return true;
  if (!optStr(p.url) || !optStr(p.onto) || !optStr(p.head) || !optStr(p.promoteRun) || !optStr(p.seedFrom)) return true;
  if (p.promote !== undefined && p.promote !== 'asked' && p.promote !== 'approved' && p.promote !== 'declined') return true;
  return p.dropped !== undefined && p.dropped !== true;
}

/** The first field that does not fit a StackFile, or undefined. */
function badField(s: unknown): string | undefined {
  if (!isObj(s)) return 'file';
  if (s.version !== 1) return 'version';
  for (const f of ['parent', 'pipeline', 'ticket', 'repo', 'base']) if (!isStr(s[f])) return f;
  if (!isNum(s.issue)) return 'issue';
  if (!Array.isArray(s.prs) || s.prs.some(badPr)) return 'prs';
  if (typeof s.followed !== 'boolean') return 'followed';
  if (!optStr(s.cutAt)) return 'cutAt';
  if (s.reason !== undefined && (!isStr(s.reason) || !REASONS.has(s.reason))) return 'reason';
  if (s.closedAsk !== undefined) {
    const c = s.closedAsk;
    if (!isObj(c) || !isNum(c.k) || !isNum(c.number) || !isStr(c.at) || !optStr(c.commentUrl) || !(c.consumed === undefined || isNum(c.consumed))) return 'closedAsk';
    if (c.skipped !== undefined && (!Array.isArray(c.skipped) || c.skipped.some((x) => !isNum(x)))) return 'closedAsk';
    if (!optStr(c.replan)) return 'closedAsk';
  }
  if (s.closedRounds !== undefined && (!isObj(s.closedRounds) || Object.values(s.closedRounds).some((n) => !isNum(n)))) return 'closedRounds';
  if (s.repair !== undefined) {
    const r = s.repair;
    const badRetarget = (x: unknown): boolean => !isObj(x) || !isNum(x.number) || !isStr(x.base);
    if (!isObj(r) || (r.render !== undefined && r.render !== true) || (r.retarget !== undefined && (!Array.isArray(r.retarget) || r.retarget.some(badRetarget)))) {
      return 'repair';
    }
  }
  return undefined;
}

export async function readStack(runDirPath: string): Promise<StackFile | undefined> {
  const file = path.join(runDirPath, STACK_FILE);
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // a truncated file: the PR list is what a reader misses first
    throw new StackFileError(`${file} is not a valid stack file: prs; restore it or delete the run`);
  }
  const bad = badField(parsed);
  if (bad !== undefined) throw new StackFileError(`${file} is not a valid stack file: ${bad}; restore it or delete the run`);
  return parsed as StackFile;
}

export async function writeStack(runDirPath: string, s: StackFile): Promise<void> {
  await writeFileAtomic(path.join(runDirPath, STACK_FILE), JSON.stringify(s, null, 2));
}

export async function readStackSeen(runDirPath: string): Promise<StackSeen | undefined> {
  try {
    const s: unknown = JSON.parse(await fs.readFile(path.join(runDirPath, SEEN_FILE), 'utf8'));
    if (!isObj(s) || s.version !== 1 || !isStr(s.at) || !isObj(s.prs) || !isStr(s.issueState) || !Array.isArray(s.pending)) return undefined;
    return s as StackSeen;
  } catch {
    return undefined;
  }
}

export async function writeStackSeen(runDirPath: string, s: StackSeen): Promise<void> {
  await writeFileAtomic(path.join(runDirPath, SEEN_FILE), JSON.stringify(s, null, 2));
}

/** Whether the watcher's last observation saw PR `number` merged or closed (stack.json may not say so yet). */
export function seenGone(seen: StackSeen | undefined, number: number | undefined): boolean {
  const state = number === undefined ? undefined : seen?.prs[String(number)]?.state;
  return state === 'MERGED' || state === 'CLOSED';
}

/** Runs `fn` holding `<runDir>/stack.json.lock`; every writer of stack.json but the stack step's first write goes through it. */
export async function withStackLock<T>(runDirPath: string, fn: () => Promise<T>, o: LockOptions = {}): Promise<T> {
  return withFileLock(path.join(runDirPath, STACK_FILE), fn, { ...o, user: 'the stack', held: (text) => new StackFileError(text) });
}

export async function updateStack(runDirPath: string, change: (s: StackFile) => StackFile): Promise<StackFile> {
  return withStackLock(runDirPath, async () => {
    const s = await readStack(runDirPath);
    if (s === undefined) throw new StackFileError(`${path.join(runDirPath, STACK_FILE)} does not exist; restore it or delete run ${path.basename(runDirPath)}`);
    const next = change(s);
    await writeStack(runDirPath, next);
    return next;
  });
}

export async function updateStackPr(runDirPath: string, k: number, patch: Partial<StackPr>): Promise<StackFile> {
  return updateStack(runDirPath, (s) => {
    if (!s.prs.some((p) => p.k === k)) throw new StackFileError(`${path.join(runDirPath, STACK_FILE)} lists no PR ${k}; restore the file or delete the run`);
    return { ...s, prs: s.prs.map((p) => (p.k === k ? { ...p, ...patch } : p)) };
  });
}

const prFile = (runDirPath: string, number: number): string => path.join(runDirPath, 'stack-prs', `${number}.md`);

export async function writePrDescription(runDirPath: string, number: number, text: string): Promise<void> {
  await fs.mkdir(path.join(runDirPath, 'stack-prs'), { recursive: true });
  await writeFileAtomic(prFile(runDirPath, number), text);
}

export async function readPrDescription(runDirPath: string, number: number): Promise<string> {
  try {
    return await fs.readFile(prFile(runDirPath, number), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

/** The stack of a parent run, if it has one. */
export async function stackOf(home: string, runId: string): Promise<StackFile | undefined> {
  return readStack(runDir(home, runId));
}

/** The pull request number a URL, `#n` or `n` names. */
function prNumber(ref: string): number | undefined {
  const m = /\/pull\/(\d+)(?:[/?#].*)?$/.exec(ref) ?? /^#?(\d+)$/.exec(ref.trim());
  return m === null ? undefined : Number(m[1]);
}

/** The stack (of a parent run in `repo`) that lists the PR; a broken stack.json is skipped. */
export async function findStackByPr(
  home: string,
  repo: string,
  prUrl: string,
): Promise<{ runDir: string; stack: StackFile; pr: StackPr } | undefined> {
  const want = prNumber(prUrl);
  for (const r of await listRuns(home)) {
    if (r.meta === undefined || r.meta.stack !== undefined || r.meta.repo !== repo) continue;
    let stack: StackFile | undefined;
    try {
      stack = await readStack(r.dir);
    } catch {
      continue;
    }
    const pr = stack?.prs.find((p) => p.url === prUrl || (want !== undefined && p.number === want));
    if (stack !== undefined && pr !== undefined) return { runDir: r.dir, stack, pr };
  }
  return undefined;
}

/** The stacks of completed parent runs of `pipeline` in `repo` that are still followed; a broken stack.json comes back as its error. */
export async function followedStacks(
  home: string,
  repo: string,
  pipeline: string,
): Promise<{ runDir: string; stack?: StackFile; error?: string }[]> {
  const out: { runDir: string; stack?: StackFile; error?: string }[] = [];
  for (const r of await listRuns(home)) {
    if (r.meta === undefined || r.meta.stack !== undefined || r.meta.repo !== repo || r.meta.pipeline !== pipeline) continue;
    if (r.state?.status !== 'completed') continue;
    try {
      const stack = await readStack(r.dir);
      if (stack !== undefined && stack.followed) out.push({ runDir: r.dir, stack });
    } catch (err) {
      out.push({ runDir: r.dir, error: (err as Error).message });
    }
  }
  return out;
}

/**
 * The parent runs (of any pipeline in `repo`) whose followed stack asks on issue `issue` what to do about a closed
 * PR, except `self`: when there is one, an answer that names no run could be meant for either. A broken stack.json
 * is skipped.
 */
export async function otherClosedAsks(home: string, repo: string, issue: number, self: string): Promise<string[]> {
  const out: string[] = [];
  for (const r of await listRuns(home)) {
    if (r.meta === undefined || r.meta.stack !== undefined || r.meta.repo !== repo || r.meta.runId === self) continue;
    const stack = await readStack(r.dir).catch(() => undefined);
    if (stack !== undefined && stack.followed && stack.issue === issue && stack.closedAsk !== undefined) out.push(stack.parent);
  }
  return out;
}
