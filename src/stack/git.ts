import fs from 'node:fs/promises';
import path from 'node:path';
import { runGit } from '../grounds/git.ts';

export interface StackGit {
  fetch(cwd: string): Promise<void>;
  /** The commit `ref` names, or undefined when it does not exist. */
  revParse(cwd: string, ref: string): Promise<string | undefined>;
  isAncestor(cwd: string, a: string, b: string): Promise<boolean>;
  mergeBase(cwd: string, a: string, b: string): Promise<string>;
  resetHard(cwd: string, ref: string): Promise<void>;
  /** `git cherry-pick <from>..<to>`; on a conflict the cherry-pick stays in progress. */
  cherryPick(cwd: string, from: string, to: string): Promise<{ conflicts: string[] }>;
  /** `git rebase --onto <onto> <upstream>`; on a conflict the rebase stays in progress. */
  rebaseOnto(cwd: string, onto: string, upstream: string): Promise<{ conflicts: string[] }>;
  inProgress(cwd: string): Promise<'cherry-pick' | 'rebase' | undefined>;
  rangeDiff(cwd: string, oldRange: string, newRange: string): Promise<{ changed: boolean; text: string }>;
  /** Push HEAD to `origin/<branch>` only if the remote still has `expected` ('' = the branch must not exist). */
  pushLease(cwd: string, branch: string, expected: string): Promise<'pushed' | 'lease-failed'>;
  remoteHead(cwd: string, branch: string): Promise<string | undefined>;
}

// `--` cannot protect rev arguments, so a value that git would read as an option is refused.
function assertRef(value: string): void {
  if (value.startsWith('-')) throw new Error(`git: ref must not start with "-": ${value}`);
}

async function unmerged(cwd: string): Promise<string[]> {
  const out = await runGit(['diff', '--name-only', '--diff-filter=U'], cwd);
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

/** Run a git step that may stop on conflicts: the unmerged files, or a rethrow when there are none. */
async function withConflicts(cwd: string, args: string[]): Promise<{ conflicts: string[] }> {
  try {
    await runGit(args, cwd);
    return { conflicts: [] };
  } catch (err) {
    const conflicts = await unmerged(cwd).catch(() => []);
    if (conflicts.length === 0) throw err;
    return { conflicts };
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function gitPath(cwd: string, name: string): Promise<string> {
  return path.resolve(cwd, await runGit(['rev-parse', '--git-path', name], cwd));
}

const UNCHANGED = /^\s*\d+:\s+[0-9a-f]+\s+=\s+\d+:/;

export const cliStackGit: StackGit = {
  async fetch(cwd) {
    await runGit(['fetch', '--quiet', 'origin'], cwd);
  },
  async revParse(cwd, ref) {
    assertRef(ref);
    try {
      return (await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd)) || undefined;
    } catch {
      return undefined;
    }
  },
  async isAncestor(cwd, a, b) {
    assertRef(a);
    assertRef(b);
    try {
      await runGit(['merge-base', '--is-ancestor', a, b], cwd);
      return true;
    } catch (err) {
      // exit 1 = not an ancestor (git prints nothing); a bad ref or repo prints fatal:/error:
      if (/(fatal|error):/.test((err as Error).message)) throw err;
      return false;
    }
  },
  async mergeBase(cwd, a, b) {
    assertRef(a);
    assertRef(b);
    return runGit(['merge-base', a, b], cwd);
  },
  async resetHard(cwd, ref) {
    assertRef(ref);
    await runGit(['reset', '--quiet', '--hard', ref], cwd);
  },
  async cherryPick(cwd, from, to) {
    assertRef(from);
    assertRef(to);
    return withConflicts(cwd, ['cherry-pick', `${from}..${to}`]);
  },
  async rebaseOnto(cwd, onto, upstream) {
    assertRef(onto);
    assertRef(upstream);
    return withConflicts(cwd, ['rebase', '--onto', onto, upstream]);
  },
  async inProgress(cwd) {
    if ((await exists(await gitPath(cwd, 'rebase-merge'))) || (await exists(await gitPath(cwd, 'rebase-apply')))) return 'rebase';
    if (await exists(await gitPath(cwd, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
    return undefined;
  },
  async rangeDiff(cwd, oldRange, newRange) {
    assertRef(oldRange);
    assertRef(newRange);
    const text = await runGit(['range-diff', oldRange, newRange], cwd);
    const changed = text.split('\n').some((l) => l.trim() !== '' && !UNCHANGED.test(l));
    return { changed, text };
  },
  async pushLease(cwd, branch, expected) {
    assertRef(branch);
    try {
      await runGit(['push', '--quiet', `--force-with-lease=refs/heads/${branch}:${expected}`, 'origin', `HEAD:refs/heads/${branch}`], cwd);
      return 'pushed';
    } catch (err) {
      if (/stale info|rejected/.test((err as Error).message)) return 'lease-failed';
      throw err;
    }
  },
  async remoteHead(cwd, branch) {
    assertRef(branch);
    const out = await runGit(['ls-remote', 'origin', `refs/heads/${branch}`], cwd);
    return out.split(/\s+/)[0] || undefined;
  },
};
