import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import type { spawn as spawnFn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, test } from 'node:test';
import { promisify } from 'node:util';
import { main } from '../../src/cli.ts';
import { capture, captureArgs } from '../../src/run/capture.ts';
import { UsageError } from '../../src/util/errors.ts';

const execFileP = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..', '..');

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true, maxRetries: 5 });
});

async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-capture-'));
  dirs.push(d);
  return d;
}

/** A spawn that records its call and whose child writes `chunks` to stdout, then exits with `code`. */
function fakeSpawn(chunks: string[], code: number) {
  const calls: { program: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
  const spawn = ((program: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ program, args, options });
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    setImmediate(() => {
      for (const c of chunks) child.stdout.write(c);
      child.stdout.end();
      child.stdout.on('end', () => child.emit('close', code, null));
      child.stdout.resume();
    });
    return child;
  }) as unknown as typeof spawnFn;
  return { spawn, calls };
}

/** A stdout that keeps what is written to it. */
function sink() {
  const seen: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      seen.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { stream, seen };
}

test('capture writes stdout to the file and echoes it', async () => {
  const dir = await tmp();
  const out = path.join(dir, 'o.md');
  const { spawn } = fakeSpawn(['2', '\r\n'], 0);
  const s = sink();
  assert.equal(await capture(out, ['gh', 'pr', 'view'], { spawn, stdout: s.stream }), 0);
  assert.equal(await fs.readFile(out, 'utf8'), '2\r\n');
  assert.equal(s.seen.join(''), '2\r\n');
});

test("capture returns the program's exit code", async () => {
  const dir = await tmp();
  const out = path.join(dir, 'o.md');
  const { spawn, calls } = fakeSpawn(['nope\n'], 3);
  assert.equal(await capture(out, ['gh', 'pr', 'view', 'owner/r#12 x=y'], { spawn, stdout: sink().stream }), 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.program, 'gh');
  assert.deepEqual(calls[0]!.args, ['pr', 'view', 'owner/r#12 x=y']);
  assert.equal(calls[0]!.options['shell'], false);
  assert.equal(await fs.readFile(out, 'utf8'), 'nope\n');
});

test('capture refuses a missing --', () => {
  const expected = { name: 'UsageError', message: 'capture needs: capture <out-file> -- <program> [args...]' };
  assert.throws(() => captureArgs(['o.md', 'gh', 'pr']), (err) => err instanceof UsageError && err.message === expected.message);
  assert.throws(() => captureArgs(['o.md', '--']), (err) => err instanceof UsageError && err.message === expected.message);
  assert.throws(() => captureArgs([]), (err) => err instanceof UsageError && err.message === expected.message);
  assert.deepEqual(captureArgs(['o.md', '--', 'gh', '--web']), { outFile: 'o.md', argv: ['gh', '--web'] });
});

test('perc capture without -- is a usage error', async () => {
  const err: string[] = [];
  const code = await main(['capture', 'o.md', 'gh'], { stdout: () => {}, stderr: (s) => err.push(s) });
  assert.equal(code, 2);
  assert.ok(err.join('').startsWith('capture needs: capture <out-file> -- <program> [args...]\n\nusage: perc'));
});

test('end-to-end: perc capture runs node without a shell and saves its stdout', async () => {
  const dir = await tmp();
  const out = path.join(dir, 'o.md');
  const { stdout } = await execFileP(
    process.execPath,
    ['src/cli.ts', 'capture', out, '--', process.execPath, '-e', String.raw`process.stdout.write('2\r\n')`],
    { cwd: root },
  );
  assert.equal(stdout, '2\r\n');
  assert.equal(await fs.readFile(out, 'utf8'), '2\r\n');
});

test('a program that cannot start says what to check', async () => {
  const dir = await tmp();
  const spawn = (() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    setImmediate(() => child.emit('error', new Error('spawn nope ENOENT')));
    return child;
  }) as unknown as typeof spawnFn;
  await assert.rejects(capture(path.join(dir, 'o.md'), ['nope'], { spawn, stdout: sink().stream }), {
    message: 'capture: cannot run "nope": spawn nope ENOENT; check it is installed and on PATH (on Windows, a real .exe, not a .cmd shim)',
  });
});
