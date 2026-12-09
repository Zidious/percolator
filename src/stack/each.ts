import type { RunMeta } from '../run/meta.ts';
import { runDir } from '../workspace/run-dir.ts';
import { findStackByPr, readStack } from './file.ts';
import { openLayers } from './rebase.ts';

/**
 * The layers a `layers: each` node runs on, bottom up, the branch the worktree goes back to afterwards, and the run
 * dir whose stack.json records each layer's checks.
 */
export type LayerRun = { layers: { k: number; title: string; branch: string }[]; restore: string; stackDir: string };

/**
 * A parent run with a stack: every layer, back on the top one. An event run on a stacked PR (`inputs.pr`): every open
 * layer (its restack touched them all), back on that PR's branch. Otherwise undefined.
 */
export async function layersFor(o: { home: string; meta: RunMeta }): Promise<LayerRun | undefined> {
  const own = runDir(o.home, o.meta.runId);
  const stack = await readStack(own);
  if (stack !== undefined) {
    const layers = stack.prs.map((p) => ({ k: p.k, title: p.title, branch: p.branch }));
    return layers.length === 0 ? undefined : { layers, restore: layers.at(-1)!.branch, stackDir: own };
  }
  const pr = o.meta.inputs.pr;
  if (pr === undefined) return undefined;
  const found = await findStackByPr(o.home, o.meta.repo, pr);
  if (found === undefined) return undefined;
  const layers = openLayers(found.stack).map((p) => ({ k: p.k, title: p.title, branch: p.branch }));
  return { layers, restore: found.pr.branch, stackDir: found.runDir };
}
