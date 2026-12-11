import fs from 'node:fs/promises';
import path from 'node:path';
import { UsageError } from '../util/errors.ts';
import { exists, writeFileAtomic } from '../util/fs.ts';
import { claudeHome, foldCase, toPosix } from '../util/paths.ts';
import { versionAtLeast } from '../tracker/gh-stack.ts';
import { readSkill, skillFrontmatter, skillPath, skillVersion } from './skill.ts';

export const SKILL_AGENTS = ['claude', 'codex', 'copilot', 'cursor', 'gemini'] as const;
export type SkillAgent = (typeof SKILL_AGENTS)[number];

export const isSkillAgent = (s: string): s is SkillAgent => (SKILL_AGENTS as readonly string[]).includes(s);

/** Whether `p` names one folder wherever it is read from: absolute, and on Windows with a drive or UNC share. */
function namesOneFolder(p: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return path.isAbsolute(p);
  return path.win32.isAbsolute(p) && !/^[\\/]$/.test(path.win32.parse(p).root);
}

/**
 * Claude's skills folder, under its home (`CLAUDE_CONFIG_DIR` or `~/.claude`); `undefined` when `CLAUDE_CONFIG_DIR`
 * is relative (empty, or on Windows without a drive): Claude resolves it against the folder it runs in, so it names
 * no one folder.
 */
function claudeSkills(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const set = env['CLAUDE_CONFIG_DIR'];
  if (set === undefined) return path.join(claudeHome(env, home, home), 'skills');
  return namesOneFolder(set, platform) ? path.join(set, 'skills') : undefined;
}

