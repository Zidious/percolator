import type { StackGit } from './git.ts';

/**
 * Before perc pushes a layer, keep what someone else pushed on top of the head perc recorded: those of them the local
 * branch does not have yet are cherry-picked onto it (`carried`, their shas on origin, oldest first). A commit counts
 * as had when its patch is on the branch or a commit there was picked from it (a conflict resolved by hand changes the
 * patch), so carrying again picks nothing twice. A conflict leaves the cherry-pick in progress (`conflicts`); a
 * force-push that dropped the recorded head is not carried but returned (`rewritten`).
 */
export async function carryForeign(
  git: StackGit,
  cwd: string,
  pr: { branch: string; head?: string },
): Promise<{ carried: string[] } | { conflicts: string[] } | { rewritten: string }> {
  await git.fetch(cwd);
  const remote = await git.remoteHead(cwd, pr.branch);
  if (pr.head === undefined || remote === undefined || remote === pr.head) return { carried: [] };
  if (!(await git.isAncestor(cwd, pr.head, remote))) return { rewritten: remote };
  const picked = new Set(await git.pickedFrom(cwd, `${pr.head}..${pr.branch}`));
  const carried = (await git.cherry(cwd, pr.branch, remote, pr.head)).filter((c) => !picked.has(c));
  if (carried.length === 0) return { carried: [] };
  await git.checkout(cwd, pr.branch);
  const { conflicts } = await git.cherryPick(cwd, carried);
  return conflicts.length > 0 ? { conflicts } : { carried };
}

/**
 * After a push, the commits the branch had (`before`) that are in neither the new `origin/<branch>` nor
 * `origin/<trunk>`, both by patch-id, oldest first. `since` (the lower layer's head before the restack) limits the
 * check to this layer's own commits: a lower layer of several commits squash-merged into trunk matches none of them.
 */
export async function lostCommits(
  git: StackGit,
  cwd: string,
  o: { branch: string; before: string; trunk: string; since?: string },
): Promise<string[]> {
  const limit = o.since ?? `origin/${o.trunk}`;
  const offBranch = await git.cherry(cwd, `origin/${o.branch}`, o.before, limit);
  const offTrunk = new Set(await git.cherry(cwd, `origin/${o.trunk}`, o.before, limit));
  return offBranch.filter((c) => offTrunk.has(c));
}
