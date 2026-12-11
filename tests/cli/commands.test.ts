import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, USAGE } from '../../src/cli.ts';

test('COMMANDS lists every perc command, in the order the help shows them', () => {
  assert.deepEqual(
    COMMANDS.map((c) => c.name),
    ['init', 'validate', 'config', 'schema', 'skill', 'pipelines', 'watch', 'run', 'resume', 'answer', 'status', 'subagent', 'approve', 'stack', 'reject', 'clean', 'delete', 'herdr', 'drive', 'capture'],
  );
});

test('the help is built from COMMANDS: each usage line, then its description lines indented', () => {
  for (const c of COMMANDS) {
    if (c.usage === undefined) continue;
    const [first, ...rest] = c.usage;
    assert.ok(USAGE.includes([`  ${first}`, ...rest.map((l) => `      ${l}`)].join('\n')), c.name);
  }
  assert.ok(USAGE.includes("\n  subagent <run-id> <agent-id>\n      write a readable view of one of a run's sub-agents and print its path\n"));
  assert.ok(USAGE.startsWith('usage: perc <command> [options]\n\ncommands:\n'));
  assert.ok(USAGE.endsWith("\noptions:\n  -h, --help     show this help\n      --version  print perc's version\n"));
});
