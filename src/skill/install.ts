import fs from 'node:fs/promises';
import path from 'node:path';
import { exists, writeFileAtomic } from '../util/fs.ts';
import { readSkill, skillFrontmatter, skillPath } from './skill.ts';

export const SKILL_AGENTS = ['claude', 'codex', 'copilot', 'cursor', 'gemini'] as const;
export type SkillAgent = (typeof SKILL_AGENTS)[number];

export const isSkillAgent = (s: string): s is SkillAgent => (SKILL_AGENTS as readonly string[]).includes(s);

/** Each agent's personal skills folder, under the home directory. */
const SKILL_DIRS: Record<SkillAgent, readonly string[]> = {
  claude: ['.claude', 'skills'],
  codex: ['.agents', 'skills'],
  copilot: ['.agents', 'skills'],
  cursor: ['.agents', 'skills'],
  gemini: ['.gemini', 'skills'],
};

export const skillDir = (agent: SkillAgent, home: string): string => path.join(home, ...SKILL_DIRS[agent]);

/** Every agent that reads the same folder as `agent`, in SKILL_AGENTS order. */
export const sharedBy = (agent: SkillAgent): SkillAgent[] =>
  SKILL_AGENTS.filter((a) => skillDir(a, '') === skillDir(agent, ''));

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
  skillFile: string = skillPath(),
): Promise<{ file: string; changed: boolean }> {
  const stub = stubText(skillFrontmatter(await readSkill(skillFile), skillFile));
  const file = path.join(skillDir(agent, home), 'percolator-config', 'SKILL.md');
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
