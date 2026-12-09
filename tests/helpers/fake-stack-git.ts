import type { StackGit } from '../../src/stack/git.ts';

/** Records every call; refs, conflicts, range-diff and lease results are scripted. */
export class FakeStackGit implements StackGit {
  calls: { method: string; args: unknown[] }[] = [];
  /** serves revParse and remoteHead (remoteHead looks up `origin/<branch>`) */
  refs = new Map<string, string>();
  /** ancestor relations as `a..b` strings the fake answers true for */
  ancestors = new Set<string>();
  mergeBases = new Map<string, string>();
  /** conflicts returned by the next cherryPick / rebaseOnto (shifted per call; empty = clean) */
  conflicts: string[][] = [];
  changed = false;
  rangeText = '';
  lease: 'pushed' | 'lease-failed' | { refused: string } = 'pushed';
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
  async mergeBase(cwd: string, a: string, b: string): Promise<string> {
    this.record('mergeBase', cwd, a, b);
    return this.mergeBases.get(`${a}..${b}`) ?? 'mergebase';
  }
  async resetHard(cwd: string, ref: string): Promise<void> {
    this.record('resetHard', cwd, ref);
  }
  async cherryPick(cwd: string, from: string, to: string): Promise<{ conflicts: string[] }> {
    this.record('cherryPick', cwd, from, to);
    return { conflicts: this.conflicts.shift() ?? [] };
  }
  async rebaseOnto(cwd: string, onto: string, upstream: string): Promise<{ conflicts: string[] }> {
    this.record('rebaseOnto', cwd, onto, upstream);
    return { conflicts: this.conflicts.shift() ?? [] };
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
  async pushLease(cwd: string, branch: string, expected: string): Promise<'pushed' | 'lease-failed' | { refused: string }> {
    this.record('pushLease', cwd, branch, expected);
    return this.lease;
  }
  /** what `cherry` returns, keyed `upstream..head` (limit ignored); unset = [] */
  cherries = new Map<string, string[]>();
  async cherry(cwd: string, upstream: string, head: string, limit?: string): Promise<string[]> {
    this.record('cherry', cwd, upstream, head, limit);
    return this.cherries.get(`${upstream}..${head}`) ?? [];
  }
  async checkout(cwd: string, ref: string): Promise<void> {
    this.record('checkout', cwd, ref);
  }
  async remoteHead(cwd: string, branch: string): Promise<string | undefined> {
    this.record('remoteHead', cwd, branch);
    return this.refs.get(`origin/${branch}`);
  }
}
