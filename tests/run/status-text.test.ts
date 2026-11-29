import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itemLine, questionLines } from '../../src/run/status-text.ts';

test('itemLine is the first non-empty line without heading, list number, bold or backticks', () => {
  assert.equal(itemLine('\n\n## 2. **Fix** the `parser` and __this__\nmore'), 'Fix the parser and this');
  assert.equal(itemLine('  3) keep `x`'), 'keep x');
  assert.equal(itemLine(''), '');
});

test('questionLines numbers the first line and indents the rest, keeping blank lines blank', () => {
  assert.deepEqual(questionLines(2, '\nWhich base?\n\nmain or dev\n'), ['  2. Which base?', '', '     main or dev']);
});

test('itemLine keeps ** and __ inside code spans (#38)', () => {
  assert.equal(itemLine('1. `x**2` and `y**2` overflow'), 'x**2 and y**2 overflow');
  assert.equal(itemLine('1. `a __b__ c` here'), 'a __b__ c here');
});

test('itemLine labels a folded group finding by its marker line, not the group heading (#38)', () => {
  assert.equal(itemLine('### Nits\nMinor:\n1. c'), 'c');
  assert.equal(itemLine('### Summary\nAll fine.'), 'Summary');
  assert.equal(itemLine('## Bug\n\n1. step one'), 'Bug');
});

test("itemLine labels a folded group by its top-level numbered line, never a nested or fenced one (#38)", () => {
  assert.equal(itemLine('### G\n- note\n  1. sub\n2. b'), 'b');
  assert.equal(itemLine('### Nits\n- note\n  1. sub\n  2. sub2'), 'Nits');
  assert.equal(itemLine('### Context\n```\n1. code\n```\nIntro\n2. real'), 'real');
});

test('itemLine labels a group intro over an indented list by its first marker (#38)', () => {
  assert.equal(itemLine('### G\nIntro\n  1. x'), 'x');
});
