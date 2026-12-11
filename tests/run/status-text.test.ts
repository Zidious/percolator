import assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import type { StepRecord } from '../../src/engine/state.ts';
import type { AttemptJson, SubagentJson } from '../../src/run/status-json.ts';
import { historyLines, itemLine, questionLines, stackLines } from '../../src/run/status-text.ts';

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

const rec = (stepId: string, attempt: number, status: StepRecord['status'], skipReason?: string): StepRecord => ({
  stepId,
  attempt,
  startedAt: 'T1',
  endedAt: 'T2',
  status,
  outputs: {},
  ...(skipReason !== undefined ? { skipReason } : {}),
});
const entry = (step: string, attempt: number, session?: AttemptJson['session']): AttemptJson => ({
  kind: 'attempt',
  step,
  attempt,
  status: 'pass',
  startedAt: 'T1',
  endedAt: 'T2',
  outputs: {},
  ...(session !== undefined ? { session } : {}),
});

test("historyLines follows a claude attempt's line with its session log", () => {
  const log = path.join('home', '.claude', 'projects', 'p', 'u-2.jsonl');
  const history = [rec('intake', 1, 'pass'), rec('groom', 1, 'pass'), rec('plan', 1, 'skipped', 'no plan')];
  const timeline = [entry('intake', 1), entry('groom', 1, { id: 'u-2', log, earlier: ['u-1'], subagents: [] })];
  assert.deepEqual(historyLines(history, timeline), ['  intake a1 pass', '  groom a1 pass', `    session log: ${log}`, '  plan  skipped (no plan)']);
});

test('historyLines gives a layers: each step one line per layer it ran on, the last with the attempt\'s status', () => {
  const history = [rec('rebase', 1, 'pass'), rec('verify', 1, 'fail'), rec('push', 1, 'pass')];
  assert.deepEqual(historyLines(history, [], { 'verify/1': [2, 3] }), ['  rebase a1 pass', '  verify l2 a1 pass', '  verify l3 a1 fail', '  push a1 pass']);
});

test('historyLines says a step another step did instead was done by it', () => {
  const deliver: StepRecord = { ...rec('deliver', 1, 'skipped', '3 stacked PRs'), doneBy: 'stack-open' };
  assert.deepEqual(historyLines([rec('stack-open', 1, 'pass'), deliver], []), ['  stack-open a1 pass', '  deliver  done by stack-open (3 stacked PRs)']);
});

test('historyLines gives no session log line when the log is not found', () => {
  const timeline = [entry('groom', 1, { id: 'u-1', log: null, earlier: [], subagents: [] })];
  assert.deepEqual(historyLines([rec('groom', 1, 'pass')], timeline), ['  groom a1 pass']);
});

const live = (step: string, attempt: number, session?: AttemptJson['session']): AttemptJson => ({
  kind: 'attempt',
  step,
  attempt,
  status: 'running',
  startedAt: 'T1',
  outputs: {},
  ...(session !== undefined ? { session } : {}),
});
const sub = (id: string, name: string, depth: number, endedAt?: string): SubagentJson => ({
  id,
  name,
  type: '',
  depth,
  status: endedAt !== undefined ? 'done' : 'running',
  startedAt: '2026-11-30T10:00:00.000Z',
  ...(endedAt !== undefined ? { endedAt } : {}),
  log: path.join('home', '.claude', 'projects', 'p', 'u-1', 'subagents', `agent-${id}.jsonl`),
});

test("historyLines ends with the live claude attempt, its session log and its sub-agents with their ids, deeper ones indented", () => {
  const log = path.join('home', '.claude', 'projects', 'p', 'u-1.jsonl');
  const subagents = [
    sub('a1', 'Review the diff', 1, '2026-11-30T10:03:00.000Z'),
    sub('a2', 'a2', 1),
    sub('a3', 'digger', 2),
    sub('a4', 'deepest', 3, '2026-11-30T10:00:12.000Z'),
  ];
  const timeline = [entry('groom', 1), live('groom', 2, { id: 'u-1', log, earlier: [], subagents })];
  assert.deepEqual(historyLines([rec('groom', 1, 'fail')], timeline), [
    '  groom a1 fail',
    '  groom a2 running',
    `    session log: ${log}`,
    '    sub-agents: 2 of 4 done',
    '      ✓ Review the diff (3m) · a1',
    '      ● a2 (running) · a2',
    '        ● digger (running) · a3',
    '          ✓ deepest (12s) · a4',
  ]);
});

