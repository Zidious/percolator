import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { git, makeRepo } from '../helpers/git-repo.ts';
import {
  changelogEntry,
  isReleasable,
  lastRelease,
  nextVersion,
  parseCommit,
  prependEntry,
  releaseNotes,
  runRelease,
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

const USAGE = 'release: usage: release.ts prepare | notes <version>\n';

test('runRelease prepares beta releases from commits since the last tag and writes nothing when none is releasable', async () => {
  const { root, cleanup } = await makeRepo();
  try {
    const pkgPath = path.join(root, 'package.json');
    const logPath = path.join(root, 'CHANGELOG.md');
    await fs.writeFile(pkgPath, '{"name":"x","version":"0.1.0"}\n');
    await fs.writeFile(logPath, HEADER);
    await git(root, 'add', '.');
    await git(root, 'commit', '--quiet', '-m', 'chore: setup');
    for (const m of ['feat: a', 'docs: b', 'fix(cli): c']) await git(root, 'commit', '--quiet', '--allow-empty', '-m', m);

    const first = await runRelease(['prepare'], { cwd: root, date: '2026-12-01' });
    assert.deepEqual(first, { code: 0, stdout: '0.1.0-beta.0\n', stderr: '' });
    assert.equal(JSON.parse(await fs.readFile(pkgPath, 'utf8')).version, '0.1.0-beta.0');
    const log1 = await fs.readFile(logPath, 'utf8');
    assert.match(log1, /## \[0\.1\.0-beta\.0\] - 2026-12-01/);
    assert.match(log1, /^- a$/m);
    assert.match(log1, /^- \*\*cli:\*\* c$/m);
    assert.doesNotMatch(log1, /^- b$/m);

    await git(root, 'commit', '--quiet', '-am', 'chore: release');
    await git(root, 'tag', 'v0.1.0-beta.0');
    await git(root, 'commit', '--quiet', '--allow-empty', '-m', 'perf: d');
    const second = await runRelease(['prepare'], { cwd: root, date: '2026-12-02' });
    assert.equal(second.stdout, '0.1.0-beta.1\n');
    const log2 = await fs.readFile(logPath, 'utf8');
    assert.ok(log2.indexOf('[0.1.0-beta.1]') < log2.indexOf('[0.1.0-beta.0]'));
    assert.equal(log2.split('## [0.1.0-beta.1]')[1]!.split('## [')[0]!.match(/^- /gm)!.length, 1);
    assert.match(log2, /^- d$/m);

    await git(root, 'commit', '--quiet', '-am', 'chore: release');
    await git(root, 'tag', 'v0.1.0-beta.1');
    await git(root, 'commit', '--quiet', '--allow-empty', '-m', 'docs: e');
    const before = [await fs.readFile(pkgPath, 'utf8'), await fs.readFile(logPath, 'utf8')];
    const none = await runRelease(['prepare'], { cwd: root, date: '2026-12-03' });
    assert.deepEqual(none, {
      code: 0,
      stdout: '',
      stderr: 'release: no releasable commits since v0.1.0-beta.1; no release PR\n',
    });
    assert.deepEqual([await fs.readFile(pkgPath, 'utf8'), await fs.readFile(logPath, 'utf8')], before);

    const notes = await runRelease(['notes', '0.1.0-beta.0'], { cwd: root, date: '2026-12-03' });
    assert.equal(notes.code, 0);
    assert.match(notes.stdout, /^### Added\n\n- a\n/);
    assert.ok(notes.stdout.endsWith('\n'));
    assert.deepEqual(await runRelease(['notes', '9.9.9'], { cwd: root, date: 'x' }), {
      code: 1,
      stdout: '',
      stderr: 'release: CHANGELOG.md has no entry for 9.9.9\n',
    });
    assert.deepEqual(await runRelease(['bogus'], { cwd: root, date: 'x' }), { code: 2, stdout: '', stderr: USAGE });
  } finally {
    await cleanup();
  }
});

test('runRelease says so when there is no tag and nothing releasable', async () => {
  const { root, cleanup } = await makeRepo();
  try {
    await fs.writeFile(path.join(root, 'package.json'), '{"name":"x","version":"0.1.0"}\n');
    const r = await runRelease(['prepare'], { cwd: root, date: '2026-12-01' });
    assert.equal(r.stderr, 'release: no releasable commits since the start of history; no release PR\n');
  } finally {
    await cleanup();
  }
});

test('runRelease prepare refuses a version CHANGELOG.md already has while its tag is missing, and writes nothing', async () => {
  const { root, cleanup } = await makeRepo();
  try {
    const pkgPath = path.join(root, 'package.json');
    const logPath = path.join(root, 'CHANGELOG.md');
    await fs.writeFile(pkgPath, '{"name":"x","version":"0.1.0-beta.0"}\n');
    await fs.writeFile(logPath, `${HEADER}\n## [0.1.0-beta.0] - 2026-11-30\n\n### Added\n\n- a\n`);
    await git(root, 'add', '.');
    await git(root, 'commit', '--quiet', '-m', 'feat: a');
    const before = [await fs.readFile(pkgPath, 'utf8'), await fs.readFile(logPath, 'utf8')];
    assert.deepEqual(await runRelease(['prepare'], { cwd: root, date: '2026-12-01' }), {
      code: 1,
      stdout: '',
      stderr:
        'release: CHANGELOG.md already has 0.1.0-beta.0 but there is no tag v0.1.0-beta.0; finish its release run (re-run release.yml) first\n',
    });
    assert.deepEqual([await fs.readFile(pkgPath, 'utf8'), await fs.readFile(logPath, 'utf8')], before);
  } finally {
    await cleanup();
  }
});

test('runRelease notes without a CHANGELOG.md names the directory', async () => {
  const { root, cleanup } = await makeRepo();
  try {
    assert.deepEqual(await runRelease(['notes', '0.1.0-beta.0'], { cwd: root, date: 'x' }), {
      code: 1,
      stdout: '',
      stderr: `release: no CHANGELOG.md in ${root}\n`,
    });
  } finally {
    await cleanup();
  }
});
