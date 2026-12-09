import { z } from 'zod';
import { redactUrls } from '../grounds/git.ts';
import { nodeExec } from '../util/exec.ts';
import type { Exec } from '../util/exec.ts';
import { GH_ENV } from './gh.ts';

/** The lowest `gh stack` version perc works with. */
export const GH_STACK_MIN = '0.3.0';

/** `invalid-args` is gh stack's exit 5: bad arguments or flags, including a branch already in a stack */
export type GhStackErrorKind = 'conflict' | 'invalid-args' | 'ambiguous' | 'rebase-in-progress' | 'locked' | 'disabled' | 'failed';

export class GhStackError extends Error {
  kind: GhStackErrorKind;
  code: number;
  stderr: string;
  constructor(kind: GhStackErrorKind, code: number, stderr: string, message: string) {
    super(message);
    this.name = 'GhStackError';
    this.kind = kind;
    this.code = code;
    this.stderr = stderr;
  }
}

export type StackViewBranch = {
  /** gh stack omits base and pr.url when empty (`omitempty`) */
  name: string; base?: string; head?: string; isCurrent: boolean; isMerged: boolean; isQueued: boolean; needsRebase: boolean;
  pr?: { number: number; url?: string; state: string };
};
export type StackView = { trunk: string; currentBranch?: string; branches: StackViewBranch[] };

export interface GhStack {
  /** the installed version ("0.3.0"), or undefined when gh or the extension is missing */
  version(): Promise<string | undefined>;
  init(cwd: string, base: string, branches: string[]): Promise<void>;
  view(cwd: string): Promise<StackView>;
  rebase(cwd: string, o?: { upstack?: boolean; branch?: string; noTrunk?: boolean }): Promise<void>;
  rebaseContinue(cwd: string): Promise<void>;
  rebaseAbort(cwd: string): Promise<void>;
  push(cwd: string): Promise<void>;
  /** always --auto: never opens the editor */
  submit(cwd: string): Promise<void>;
  /** fallback only (spec: if rebase does not drop squash-merged commits) */
  sync(cwd: string): Promise<void>;
}

const viewSchema = z.object({
  trunk: z.string(),
  currentBranch: z.string().optional(),
  branches: z.array(z.object({
    name: z.string(),
    base: z.string().optional(),
    head: z.string().optional(),
    isCurrent: z.boolean(),
    isMerged: z.boolean(),
    isQueued: z.boolean(),
    needsRebase: z.boolean(),
    pr: z.object({ number: z.number(), url: z.string().optional(), state: z.string() }).optional(),
  })),
});

export function parseStackView(json: string): StackView {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('gh stack view --json did not print JSON: is this branch in a stack? Upgrade with `gh extension upgrade stack`.');
  }
  const r = viewSchema.safeParse(raw);
  if (!r.success) throw new Error('gh stack view --json did not describe a stack: is this branch in a stack? Upgrade with `gh extension upgrade stack`.');
  return r.data as StackView;
}

function parts(v: string): number[] {
  return v.split('.').map((p) => Number.parseInt(p, 10) || 0);
}

export function versionAtLeast(found: string, min: string): boolean {
  const a = parts(found);
  const b = parts(min);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** With a second git remote, gh stack refuses to pick one without a terminal: perc always means origin. */
const REMOTE = ['--remote', 'origin'];

const KINDS: Record<number, GhStackErrorKind> = { 3: 'conflict', 5: 'invalid-args', 6: 'ambiguous', 7: 'rebase-in-progress', 8: 'locked', 9: 'disabled' };

/** gh's env, plus git's: gh stack runs plain git (fetch, push), which GH_PROMPT_DISABLED does not silence. */
const ENV = { ...GH_ENV, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

function noDash(values: string[]): void {
  for (const v of values) if (v === '') throw new Error('gh stack: refusing an empty branch name');
  for (const v of values) if (v.startsWith('-')) throw new Error(`gh stack: refusing "${v}", a branch name must not start with "-"`);
}

export function cliGhStack(o: { exec?: Exec; bin?: string; sleep?: (ms: number) => Promise<void>; lockRetries?: number; lockWaitMs?: number } = {}): GhStack {
  const exec = o.exec ?? nodeExec;
  const bin = o.bin ?? 'gh';
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const lockRetries = o.lockRetries ?? 5;
  const lockWaitMs = o.lockWaitMs ?? 2000;

  async function run(cwd: string, args: string[]): Promise<string> {
    const sub = args[1] ?? 'stack';
    for (let attempt = 0; ; attempt++) {
      const r = await exec(bin, args, { cwd, env: { ...ENV, GIT_EDITOR: 'true' } });
      if (r.code === 0) return r.stdout;
      const kind = KINDS[r.code] ?? 'failed';
      const stderr = redactUrls(r.stderr);
      if (kind === 'locked') {
        if (attempt < lockRetries) {
          await sleep(lockWaitMs);
          continue;
        }
        throw new GhStackError('locked', r.code, stderr, `gh stack ${sub} failed (exit ${r.code}): the stack is locked by another gh stack process; try again in a moment`);
      }
      const first = stderr.split('\n').find((l) => l.trim() !== '')?.trim();
      const message = first === undefined
        ? `gh stack ${sub} failed with exit code ${r.code} and printed no error`
        : `gh stack ${sub} failed (exit ${r.code}): ${first}`;
      throw new GhStackError(kind, r.code, stderr, message);
    }
  }

  return {
    async version() {
      try {
        const r = await exec(bin, ['stack', '--version'], { env: { ...ENV } });
        if (r.code !== 0) return undefined;
        return /(\d+\.\d+\.\d+)/.exec(r.stdout)?.[1];
      } catch {
        return undefined;
      }
    },
    async init(cwd, base, branches) {
      noDash([base, ...branches]);
      await run(cwd, ['stack', 'init', '--base', base, '--', ...branches]);
    },
    async view(cwd) {
      return parseStackView(await run(cwd, ['stack', 'view', '--json']));
    },
    async rebase(cwd, opts = {}) {
      if (opts.branch !== undefined) noDash([opts.branch]);
      await run(cwd, [
        'stack', 'rebase', ...REMOTE,
        ...(opts.upstack ? ['--upstack'] : []),
        ...(opts.noTrunk ? ['--no-trunk'] : []),
        ...(opts.branch === undefined ? [] : ['--', opts.branch]),
      ]);
    },
    async rebaseContinue(cwd) {
      await run(cwd, ['stack', 'rebase', '--continue']);
    },
    async rebaseAbort(cwd) {
      await run(cwd, ['stack', 'rebase', '--abort']);
    },
    async push(cwd) {
      await run(cwd, ['stack', 'push', ...REMOTE]);
    },
    async submit(cwd) {
      await run(cwd, ['stack', 'submit', '--auto', ...REMOTE]);
    },
    async sync(cwd) {
      await run(cwd, ['stack', 'sync']);
    },
  };
}
