// Tests that never settle: run by tests/package.test.ts with pnpm test's flags, never by the suite's glob.
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

// A runtime poll loop under a fake sleep that resolves at once, waiting on a done.json nothing writes.
test('polls for a file that never appears', async () => {
  const sleep = async (_ms: number): Promise<void> => {};
  for (;;) {
    try {
      await fs.readFile(path.join(import.meta.dirname, 'never-written.json'), 'utf8');
      return;
    } catch {}
    await sleep(2000);
  }
});

// A wait whose live handle keeps the file's process running after the test is cancelled.
test('waits on a handle that never fires its answer', async () => {
  await new Promise(() => {
    setInterval(() => {}, 1000);
  });
});
