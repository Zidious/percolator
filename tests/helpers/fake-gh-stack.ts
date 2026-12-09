import { GhStackError } from '../../src/tracker/gh-stack.ts';
import type { GhStack, GhStackErrorKind, StackView } from '../../src/tracker/gh-stack.ts';

const CODES: Record<GhStackErrorKind, number> = {
  conflict: 3, 'invalid-args': 5, ambiguous: 6, 'rebase-in-progress': 7, locked: 8, disabled: 9, failed: 1,
};

type Hook = (cwd: string, args: unknown[]) => Promise<void> | void;

/** In-memory `GhStack`: recorded `calls`, a `views` map by cwd, `fail(method, kind, times)` and `on(method, hook)`. */
export class FakeGhStack implements GhStack {
  calls: { method: keyof GhStack; cwd?: string; args: unknown[] }[] = [];
  /** the version `version()` reports; undefined means gh stack is missing */
  installed: string | undefined = '0.3.0';
  /** what `view(cwd)` returns, by cwd */
  views = new Map<string, StackView>();
  private failures = new Map<keyof GhStack, { kind: GhStackErrorKind; times: number }>();
  private hooks = new Map<keyof GhStack, Hook>();

  /**
   * The next `times` calls of `method` throw a `GhStackError` of `kind`. Throws while an earlier `fail` for the same
   * method still has calls left, so a second one never silently replaces the first; once used up it can be set again.
   */
  fail(method: keyof GhStack, kind: GhStackErrorKind, times = 1): void {
    const left = this.failures.get(method)?.times ?? 0;
    if (left > 0) throw new Error(`FakeGhStack: fail("${method}") is already set with ${left} calls left; register it once, or after it is used up`);
    this.failures.set(method, { kind, times });
  }

  /**
   * Runs `fn` on each call of `method` that does not fail: after the call is recorded and after any `fail` for it is
   * checked, so a failing call skips the hook. A test uses it to change real git. One hook per method; a second throws.
   */
  on(method: keyof GhStack, fn: Hook): void {
    if (this.hooks.has(method)) throw new Error(`FakeGhStack: on("${method}") is already set; register one hook per method`);
    this.hooks.set(method, fn);
  }

  private async record(method: keyof GhStack, cwd: string | undefined, args: unknown[]): Promise<void> {
    this.calls.push({ method, ...(cwd === undefined ? {} : { cwd }), args });
    const f = this.failures.get(method);
    if (f !== undefined && f.times > 0) {
      f.times--;
      const code = CODES[f.kind];
      throw new GhStackError(f.kind, code, '', `gh stack ${method} failed (exit ${code}): fake ${f.kind}`);
    }
    await this.hooks.get(method)?.(cwd ?? '', args);
  }

  /** A failing version is undefined, as the real client's: gh stack is taken as missing. */
  async version(): Promise<string | undefined> {
    try {
      await this.record('version', undefined, []);
    } catch {
      return undefined;
    }
    return this.installed;
  }

  async init(cwd: string, base: string, branches: string[]): Promise<void> {
    await this.record('init', cwd, [base, branches]);
  }

  async view(cwd: string): Promise<StackView> {
    await this.record('view', cwd, []);
    const v = this.views.get(cwd);
    if (v === undefined) throw new GhStackError('failed', 1, '', `gh stack view failed (exit 1): no stack for ${cwd}`);
    return v;
  }

  async rebase(cwd: string, o?: { upstack?: boolean; branch?: string; noTrunk?: boolean }): Promise<void> {
    await this.record('rebase', cwd, o === undefined ? [] : [o]);
  }

  async rebaseContinue(cwd: string): Promise<void> {
    await this.record('rebaseContinue', cwd, []);
  }

  async rebaseAbort(cwd: string): Promise<void> {
    await this.record('rebaseAbort', cwd, []);
  }

  async push(cwd: string): Promise<void> {
    await this.record('push', cwd, []);
  }

  async submit(cwd: string): Promise<void> {
    await this.record('submit', cwd, []);
  }

  async sync(cwd: string): Promise<void> {
    await this.record('sync', cwd, []);
  }
}