test('historyLines gives the live attempt its session log alone when it has no sub-agents', () => {
  const log = path.join('home', '.claude', 'projects', 'p', 'u-1.jsonl');
  const timeline = [live('groom', 1, { id: 'u-1', log, earlier: [], subagents: [] })];
  assert.deepEqual(historyLines([], timeline), ['  groom a1 running', `    session log: ${log}`]);
});

test('historyLines adds no live attempt without a session log', () => {
  assert.deepEqual(historyLines([], [live('groom', 1, { id: 'u-1', log: null, earlier: [], subagents: [] })]), []);
  assert.deepEqual(historyLines([], [live('plan', 1)]), []);
});

test("historyLines lists a finished claude attempt's sub-agents after its session log, as the live attempt's", () => {
  const log = path.join('home', '.claude', 'projects', 'p', 'u-1.jsonl');
  const subagents = [sub('a1', 'Review the diff', 1, '2026-11-30T10:03:00.000Z'), sub('a4', 'deepest', 2, '2026-11-30T10:00:12.000Z')];
  const timeline = [entry('groom', 1, { id: 'u-1', log, earlier: [], subagents }), entry('plan', 1)];
  assert.deepEqual(historyLines([rec('groom', 1, 'pass'), rec('plan', 1, 'pass')], timeline), [
    '  groom a1 pass',
    `    session log: ${log}`,
    '    sub-agents: 2 of 2 done',
    '      ✓ Review the diff (3m) · a1',
    '        ✓ deepest (12s) · a4',
    '  plan a1 pass',
  ]);
});

test('historyLines marks an unfinished sub-agent and does not count it as done', () => {
  const log = path.join('home', '.claude', 'projects', 'p', 'u-1.jsonl');
  const subagents: SubagentJson[] = [sub('a1', 'Review the diff', 1, '2026-11-30T10:03:00.000Z'), { ...sub('a2', 'digger', 2), status: 'unfinished' }];
  const timeline = [entry('groom', 1, { id: 'u-1', log, earlier: [], subagents })];
  assert.deepEqual(historyLines([rec('groom', 1, 'fail')], timeline), [
    '  groom a1 fail',
    `    session log: ${log}`,
    '    sub-agents: 1 of 2 done',
    '      ✓ Review the diff (3m) · a1',
    '        ○ digger (unfinished) · a2',
  ]);
});

test('historyLines lists the sub-agents of a session the live attempt adopted once, under the live attempt', () => {
  const log = path.join('home', '.claude', 'projects', 'p', 'u-1.jsonl');
  const session = { id: 'u-1', log, earlier: [], subagents: [sub('a1', 'Review the diff', 1, '2026-11-30T10:03:00.000Z'), sub('a2', 'digger', 1)] };
  const timeline = [entry('groom', 1, session), live('groom', 2, session)];
  assert.deepEqual(historyLines([rec('groom', 1, 'fail')], timeline), [
    '  groom a1 fail',
    `    session log: ${log}`,
    '  groom a2 running',
    `    session log: ${log}`,
    '    sub-agents: 1 of 2 done',
    '      ✓ Review the diff (3m) · a1',
    '      ● digger (running) · a2',
  ]);
});

const STACK = { base: 'main', followed: true, reason: null, anchorStage: 'deliver', pending: [], seenAt: null, asking: null };
const layer = { branch: 'b', url: null, number: null, state: 'local', checks: null, ready: false, restackDue: false, run: null } as const;

test("stackLines lists an opened stack's PRs with their states, the one that can merge, a due restack and the run on it", () => {
  assert.deepEqual(
    stackLines({
      ...STACK,
      prs: [
        { ...layer, k: 1, title: 'One', number: 11, url: 'u1', state: 'ready', checks: 'pass', ready: true },
        { ...layer, k: 2, title: 'Two', number: 12, url: 'u2', state: 'draft', restackDue: true, run: 'r2' },
      ],
    }),
    ['stack (base main):', '  1. One: #11 ready · merges next', '  2. Two: #12 draft · restack due (run r2)'],
  );
  assert.equal(stackLines({ ...STACK, followed: false, reason: 'merged', prs: [] })[0], 'stack (base main, no longer followed: merged):');
});

test("stackLines lists a stack's layers before it is opened with their checks", () => {
  assert.deepEqual(
    stackLines({
      ...STACK,
      anchorStage: 'plan',
      prs: [
        { ...layer, k: 1, title: 'One', checks: 'pass' },
        { ...layer, k: 2, title: 'Two', checks: 'fail' },
        { ...layer, k: 3, title: 'Three' },
      ],
    }),
    ['stack (base main):', '  1. One: not opened yet · checks ✓', '  2. Two: not opened yet · checks ✗', '  3. Three: not opened yet · checks not checked'],
  );
});
