import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { roundLabel } from '../../src/runtime/task.ts';
import { collectOutputs } from '../../src/runtime/outcome.ts';
import { findingItems } from '../../src/util/sections.ts';

const agent = fileURLToPath(new URL('./fake-agent.ts', import.meta.url));

/** Runs the fake agent on a task whose header carries `label`, the way perc writes it, and returns its done.json, outputs and the keys perc collects from them. */
async function runAgent(
  behaviour: string,
  label: string,
): Promise<{ code: number; stderr: string; done: unknown; outputs: string[]; texts: Record<string, string>; collected: string[] }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-fake-agent-'));
  try {
    const outputs = path.join(dir, 'outputs');
    const doneFile = path.join(dir, 'done.json');
    const taskFile = path.join(dir, 'task.md');
    await fs.writeFile(
      taskFile,
      `# Percolator task: implement (implement, ${label})\n\n` +
        `## Outputs\n\nWrite each output as a Markdown file in ${outputs}, named <key>.md.\n\nRequired: summary.md\n\n` +
        `## When you finish\n\nWrite ${doneFile} last, as one JSON object.\n`,
    );
    const message = `Your task is in ${taskFile}. Read it and follow it exactly.`;
    const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(process.execPath, [agent, behaviour, message], { env: { ...process.env, FAKE_AGENT_DELAY_S: '0' } }, (err, _out, stderr) =>
        resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stderr }),
      );
    });
    const done = await fs.readFile(doneFile, 'utf8').then(JSON.parse, () => undefined);
    const files = await fs.readdir(outputs).catch(() => []);
    const texts: Record<string, string> = {};
    for (const f of files) texts[f] = await fs.readFile(path.join(outputs, f), 'utf8');
    const got = await collectOutputs(outputs, dir);
    const collected = 'outputs' in got ? Object.keys(got.outputs).sort() : [got.error];
    return { code, stderr, done, outputs: files, texts, collected };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('the fake agent reads a plain round header', async () => {
  const r = await runAgent('pass', roundLabel({ round: 2, maxRounds: 2, loops: [{ from: 'test', round: 2, maxRounds: 2, granted: 0 }] }));
  assert.equal(r.stderr, '');
  assert.deepEqual(r.done, { status: 'pass' });
  assert.deepEqual(r.outputs, ['summary.md']);
});

test('the fake agent reads the header of a round granted after the cap', async () => {
  const label = roundLabel({ round: 2, maxRounds: 2, loops: [{ from: 'test', round: 3, maxRounds: 2, granted: 1 }] });
  assert.equal(label, 'round 3 (1 granted after cap 2)');
  const r = await runAgent('pass', label);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.done, { status: 'pass' });
  assert.deepEqual(r.outputs, ['summary.md']);
});

test('the fake agent reads the header of nested loops', async () => {
  const label = roundLabel({
    round: 2,
    maxRounds: 2,
    loops: [
      { from: 'review', round: 2, maxRounds: 3, granted: 0 },
      { from: 'check', round: 2, maxRounds: 2, granted: 0 },
    ],
  });
  assert.equal(label, 'review round 2/3, check round 2/2');
  const r = await runAgent('pass', label);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.done, { status: 'pass' });
});

test('with nested loops the fake agent reads the outer loop round', async () => {
  const label = roundLabel({
    round: 2,
    maxRounds: 2,
    loops: [
      { from: 'review', round: 1, maxRounds: 3, granted: 0 },
      { from: 'check', round: 2, maxRounds: 2, granted: 0 },
    ],
  });
  assert.equal(label, 'review round 1/3, check round 2/2');
  const r = await runAgent('findings-once', label);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.done, { status: 'fail' });
  assert.deepEqual(r.outputs.sort(), ['findings.md', 'summary.md']);
});

test('the fake agent reads a header that names the attempt before the round', async () => {
  const r = await runAgent('findings-once', 'attempt 5, review round 1/3, check round 2/2');
  assert.equal(r.stderr, '');
  assert.deepEqual(r.done, { status: 'fail' });
  const plain = await runAgent('findings-once', 'attempt 4, round 2/3');
  assert.equal(plain.stderr, '');
  assert.deepEqual(plain.done, { status: 'pass' });
});

test('findings-none fails with a findings.md perc collects but with no items, so review reaches its cap with nothing to tick', async () => {
  const r = await runAgent('findings-none', 'round 1/1');
  assert.equal(r.stderr, '');
  assert.deepEqual(r.done, { status: 'fail' });
  assert.deepEqual(r.collected, ['findings', 'summary']);
  assert.deepEqual(findingItems(r.texts['findings.md']!), []);
});
