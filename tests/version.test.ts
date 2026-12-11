import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { percVersion } from '../src/version.ts';

test("percVersion() returns package.json's version", async () => {
  const pkg = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
  assert.equal(await percVersion(), pkg.version);
});
