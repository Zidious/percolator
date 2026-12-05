import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { checkCuts, parseStackMd } from '../../src/stack/cut.ts';
import { cliStackGit } from '../../src/stack/git.ts';
import { git, makeRepo } from '../helpers/git-repo.ts';

describe('parseStackMd', () => {
  it('one section parses to one cut', () => {
    const r = parseStackMd('intro\n\n## Add the key\ncommit: abc1234\n\nSome text\n');
    assert.deepEqual(r, { cuts: [{ title: 'Add the key', body: 'Some text', commit: 'abc1234' }] });
  });

  it('a bare heading has no title', () => {
    assert.deepEqual(parseStackMd('## A\ncommit: abc1234\n\n##\ncommit: def5678\n'), {
      error: 'PR 2 in stack.md has no title (a bare "## " heading); give it a title and resume',
    });
  });

  it('a section without a commit line is refused', () => {
    assert.deepEqual(parseStackMd('## A\ncommit: abc1234\n\n## B\nno commit here\n'), {
      error: 'PR 2 "B" in stack.md has no "commit: <sha>" line; add the commit that ends it and resume',
    });
  });
});

describe('checkCuts', () => {
  let env: Awaited<ReturnType<typeof makeRepo>>;
  before(async () => {
    env = await makeRepo();
  });
  after(async () => {
    await env.cleanup();
  });

  let n = 0;
  async function branch(): Promise<{ cwd: string; name: string; heads: string[]; start: string }> {
    const name = `cut${++n}`;
    const cwd = env.root;
    await git(cwd, 'checkout', '--quiet', '-B', name, 'origin/main');
    const start = await git(cwd, 'rev-parse', 'HEAD');
    const heads: string[] = [];
    for (const f of ['one', 'two', 'three']) {
      await fs.writeFile(path.join(cwd, `${f}${n}.txt`), f);
      await git(cwd, 'add', '.');
      await git(cwd, 'commit', '--quiet', '-m', f);
      heads.push(await git(cwd, 'rev-parse', 'HEAD'));
    }
    return { cwd, name, heads, start };
  }
  const cuts = (...commits: string[]) => commits.map((commit, i) => ({ title: `T${i + 1}`, body: '', commit }));
  const check = (b: { cwd: string; name: string }, c: string[]) =>
    checkCuts(cliStackGit, { worktree: b.cwd, branch: b.name, base: 'origin/main', cuts: cuts(...c) });

  it('three ordered cuts ending at HEAD pass', async () => {
    const b = await branch();
    assert.deepEqual(await check(b, b.heads), { ends: b.heads, start: b.start });
  });

  it('a short sha resolves', async () => {
    const b = await branch();
    const r = await check(b, [b.heads[0]!.slice(0, 7), b.heads[2]!]);
    assert.deepEqual(r, { ends: [b.heads[0], b.heads[2]], start: b.start });
  });

  it('a commit that is not on the branch is refused', async () => {
    const b = await branch();
    assert.deepEqual(await check(b, ['deadbeef', b.heads[2]!]), {
      error: `commit deadbeef of PR 1 is not a commit on ${b.name}; fix stack.md and resume`,
    });
  });

  it('a commit of another branch is refused', async () => {
    const b = await branch();
    const other = await branch();
    assert.deepEqual(await check(b, [other.heads[0]!, b.heads[2]!]), {
      error: `commit ${other.heads[0]} of PR 1 is not a commit on ${b.name}; fix stack.md and resume`,
    });
  });

  it('cuts out of order are refused', async () => {
    const b = await branch();
    assert.deepEqual(await check(b, [b.heads[1]!, b.heads[0]!, b.heads[2]!]), {
      error: `PR 2 ends at ${b.heads[0]}, which is not after PR 1's ${b.heads[1]}; list the PRs in order and resume`,
    });
  });

  it('a PR with no commits of its own is refused', async () => {
    const b = await branch();
    assert.deepEqual(await check(b, [b.heads[0]!, b.heads[0]!, b.heads[2]!]), {
      error: 'PR 2 has no commits of its own; merge it into a neighbour in stack.md and resume',
    });
  });

  it('the last PR must end at HEAD', async () => {
    const b = await branch();
    assert.deepEqual(await check(b, [b.heads[0]!, b.heads[1]!]), {
      error: `the last PR ends at ${b.heads[1]}, but ${b.name} is at ${b.heads[2]}; end the last PR at HEAD so no commit is left out, and resume`,
    });
  });
});
