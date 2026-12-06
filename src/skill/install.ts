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

const stubFile = (agent: SkillAgent, home: string) => path.join(skillDir(agent, home), 'percolator-config', 'SKILL.md');

export type StubState = 'missing' | 'dangling' | 'foreign' | 'current' | 'stale';

/**
 * How the installed stub at `file` compares with `stub`. Reads only: a path that cannot be lstat-ed
 * counts as missing, and an error reading a file that exists is thrown.
 */
export async function stubState(file: string, stub: string): Promise<StubState> {
  if (await isDanglingLink(path.dirname(file))) return 'dangling';
  if (!(await exists(file))) return 'missing';
  const current = await fs.readFile(file, 'utf8');
  if (!current.includes(STUB_MARKER)) return 'foreign';
  return current === stub ? 'current' : 'stale';
}

/** Write the stub into the agent's skills folder; never touches a skill perc did not write. */
export async function installStub(
  agent: SkillAgent,
  home: string,
  skillFile: string = skillPath(),
): Promise<{ file: string; changed: boolean }> {
  const stub = stubText(skillFrontmatter(await readSkill(skillFile), skillFile));
  const file = stubFile(agent, home);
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

export type StaleStub = { file: string; agents: SkillAgent[] };

/**
 * Every installed stub perc wrote that differs from the one this perc would write, one per folder.
 * Writes nothing; a folder it cannot read is skipped.
 */
export async function staleStubs(home: string, skillFile: string = skillPath()): Promise<StaleStub[]> {
  let stub: string;
  try {
    stub = stubText(skillFrontmatter(await readSkill(skillFile), skillFile));
  } catch {
    return [];
  }
  const stale: StaleStub[] = [];
  for (const agent of SKILL_AGENTS) {
    const agents = sharedBy(agent);
    if (agents[0] !== agent) continue;
    const file = stubFile(agent, home);
    const state = await stubState(file, stub).catch(() => undefined);
    if (state === 'stale') stale.push({ file, agents });
  }
  return stale;
}
