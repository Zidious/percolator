import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DriverDeps } from '../../src/run/prepare.ts';
import { FakeHerdrApp } from './fake-app.ts';
import { FakeGh } from './fake-gh.ts';
import { FakeGhStack } from './fake-gh-stack.ts';
import { FakeHc } from './fake-hc.ts';
import { git, makeRepo, templateDir } from './git-repo.ts';

export const NOW = new Date('2026-03-04T05:06:07Z');
export const ENTRY = path.resolve('/opt/perc/dist/cli.js');

/** Every stage bound to a script (`echo <stage>`) plus the github builtins. */
export const SCRIPT_BINDINGS = [
  '      intake: { builtin: github.intake }',
  '      groom: { command: [echo, groom] }',
  '      plan: { command: [echo, plan] }',
  '      implement: { command: [echo, implement] }',
  '      review: { command: [echo, review] }',
  '      deliver: { builtin: github.open_pr }',
];

/**
 * The groom approval gate as a node line under a profile-level `    nodes:`; core no longer seeds it.
 * It names its back-edge because most test configs bind groom to a script, which a bare gate cannot go back to.
 */
export const GROOM_GATE_NODE = '      approve-groom: { kind: gate, after: groom, on_fail: { back_to: groom, max_rounds: 3 } }';

export type RunEnv = {
  root: string;
  home: string;
  /** absolute path of the bare repo behind `origin` */
  bare: string;
  configFile: string;
  deps: DriverDeps & { hc: FakeHc; app: FakeHerdrApp; gh: FakeGh };
  /** rewrite the config: profile `work` with `bindings` (lines under `bindings:`) and `extra` profile lines */
  writeConfig(extra?: string, bindings?: string[]): Promise<void>;
  cleanup(): Promise<void>;
};

type EnvOptions = { hc?: FakeHc; gh?: FakeGh; bindings?: string[]; extra?: string };

/**
 * A repo whose origin url is `github.com/o/r.git`: a relative path to a bare repo inside the clone,
 * so `normalizeRemote` gives `github.com/o/r` and `git fetch origin` still works offline from the clone.
 * A `pushInsteadOf` maps that url to the bare repo's absolute path, so a push from a worktree (another cwd)
 * reaches it too; `git remote get-url origin` is unaffected. Linked worktrees also fetch from it (an `includeIf`
 * on their gitdir maps the url with `insteadOf`).
 */
const runRepoTemplate = templateDir(
  'perc-repo-',
  async (base) => {
    const repo = await makeRepo();
    await fs.cp(path.dirname(repo.root), base, { recursive: true });
    await repo.cleanup();
    const root = path.join(base, 'repo');
    const bare = path.join(root, 'github.com', 'o', 'r.git');
    await fs.mkdir(path.dirname(bare), { recursive: true });
    await fs.rename(path.join(base, 'origin.git'), bare);
    await git(root, 'remote', 'set-url', 'origin', 'github.com/o/r.git');
    await git(root, 'config', `url.${bare}.pushInsteadOf`, 'github.com/o/r.git');
    // a fetch from a linked worktree (another cwd) resolves the relative url there: map it to the bare repo in
    // linked worktrees only, since `git remote get-url origin` expands insteadOf and the clone must keep its url
    const remap = path.join(base, 'worktree-origin.gitconfig');
    await fs.writeFile(remap, `[url "${bare.replaceAll('\\', '/')}"]\n\tinsteadOf = github.com/o/r.git\n`);
    await git(root, 'config', `includeIf.gitdir/i:${root.replaceAll('\\', '/')}/.git/worktrees/**.path`, remap.replaceAll('\\', '/'));
  },
  [path.join('repo', '.git', 'config'), 'worktree-origin.gitconfig'],
);

export async function setupRunEnv(o: EnvOptions = {}): Promise<RunEnv> {
  const base = await runRepoTemplate();
  const root = path.join(base, 'repo');
  const env = await homeEnv(root, o);
  return {
    ...env,
    bare: path.join(root, 'github.com', 'o', 'r.git'),
    cleanup: async () => {
      await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
      await env.cleanup();
    },
  };
}

/**
 * setupRunEnv's home, config and fakes with no git behind them: `root` is an empty dir and `bare` is empty. For
 * tests that only read and write run dirs (see fakeRunDir) and fake git.
 */
export async function fakeRunEnv(o: EnvOptions = {}): Promise<RunEnv> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'perc-norepo-')));
  const root = path.join(base, 'repo');
  await fs.mkdir(root);
  const env = await homeEnv(root, o);
  return {
    ...env,
    bare: '',
    cleanup: async () => {
      await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
      await env.cleanup();
    },
  };
}

async function homeEnv(root: string, o: EnvOptions): Promise<Omit<RunEnv, 'bare'>> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'perc-home-')));
  const cfgDir = path.join(home, 'cfg');
  await fs.mkdir(path.join(cfgDir, 'team', 'policies'), { recursive: true });
  await fs.writeFile(path.join(cfgDir, 'team', 'policies', 'sdlc.md'), 'be careful\n');
  const configFile = path.join(cfgDir, 'config.yaml');
  const writeConfig = (extra = o.extra ?? `    nodes:\n${GROOM_GATE_NODE}`, bindings = o.bindings ?? SCRIPT_BINDINGS) =>
    fs.writeFile(
      configFile,
      [
        'version: 1',
        'grounds:',
        '  team: { path: ./team }',
        'profiles:',
        '  work:',
        '    use:',
        '      - { from: team, file: policies/sdlc.md, as: policy }',
        '    bindings:',
        ...bindings,
        extra,
        '',
      ].join('\n'),
    );
  await writeConfig();
  const deps = {
    hc: o.hc ?? new FakeHc(),
    app: new FakeHerdrApp(),
    gh: o.gh ?? new FakeGh(),
    ghStack: new FakeGhStack(),
    home,
    env: {},
    now: () => NOW,
    out: () => {},
    entry: ENTRY,
  };
  return {
    root,
    home,
    configFile,
    deps,
    writeConfig,
    cleanup: () => fs.rm(home, { recursive: true, force: true, maxRetries: 5 }),
  };
}
