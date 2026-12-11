import path from 'node:path';
import { loadState } from '../engine/state.ts';
import type { Terminal } from '../herdr/hc.ts';
import { foreignTerminal } from '../runtime/herdr-runtime.ts';
import { exists } from '../util/fs.ts';
import { runDir } from '../workspace/run-dir.ts';
import { liveness, otherLiveLock } from './lock.ts';
import { checkResumable } from './resumable.ts';
import { listRuns, readRunMeta } from './meta.ts';
import type { FanOutMeta, RunListing, RunMeta } from './meta.ts';
import { launchDriver, prepareRun } from './prepare.ts';
import type { DriverDeps } from './prepare.ts';

/**
 * Whether the run at `dir`, whose driver terminal is `driver` (`hc.get` of it), is being driven now: that terminal is
 * live, or another live process holds its `driver.json` (a foreground drive, perc resume/answer --foreground). A lock
 * naming a terminal that is no longer live was left by a driver that died with it (a Herdr restart), and its pid may
 * since belong to another process: that is not a drive.
 */
export async function drivenNow(dir: string, driver: Terminal | undefined, deps: Pick<DriverDeps, 'hc' | 'pid' | 'pidAlive'>): Promise<boolean> {
  if (driver?.state === 'live') return true;
  const lock = await otherLiveLock(dir, liveness(deps));
  if (lock === undefined) return false;
  if (lock.terminal === null) return true;
  return (await deps.hc.list()).some((t) => t.address === lock.terminal);
}

/**
 * Start run `runId` of `pipeline`, linked to `parent` (same clone, config and profile), in its own driver
 * terminal. Resume-safe: a child that already has `run.json` is not prepared again; its driver is
 * relaunched only when the run is running (a paused one waits for perc resume <child>), no driver is live (neither its terminal nor a foreground process holding its lock) and
 * it passes `checkResumable`; any of those errors is thrown naming the child. A dir without `run.json` (a
 * prepare that stopped early) is prepared again.
 */
export async function startLinkedRun(
  o: {
    parent: RunMeta;
    pipeline: string;
    ticket?: string;
    inputs?: Record<string, string>;
    runId: string;
    fanOut?: FanOutMeta;
  },
  deps: DriverDeps,
): Promise<RunMeta> {
  const dir = runDir(deps.home, o.runId);
  if (await exists(path.join(dir, 'run.json'))) {
    const meta = await readRunMeta(dir);
    // a paused child waits for its owner (perc resume <child>); a finished one is done
    if ((await loadState(dir)).status !== 'running') return meta;
    try {
      const driver = await deps.hc.get(meta.driver);
      if (driver !== undefined) {
        const foreign = foreignTerminal(driver, meta.driver, meta.runId);
        if (foreign !== undefined) throw new Error(foreign);
      }
      if (await drivenNow(dir, driver, deps)) return meta;
      // the checks its driver would run, so their errors reach the parent instead of the child's terminal
      await checkResumable(meta.runId, deps);
    } catch (err) {
      throw new Error(`linked run ${meta.runId} cannot be resumed: ${(err as Error).message}`);
    }
    await launchDriver(meta, deps);
    return meta;
  }
  const meta = await prepareRun(
    {
      ...(o.ticket !== undefined ? { ticket: o.ticket } : {}),
      repoDir: o.parent.repoRoot,
      configFile: o.parent.configFile,
      profile: o.parent.profile,
      pipeline: o.pipeline,
      ...(o.inputs !== undefined ? { inputs: o.inputs } : {}),
      parent: o.parent.runId,
      runId: o.runId,
      // a slice runs from its stage on, based where its parent is
      ...(o.fanOut !== undefined ? { fanOut: o.fanOut, base: o.parent.base } : {}),
    },
    deps,
  );
  await launchDriver(meta, deps);
  return meta;
}

/** The runs `runId` started (route or fan-out children), newest first. */
export async function childrenOf(home: string, runId: string): Promise<RunListing[]> {
  return (await listRuns(home)).filter((l) => l.meta?.parent === runId);
}
