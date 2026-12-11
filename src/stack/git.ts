import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gitEnv, redactUrls, runGit } from '../grounds/git.ts';
import { oneLine } from '../util/errors.ts';

const execFileP = promisify(execFile);

/** Like runGit, but a non-zero exit is returned (exit code and stderr) instead of thrown, so callers classify on those, never on the argv echoed in an error message. */
async function runGitStatus(args: string[], cwd: string): Promise<{ code: number; stderr: string }> {
  const platform = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
  try {
    await execFileP('git', [...platform, ...args], { env: gitEnv(), cwd });
    return { code: 0, stderr: '' };
  } catch (err) {
    const e = err as { code?: unknown; stderr?: string; message: string };
    if (typeof e.code !== 'number') throw new Error(redactUrls(`git ${args.join(' ')} failed: ${e.message}`));
    return { code: e.code, stderr: redactUrls((e.stderr ?? '').trim()) };
  }
}

export interface StackGit {
  fetch(cwd: string): Promise<void>;
  /** The commit `ref` names, or undefined when it does not exist. */
  revParse(cwd: string, ref: string): Promise<string | undefined>;
  isAncestor(cwd: string, a: string, b: string): Promise<boolean>;
  /**
   * `git cherry-pick -x <commits>`, in order; each picked commit names the one it came from (see pickedFrom). On a
   * conflict the cherry-pick stays in progress.
   */
  cherryPick(cwd: string, commits: string[]): Promise<{ conflicts: string[] }>;
  /** The commits that the commits of `range` were cherry-picked from (their `-x` lines), newest first. */
  pickedFrom(cwd: string, range: string): Promise<string[]>;
  /**
   * Each commit of `range` (newest first) → its author name, email, author date and subject, joined by `\x1f`: what a
   * rebase keeps when a conflict resolution changes the patch.
   */
  authored(cwd: string, range: string): Promise<Map<string, string>>;
  inProgress(cwd: string): Promise<'cherry-pick' | 'rebase' | undefined>;
  /** The files a stopped cherry-pick or rebase left unmerged. */
  unmerged(cwd: string): Promise<string[]>;
  rangeDiff(cwd: string, oldRange: string, newRange: string): Promise<{ changed: boolean; text: string }>;
  remoteHead(cwd: string, branch: string): Promise<string | undefined>;
  /** commits of `limit..head` not in `upstream` by patch-id (git cherry's "+" lines), oldest first */
  cherry(cwd: string, upstream: string, head: string, limit?: string): Promise<string[]>;
  checkout(cwd: string, ref: string): Promise<void>;
  /** Checks out `branch`, moved to `sha` (created there if missing); refuses to overwrite uncommitted changes. */
  setBranch(cwd: string, branch: string, sha: string): Promise<void>;
  /** Each commit as `<sha7> <subject>`, in the order given. */
  describe(cwd: string, commits: string[]): Promise<string[]>;
  /**
   * One atomic push of each local branch to origin, each only while origin still has the head perc `expected` (none:
   * the branch is not on origin): `stale` when origin moved off one of them, and then nothing was pushed.
   */
  pushLeased(cwd: string, branches: { branch: string; expected?: string }[]): Promise<'pushed' | 'stale'>;
}

// `--` cannot protect rev arguments, so a value that git would read as an option is refused.
function assertRef(value: string): void {
  if (value.startsWith('-')) throw new Error(`git: ref must not start with "-": ${value}`);
}

