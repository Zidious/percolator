import { splitSections } from '../util/sections.ts';
import type { StackGit } from './git.ts';

export type Cut = { title: string; body: string; commit: string };

const COMMIT_LINE = /^commit:\s*([0-9a-f]{7,40})\s*$/m;

/** The cuts of implement's stack.md: one `## <title>` section per PR, ended by its `commit: <sha>` line. */
export function parseStackMd(text: string): { cuts: Cut[] } | { error: string } {
  const cuts: Cut[] = [];
  for (const [i, s] of splitSections(text).entries()) {
    const k = i + 1;
    if (s.title === '') return { error: `PR ${k} in stack.md has no title (a bare "## " heading); give it a title and resume` };
    const m = COMMIT_LINE.exec(s.body);
    if (!m) return { error: `PR ${k} "${s.title}" in stack.md has no "commit: <sha>" line; add the commit that ends it and resume` };
    cuts.push({ title: s.title, body: s.body.replace(COMMIT_LINE, '').trim(), commit: m[1]! });
  }
  return { cuts };
}

/** Whether each cut ends a distinct, ordered stretch of `branch` and the last ends at HEAD; `ends` are full shas. */
export async function checkCuts(
  git: StackGit,
  o: { worktree: string; branch: string; base: string; cuts: Cut[] },
): Promise<{ ends: string[]; start: string } | { error: string }> {
  const { worktree: cwd, branch, base, cuts } = o;
  const start = await git.mergeBase(cwd, base, branch);
  const head = await git.revParse(cwd, branch);
  const ends: string[] = [];
  let prev = start;
  for (const [i, cut] of cuts.entries()) {
    const k = i + 1;
    const sha = await git.revParse(cwd, cut.commit);
    if (sha === undefined || !(await git.isAncestor(cwd, sha, branch))) {
      return { error: `commit ${cut.commit} of PR ${k} is not a commit on ${branch}; fix stack.md and resume` };
    }
    if (sha === prev) return { error: `PR ${k} has no commits of its own; merge it into a neighbour in stack.md and resume` };
    if (!(await git.isAncestor(cwd, prev, sha))) {
      if (k === 1) return { error: `commit ${cut.commit} of PR 1 is not a commit on ${branch}; fix stack.md and resume` };
      return { error: `PR ${k} ends at ${sha}, which is not after PR ${k - 1}'s ${prev}; list the PRs in order and resume` };
    }
    ends.push(sha);
    prev = sha;
  }
  if (head !== undefined && prev !== head) {
    return { error: `the last PR ends at ${prev}, but ${branch} is at ${head}; end the last PR at HEAD so no commit is left out, and resume` };
  }
  return { ends, start };
}