/** Each agent's personal skills folder: Claude's under its home, the rest under the home directory. */
const SKILL_DIRS: Record<SkillAgent, (home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | undefined> = {
  claude: claudeSkills,
  codex: (home) => path.join(home, '.agents', 'skills'),
  copilot: (home) => path.join(home, '.agents', 'skills'),
  cursor: (home) => path.join(home, '.agents', 'skills'),
  gemini: (home) => path.join(home, '.gemini', 'skills'),
};

/** The agent's personal skills folder, with paths read as on `platform`. */
export function skillDir(agent: SkillAgent, home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const dir = SKILL_DIRS[agent](home, env, platform);
  if (dir === undefined) {
    throw new UsageError(
      `CLAUDE_CONFIG_DIR is "${env['CLAUDE_CONFIG_DIR']}", which Claude reads relative to the folder it runs in; set it to an absolute path to install Claude's skill`,
    );
  }
  return dir;
}

/** Every agent that reads the same folder as `agent`, in SKILL_AGENTS order; paths compare as `platform` does. */
export function sharedBy(agent: SkillAgent, home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): SkillAgent[] {
  const key = (a: SkillAgent): string | undefined => {
    const dir = SKILL_DIRS[a](home, env, platform);
    return dir === undefined ? undefined : foldCase(toPosix(path.resolve(dir)), platform);
  };
  const mine = key(agent);
  return SKILL_AGENTS.filter((a) => a === agent || (mine !== undefined && key(a) === mine));
}

export const STUB_MARKER = '<!-- percolator:skill-stub -->';

const SKILL_VERSION_LINE = /^<!-- percolator:skill-version (\d+\.\d+\.\d+) -->$/m;

/** The skill version a stub records, or `undefined` when its line is missing or malformed. */
export const stubVersion = (text: string): string | undefined => SKILL_VERSION_LINE.exec(text)?.[1];

export function stubText(fm: { name: string; description: string }, version: string): string {
  return `---
name: ${fm.name}
description: ${JSON.stringify(fm.description)}
---
${STUB_MARKER}
<!-- percolator:skill-version ${version} -->

# ${fm.name}

This skill ships with Percolator (\`perc\`) and is loaded through it, so it always matches the \`perc\` you have installed.

Run \`perc skill\` and follow what it prints exactly: it is the whole skill. Do not use this file's text for anything else.

If \`perc --help\` fails, perc is not on the PATH: ask the user how they run it (from a Percolator checkout it is \`node <checkout>/src/cli.ts skill\`).
`;
}

async function isDanglingLink(p: string): Promise<boolean> {
  const link = await fs.lstat(p).catch(() => undefined);
  if (!link?.isSymbolicLink()) return false;
  return fs.stat(p).then(
    () => false,
    () => true,
  );
}

const stubIn = (skills: string) => path.join(skills, 'percolator-config', 'SKILL.md');

export type StubState = 'missing' | 'dangling' | 'foreign' | 'current' | 'ahead' | 'stale';

/** The state of the stub at `file` and, when one was read, its text. */
async function stubCheck(
  file: string,
  stub: string,
): Promise<{ state: Exclude<StubState, 'ahead'> } | { state: 'ahead'; installed: string }> {
  if (await isDanglingLink(path.dirname(file))) return { state: 'dangling' };
  if (!(await exists(file))) return { state: 'missing' };
  const current = await fs.readFile(file, 'utf8');
  if (!current.includes(STUB_MARKER)) return { state: 'foreign' };
  if (current === stub) return { state: 'current' };
  const recorded = stubVersion(current);
  const shipped = stubVersion(stub);
  if (recorded !== undefined && shipped !== undefined && !versionAtLeast(shipped, recorded)) {
    return { state: 'ahead', installed: recorded };
  }
  return { state: 'stale' };
}

/**
 * How the installed stub at `file` compares with `stub`: `ahead` when it records a higher skill version,
 * `stale` when it differs otherwise. Reads only: a path that cannot be lstat-ed counts as missing, and an
 * error reading a file that exists is thrown.
 */
export async function stubState(file: string, stub: string): Promise<StubState> {
  return (await stubCheck(file, stub)).state;
}

/** The stub this perc writes for the skill in `skillFile`. */
async function shippedStub(skillFile: string): Promise<string> {
  const text = await readSkill(skillFile);
  return stubText(skillFrontmatter(text, skillFile), skillVersion(text, skillFile));
}

/** Write the stub into the agent's skills folder; never touches a skill perc did not write. */
export async function installStub(
  agent: SkillAgent,
  home: string,
  env: NodeJS.ProcessEnv,
  skillFile: string = skillPath(),
): Promise<{ file: string; changed: boolean }> {
  const file = stubIn(skillDir(agent, home, env));
  const stub = await shippedStub(skillFile);
  const state = await stubState(file, stub);
  if (state === 'dangling') {
    throw new Error(
      `${path.dirname(file)} is a link to a folder that no longer exists; remove the link and rerun perc skill install`,
    );
  }
  if (state === 'foreign') {
    throw new Error(
      `${file} is a percolator-config skill perc did not write; remove it (or its folder) and rerun perc skill install, or keep it and skip the install`,
    );
  }
  if (state === 'current') return { file, changed: false };
  if (state === 'missing') await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, stub);
  return { file, changed: true };
}

export type StaleStub =
  | { file: string; agents: SkillAgent[]; kind: 'stale' }
  | { file: string; agents: SkillAgent[]; kind: 'ahead'; installed: string; shipped: string };

/**
 * Every installed stub perc wrote that differs from the one this perc would write, one per folder:
 * `ahead` when it records a higher skill version, `stale` otherwise. Writes nothing; a folder it cannot
 * read is skipped.
 */
export async function staleStubs(
  home: string,
  env: NodeJS.ProcessEnv,
  skillFile: string = skillPath(),
): Promise<StaleStub[]> {
  let stub: string;
  let shipped: string;
  try {
    const text = await readSkill(skillFile);
    shipped = skillVersion(text, skillFile);
    stub = stubText(skillFrontmatter(text, skillFile), shipped);
  } catch {
    return [];
  }
  const stale: StaleStub[] = [];
  for (const agent of SKILL_AGENTS) {
    const dir = SKILL_DIRS[agent](home, env, process.platform);
    if (dir === undefined) continue;
    const agents = sharedBy(agent, home, env);
    if (agents[0] !== agent) continue;
    const file = stubIn(dir);
    const check = await stubCheck(file, stub).catch(() => undefined);
    if (check?.state === 'stale') stale.push({ file, agents, kind: 'stale' });
    if (check?.state === 'ahead') stale.push({ file, agents, kind: 'ahead', installed: check.installed, shipped });
  }
  return stale;
}
