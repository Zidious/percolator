import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const DOCS_PAGES = ['how-it-works', 'configuration', 'pipelines', 'steering', 'integrations', 'development'];

/** README.md and every docs/*.md (not recursive, so docs/superpowers/ is never read). */
async function pages(): Promise<string[]> {
  const docs = path.join(ROOT, 'docs');
  const names = await fs.readdir(docs).catch(() => [] as string[]);
  return [path.join(ROOT, 'README.md'), ...names.filter((n) => n.endsWith('.md')).sort().map((n) => path.join(docs, n))];
}

const rel = (file: string): string => path.relative(ROOT, file).split(path.sep).join('/');

/** The text with fenced code blocks (from an opening ``` up to and including its closing fence) removed. */
function stripFences(md: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

/** GitHub's anchor for a heading. */
function slug(heading: string): string {
  return heading
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

function anchors(md: string): string[] {
  return [...stripFences(md).matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1]!.trim()));
}

function links(md: string): string[] {
  const text = stripFences(md).replace(/`[^`\n]*`/g, '');
  const targets = [
    ...[...text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => m[1]!),
    ...[...text.matchAll(/\b(?:src|srcset)="([^"]+)"/g)].map((m) => m[1]!),
  ];
  return targets.filter((t) => !/^(?:https?|mailto):/.test(t));
}

test('slug follows GitHub', () => {
  assert.equal(slug('Grounds: shared policy from git'), 'grounds-shared-policy-from-git');
  assert.equal(slug('A run, stop by stop'), 'a-run-stop-by-stop');
  assert.equal(slug('Triggers and `perc watch`'), 'triggers-and-perc-watch');
});

test('fenced code is neither a heading nor a link', () => {
  const md = '# Title\n\n```yaml\n# not a heading\n[x](missing.md)\n```\n';
  assert.deepEqual(anchors(md), ['title']);
  assert.deepEqual(links(md), []);
});

test('every relative link and image in README.md and docs/*.md resolves', async () => {
  for (const page of await pages()) {
    const md = await fs.readFile(page, 'utf8');
    for (const target of links(md)) {
      const [file = '', anchor] = target.split('#');
      const targetPage = file === '' ? page : path.resolve(path.dirname(page), decodeURI(file));
      const exists = await fs.stat(targetPage).then(() => true, () => false);
      assert.ok(exists, `${rel(page)}: ${target} points to a missing file`);
      if (anchor !== undefined && anchor !== '') {
        const targetMd = targetPage === page ? md : await fs.readFile(targetPage, 'utf8');
        assert.ok(anchors(targetMd).includes(anchor), `${rel(page)}: ${target} points to a missing anchor`);
      }
    }
  }
});

test('the README is the newcomer path', async () => {
  const readme = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
  const h2 = [...stripFences(readme).matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(h2, ['What you need', 'Quick start', 'A run, stop by stop', 'Where next']);
  const opening = readme.split('\n').find((l) => l.startsWith('Percolator is'));
  assert.ok(opening !== undefined, 'README.md has an opening paragraph starting "Percolator is"');
  assert.doesNotMatch(opening, /router|triage|trigger|perc watch|fan[- ]out|slice|inputs/i);
});

test('the README links every docs page', async () => {
  const readme = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
  for (const page of DOCS_PAGES)
    assert.ok(links(readme).some((l) => l.split('#')[0] === `docs/${page}.md`), `README.md links docs/${page}.md`);
});

test('#41 the docs say before: all / after: all hooks run once, and a gate in a review loop asks every round', async () => {
  const config = await fs.readFile(path.join(ROOT, 'docs', 'configuration.md'), 'utf8');
  assert.match(config, /`before: all`[^\n]*`after: all`[^\n]*\bonce\b[^\n]*whole run/);
  const pipelines = await fs.readFile(path.join(ROOT, 'docs', 'pipelines.md'), 'utf8');
  assert.match(pipelines, /gate inside a review loop asks again on every review round/i);
});

test('README images on raw.githubusercontent.com name files in the repo', async () => {
  const readme = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
  const urls = [...readme.matchAll(/\b(?:src|srcset)="(https:\/\/raw\.githubusercontent\.com\/Zidious\/percolator\/main\/([^"]+))"/g)];
  assert.ok(urls.length > 0, 'README.md has at least one raw.githubusercontent.com image');
  for (const m of urls) {
    const exists = await fs.stat(path.join(ROOT, m[2]!)).then(() => true, () => false);
    assert.ok(exists, `README.md: ${m[1]} names a file that is not in the repo`);
  }
  assert.doesNotMatch(readme, /\b(?:src|srcset)="assets\//, 'README.md images must be absolute URLs so npmjs.com shows them');
});

test('the README says how to install from npm', async () => {
  const readme = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /npm install -g percolator-cli@beta/);
  assert.match(readme, /pnpm add -g percolator-cli@beta/);
  assert.doesNotMatch(readme, /isn't on npm yet/);
});

test('the release docs recover from main moving after the release PR by reverting the release commit', async () => {
  const dev = await fs.readFile(path.join(ROOT, 'docs', 'development.md'), 'utf8');
  assert.match(dev, /main moved since the release PR was prepared, so its CHANGELOG entry misses commits/);
  assert.match(dev, /git revert <sha>/);
  assert.match(dev, /[Bb]efore merging/);
  assert.doesNotMatch(dev, /merge its PR again/);
});

test('the release docs give a first publish that passes pnpm git checks off main, and no cancelled-run recovery', async () => {
  const dev = await fs.readFile(path.join(ROOT, 'docs', 'development.md'), 'utf8');
  assert.match(dev, /`pnpm publish --access public --tag beta --no-git-checks`/);
  assert.doesNotMatch(dev, /same concurrency group/);
  assert.match(dev, /publishes to npm under `beta` with provenance, then tags `v<version>`/);
});

test('the config docs say how to install the skill for each agent', async () => {
  const config = await fs.readFile(path.join(ROOT, 'docs', 'configuration.md'), 'utf8');
  assert.ok(config.includes('perc skill install --agent <agent>'));
  for (const agent of ['claude', 'codex', 'copilot', 'cursor', 'gemini'])
    assert.ok(config.includes(`\`--agent ${agent}\``), `docs/configuration.md names --agent ${agent}`);
  for (const file of ['.claude', '.agents', '.gemini'])
    assert.ok(config.includes(`~/${file}/skills/percolator-config/SKILL.md`), `docs/configuration.md names ~/${file}/skills`);
  const readme = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('perc skill install --agent'));
});
