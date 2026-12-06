import { after, describe, test as nodeTest } from 'node:test';
import type { TestContext } from 'node:test';

type TestFn = (t: TestContext) => void | Promise<void>;

/**
 * Top-level tests of a file run one at a time. For a git-heavy file whose tests are independent (AGENTS.md), register them with
 * `test` here and call `end()` after the last one: it declares them in one `describe(name, { concurrency: true })`, so the
 * file's tests need no extra nesting. A test that touches global state (`process.env`) stays a plain `node:test` test,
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
      describe(name, { concurrency: true }, () => {
        for (const [title, fn] of tests) nodeTest(title, fn);
      });
    },
  };
}
