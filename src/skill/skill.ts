import fs from 'node:fs/promises';
import path from 'node:path';

/** The percolator-config skill shipped with the package, beside `src/` and `dist/`. */
export const skillPath = (): string =>
  path.resolve(import.meta.dirname, '..', '..', 'skills', 'percolator-config', 'SKILL.md');

/** The skill's text; `file` defaults to the shipped one. */
export async function readSkill(file: string = skillPath()): Promise<string> {
  return fs.readFile(file, 'utf8');
}

/** The raw `name: ` and `description: ` lines of the frontmatter (single-line values). */
export function skillFrontmatter(text: string, file: string): { name: string; description: string } {
  const lines = text.split(/\r?\n/);
  let name: string | undefined;
  let description: string | undefined;
  if (lines[0] === '---') {
    for (const line of lines.slice(1)) {
      if (line === '---') break;
      if (line.startsWith('name: ')) name = line.slice('name: '.length);
      else if (line.startsWith('description: ')) description = line.slice('description: '.length);
    }
  }
  if (name === undefined || description === undefined) {
    throw new Error(`${file}: its frontmatter has no name or description line; restore it from the Percolator package`);
  }
  return { name, description };
}
