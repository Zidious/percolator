import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadState } from '../engine/state.ts';
import type { RunState } from '../engine/state.ts';
import { readWaiting } from '../tracker/gate-store.ts';
import { UsageError } from '../util/errors.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { runDir } from '../workspace/run-dir.ts';
import { readRunMeta, runIdArg } from './meta.ts';
import type { DriverDeps } from './prepare.ts';
import { claudeLogFinder, readSessions } from './session.ts';
import type { SubagentJson } from './status-json.ts';
import { endedSubagents, listSubagents, renderSubagent } from './subagents.ts';

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const dirsIn = async (dir: string): Promise<string[]> => {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
};

const mtimeOf = (file: string): Promise<number> => fs.stat(file).then((s) => s.mtimeMs, () => -1);

/** The step the run is live at, as `perc status` reads it: a waiting gate's, else a running run's current step. */
async function liveStepOf(dir: string, state: RunState): Promise<string | undefined> {
  const waiting = state.status === 'running' || state.status === 'paused' ? await readWaiting(dir).catch(() => undefined) : undefined;
  return waiting?.stepId ?? (state.status === 'running' ? state.currentStep : undefined);
}

/**
 * Whether attempt dir `attempt` of `step` has ended: unless the run is live at the step and no later attempt of it
 * launched a session in its own dir (a later attempt that adopted this one's terminal runs on in its session). A run
 * without a readable state (being started) has ended none.
 */
async function hasEnded(dir: string, state: RunState | undefined, step: string, attempt: string, attempts: string[]): Promise<boolean> {
  if (state === undefined) return false;
  if ((await liveStepOf(dir, state)) !== step) return true;
  for (const later of attempts.filter((a) => Number(a) > Number(attempt))) {
    if ((await readSessions(path.join(dir, 'steps', step, later))).length > 0) return true;
  }
  return false;
}

/**
 * The attempt dir whose sessions recorded sub-agent `agentId`, with the sub-agent (`unfinished`, not running, in an
 * attempt that has ended); `undefined` when none did.
 */
async function findSubagent(dir: string, agentId: string, deps: DriverDeps): Promise<{ attemptDir: string; sub: SubagentJson } | undefined> {
  // each session under the Claude home it recorded, else the ones claudeLogFinder falls back to for the run's worktree
  const findLog = claudeLogFinder(deps.env, deps.home);
  const worktree = await readRunMeta(dir).then((m) => m.worktree, () => undefined);
  const state = await loadState(dir).catch(() => undefined);
  const steps = path.join(dir, 'steps');
  for (const step of await dirsIn(steps)) {
    const attempts = await dirsIn(path.join(steps, step));
    for (const attempt of attempts) {
      const attemptDir = path.join(steps, step, attempt);
      for (const { id, claudeHome: recorded } of await readSessions(attemptDir)) {
        const log = await findLog(id, { recorded, worktree });
        if (log === null) continue;
        const ended = await hasEnded(dir, state, step, attempt, attempts);
        const sub = endedSubagents(await listSubagents(log), ended).find((s) => s.id === agentId);
        if (sub !== undefined) return { attemptDir, sub };
      }
    }
  }
  return undefined;
}

/** A view of sub-agent `agentId` written earlier in one of the run's attempt dirs; `undefined` when there is none. */
async function savedView(dir: string, agentId: string): Promise<string | undefined> {
  const steps = path.join(dir, 'steps');
  for (const step of await dirsIn(steps)) {
    for (const attempt of await dirsIn(path.join(steps, step))) {
      const file = path.resolve(steps, step, attempt, 'subagents', `${agentId}.md`);
      if ((await mtimeOf(file)) >= 0) return file;
    }
  }
  return undefined;
}

/**
 * `perc subagent <run-id> <agent-id>`: writes `<attempt dir>/subagents/<agent-id>.md`, the readable view of a
 * sub-agent of one of the run's claude sessions, rendered afresh on every call (its status can change with no change
 * to its log: its attempt ends), and prints its path.
 * Once Claude has pruned the sub-agent's logs, a view written earlier is printed as it is.
 */
export async function runSubagent(args: string[], deps: DriverDeps): Promise<number> {
  let positionals: string[];
  try {
    ({ positionals } = parseArgs({ args, options: {}, allowPositionals: true }));
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  if (positionals.length !== 2) throw new UsageError('subagent needs <run-id> and <agent-id>');
  const runId = runIdArg(positionals[0]!);
  const agentId = positionals[1]!;
  if (!AGENT_ID.test(agentId)) throw new UsageError(`invalid agent id "${agentId}"`);
  const found = await findSubagent(runDir(deps.home, runId), agentId, deps);
  if (found === undefined) {
    const saved = await savedView(runDir(deps.home, runId), agentId);
    if (saved === undefined) throw new Error(`run ${runId} has no sub-agent ${agentId}; perc status ${runId} lists them`);
    deps.out(saved);
    return 0;
  }
  const { attemptDir, sub } = found;
  const file = path.resolve(attemptDir, 'subagents', `${agentId}.md`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, await renderSubagent(sub.log, sub));
  deps.out(file);
  return 0;
}
