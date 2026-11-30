import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { endedSubagents, listSubagents, renderSubagent } from '../../src/run/subagents.ts';
import type { SubagentJson } from '../../src/run/status-json.ts';

const FIXTURE = path.join(import.meta.dirname, '..', 'fixtures', 'claude', 'projects', 'p');

async function tmp(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'perc-subagents-'));
}

async function copyInOrder(root: string): Promise<string> {
  const sub = path.join(root, 'u-1', 'subagents');
  await fs.mkdir(sub, { recursive: true });
  await fs.copyFile(path.join(FIXTURE, 'u-1.jsonl'), path.join(root, 'u-1.jsonl'));
  for (const f of (await fs.readdir(path.join(FIXTURE, 'u-1', 'subagents'))).sort()) {
    await fs.copyFile(path.join(FIXTURE, 'u-1', 'subagents', f), path.join(sub, f));
  }
  return path.join(root, 'u-1.jsonl');
}

test('listSubagents: one entry per agent jsonl, named, typed and timed from meta and stat', async () => {
  const root = await tmp();
  const log = await copyInOrder(root);
  const list = await listSubagents(log);
  assert.deepEqual(list.map((s) => s.id), ['a1', 'a2', 'a3', 'a4', 'a5', 'actl-e-pr-ef356ba2d64788ce']);
  const [a1, a2, a3] = list;
  const sub = path.join(root, 'u-1', 'subagents');
  assert.equal(a1.name, 'Review the diff');
  assert.equal(a1.type, 'general-purpose');
  assert.equal(a1.depth, 1);
  assert.equal(a1.status, 'done');
  assert.equal(a1.log, path.join(sub, 'agent-a1.jsonl'));
  assert.ok(a1.startedAt && !Number.isNaN(Date.parse(a1.startedAt)));
  assert.ok(a1.endedAt && !Number.isNaN(Date.parse(a1.endedAt)));
  assert.equal(a2.name, 'a2');
  assert.equal(a2.type, '');
  assert.equal(a2.depth, 1);
  assert.equal(a2.status, 'running');
  assert.equal(a2.endedAt, undefined);
  assert.equal(a3.name, 'digger');
  assert.equal(a3.type, 'Explore');
  assert.equal(a3.depth, 2);
  assert.equal(a3.status, 'running');
});

test('listSubagents: a sub-agent the user stopped is done, ended when its log last changed', async () => {
  const root = await tmp();
  const list = await listSubagents(await copyInOrder(root));
  const a4 = list.find((s) => s.id === 'a4');
  assert.equal(a4?.name, 'Check the tests');
  assert.equal(a4?.status, 'done');
  const { mtime } = await fs.stat(path.join(root, 'u-1', 'subagents', 'agent-a4.jsonl'));
  assert.equal(a4?.endedAt, mtime.toISOString());
});

test('listSubagents: a broken meta next to a log lists the sub-agent as running under its id', async () => {
  const root = await tmp();
  const list = await listSubagents(await copyInOrder(root));
  const a5 = list.find((s) => s.id === 'a5');
  assert.deepEqual(
    a5 && { name: a5.name, type: a5.type, depth: a5.depth, status: a5.status, endedAt: a5.endedAt },
    { name: 'a5', type: '', depth: 1, status: 'running', endedAt: undefined },
  );
});

test('listSubagents: a teammate (spawn depth 0, hyphenated id) is listed at depth 1', async () => {
  const root = await tmp();
  const list = await listSubagents(await copyInOrder(root));
  const t = list.find((s) => s.id === 'actl-e-pr-ef356ba2d64788ce');
  assert.deepEqual(t && { name: t.name, type: t.type, depth: t.depth, status: t.status }, { name: 'pr-opener', type: 'teammate', depth: 1, status: 'done' });
});

test('listSubagents: a spawn depth that is not a whole number of at least 1 gives depth 1', async () => {
  const root = await tmp();
  const sub = path.join(root, 'u-1', 'subagents');
  await fs.mkdir(sub, { recursive: true });
  const depths: Record<string, unknown> = { b1: 1.5, b2: -2, b3: '3', b4: 3 };
  for (const [id, spawnDepth] of Object.entries(depths)) {
    await fs.writeFile(path.join(sub, `agent-${id}.jsonl`), '{}\n');
    await fs.writeFile(path.join(sub, `agent-${id}.meta.json`), JSON.stringify({ spawnDepth }));
  }
  const list = await listSubagents(path.join(root, 'u-1.jsonl'));
  assert.deepEqual(Object.fromEntries(list.map((s) => [s.id, s.depth])), { b1: 1, b2: 1, b3: 1, b4: 3 });
});

