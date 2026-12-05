import fs from 'node:fs/promises';
import path from 'node:path';
import { loadState } from '../engine/state.ts';
import { cliGit } from '../grounds/git.ts';
import { blockingRunOn, liveRunOn, newRunId, readRunMeta } from '../run/meta.ts';
import { launchDriver, prepareRun } from '../run/prepare.ts';
import type { DriverDeps } from '../run/prepare.ts';
import { ghRepo, sshHostname } from '../tracker/remote.ts';
import { formatTicket, parseTicket } from '../tracker/ticket.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { validate } from '../validate.ts';
import { runDir } from '../workspace/run-dir.ts';
import { percDir, readWatch, watchFile, writeHeartbeat } from './heartbeat.ts';
import { fire, loadLedger, markPrepared, pruneLedger, saveLedger } from './ledger.ts';
import type { Ledger } from './ledger.ts';
import { pollTriggers } from './poll.ts';
import type { Firing } from './poll.ts';

/** The hc terminal `perc watch` runs the watcher in. */
export const WATCH_TERMINAL = 'percolator-watch';
/** The label that marks the watcher terminal: the only terminal perc removes that is not a run's. */
export const WATCHER_LABELS = { 'percolator.role': 'watcher' } as const;

/**
 * `pick` maps a resolved repo dir to the pipelines watched in it; a repo absent from it watches every
 * pipeline with triggers.
 */
export type WatchOptions = { repos: string[]; pick?: Record<string, string[]>; configFile: string; profile?: string; intervalS: number };

/** A repo's last poll as `watch.json` records it: when it finished, and its one-line error. */
export type PollResult = { at: string; error?: string };

/** `<home>/.percolator/watch/stop.json`: `perc watch stop` asks the watcher with this pid to stop. */
export const stopFile = (home: string): string => path.join(percDir(home), 'watch', 'stop.json');

/** How long `perc watch stop` waits for the watcher to exit before ending its terminal. */
export const WATCH_STOP_TIMEOUT_S = 30;

