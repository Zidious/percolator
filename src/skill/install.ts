import fs from 'node:fs/promises';
import path from 'node:path';
import { UsageError } from '../util/errors.ts';
import { exists, writeFileAtomic } from '../util/fs.ts';
import { claudeHome, foldCase, toPosix } from '../util/paths.ts';
import { readSkill, skillFrontmatter, skillPath } from './skill.ts';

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

export function stubText(fm: { name: string; description: string }): string {
  return `---
name: ${fm.name}
description: ${JSON.stringify(fm.description)}
---
${STUB_MARKER}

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

/** Write the stub into the agent's skills folder; never touches a skill perc did not write. */
export async function installStub(
  agent: SkillAgent,
  home: string,
  env: NodeJS.ProcessEnv,
  skillFile: string = skillPath(),
): Promise<{ file: string; changed: boolean }> {
  const file = path.join(skillDir(agent, home, env), 'percolator-config', 'SKILL.md');
  const stub = stubText(skillFrontmatter(await readSkill(skillFile), skillFile));
  const dir = path.dirname(file);
  if (await isDanglingLink(dir)) {
    throw new Error(`${dir} is a link to a folder that no longer exists; remove the link and rerun perc skill install`);
  }
  if (await exists(file)) {
    const current = await fs.readFile(file, 'utf8');
    if (!current.includes(STUB_MARKER)) {
      throw new Error(
        `${file} is a percolator-config skill perc did not write; remove it (or its folder) and rerun perc skill install, or keep it and skip the install`,
      );
    }
    if (current === stub) return { file, changed: false };
  } else {
    await fs.mkdir(path.dirname(file), { recursive: true });
  }
  await writeFileAtomic(file, stub);
  return { file, changed: true };
}
