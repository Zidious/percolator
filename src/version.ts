import fs from 'node:fs/promises';
import path from 'node:path';

/** perc's version, from the package.json beside `src/` and `dist/`. */
export async function percVersion(): Promise<string> {
  const pkg = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
  return pkg.version;
}
