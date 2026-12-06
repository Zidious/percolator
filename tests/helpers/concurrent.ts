import { after, describe, test as nodeTest } from 'node:test';
import type { TestContext } from 'node:test';

/**
 * How many tests of a suite run at once. `concurrency: true` has no limit: a file's 130 tests would all start together and
 * queue on libuv's thread pool and the runner's CPUs, so a test with a wall-clock limit could fail from the others' load.
 */
export const CONCURRENCY = 8;

type TestFn = (t: TestContext) => void | Promise<void>;

/**
 * Top-level tests of a file run one at a time. For a git-heavy file whose tests are independent (AGENTS.md), register them with
 * `test` here and call `end()` after the last one: it declares them in one `describe(name, { concurrency: CONCURRENCY })`, so the
 * file's tests need no extra nesting. A test that touches global state (`process.env`, a mock on a shared module object) stays a plain `node:test` test,
 * which never overlaps the suite. A file that never calls `end()` fails.
 */
export function concurrentTests(name: string): { test(name: string, fn: TestFn): void; end(): void } {
  const tests: [string, TestFn][] = [];
  let ended = false;
  after(() => {
    if (!ended) throw new Error(`${name}: call end() after the last test, or its tests never run`);
  });
  return {
    test(title, fn) {
      if (ended) throw new Error(`${name}: test "${title}" is registered after end(); register every test before calling end()`);
      tests.push([title, fn]);
    },
    end() {
      if (ended) throw new Error(`${name}: end() is called twice`);
      ended = true;
      describe(name, { concurrency: CONCURRENCY }, () => {
        for (const [title, fn] of tests) nodeTest(title, fn);
      });
    },
  };
}
