import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NodeOutcome } from '../../src/engine/runtime.ts';
import { writeRunMeta } from '../../src/run/meta.ts';
import type { StepHandler } from '../../src/runtime/herdr-runtime.ts';
import { readStack, writeStack } from '../../src/stack/file.ts';
import type { StackFile, StackPr } from '../../src/stack/file.ts';
import { runDir, stepDir } from '../../src/workspace/run-dir.ts';
import { FakeGh } from './fake-gh.ts';
import { FakeStackGit } from './fake-stack-git.ts';

export const REPO = 'github.com/o/r';
export const PARENT = 't5-20260101-000000-abcd';
export const EVENT = 't5-stack-restack-20260102-000000-ef01';
export const branchOf = (k: number): string => `percolator/${PARENT}-p${k}`;
export const urlOf = (k: number): string => `https://github.com/o/r/pull/${10 + k}`;

export type StackFx = {
  home: string;
  parentDir: string;
  eventDir: string;
  gh: FakeGh;
  git: FakeStackGit;
  /** the options both event builtins take, for an event run on PR k */
  opts(k: number): {
    gh: FakeGh; git: FakeStackGit; home: string; runDir: string; worktree: string; repo: string;
    inputs: Record<string, string>; runId: string; base: string;
  };
  /** runs a handler as step `id`; `read(key)` reads one of its outputs */
  run(h: StepHandler, id: string): Promise<{ outcome: NodeOutcome; read(key: string): Promise<string> }>;
  stack(): Promise<StackFile>;
  rebaseFile(): Promise<unknown>;
  writeRebaseFile(v: object): Promise<void>;
  cleanup(): Promise<void>;
};

/**
 * A followed stack of three PRs (#11 ready on main, #12 and #13 drafts on the branch below), each recorded with the
 * head Percolator pushed (`head<k>`) and the commit it was built on (`base0`, `head1`, `head2`); origin has every
 * branch at its recorded head and main at `main0`.
 */
export async function stackFixture(): Promise<StackFx> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-stack-event-'));
  const parentDir = runDir(home, PARENT);
  const eventDir = runDir(home, EVENT);
  await fs.mkdir(parentDir, { recursive: true });
  await fs.mkdir(eventDir, { recursive: true });
  await writeRunMeta(parentDir, {
    version: 2, runId: PARENT, pipeline: 'feature', inputs: {}, ticket: `${REPO}#5`, issue: 5, repo: REPO, repoRoot: home,
    configFile: 'c.yaml', profile: 'work', worktree: path.join(home, 'wt-parent'), branch: `percolator/${PARENT}`, base: 'origin/main',
    keepTerminals: false, driver: 'd', createdAt: '2026-01-01T00:00:00.000Z',
  });
  const pr = (k: number): StackPr => ({
    k,
    title: `Part ${k}`,
    runId: `${PARENT}-p${k}`,
    branch: branchOf(k),
    base: k === 1 ? 'main' : branchOf(k - 1),
    end: `end${k}`,
    number: 10 + k,
    url: urlOf(k),
    state: k === 1 ? 'ready' : 'draft',
    onto: k === 1 ? 'base0' : `head${k - 1}`,
    head: `head${k}`,
  });
  const stack: StackFile = {
    version: 1, parent: PARENT, pipeline: 'feature', ticket: `${REPO}#5`, issue: 5, repo: REPO, base: 'main',
    prs: [pr(1), pr(2), pr(3)], followed: true,
  };
  await writeStack(parentDir, stack);
  const gh = new FakeGh();
  for (const p of stack.prs) {
    gh.prs.push({ number: p.number!, url: p.url!, repo: REPO, base: p.base, head: p.branch, title: p.title, body: '', headSha: p.head!, ...(p.k > 1 ? { draft: true } : {}) });
  }
  const git = new FakeStackGit();
  git.refs.set('origin/main', 'main0');
  for (const p of stack.prs) git.refs.set(`origin/${p.branch}`, p.head!);
  const worktree = path.join(home, 'wt-event');
  const file = path.join(eventDir, 'stack-rebase.json');
  return {
    home,
    parentDir,
    eventDir,
    gh,
    git,
    opts: (k) => ({
      gh, git, home, runDir: eventDir, worktree, repo: REPO, inputs: { pr: urlOf(k) }, runId: EVENT, base: `origin/${branchOf(k)}`,
    }),
    run: async (h, id) => {
      const sd = stepDir(eventDir, id, 1);
      const outputsDir = path.join(sd, 'outputs');
      const outcome = await h({} as never, {} as never, { stepDir: sd, outputsDir });
      return { outcome, read: (key) => fs.readFile(path.join(outputsDir, `${key}.md`), 'utf8') };
    },
    stack: async () => (await readStack(parentDir))!,
    rebaseFile: async () => JSON.parse(await fs.readFile(file, 'utf8')) as unknown,
    writeRebaseFile: (v) => fs.writeFile(file, JSON.stringify(v)),
    cleanup: () => fs.rm(home, { recursive: true, force: true }),
  };
}
