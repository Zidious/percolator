import type { StackGit } from './git.ts';

/**
 * Before perc pushes a layer (recorded at `pr.head`, the layer below it at `o.below`), take in what someone else
 * pushed to it on origin, keeping their shas where it can:
 * - origin descends from the local branch: the local branch is fast-forwarded to it;
 * - origin was rewritten (GitHub rebases a layer by itself once the layer below is squash-merged) and still has every
 *   commit of the recorded layer, by patch, by a `-x` pick, or on the trunk: the local branch, if it is still at the
 *   recorded head, becomes origin's;
 * - otherwise the commits of origin whose patch the local branch does not have yet are cherry-picked onto it.
 * `carried` lists the commits taken in, their shas on origin, oldest first (none when origin's branch was taken
 * whole). A commit counts as had when its patch is on the branch or a commit there was picked from it (a conflict
 * resolved by hand changes the patch), so carrying again picks nothing twice. A conflict leaves the cherry-pick in
 * progress (`conflicts`); origin rewritten without commits of the recorded layer is not carried but returned
 * (`rewritten`, with what it `lost` as `<sha7> <subject>`).
 */
export async function carryForeign(
  git: StackGit,
  cwd: string,
  pr: { branch: string; head?: string },
  o: { trunk: string; below?: string },
): Promise<{ carried: string[] } | { conflicts: string[] } | { rewritten: string; lost: string[] }> {
  await git.fetch(cwd);
  // what that fetch saw (its commits are here), which stack.push then expects on origin when it pushes
  const remote = await git.revParse(cwd, `origin/${pr.branch}`);
  if (pr.head === undefined || remote === undefined) return { carried: [] };
  const local = await git.revParse(cwd, pr.branch);
  if (local === undefined || local === remote) return { carried: [] };
  if (await git.isAncestor(cwd, local, remote)) {
    const carried = await git.cherry(cwd, pr.branch, remote, local);
    await git.setBranch(cwd, pr.branch, remote);
    return { carried };
  }
  if (remote === pr.head) return { carried: [] };
  // what origin added: on top of the recorded head, or, rewritten, on top of the trunk
  let limit = pr.head;
  if (!(await git.isAncestor(cwd, pr.head, remote))) {
    const below = o.below !== undefined && (await git.isAncestor(cwd, o.below, pr.head)) ? o.below : undefined;
    const lost = await lostCommits(git, cwd, { branch: pr.branch, before: pr.head, trunk: o.trunk, head: below ?? `origin/${o.trunk}`, ...(below !== undefined ? { since: below } : {}) });
    if (lost.length > 0) return { rewritten: remote, lost: await git.describe(cwd, lost) };
    if (local === pr.head) {
      await git.setBranch(cwd, pr.branch, remote);
      return { carried: [] };
    }
    limit = `origin/${o.trunk}`;
  }
  const picked = new Set(await git.pickedFrom(cwd, `${limit}..${pr.branch}`));
  const carried = (await git.cherry(cwd, pr.branch, remote, limit)).filter((c) => !picked.has(c));
  if (carried.length === 0) return { carried: [] };
  await git.checkout(cwd, pr.branch);
  const { conflicts } = await git.cherryPick(cwd, carried);
  return conflicts.length > 0 ? { conflicts } : { carried };
}

/**
 * After a push, the commits someone else pushed that the push dropped, oldest first. Only the commits origin had
 * (`before`) since the head perc last pushed (`head`) are checked: perc's own commits are the restack's to rewrite, and
 * a layer perc never pushed has nothing to check. Such a commit is kept when its patch is in the new `origin/<branch>`
 * or in `origin/<trunk>` (squash-merged), or a commit of the new `origin/<branch>` above `since` (the lower layer's head
 * before the restack; the trunk without one) was picked from it (carried with a conflict resolved by hand) or has its
 * author name, email, author date and subject (rebased with a conflict resolved).
 */
export async function lostCommits(
  git: StackGit,
  cwd: string,
  o: { branch: string; before: string; trunk: string; head?: string; since?: string },
): Promise<string[]> {
  if (o.head === undefined) return [];
  const offBranch = await git.cherry(cwd, `origin/${o.branch}`, o.before, o.head);
  const offTrunk = new Set(await git.cherry(cwd, `origin/${o.trunk}`, o.before, o.head));
  const candidates = offBranch.filter((c) => offTrunk.has(c));
  if (candidates.length === 0) return [];
  const above = `${o.since ?? `origin/${o.trunk}`}..origin/${o.branch}`;
  const picked = new Set(await git.pickedFrom(cwd, above));
  const left = candidates.filter((c) => !picked.has(c));
  if (left.length === 0) return [];
  // a commit rebased with a conflict resolved (taken in by a fast-forward, so with no -x line) keeps its author, author
  // date and subject; a drop, or a rewrite that changed them, does not
  const mine = await git.authored(cwd, `${o.head}..${o.before}`);
  const kept = new Set((await git.authored(cwd, above)).values());
  return left.filter((c) => !kept.has(mine.get(c) ?? ''));
}
