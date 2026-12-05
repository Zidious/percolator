# Plan — SAMPLE

Retry flaky `gh` calls with backoff.

## Steps

1. Add `retry()` to `src/tracker/gh.ts`: up to 3 attempts, 1s then 2s between them.
2. Retry only on 5xx and network errors; a 4xx surfaces at once.
3. Migrate the stored gate files to the new layout in one pass.
4. Rename the `--flag` option to `--retry`.

## Tests

- tests/tracker/gh.test.ts: the third failure surfaces the original error text.
