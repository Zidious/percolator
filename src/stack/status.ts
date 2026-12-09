import fs from 'node:fs/promises';
import path from 'node:path';
import { loadState } from '../engine/state.ts';
import { readRunMeta } from '../run/meta.ts';
import type { DriverDeps } from '../run/prepare.ts';
import type { StackJson, StackPrJson } from '../run/status-json.ts';
import type { PrView } from '../tracker/gh.ts';
import { validate } from '../validate.ts';
import { percDir } from '../watch/heartbeat.ts';
import { loadLedger } from '../watch/ledger.ts';
import { runDir } from '../workspace/run-dir.ts';
import { handledMerges, latestOnHead, observeStack, stackActions } from './events.ts';
import type { StackEvent } from './events.ts';
import { readStack, readStackSeen } from './file.ts';
import type { StackFile, StackPr, StackPrState } from './file.ts';
import { cliStackGit } from './git.ts';
import type { StackGit } from './git.ts';

const stateOf = (v: PrView): StackPrState => (v.state === 'MERGED' ? 'merged' : v.state === 'CLOSED' ? 'closed' : v.isDraft ? 'draft' : 'ready');

/**
 * The stack of a parent run as the panel shows it: `stack.json`, with each PR's state taken from the watcher's
 * last observation when that is newer than the file. Reads files only; null when there is no stack or a file
 * can't be read (status never throws on it).
 */
export async function stackJson(dir: string): Promise<StackJson | null> {
  try {
    const stack = await readStack(dir);
    if (stack === undefined) return null;
    const seen = await readStackSeen(dir);
    const written = (await fs.stat(path.join(dir, 'stack.json'))).mtimeMs;
    const fresh = seen !== undefined && Date.parse(seen.at) > written ? seen : undefined;
    const prs: StackPrJson[] = [...stack.prs]
      .sort((a, b) => a.k - b.k)
      .map((p) => {
        const v = p.number === undefined ? undefined : fresh?.prs[String(p.number)];
        return {
          k: p.k,
          title: p.title,
          run: p.runId,
          branch: p.branch,
          base: p.base,
          number: p.number ?? null,
          url: p.url ?? null,
          state: v === undefined ? p.state : stateOf(v),
        };
      });
    return {
      base: stack.base,
      followed: stack.followed,
      reason: stack.reason ?? null,
      prs,
      pending: seen?.pending ?? [],
      seenAt: seen?.at ?? null,
      asking: stack.closedAsk === undefined ? null : { k: stack.closedAsk.k, commentUrl: stack.closedAsk.commentUrl ?? null },
    };
  } catch {
    return null;
  }
}

/** The command that starts the run for an event on a PR. */
export const pendingCommand = (ticket: string, pipeline: string, p: StackPr): string =>
  `perc run ${ticket} --pipeline ${pipeline} --input pr=${p.url ?? `#${p.number}`}`;

const exists = (p: string): Promise<boolean> => fs.stat(p).then(() => true, () => false);

/**
 * The lines `perc status <id>` adds for a stack: events waiting to start a run (from the watcher's last poll, or
 * observed through gh when no watcher is alive) and the answers the owner owes.
 */
export async function pendingText(o: { deps: DriverDeps; runDir: string; stack: StackFile; watcherAlive: boolean; git?: StackGit }): Promise<string[]> {
  const { deps, stack } = o;
  const lines: string[] = [];
  if (!stack.followed) {
    // a stack nobody follows has no events to wait for
  } else if (o.watcherAlive) {
    for (const e of (await readStackSeen(o.runDir))?.pending ?? []) lines.push(`pending: ${e.event} #${e.number} → ${e.command}`);
  } else {
    try {
      const meta = await readRunMeta(o.runDir);
      const v = await validate({ configFile: meta.configFile, cwd: meta.repoRoot, home: deps.home, profile: meta.profile, pipeline: stack.pipeline });
      const on = v.pipeline.stack?.on ?? {};
      const pipelineOf: Record<StackEvent, string | undefined> = {
        merged: on.merged, promote: on.merged, base_moved: on.base_moved, updated: on.updated, checks_failed: on.checks_failed,
      };
      const obs = await observeStack({
        gh: deps.gh, git: o.git ?? cliStackGit, repoRoot: meta.repoRoot, stack, now: (deps.now ?? (() => new Date()))(),
        runExists: (id) => exists(runDir(deps.home, id)),
      });
      const keyPrefix = `stack:${stack.repo}:${stack.pipeline}:${stack.parent}`;
      // a merge whose run ended was handled, as the watcher reads it from its ledger
      const ended = async (id: string): Promise<boolean> => {
        const status = await loadState(runDir(deps.home, id)).then((s) => s.status, () => undefined);
        return status !== undefined && status !== 'running' && status !== 'paused';
      };
      const handled = await handledMerges((await loadLedger(percDir(deps.home))).fired, keyPrefix, ended);
      // without the watcher's seeding, only the latest failure per workflow on each PR's current head is worth a run
      const current = new Map(Object.entries(obs.failures).map(([n, runs]) => [Number(n), latestOnHead(runs, obs.prs[Number(n)]?.headRefOid)]));
      for (const a of stackActions({ stack, obs: { ...obs, failures: Object.fromEntries(current) }, keyPrefix, handled, ...(on.closed !== undefined ? { closed: on.closed } : {}) })) {
        if (a.kind !== 'event') continue;
        const p = stack.prs.find((x) => x.k === a.k);
        const pipeline = pipelineOf[a.event];
        if (p?.number === undefined || pipeline === undefined) continue;
        lines.push(`pending: ${a.event} #${p.number} → ${pendingCommand(stack.ticket, pipeline, p)}`);
      }
    } catch (err) {
      lines.push(`pending: unknown (${(err as Error).message.split('\n')[0]})`);
    }
  }
  if (stack.closedAsk !== undefined) {
    lines.push(`waiting for your answer on #${stack.issue}: perc stack ${stack.parent} drop|replan`);
  }
  for (const p of stack.prs) {
    if (p.promote === 'asked' && p.promoteRun !== undefined && (await exists(runDir(deps.home, p.promoteRun)))) {
      lines.push(`waiting for your answer on #${stack.issue} (run ${p.promoteRun}): perc approve ${p.promoteRun}`);
    }
  }
  return lines;
}
