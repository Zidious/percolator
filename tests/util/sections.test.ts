import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitListItems, splitSections } from '../../src/util/sections.ts';

test('splitSections splits on h2 and skips code fences', () => {
  const md = [
    'Intro text that is ignored.',
    '',
    '## First issue  ',
    '',
    'Body one.',
    '```sh',
    '## not a heading',
    '```',
    '### a sub-heading stays in the body',
    '',
    '##Second without a space is body text',
    '## Second issue',
    '~~~',
    '## also not a heading',
    '~~~',
    '  ## indented is body text',
    '',
  ].join('\n');
  assert.deepEqual(splitSections(md), [
    {
      title: 'First issue',
      body: 'Body one.\n```sh\n## not a heading\n```\n### a sub-heading stays in the body\n\n##Second without a space is body text',
    },
    { title: 'Second issue', body: '~~~\n## also not a heading\n~~~\n  ## indented is body text' },
  ]);
});

test('splitSections reads CRLF and gives nothing without a heading', () => {
  assert.deepEqual(splitSections('## A\r\nbody\r\n## B\r\n'), [{ title: 'A', body: 'body' }, { title: 'B', body: '' }]);
  assert.deepEqual(splitSections('no headings\n```\n## fenced\n```\n'), []);
  assert.deepEqual(splitSections(''), []);
});

test('splitSections strips a closing ## sequence and keeps a bare heading as an empty title', () => {
  assert.deepEqual(splitSections('## Title ##\nA\n## C# tips\nB\n## Spaced  ###   \nC\n## ##\nD\n## \nE\n'), [
    { title: 'Title', body: 'A' },
    { title: 'C# tips', body: 'B' },
    { title: 'Spaced', body: 'C' },
    { title: '', body: 'D' },
    { title: '', body: 'E' },
  ]);
});

test('splitSections reads a bare ## and a tab after ## as headings', () => {
  assert.deepEqual(splitSections('## One\nA\n##\tTwo\nB\n##\nC\n'), [
    { title: 'One', body: 'A' },
    { title: 'Two', body: 'B' },
    { title: '', body: 'C' },
  ]);
});

test('splitListItems: one item per top-level numbered item, with its continuation lines and nested bullets', () => {
  assert.deepEqual(splitListItems('1. A\n   more A\n   - sub\n\n2. B\n'), ['1. A\n   more A\n   - sub', '2. B']);
});

test('splitListItems: intro text before item 1 is its own first item; a paragraph after the last item stays in it', () => {
  assert.deepEqual(splitListItems('Found these:\n\n1. A\n2. B\n\nAlso check B again.'), ['Found these:', '1. A', '2. B\n\nAlso check B again.']);
});

test('splitListItems: any number, . or ), one item per marker', () => {
  assert.deepEqual(splitListItems('1. A\n1. B\n1. C'), ['1. A', '1. B', '1. C']);
  assert.deepEqual(splitListItems('3) A\n4) B'), ['3) A', '4) B']);
});

test('splitListItems: a list nested at the continuation indent stays in its item', () => {
  assert.deepEqual(splitListItems('1. A\n   1. step one\n   2. step two\n2. B'), ['1. A\n   1. step one\n   2. step two', '2. B']);
});

test('splitListItems: the first marker sets the top level, so an indented list splits too', () => {
  assert.deepEqual(splitListItems('  1. A\n  2. B'), ['1. A', '2. B']);
});

test('splitListItems: marker-like lines inside a fenced block do not split', () => {
  assert.deepEqual(splitListItems('1. A\n```\n2. not an item\n```\n2. B'), ['1. A\n```\n2. not an item\n```', '2. B']);
});

test('splitListItems: no marker is one item, blank is none; 2024.x is not a marker without a space', () => {
  assert.deepEqual(splitListItems('just text\nmore'), ['just text\nmore']);
  assert.deepEqual(splitListItems(' \n'), []);
  assert.deepEqual(splitListItems('v2.5 is out'), ['v2.5 is out']);
});

test('splitListItems: a numbered list nested under a bullet is not the top level, so the text stays one item', () => {
  const md = '# Review\n\n- Bug A\n   1. repro step\n   2. second step\n- Bug B\n';
  assert.deepEqual(splitListItems(md), [md.trim()]);
});

test('splitListItems: a numbered list indented under a paragraph line is not the top level, so the text stays one item', () => {
  const md = 'Summary: two issues, see steps.\n   1. run it\n   2. see it fail\n';
  assert.deepEqual(splitListItems(md), [md.trim()]);
});

