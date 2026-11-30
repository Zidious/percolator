import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  changelogEntry,
  isReleasable,
  lastRelease,
  nextVersion,
  parseCommit,
  prependEntry,
  releaseNotes,
} from '../../scripts/release.ts';
import type { Change } from '../../scripts/release.ts';

const HEADER = `# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/).
`;

const change = (type: string, description: string, scope: string | null = null, breaking = false): Change => ({
  type,
  scope,
  breaking,
  description,
});

test('parseCommit reads type, scope, bang and description from the subject', () => {
  assert.deepEqual(parseCommit({ subject: 'feat(cli)!: drop x (#9)', body: '' }), {
    type: 'feat',
    scope: 'cli',
    breaking: true,
    description: 'drop x (#9)',
  });
});

test('parseCommit reads a BREAKING CHANGE footer from the body', () => {
  assert.deepEqual(parseCommit({ subject: 'fix: y', body: 'why\n\nBREAKING CHANGE: z' }), {
    type: 'fix',
    scope: null,
    breaking: true,
    description: 'y',
  });
  assert.equal(parseCommit({ subject: 'fix: y', body: 'BREAKING-CHANGE: z' })?.breaking, true);
});

test('parseCommit parses any word as a type, and returns null for a non-conventional subject', () => {
  const c = parseCommit({ subject: 'shore: add MIT license', body: '' });
  assert.equal(c?.type, 'shore');
  assert.equal(isReleasable(c!), false);
  assert.equal(parseCommit({ subject: "Merge branch 'feat/a'", body: '' }), null);
});

test('isReleasable is true for feat, fix, perf and any breaking change', () => {
  for (const t of ['feat', 'fix', 'perf']) assert.equal(isReleasable(change(t, 'x')), true);
  for (const t of ['docs', 'chore', 'refactor']) assert.equal(isReleasable(change(t, 'x')), false);
  assert.equal(isReleasable(change('refactor', 'x', null, true)), true);
});

test('lastRelease picks the highest matching tag by semver, without the v', () => {
  assert.equal(lastRelease(['v0.1.0-beta.0', 'v0.1.0-beta.10', 'v0.1.0-beta.2', 'vfoo', 'v1.0']), '0.1.0-beta.10');
  assert.equal(lastRelease([]), null);
});

test('lastRelease ranks a stable release above its betas', () => {
  assert.equal(lastRelease(['v0.1.0-beta.3', 'v0.1.0']), '0.1.0');
});

test('nextVersion starts the beta line from the package version and advances the counter', () => {
  assert.equal(nextVersion(null, '0.1.0'), '0.1.0-beta.0');
  assert.equal(nextVersion(null, '0.1.0-beta.3'), '0.1.0-beta.0');
  assert.equal(nextVersion('0.1.0-beta.0', '0.1.0-beta.0'), '0.1.0-beta.1');
});

test('nextVersion refuses to continue from a stable release', () => {
  assert.throws(
    () => nextVersion('0.1.0', '0.1.0'),
    { message: 'release: the last release v0.1.0 is not on the beta line; only beta releases are supported' },
  );
});

test('changelogEntry groups by section, breaking first, in input order otherwise', () => {
  const entry = changelogEntry('0.1.0-beta.1', '2026-12-01', [
    change('feat', 'a'),
    change('fix', 'b', 'status'),
    change('perf', 'c'),
    change('refactor', 'd', null, true),
    change('feat', 'e', null, true),
  ]);
  assert.equal(
    entry,
    `## [0.1.0-beta.1] - 2026-12-01

### Added

- **Breaking:** e
- a

### Changed

- **Breaking:** d
- c

### Fixed

- **status:** b
`,
  );
});

test('prependEntry writes the header for no changelog', () => {
  const entry = '## [0.1.0-beta.0] - 2026-12-01\n\n### Added\n\n- a\n';
  assert.equal(prependEntry(null, entry), `${HEADER}\n${entry}`);
});

test('prependEntry appends to a header-only changelog after one blank line', () => {
  const entry = '## [0.1.0-beta.0] - 2026-12-01\n\n### Added\n\n- a\n';
  assert.equal(prependEntry(HEADER, entry), `${HEADER}\n${entry}`);
});

test('prependEntry puts the new entry above the existing ones', () => {
  const old = '## [0.1.0-beta.0] - 2026-11-30\n\n### Added\n\n- old\n';
  const entry = '## [0.1.0-beta.1] - 2026-12-01\n\n### Fixed\n\n- new\n';
  assert.equal(prependEntry(`${HEADER}\n${old}`, entry), `${HEADER}\n${entry}\n${old}`);
});

test('releaseNotes returns the body of one version section', () => {
  const log = `${HEADER}
## [0.1.0-beta.2] - 2026-12-02

### Fixed

- c

## [0.1.0-beta.1] - 2026-12-01

### Added

- b

### Fixed

- bb

## [0.1.0-beta.0] - 2026-11-30

### Added

- a
`;
  assert.equal(releaseNotes(log, '0.1.0-beta.1'), '### Added\n\n- b\n\n### Fixed\n\n- bb');
});

test('releaseNotes throws when the version has no entry', () => {
  assert.throws(
    () => releaseNotes(HEADER, '0.1.0-beta.1'),
    { message: 'release: CHANGELOG.md has no entry for 0.1.0-beta.1' },
  );
});
