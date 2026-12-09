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

/**
 * What a failed push's stderr says: the lease went stale (git's `(stale info)`: origin no longer has the expected
 * head), or origin refused it for another reason (`[rejected]` or `[remote rejected]`: a protected branch, a hook),
 * with the `remote:` lines and the refused ref's line as the reason; undefined when it is neither.
 */
export function pushRefusal(stderr: string): { lease: true } | { refused: string } | undefined {
  const lines = stderr.split(/\r?\n/);
  const refs = lines.map((l) => /^\s*!\s+\[(?:remote )?rejected\]\s+(.*)$/.exec(l)?.[1]?.trim()).filter((x): x is string => x !== undefined);
  if (refs.length === 0) return undefined;
  if (refs.every((r) => r.endsWith('(stale info)'))) return { lease: true };
  const remote = lines.map((l) => /^remote:\s*(.*)$/.exec(l)?.[1]?.trim()).filter((x): x is string => x !== undefined && x !== '');
  return { refused: [...remote, ...refs.map((r) => r.replace(/\s+/g, ' '))].join('; ') };
}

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
  /** The files a stopped cherry-pick or rebase left unmerged. */
  unmerged(cwd: string): Promise<string[]>;
  rangeDiff(cwd: string, oldRange: string, newRange: string): Promise<{ changed: boolean; text: string }>;
  /**
   * Push HEAD to `origin/<branch>` only if the remote still has `expected` ('' = the branch must not exist): `lease-failed`
   * when it no longer has, `refused` with git's reason when origin refused the push for anything else (a protected
   * branch, a hook).
   */
  pushLease(cwd: string, branch: string, expected: string): Promise<'pushed' | 'lease-failed' | { refused: string }>;
  remoteHead(cwd: string, branch: string): Promise<string | undefined>;
  /** commits of `limit..head` not in `upstream` by patch-id (git cherry's "+" lines), oldest first */
  cherry(cwd: string, upstream: string, head: string, limit?: string): Promise<string[]>;
  checkout(cwd: string, ref: string): Promise<void>;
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
    const { code, stderr } = await runGitStatus(['merge-base', '--is-ancestor', a, b], cwd);
    if (code === 0) return true;
    // exit 1 = not an ancestor; any other code (bad ref, not a repo) is a real failure
    if (code === 1) return false;
    throw new Error(`git merge-base --is-ancestor ${a} ${b} failed: ${oneLine(stderr)}`);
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
  async pushLease(cwd, branch, expected) {
    assertRef(branch);
    const args = ['push', '--quiet', `--force-with-lease=refs/heads/${branch}:${expected}`, 'origin', `HEAD:refs/heads/${branch}`];
    const { code, stderr } = await runGitStatus(args, cwd);
    if (code === 0) return 'pushed';
    const refusal = pushRefusal(stderr);
    if (refusal !== undefined) return 'lease' in refusal ? 'lease-failed' : refusal;
    throw new Error(`git ${args.join(' ')} failed: ${oneLine(stderr)}`);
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
};
