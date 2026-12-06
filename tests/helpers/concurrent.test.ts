import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { CONCURRENCY, concurrentTests } from './concurrent.ts';

const suite = concurrentTests('concurrentTests');
const N = 3;
let started = 0;
let allStarted!: () => void;
const together = new Promise<void>((resolve) => (allStarted = resolve));
for (let i = 0; i < N; i++) {
  suite.test(`test ${i} waits until all ${N} have started`, async () => {
    if (++started === N) allStarted();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`only ${started} of ${N} started: they ran one at a time`)), 2000)));
    try {
      await Promise.race([together, late]);
    } finally {
      clearTimeout(timer);
    }
  });
}
suite.end();

const capped = concurrentTests('concurrentTests cap');
let inFlight = 0;
let peak = 0;
for (let i = 0; i < CONCURRENCY + 4; i++) {
  capped.test(`capped test ${i}`, async () => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 50));
    inFlight--;
  });
}
capped.end();

test(`at most ${CONCURRENCY} tests of a suite run at once`, () => {
  assert.equal(peak, CONCURRENCY);
});

test('a test registered after end() is refused, naming the suite', () => {
  assert.throws(() => suite.test('late', () => {}), { message: 'concurrentTests: test "late" is registered after end(); register every test before calling end()' });
  assert.throws(() => suite.end(), { message: 'concurrentTests: end() is called twice' });
});

test('a file that never calls end() fails, naming the suite', () => {
  const fixture = path.resolve(import.meta.dirname, '..', 'fixtures', 'concurrent', 'no-end.ts');
  // without NODE_TEST_CONTEXT, which would make the child report to this runner instead of printing
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const r = spawnSync(process.execPath, ['--test', fixture], { encoding: 'utf8', env });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /no end: call end\(\) after the last test, or its tests never run/);
});
