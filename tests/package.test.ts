import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeJsonSchema } from '../src/config/json-schema.ts';
import { runRelease } from '../scripts/release.ts';
import { git, makeRepo } from './helpers/git-repo.ts';

const root = path.resolve(import.meta.dirname, '..');

test('package.json publishes dist, schema, skills, templates, the Herdr layout and mods, and CHANGELOG.md with explicit exports', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.files, [
    'dist',
    'schema',
    'skills',
    'templates',
    'herdr/layouts',
    'herdr/mods',
    'herdr/RECIPE.md',
    'herdr/preview.png',
    'CHANGELOG.md',
  ]);
  assert.deepEqual(pkg.exports, {
    '.': './dist/index.js',
    './schema.json': './schema/percolator.schema.json',
  });
  assert.deepEqual(pkg.bin, { perc: 'dist/cli.js' });
  assert.equal(pkg.main, 'dist/index.js');
});

test('committed JSON schema matches the generated one byte for byte', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-schema-'));
  try {
    const out = path.join(dir, 'schema.json');
    await writeJsonSchema(out);
    const generated = await fs.readFile(out);
    const committed = await fs.readFile(path.join(root, 'schema', 'percolator.schema.json'));
    assert.ok(generated.equals(committed), 'schema/percolator.schema.json is stale; run pnpm schema');
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

// Shared by the repo's package.json and the one a release PR prepares, so no test pins a version the release changes.
function assertPublishable(pkg: Record<string, any>): void {
  assert.equal(pkg.name, 'percolator-cli');
  assert.deepEqual(pkg.bin, { perc: 'dist/cli.js' });
  assert.match(pkg.version, /^\d+\.\d+\.\d+(-beta\.\d+)?$/);
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.homepage, 'https://github.com/Zidious/percolator#readme');
  assert.deepEqual(pkg.bugs, { url: 'https://github.com/Zidious/percolator/issues' });
  assert.deepEqual(pkg.repository, { type: 'git', url: 'git+https://github.com/Zidious/percolator.git' });
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
  assert.equal(pkg.scripts.prepack, 'pnpm build');
  assert.equal(pkg.scripts['pack:check'], 'node scripts/pack-check.ts');
}

test('package.json carries what npm and provenance need', async () => {
  assertPublishable(JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')));
});

test('package.json still carries what npm and provenance need after release prepare bumps it', async () => {
  const { root: repo, cleanup } = await makeRepo();
  try {
    await fs.copyFile(path.join(root, 'package.json'), path.join(repo, 'package.json'));
    await git(repo, 'add', '.');
    await git(repo, 'commit', '--quiet', '-m', 'feat: a');
    const r = await runRelease(['prepare'], { cwd: repo, date: '2026-12-01' });
    assert.equal(r.code, 0, r.stderr);
    const pkg = JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8'));
    assert.match(pkg.version, /-beta\.0$/);
    assertPublishable(pkg);
  } finally {
    await cleanup();
  }
});

test('CHANGELOG.md starts with the Keep a Changelog header', async () => {
  const text = await fs.readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
  assert.ok(
    text.startsWith('# Changelog\n\nAll notable changes to this project are documented in this file.'),
    'CHANGELOG.md must start with the Keep a Changelog header',
  );
});
