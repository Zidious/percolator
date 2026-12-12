import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';

/** The percolator-config skill shipped with the package, beside `src/` and `dist/`. */
export const skillPath = (): string =>
  path.resolve(import.meta.dirname, '..', '..', 'skills', 'percolator-config', 'SKILL.md');

/** The config's JSON schema shipped with the package, which describes every key. */
export const schemaPath = (): string => path.resolve(import.meta.dirname, '..', '..', 'schema', 'percolator.schema.json');

/** The skill's text; `file` defaults to the shipped one. */
export async function readSkill(file: string = skillPath()): Promise<string> {
  return fs.readFile(file, 'utf8');
}

/** The parsed YAML frontmatter, or `undefined` when there is none or it is not YAML. */
function frontmatterOf(text: string): Record<string, unknown> | undefined {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  try {
    return block === undefined ? undefined : (parse(block) as Record<string, unknown> | undefined);
  } catch {
    return undefined;
  }
}

/** The skill's own `version` (major.minor.patch) from its frontmatter. */
export function skillVersion(text: string, file: string): string {
  const version = frontmatterOf(text)?.['version'];
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`${file}: its frontmatter has no version line (major.minor.patch); restore it from the Percolator package`);
  }
  return version;
}

/** The `name` and `description` of the YAML frontmatter. */
export function skillFrontmatter(text: string, file: string): { name: string; description: string } {
  const { name, description } = (frontmatterOf(text) ?? {}) as { name?: unknown; description?: unknown };
  if (typeof name !== 'string' || typeof description !== 'string') {
    throw new Error(`${file}: its frontmatter has no name or description line; restore it from the Percolator package`);
  }
  return { name, description: description.trimEnd() };
}
