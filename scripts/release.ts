// Release logic: versions and CHANGELOG entries from Conventional Commits (pure functions), and the `prepare` and
// `notes` commands over git and the repo's package.json / CHANGELOG.md that the release workflows call.
import fs from 'node:fs';
import path from 'node:path';
import { nodeExec } from '../src/util/exec.ts';
import type { Exec } from '../src/util/exec.ts';

export type Commit = { subject: string; body: string };
export type Change = { type: string; scope: string | null; breaking: boolean; description: string };

export const CHANGELOG_HEADER = `# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/).
`;

const SUBJECT = /^(\w+)(?:\(([^)]+)\))?(!)?: (.+)$/;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE: /m;
const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;

export function parseCommit(c: Commit): Change | null {
  const m = SUBJECT.exec(c.subject);
  if (!m) return null;
  return {
    type: m[1]!,
    scope: m[2] ?? null,
    breaking: m[3] === '!' || BREAKING_FOOTER.test(c.body),
    description: m[4]!,
  };
}

export function isReleasable(c: Change): boolean {
  return c.breaking || c.type === 'feat' || c.type === 'fix' || c.type === 'perf';
}

// Highest first by semver: a stable release ranks above its betas.
function compareTags(a: RegExpExecArray, b: RegExpExecArray): number {
  for (let i = 1; i <= 3; i++) {
    const d = Number(a[i]) - Number(b[i]);
    if (d !== 0) return d;
  }
  if (a[4] === undefined) return b[4] === undefined ? 0 : 1;
  if (b[4] === undefined) return -1;
  return Number(a[4]) - Number(b[4]);
}

export function lastRelease(tags: string[]): string | null {
  const matches = tags.map((t) => TAG.exec(t)).filter((m): m is RegExpExecArray => m !== null);
  if (matches.length === 0) return null;
  matches.sort(compareTags);
  return matches[matches.length - 1]![0].slice(1);
}

export function nextVersion(last: string | null, base: string): string {
  if (last === null) return `${base.replace(/-.*$/, '')}-beta.0`;
  const m = /^(\d+\.\d+\.\d+)-beta\.(\d+)$/.exec(last);
  if (!m) {
    throw new Error(`release: the last release v${last} is not on the beta line; only beta releases are supported`);
  }
  return `${m[1]}-beta.${Number(m[2]) + 1}`;
}

function section(c: Change): 'Added' | 'Changed' | 'Fixed' {
  if (c.type === 'feat') return 'Added';
  if (c.type === 'fix') return 'Fixed';
  return 'Changed';
}

function line(c: Change): string {
  return `- ${c.breaking ? '**Breaking:** ' : ''}${c.scope ? `**${c.scope}:** ` : ''}${c.description}`;
}

export function changelogEntry(version: string, date: string, changes: Change[]): string {
  let out = `## [${version}] - ${date}\n`;
  for (const title of ['Added', 'Changed', 'Fixed'] as const) {
    const inSection = changes.filter((c) => section(c) === title);
    if (inSection.length === 0) continue;
    const ordered = [...inSection.filter((c) => c.breaking), ...inSection.filter((c) => !c.breaking)];
    out += `\n### ${title}\n\n${ordered.map(line).join('\n')}\n`;
  }
  return out;
}

export function prependEntry(changelog: string | null, entry: string): string {
  if (changelog === null) return `${CHANGELOG_HEADER}\n${entry}`;
  const m = /^## /m.exec(changelog);
  if (!m) return `${changelog.replace(/\n*$/, '\n')}\n${entry}`;
  return `${changelog.slice(0, m.index)}${entry}\n${changelog.slice(m.index)}`;
}

export function releaseNotes(changelog: string, version: string): string {
  const lines = changelog.split('\n');
  const start = lines.indexOf(lines.find((l) => l.startsWith(`## [${version}]`)) ?? '\0');
  if (start === -1) throw new Error(`release: CHANGELOG.md has no entry for ${version}`);
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  if (end === -1) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}

const USAGE = 'release: usage: release.ts prepare | notes <version>\n';

class NoRelease extends Error {}

async function git(exec: Exec, cwd: string, args: string[]): Promise<string> {
  const r = await exec('git', args, { cwd });
  if (r.code !== 0) throw new Error(`release: git ${args[0]} failed: ${r.stderr.trim().split('\n')[0]}`);
  return r.stdout;
}

async function prepare(cwd: string, date: string, exec: Exec): Promise<string> {
  const tags = (await git(exec, cwd, ['tag', '--list', 'v*', '--merged', 'HEAD'])).split('\n').filter((t) => t !== '');
  const last = lastRelease(tags);
  const log = await git(exec, cwd, [
    'log',
    '--no-merges',
    '--format=%s%x1f%b%x1e',
    ...(last === null ? ['HEAD'] : [`v${last}..HEAD`]),
  ]);
  const changes = log
    .split('\x1e')
    .map((rec) => rec.replace(/^\n/, ''))
    .filter((rec) => rec !== '')
    .map((rec) => {
      const [subject = '', body = ''] = rec.split('\x1f');
      return parseCommit({ subject, body });
    })
    .filter((c): c is Change => c !== null && isReleasable(c));
  if (changes.length === 0) {
    const since = last === null ? 'the start of history' : `v${last}`;
    throw new NoRelease(`release: no releasable commits since ${since}; no release PR\n`);
  }

  const pkgPath = path.join(cwd, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version: string };
  const version = nextVersion(last, pkg.version);
  const logPath = path.join(cwd, 'CHANGELOG.md');
  const existing = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : null;
  if (existing?.split('\n').some((l) => l.startsWith(`## [${version}]`))) {
    throw new Error(
      `release: CHANGELOG.md already has ${version} but there is no tag v${version}; finish its release run (re-run release.yml) first`,
    );
  }
  pkg.version = version;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  fs.writeFileSync(logPath, prependEntry(existing, changelogEntry(version, date, changes)));
  return version;
}

export async function runRelease(
  args: string[],
  opts: { cwd: string; date: string; exec?: Exec },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const exec = opts.exec ?? nodeExec;
  const [cmd, version] = args;
  try {
    if (cmd === 'prepare' && args.length === 1) {
      return { code: 0, stdout: `${await prepare(opts.cwd, opts.date, exec)}\n`, stderr: '' };
    }
    if (cmd === 'notes' && args.length === 2 && version !== undefined) {
      const logPath = path.join(opts.cwd, 'CHANGELOG.md');
      if (!fs.existsSync(logPath)) throw new Error(`release: no CHANGELOG.md in ${opts.cwd}`);
      const changelog = fs.readFileSync(logPath, 'utf8');
      return { code: 0, stdout: `${releaseNotes(changelog, version)}\n`, stderr: '' };
    }
    return { code: 2, stdout: '', stderr: USAGE };
  } catch (err) {
    if (err instanceof NoRelease) return { code: 0, stdout: '', stderr: err.message };
    return { code: 1, stdout: '', stderr: `${(err as Error).message}\n` };
  }
}

if (import.meta.main) {
  const r = await runRelease(process.argv.slice(2), { cwd: process.cwd(), date: new Date().toISOString().slice(0, 10) });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
}
