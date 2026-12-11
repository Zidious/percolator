import type { StackGit } from '../../src/stack/git.ts';

/** Records every call; refs, conflicts, range-diff and cherry results are scripted. */
export class FakeStackGit implements StackGit {
  calls: { method: string; args: unknown[] }[] = [];
  /** serves revParse and remoteHead (remoteHead looks up `origin/<branch>`) */
  refs = new Map<string, string>();
  /** ancestor relations as `a..b` strings the fake answers true for */
  ancestors = new Set<string>();
  /** conflicts returned by the next cherryPick (shifted per call; empty = clean) */
  conflicts: string[][] = [];
  changed = false;
  rangeText = '';
  inProgressState: 'cherry-pick' | 'rebase' | undefined;
  /** what `unmerged` lists */
  unmergedFiles: string[] = [];

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }

  async fetch(cwd: string): Promise<void> {
    this.record('fetch', cwd);
  }
  async revParse(cwd: string, ref: string): Promise<string | undefined> {
    this.record('revParse', cwd, ref);
    return this.refs.get(ref);
  }
  async isAncestor(cwd: string, a: string, b: string): Promise<boolean> {
    this.record('isAncestor', cwd, a, b);
    return this.ancestors.has(`${a}..${b}`);
  }
  async cherryPick(cwd: string, commits: string[]): Promise<{ conflicts: string[] }> {
    this.record('cherryPick', cwd, commits);
    return { conflicts: this.conflicts.shift() ?? [] };
  }
  /** what `authored` returns, keyed by the range it is asked for; unset = none */
  authors = new Map<string, Map<string, string>>();
  async authored(cwd: string, range: string): Promise<Map<string, string>> {
    this.record('authored', cwd, range);
    return this.authors.get(range) ?? new Map();
  }
  /** what `pickedFrom` returns, keyed by the range it is asked for; unset = [] */
  picked = new Map<string, string[]>();
  async pickedFrom(cwd: string, range: string): Promise<string[]> {
    this.record('pickedFrom', cwd, range);
    return this.picked.get(range) ?? [];
  }
  async inProgress(cwd: string): Promise<'cherry-pick' | 'rebase' | undefined> {
    this.record('inProgress', cwd);
    return this.inProgressState;
  }
  async unmerged(cwd: string): Promise<string[]> {
    this.record('unmerged', cwd);
    return this.unmergedFiles;
  }
  async rangeDiff(cwd: string, oldRange: string, newRange: string): Promise<{ changed: boolean; text: string }> {
    this.record('rangeDiff', cwd, oldRange, newRange);
    return { changed: this.changed, text: this.rangeText };
  }
  /** what `cherry` returns, keyed `upstream..head` (limit ignored: tests read it from `calls`); unset = [] */
  cherries = new Map<string, string[]>();
  async cherry(cwd: string, upstream: string, head: string, limit?: string): Promise<string[]> {
    this.record('cherry', cwd, upstream, head, limit);
    return this.cherries.get(`${upstream}..${head}`) ?? [];
  }
  async checkout(cwd: string, ref: string): Promise<void> {
    this.record('checkout', cwd, ref);
  }
  /** moves the branch in `refs`, as git checkout -B does */
  async setBranch(cwd: string, branch: string, sha: string): Promise<void> {
    this.record('setBranch', cwd, branch, sha);
    this.refs.set(branch, sha);
  }
  async describe(cwd: string, commits: string[]): Promise<string[]> {
    this.record('describe', cwd, commits);
    return commits.map((c) => `${c.slice(0, 7)} subject of ${c}`);
  }
  /** runs at the start of each pushLeased (a push by someone else landing just then); `n` counts from 1 */
  onPush?: (n: number) => void;
  /** the next pushLeased throws this, once */
  pushFails?: string;
  /**
   * As origin would: `stale` (nothing moves) when an `origin/<branch>` ref is not the head expected (absent: no ref),
   * else every `origin/<branch>` gets the local branch's head.
   */
  async pushLeased(cwd: string, branches: { branch: string; expected?: string }[]): Promise<'pushed' | 'stale'> {
    this.record('pushLeased', cwd, branches);
    this.onPush?.(this.calls.filter((c) => c.method === 'pushLeased').length);
    if (this.pushFails !== undefined) {
      const why = this.pushFails;
      this.pushFails = undefined;
      throw new Error(why);
    }
    if (branches.some((b) => this.refs.get(`origin/${b.branch}`) !== b.expected)) return 'stale';
    for (const b of branches) {
      const local = this.refs.get(b.branch);
      if (local !== undefined) this.refs.set(`origin/${b.branch}`, local);
    }
    return 'pushed';
  }
  async remoteHead(cwd: string, branch: string): Promise<string | undefined> {
    this.record('remoteHead', cwd, branch);
    return this.refs.get(`origin/${branch}`);
  }
}