test('listSubagents: a meta without a jsonl is ignored', async () => {
  const root = await tmp();
  const list = await listSubagents(await copyInOrder(root));
  assert.ok(!list.some((s) => s.id === 'bad'));
});

test('listSubagents: no subagents folder gives an empty list', async () => {
  const root = await tmp();
  assert.deepEqual(await listSubagents(path.join(root, 'u-9.jsonl')), []);
});

test('listSubagents: a session folder that is a file gives an empty list', async () => {
  const root = await tmp();
  await fs.writeFile(path.join(root, 'u-1'), 'x');
  assert.deepEqual(await listSubagents(path.join(root, 'u-1.jsonl')), []);
});

const SUB = path.join(FIXTURE, 'u-1', 'subagents');

const info = (id: string, more: Partial<SubagentJson> = {}): SubagentJson => ({
  id,
  name: 'Review the diff',
  type: 'general-purpose',
  depth: 1,
  status: 'done',
  startedAt: '2026-11-30T10:01:00.000Z',
  endedAt: '2026-11-30T10:03:05.000Z',
  log: path.join(SUB, `agent-${id}.jsonl`),
  ...more,
});

test('renderSubagent: the task, each tool call with its argument, the answer and the raw log', async () => {
  const log = path.join(SUB, 'agent-a1.jsonl');
  assert.equal(
    await renderSubagent(log, info('a1')),
    [
      '# Review the diff',
      '',
      'general-purpose · done · started 2026-11-30T10:01:00.000Z · took 2m 5s',
      '',
      '## Task',
      '',
      'Review the diff',
      '',
      'Report every finding.',
      '',
      '## Tool calls',
      '',
      '- Bash: git diff main',
      '- Read: src/a.ts',
      '',
      '## Answer',
      '',
      'Done.',
      '',
      'No findings.',
      '',
      `Raw log: ${log}`,
      '',
    ].join('\n'),
  );
});

test('renderSubagent: no tool calls and no answer yet, from a log whose last line is cut off', async () => {
  const log = path.join(SUB, 'agent-a2.jsonl');
  assert.equal(
    await renderSubagent(log, info('a2', { name: 'a2', type: '', status: 'running', endedAt: undefined })),
    ['# a2', '', 'running · started 2026-11-30T10:01:00.000Z', '', '## Task', '', 'Look around', '', '## Tool calls', '', 'None.', '', '## Answer', '', 'Still running.', '', `Raw log: ${log}`, ''].join('\n'),
  );
});

test('renderSubagent: a tool call shows the first argument it has, on one line of at most 120 characters', async () => {
  const root = await tmp();
  const log = path.join(root, 'agent-x.jsonl');
  const call = (name: string, input: Record<string, unknown>) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
  await fs.writeFile(
    log,
    [
      JSON.stringify({ type: 'user', message: { content: 'Go' } }),
      call('Glob', { pattern: '**/*.ts', path: 'src' }),
      call('Grep', { pattern: 'x' }),
      call('WebFetch', { url: 'https://example.com', prompt: 'read' }),
      call('Agent', { description: 'dig', prompt: 'p' }),
      call('TodoWrite', { todos: [] }),
      call('Bash', { command: `echo one\n  echo ${'a'.repeat(200)}` }),
    ].join('\n'),
  );
  const out = await renderSubagent(log, info('x', { status: 'running', endedAt: undefined }));
  const calls = out.split('\n').filter((l) => l.startsWith('- '));
  assert.deepEqual(calls.slice(0, 5), ['- Glob: src', '- Grep: x', '- WebFetch: https://example.com', '- Agent: dig', '- TodoWrite']);
  assert.equal(calls[5], `- Bash: ${`echo one echo ${'a'.repeat(200)}`.slice(0, 119)}…`);
  assert.equal(calls[5]!.length, '- Bash: '.length + 120);
});

