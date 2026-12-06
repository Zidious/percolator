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

/** The `name` and `description` of the YAML frontmatter. */
export function skillFrontmatter(text: string, file: string): { name: string; description: string } {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  let fm: unknown;
  try {
    fm = block === undefined ? undefined : parse(block);
  } catch {
    fm = undefined;
  }
  const { name, description } = (fm ?? {}) as { name?: unknown; description?: unknown };
  if (typeof name !== 'string' || typeof description !== 'string') {
    throw new Error(`${file}: its frontmatter has no name or description line; restore it from the Percolator package`);
  }
  return { name, description: description.trimEnd() };
}
