import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listSubagents } from '../../src/run/subagents.ts';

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
  assert.deepEqual(list.map((s) => s.id), ['a1', 'a2', 'a3']);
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
