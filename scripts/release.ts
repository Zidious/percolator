// Pure release logic: versions and CHANGELOG entries from Conventional Commits.
// No git and no fs here; the commands that use these live further down.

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
