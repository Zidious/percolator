import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isDirectRun } from '../util/entry.ts';
import { writeConfigReference } from './reference.ts';
import { UserConfigSchema } from './schema.ts';

export async function writeJsonSchema(outFile: string): Promise<void> {
  const schema = z.toJSONSchema(UserConfigSchema, { io: 'input' });
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  await fs.writeFile(outFile, `${JSON.stringify(schema, null, 2)}\n`, 'utf8');
}

// `pnpm schema [out]`; the default is the committed schema/percolator.schema.json; it also writes docs/reference/config.md
if (isDirectRun(process.argv[1], import.meta.url)) {
  const root = path.resolve(import.meta.dirname, '..', '..');
  await writeJsonSchema(process.argv[2] ?? path.join(root, 'schema', 'percolator.schema.json'));
  await writeConfigReference(path.join(root, 'docs', 'reference', 'config.md'));
}
