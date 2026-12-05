import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGateCommand } from '../../src/tracker/gate-command.ts';

test('a comment that is no gate command is undefined', () => {
  assert.equal(parseGateCommand('looks good to me', 7), undefined);
  assert.equal(parseGateCommand('thanks\n/percolator fix 1', 7), undefined);
  assert.equal(parseGateCommand('/percolator merge', 7), undefined);
});

test('approve and reject keep their feedback', () => {
  assert.deepEqual(parseGateCommand('/percolator approve', 7), { decision: 'approve', feedback: '' });
  assert.deepEqual(parseGateCommand('/percolator reject too wide\nsplit it', 0), { decision: 'reject', feedback: 'too wide\nsplit it' });
});

test('fix lists the items to fix', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 1,3', 7), { decision: 'fix', agree: [1, 3], notes: {}, feedback: '' });
});

test('a note ticks its item; numbers are sorted and unique', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 1, 3 7="block only its own PR"', 7), {
    decision: 'fix',
    agree: [1, 3, 7],
    notes: { '7': 'block only its own PR' },
    feedback: '',
  });
  assert.deepEqual(parseGateCommand('/percolator fix 3,1,3', 7), { decision: 'fix', agree: [1, 3], notes: {}, feedback: '' });
});

test('a note can escape a quote', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 2="say \\"hi\\" first"', 7), {
    decision: 'fix',
    agree: [2],
    notes: { '2': 'say "hi" first' },
    feedback: '',
  });
});

test('general feedback follows the first blank line, CRLF included', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 1\r\n\r\nAlso mind the docs.\r\nThanks', 7), {
    decision: 'fix',
    agree: [1],
    notes: {},
    feedback: 'Also mind the docs.\nThanks',
  });
});

test('every line after the command line is general feedback, blank line or not', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 1,3\n3="use the cache"', 7), {
    decision: 'fix',
    agree: [1, 3],
    notes: {},
    feedback: '3="use the cache"',
  });
  assert.deepEqual(parseGateCommand('/percolator fix 2\nAlso rename foo', 7), {
    decision: 'fix',
    agree: [2],
    notes: {},
    feedback: 'Also rename foo',
  });
  assert.deepEqual(parseGateCommand('/percolator fix 2\n\n\nAlso rename foo\n\n', 7), {
    decision: 'fix',
    agree: [2],
    notes: {},
    feedback: 'Also rename foo',
  });
});

test('a number past the list is invalid', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 9', 7), { decision: 'invalid', why: 'there is no item 9 (the gate lists 1–7)' });
  assert.deepEqual(parseGateCommand('/percolator fix 0', 7), { decision: 'invalid', why: 'there is no item 0 (the gate lists 1–7)' });
});

test('no items is invalid', () => {
  assert.deepEqual(parseGateCommand('/percolator fix', 7), { decision: 'invalid', why: 'it names no items' });
});

test('a note without quotes is invalid', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 3=oops', 7), { decision: 'invalid', why: 'cannot read the note after 3=' });
  assert.deepEqual(parseGateCommand('/percolator fix 3="open', 7), { decision: 'invalid', why: 'cannot read the note after 3=' });
});

test('stray text is invalid', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 1 and 2', 7), { decision: 'invalid', why: 'cannot read "and 2"' });
});

test('a gate without items refuses fix', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 1', 0), {
    decision: 'invalid',
    why: 'this gate has no items to tick; reply /percolator approve or /percolator reject <what to change>',
  });
});

test('a fix with notes and general feedback together', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 1 4="narrow it"\n\nPlease also rerun the tests.', 7), {
    decision: 'fix',
    agree: [1, 4],
    notes: { '4': 'narrow it' },
    feedback: 'Please also rerun the tests.',
  });
});

test('approve and reject read CRLF bodies', () => {
  assert.deepEqual(parseGateCommand('/percolator approve\r\nship it\r\n', 7), { decision: 'approve', feedback: 'ship it' });
  assert.deepEqual(parseGateCommand('/percolator reject too wide\r\nsplit it', 7), { decision: 'reject', feedback: 'too wide\nsplit it' });
});

test('a note can hold a comma and a space', () => {
  assert.deepEqual(parseGateCommand('/percolator fix 2="first, then second" 3', 7), {
    decision: 'fix',
    agree: [2, 3],
    notes: { '2': 'first, then second' },
    feedback: '',
  });
});

const RUN = 'feature-20261205-043520-b7e5';

test('a fix, approve or reject may name its run first: the run id is neither an item nor feedback', () => {
  assert.deepEqual(parseGateCommand(`/percolator fix ${RUN} 1,3 3="x"`, 7), { decision: 'fix', agree: [1, 3], notes: { '3': 'x' }, feedback: '', runId: RUN });
  assert.deepEqual(parseGateCommand(`/percolator approve ${RUN}\nship it`, 7), { decision: 'approve', feedback: 'ship it', runId: RUN });
  assert.deepEqual(parseGateCommand('/percolator reject r1 too wide', 7, 'r1'), { decision: 'reject', feedback: 'too wide', runId: 'r1' });
  assert.deepEqual(parseGateCommand('/percolator fix r1 2', 7, 'r1'), { decision: 'fix', agree: [2], notes: {}, feedback: '', runId: 'r1' });
  // not shaped like a run id and not this run: the first word stays feedback
  assert.deepEqual(parseGateCommand('/percolator reject r1 too wide', 7), { decision: 'reject', feedback: 'r1 too wide' });
});

test('an unreadable fix that names a run says which run it named', () => {
  assert.deepEqual(parseGateCommand(`/percolator fix ${RUN} 9`, 7), { decision: 'invalid', why: 'there is no item 9 (the gate lists 1–7)', runId: RUN });
  assert.deepEqual(parseGateCommand(`/percolator fix ${RUN}`, 7), { decision: 'invalid', why: 'it names no items', runId: RUN });
});