test('splitListItems: a heading ends an item, and an item that is only headings is dropped', () => {
  assert.deepEqual(splitListItems('### Bugs\n1. a\n2. b\n### Nits\n1. c\n'), ['1. a', '2. b', '1. c']);
});

test('splitListItems: a heading indented into an item belongs to it', () => {
  assert.deepEqual(splitListItems('1. **Bug A**\n   ### Repro\n   steps\n2. Bug B'), [
    '1. **Bug A**\n   ### Repro\n   steps',
    '2. Bug B',
  ]);
});

test('splitListItems: headings without any marker keep the text one item', () => {
  assert.deepEqual(splitListItems('### Bugs\nnone\n### Nits\nnone'), ['### Bugs\nnone\n### Nits\nnone']);
});

test('splitListItems: a bullet summary before a column-0 list is intro text, not the list parent', () => {
  assert.deepEqual(splitListItems('Summary:\n- 2 bugs, 1 nit\n\n1. **Bug A**\n   x\n2. **Bug B**\n'), [
    'Summary:\n- 2 bugs, 1 nit',
    '1. **Bug A**\n   x',
    '2. **Bug B**',
  ]);
});

test('splitListItems: a thematic break is not a bullet', () => {
  assert.deepEqual(splitListItems('* * *\n\n1. A\n2. B'), ['* * *', '1. A', '2. B']);
  assert.deepEqual(splitListItems('- - -\n\n1. A\n2. B'), ['- - -', '1. A', '2. B']);
});

test('splitListItems: a marker indented 0-3 spaces left of the item content column is top level (#38)', () => {
  assert.deepEqual(splitListItems(' 9. a\n10. b\n  11. c'), ['9. a', '10. b', '11. c']);
  assert.deepEqual(splitListItems('10. a\n   1. sibling\n2. b'), ['10. a', '1. sibling', '2. b']);
  assert.deepEqual(splitListItems('1. a\n   1. nested\n2. b'), ['1. a\n   1. nested', '2. b']);
});

test('splitListItems: a later group heading with intro text folds into the next item; one of headings only is dropped (#38)', () => {
  assert.deepEqual(splitListItems('1. a\n### Nits\nMinor:\n1. c'), ['1. a', '### Nits\nMinor:\n1. c']);
  assert.deepEqual(splitListItems('1. a\n### Nits\n\n1. c'), ['1. a', '1. c']);
  assert.deepEqual(splitListItems('1. a\n### Summary\nAll fine.'), ['1. a', '### Summary\nAll fine.']);
});

test('splitListItems: after the list starts, a marker inside a bullet of the current item stays in it (#38)', () => {
  assert.deepEqual(splitListItems('1. a\n- note\n  1. sub\n2. b'), ['1. a\n- note\n  1. sub', '2. b']);
});

test('splitListItems: the first marker after a group heading stays in the group only inside a bullet (#38)', () => {
  assert.deepEqual(splitListItems('1. a\n### Nits\n- note\n  1. sub\n  2. sub2'), [
    '1. a',
    '### Nits\n- note\n  1. sub\n  2. sub2',
  ]);
  assert.deepEqual(splitListItems('1. a\n### Nits\nMinor:\n  1. c'), ['1. a', '### Nits\nMinor:\n  1. c']);
});

test('splitListItems: an indented list right under a heading splits (#38)', () => {
  assert.deepEqual(splitListItems('### Bugs\n  1. a\n  2. b'), ['1. a', '2. b']);
  assert.deepEqual(splitListItems('1. a\n### Nits\n  1. c\n  2. d'), ['1. a', '1. c', '2. d']);
});

test('splitListItems: a group whose intro holds a nested list folds into its first top-level marker only (#38)', () => {
  assert.deepEqual(splitListItems('1. a\n### G\n- note\n  1. sub\n2. b\n3. c'), ['1. a', '### G\n- note\n  1. sub\n2. b', '3. c']);
});

test('splitListItems: an indented list right under a group intro folds its first marker only; the rest split (#38)', () => {
  assert.deepEqual(splitListItems('1. a\n### G\nIntro\n  1. x\n  2. y\n  3. z\n  4. w'), [
    '1. a',
    '### G\nIntro\n  1. x',
    '2. y',
    '3. z',
    '4. w',
  ]);
});