/** The files a stopped cherry-pick or rebase left unmerged. */
export async function unmerged(cwd: string): Promise<string[]> {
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
    // --prune: origin/<branch> of a branch deleted on GitHub must not stay behind as its head
    await runGit(['fetch', '--quiet', '--prune', 'origin'], cwd);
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
    const { code, stderr } = await runGitStatus(['merge-base', '--is-ancestor', a, b], cwd);
    if (code === 0) return true;
    // exit 1 = not an ancestor; any other code (bad ref, not a repo) is a real failure
    if (code === 1) return false;
    throw new Error(`git merge-base --is-ancestor ${a} ${b} failed: ${oneLine(stderr)}`);
  },
  async cherryPick(cwd, commits) {
    commits.forEach(assertRef);
    return withConflicts(cwd, ['cherry-pick', '-x', ...commits]);
  },
  async pickedFrom(cwd, range) {
    assertRef(range);
    const out = await runGit(['log', '--format=%B', range], cwd);
    return [...out.matchAll(/^\(cherry picked from commit ([0-9a-f]{40})\)$/gm)].map((m) => m[1]!);
  },
  async authored(cwd, range) {
    assertRef(range);
    const out = await runGit(['log', '--date=raw', '--format=%H%x1f%an%x1f%ae%x1f%ad%x1f%s', range, '--'], cwd);
    const map = new Map<string, string>();
    for (const line of out.split('\n')) {
      if (line === '') continue;
      const [sha, ...rest] = line.split('\x1f');
      map.set(sha!, rest.join('\x1f'));
    }
    return map;
  },
  async inProgress(cwd) {
    if ((await exists(await gitPath(cwd, 'rebase-merge'))) || (await exists(await gitPath(cwd, 'rebase-apply')))) return 'rebase';
    if (await exists(await gitPath(cwd, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
    // a range stopped between commits (the stopped one committed by hand, or the process died): only the sequencer is left
    const todo = await fs.readFile(path.join(await gitPath(cwd, 'sequencer'), 'todo'), 'utf8').catch(() => '');
    if (todo.split('\n').some((l) => /^(pick|p) /.test(l))) return 'cherry-pick';
    return undefined;
  },
  unmerged,
  async rangeDiff(cwd, oldRange, newRange) {
    assertRef(oldRange);
    assertRef(newRange);
    const text = await runGit(['range-diff', oldRange, newRange], cwd);
    const changed = text.split('\n').some((l) => l.trim() !== '' && !UNCHANGED.test(l));
    return { changed, text };
  },
  async remoteHead(cwd, branch) {
    assertRef(branch);
    const out = await runGit(['ls-remote', 'origin', `refs/heads/${branch}`], cwd);
    return out.split(/\s+/)[0] || undefined;
  },
  async cherry(cwd, upstream, head, limit) {
    const refs = limit === undefined ? [upstream, head] : [upstream, head, limit];
    refs.forEach(assertRef);
    const out = await runGit(['cherry', ...refs], cwd);
    return out.split('\n').flatMap((l) => /^\+ ([0-9a-f]+)/.exec(l.trim())?.[1] ?? []);
  },
  async checkout(cwd, ref) {
    assertRef(ref);
    await runGit(['checkout', '--quiet', ref, '--'], cwd);
  },
  async setBranch(cwd, branch, sha) {
    assertRef(branch);
    assertRef(sha);
    await runGit(['checkout', '--quiet', '-B', branch, sha, '--'], cwd);
  },
  async describe(cwd, commits) {
    commits.forEach(assertRef);
    if (commits.length === 0) return [];
    const out = await runGit(['log', '--no-walk=unsorted', '--format=%H %s', ...commits, '--'], cwd);
    const subjects = new Map(out.split('\n').filter(Boolean).map((l) => [l.slice(0, 40), l.slice(41)] as const));
    return commits.map((c) => `${c.slice(0, 7)} ${subjects.get(c) ?? ''}`.trimEnd());
  },
  async pushLeased(cwd, branches) {
    for (const b of branches) {
      assertRef(b.branch);
      if (b.expected !== undefined) assertRef(b.expected);
    }
    const leases = branches.map((b) => `--force-with-lease=refs/heads/${b.branch}:${b.expected ?? ''}`);
    const refspecs = branches.map((b) => `refs/heads/${b.branch}:refs/heads/${b.branch}`);
    const { code, stderr } = await runGitStatus(['push', '--quiet', '--atomic', ...leases, 'origin', '--', ...refspecs], cwd);
    if (code === 0) return 'pushed';
    if (/\(stale info\)|\(fetch first\)/.test(stderr)) return 'stale';
    throw new Error(`git push to origin failed: ${oneLine(stderr)}`);
  },
};