/** Asks the watcher `pid` to stop once it has finished the repo it is polling. */
export async function requestStop(home: string, pid: number, at: Date): Promise<void> {
  const file = stopFile(home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify({ pid, at: at.toISOString() })}\n`);
}

/** Whether `stop.json` asks `pid` to stop (a stop meant for an earlier watcher never stops a later one). */
async function stopRequested(home: string, pid: number): Promise<boolean> {
  try {
    return (JSON.parse(await fs.readFile(stopFile(home), 'utf8')) as { pid?: unknown }).pid === pid;
  } catch {
    return false;
  }
}

/** Waits up to `timeoutS` for the watcher `pid` to exit (its `watch.json` gone, or the pid dead), polling every 500ms. */
export async function waitForWatcherExit(
  home: string,
  pid: number,
  d: { now: () => Date; sleep: (ms: number) => Promise<void>; pidAlive: (pid: number) => boolean },
  timeoutS: number,
): Promise<boolean> {
  const until = d.now().getTime() + timeoutS * 1000;
  const exited = async (): Promise<boolean> => !d.pidAlive(pid) || !(await exists(watchFile(home)));
  while (!(await exited())) {
    if (d.now().getTime() >= until) return false;
    await d.sleep(500);
  }
  return true;
}

const exists = (p: string): Promise<boolean> => fs.stat(p).then(() => true, () => false);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const firstLine = (err: unknown): string => messageOf(err).split('\n')[0]!;

/**
 * Poll every repo's triggers each `intervalS` until `deps.signal` aborts, starting one run per firing
 * through the ledger (recorded before it starts, so a restart never starts it twice).
 */
export async function watchLoop(o: WatchOptions, deps: DriverDeps & { signal?: AbortSignal }): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const pid = deps.pid ?? process.pid;
  const asked = (): Promise<boolean> => stopRequested(deps.home, pid);
  // in slices, so a stop request wakes it within a second
  const sleep =
    deps.sleep ??
    (async (ms: number) => {
      for (let left = ms; left > 0 && !deps.signal?.aborted && !(await asked()); left -= 1000) {
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(left, 1000)));
      }
    });
  const ledgerHome = percDir(deps.home);
  const ledger = await loadLedger(ledgerHome);
  const startedAt = now().toISOString();
  let byRequest = false;
  // a repo's poll, and every run it fires, always finishes: a stop is honoured only between repos
  const stopped = async (): Promise<boolean> => deps.signal?.aborted === true || (byRequest = await asked());
  // repos not yet recovered after the restart, and not yet polled once since it: kept per repo, so a repo
  // whose first poll fails (validate, origin, gh) still gets both on its first poll that gets that far; and the
  // run dirs whose broken stack.json this watcher already logged, and when it started
  // (wall-clock time, compared with each stack's cutAt, or stack.json's birthtime in a file written before cutAt)
  const fresh = { recover: new Set(o.repos), seed: new Set(o.repos), stacksLogged: new Set<string>(), started: new Date() };
  // beat before the first pass and after each repo, so a long pass (recovery, slow grounds) never looks dead
  const polls: Record<string, PollResult> = {};
  const beat = (): Promise<void> => writeHeartbeat(deps, o, startedAt, now(), polls);
  // a request naming this pid before it has beaten was meant for an earlier watcher with the same pid
  if (await asked()) await fs.rm(stopFile(deps.home), { force: true });
  await beat();
  pass: while (!(await stopped())) {
    pruneLedger(ledger, now());
    for (const repoDir of o.repos) {
      if (await stopped()) break pass;
      const { error } = await pollRepo(repoDir, o, deps, ledger, fresh);
      polls[repoDir] = { at: now().toISOString(), ...(error !== undefined ? { error } : {}) };
      await beat();
    }
    if (await stopped()) break;
    await sleep(o.intervalS * 1000);
  }
  if (byRequest) {
    await fs.rm(stopFile(deps.home), { force: true });
    if ((await readWatch(deps.home, now(), () => true))?.w.pid === pid) await fs.rm(watchFile(deps.home), { force: true });
  }
}

/** Ledger keys are `<kind>:<repo>:<pipeline>:…`. */
const keyRepo = (key: string): string | undefined => key.split(':')[1];

async function pollRepo(
  repoDir: string,
  o: WatchOptions,
  deps: DriverDeps,
  ledger: Ledger,
  fresh: { recover: Set<string>; seed: Set<string>; stacksLogged: Set<string>; started: Date },
): Promise<{ error?: string }> {
  const now = (deps.now ?? (() => new Date()))();
  const ledgerHome = percDir(deps.home);
  const log = (s: string) => deps.out(`watch: ${s}`);
  let repo: string;
  let specs;
  let approvers: () => Promise<string[]>;
  let pickError: string | undefined;
  try {
    const v = await validate({
      configFile: o.configFile,
      cwd: repoDir,
      home: deps.home,
      ...(o.profile !== undefined ? { profile: o.profile } : {}),
    });
    specs = v.pipelines;
    const configured = v.tracker?.approvers;
    approvers = async () => configured ?? [await deps.gh.user()];
    const picked = o.pick?.[repoDir];
    if (picked !== undefined) {
      for (const name of picked) {
        if (pickError !== undefined) break;
        const spec = Object.hasOwn(specs, name) ? specs[name] : undefined;
        if (spec === undefined) pickError = `no pipeline ${name} in ${repoDir}; perc pipelines --repo ${repoDir} lists them`;
        else if ((spec.triggers ?? []).length === 0) pickError = `pipeline ${name} has no triggers in ${repoDir}; add a trigger or stop watching it`;
      }
      // an unpicked pipeline never fires, and its marks are left alone
      specs = Object.fromEntries(Object.entries(specs).filter(([name]) => picked.includes(name)));
    }
    const root = await cliGit.toplevel(repoDir);
    const origin = root === undefined ? undefined : await cliGit.remoteUrl(root);
    if (origin === undefined) throw new Error(`${root ?? repoDir} has no origin to watch; add one (git remote add origin <url>)`);
    repo = await ghRepo(origin, deps.sshHostname ?? sshHostname());
  } catch (err) {
    log(`${repoDir}: ${messageOf(err)}`);
    return { error: firstLine(err) };
  }
  if (pickError !== undefined) log(`${repoDir}: ${pickError}`);

  const start = async (f: Firing, runId: string): Promise<void> => {
    const meta = await prepareRun(
      {
        ...(f.ticket !== undefined ? { ticket: f.ticket } : {}),
        pipeline: f.pipeline,
        inputs: f.inputs,
        ...(f.trigger !== undefined ? { trigger: f.trigger } : {}),
        runId,
        repoDir,
        configFile: o.configFile,
        ...(o.profile !== undefined ? { profile: o.profile } : {}),
      },
      deps,
    );
    // from here a missing run dir means the user deleted the run: a restart must not start it again
    await markPrepared(ledgerHome, ledger, f.key);
    await launchDriver(meta, deps);
  };

  // after a restart, each recorded firing of this repo once: one never prepared, or whose prepare stopped
  // before run.json (written last), is started from the ledger with its id (its trigger may never ask
  // again: a schedule tick is behind the mark); one prepared but never launched is relaunched; one
  // prepared whose dir is gone was deleted and stays done
  if (fresh.recover.delete(repoDir)) {
    for (const [key, entry] of Object.entries(ledger.fired)) {
      const { runId } = entry;
      if (keyRepo(key) !== repo || runId === '') continue;
      const dir = runDir(deps.home, runId);
      try {
        const dirExists = await exists(dir);
        if (!dirExists && entry.prepared) continue;
        if (!dirExists || !(await exists(path.join(dir, 'run.json')))) {
          if (entry.pipeline === undefined) continue;
          const f: Firing = {
            key,
            pipeline: entry.pipeline,
            ...(entry.ticket !== undefined ? { ticket: entry.ticket } : {}),
            inputs: entry.inputs ?? {},
            ...(entry.trigger !== undefined ? { trigger: entry.trigger } : {}),
          };
          await start(f, runId);
          log(`${key} → run ${runId}`);
          continue;
        }
        await markPrepared(ledgerHome, ledger, key);
        const meta = await readRunMeta(dir);
        const state = await loadState(dir);
        if (state.history.length > 0 || (await deps.hc.get(meta.driver)) !== undefined) continue;
        await launchDriver(meta, deps);
        log(`${key} → run ${runId} (relaunched)`);
      } catch (err) {
        log(`${key} → run ${runId} failed: ${messageOf(err)}`);
      }
    }
  }

  // a poll that throws has moved schedule marks in memory: put them back so no tick is lost
  const marks = { ...ledger.lastPoll };
  let firings: Firing[];
  try {
    firings = await pollTriggers({
      home: ledgerHome,
      repoRoot: repoDir,
      repo,
      specs,
      gh: deps.gh,
      now,
      ledger,
      first: fresh.seed.has(repoDir),
      liveRunOn: async (ref) => (await liveRunOn(deps.home, formatTicket(parseTicket(ref, repo)))) !== undefined,
      runsHome: deps.home,
      approvers,
      // a run waiting at a promote gate blocks only its own PR
      blockingRunOn: async (ref, pr) => (await blockingRunOn(deps.home, formatTicket(parseTicket(ref, repo)), pr)) !== undefined,
      deps,
      log,
      // a broken stack.json is logged once while this watcher runs
      stacksLogged: fresh.stacksLogged,
      watchStarted: fresh.started,
    });
  } catch (err) {
    ledger.lastPoll = marks;
    log(`${repoDir}: ${messageOf(err)}`);
    return { error: firstLine(err) };
  }
  fresh.seed.delete(repoDir);

  for (const f of firings) {
    const issue = f.ticket === undefined ? undefined : parseTicket(f.ticket, repo).number;
    const r = await fire(ledgerHome, ledger, f, (id) => start(f, id), () => newRunId({ ...(issue !== undefined ? { issue } : {}), pipeline: f.pipeline }, now), () => now);
    if ('skipped' in r) continue;
    log(r.error === undefined ? `${f.key} → run ${r.runId}` : `${f.key} → run ${r.runId} failed: ${r.error}`);
  }
  await saveLedger(ledgerHome, ledger);
  return pickError !== undefined ? { error: pickError } : {};
}