test('renderSubagent: an unreadable log renders the header and empty sections', async () => {
  const root = await tmp();
  const log = path.join(root, 'agent-gone.jsonl');
  const out = await renderSubagent(log, info('gone', { status: 'running', endedAt: undefined, startedAt: undefined }));
  assert.equal(out, ['# Review the diff', '', 'general-purpose · running', '', '## Task', '', '## Tool calls', '', 'None.', '', '## Answer', '', 'Still running.', '', `Raw log: ${log}`, ''].join('\n'));
});

/** A temp sub-agent log of `lines` (objects, one JSON per line); returns its path. */
async function logOf(lines: object[]): Promise<string> {
  const log = path.join(await tmp(), 'agent-y.jsonl');
  await fs.writeFile(log, lines.map((l) => JSON.stringify(l)).join('\n'));
  return log;
}

const asst = (id: string, block: object) => ({ type: 'assistant', message: { id, role: 'assistant', content: [block] } });
const answerOf = (out: string) => out.split('\n## Answer\n\n')[1]!.split('\n\nRaw log: ')[0];
const PROMPT = { type: 'user', message: { content: 'Go' } };

test('renderSubagent: the answer is every text block of the last message, which Claude splits over lines sharing its id', async () => {
  const log = await logOf([
    PROMPT,
    asst('m1', { type: 'text', text: 'Earlier.' }),
    asst('m1', { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }),
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } },
    asst('m2', { type: 'thinking', thinking: 'hmm' }),
    asst('m2', { type: 'text', text: 'A' }),
    asst('m2', { type: 'text', text: 'B' }),
  ]);
  assert.equal(answerOf(await renderSubagent(log, info('y'))), 'A\n\nB');
});

test('renderSubagent: a done sub-agent whose last message calls a tool has no answer', async () => {
  const log = await logOf([
    PROMPT,
    asst('m1', { type: 'text', text: 'Looking.' }),
    asst('m2', { type: 'thinking', thinking: 'hmm' }),
    asst('m2', { type: 'tool_use', name: 'Read', input: { file_path: 'a' } }),
  ]);
  assert.equal(answerOf(await renderSubagent(log, info('y'))), 'None.');
});

test('renderSubagent: a running sub-agent is still running, whatever it last said', async () => {
  const log = await logOf([PROMPT, asst('m1', { type: 'text', text: 'Partial.' })]);
  assert.equal(answerOf(await renderSubagent(log, info('y', { status: 'running', endedAt: undefined }))), 'Still running.');
});

test('renderSubagent: assistant lines without an id are each their own message', async () => {
  const log = await logOf([
    PROMPT,
    { type: 'assistant', message: { content: [{ type: 'text', text: 'One.' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Two.' }] } },
  ]);
  assert.equal(answerOf(await renderSubagent(log, info('y'))), 'Two.');
});

test('endedSubagents: in an ended attempt a sub-agent its session never finished is unfinished; a done one stays done', () => {
  const subs = [info('a1'), info('a2', { status: 'running', endedAt: undefined })];
  assert.deepEqual(endedSubagents(subs, true), [info('a1'), info('a2', { status: 'unfinished', endedAt: undefined })]);
});

test('endedSubagents: in an attempt that has not ended every sub-agent keeps its status', () => {
  const subs = [info('a1'), info('a2', { status: 'running', endedAt: undefined })];
  assert.deepEqual(endedSubagents(subs, false), subs);
});

test('renderSubagent: an unfinished sub-agent says so in its header and gives the answer it last wrote', async () => {
  const log = await logOf([PROMPT, asst('m1', { type: 'text', text: 'Partial.' })]);
  const text = await renderSubagent(log, info('y', { name: 'y', type: '', status: 'unfinished', endedAt: undefined }));
  assert.ok(text.startsWith('# y\n\nunfinished · started 2026-11-30T10:01:00.000Z\n'), text);
  assert.equal(answerOf(text), 'Partial.');
});

test('renderSubagent: an unfinished sub-agent without an answer has none', async () => {
  const log = await logOf([PROMPT, asst('m1', { type: 'tool_use', name: 'Read', input: { file_path: 'a' } })]);
  assert.equal(answerOf(await renderSubagent(log, info('y', { status: 'unfinished', endedAt: undefined }))), 'None.');
});
