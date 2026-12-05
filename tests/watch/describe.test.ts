import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Trigger } from '../../src/config/schema.ts';
import { triggerEntry, triggerText } from '../../src/watch/describe.ts';
import { triggerId } from '../../src/watch/poll.ts';

const cases: [Trigger, string][] = [
  [{ label: 'triage' }, 'issues labelled triage'],
  [{ pr_opened: true }, 'PRs opened'],
  [{ pr_opened: { not_author: ['alice', 'bob'] } }, 'PRs opened (not alice, bob)'],
  [{ pr_opened: {} }, 'PRs opened'],
  [{ dependabot: true }, 'Dependabot PRs'],
  [{ stack: true }, 'stacked PRs of its runs'],
  [{ check_failed: { branch: 'main' } }, 'failed checks on main'],
  [{ check_failed: { branch: 'main', workflow: 'ci.yml' } }, 'failed checks on main (ci.yml)'],
  [{ schedule: '0 6 * * *' }, 'every day at 06:00'],
  [{ schedule: '0 6 * * 1-5', timezone: 'Europe/London' }, 'weekdays at 06:00 Europe/London'],
  [{ schedule: '30 9 * * 1' }, 'Mondays at 09:30'],
  [{ schedule: '0 9 * * 0' }, 'Sundays at 09:00'],
  [{ schedule: '0 9 * * 7' }, 'Sundays at 09:00'],
  [{ schedule: '0 9 * * 6' }, 'Saturdays at 09:00'],
  [{ schedule: '*/15 * * * *' }, 'schedule */15 * * * *'],
  [{ schedule: '0 6,18 * * *' }, 'schedule 0 6,18 * * *'],
  [{ schedule: '0 6 1 * *', timezone: 'UTC' }, 'schedule 0 6 1 * * UTC'],
];

for (const [t, text] of cases) {
  test(`triggerText reads ${JSON.stringify(t)} as "${text}"`, () => {
    assert.equal(triggerText(t), text);
  });
}

test('triggerEntry gives a schedule its next time, in its zone', () => {
  const t: Trigger = { schedule: '0 6 * * 1-5', timezone: 'Europe/London' };
  assert.deepEqual(triggerEntry(t, new Date('2026-11-28T10:00:00Z')), {
    id: triggerId(t),
    kind: 'schedule',
    text: 'weekdays at 06:00 Europe/London',
    next: '2026-11-30T06:00:00.000Z',
    nextText: 'Mon 30 Nov 06:00',
  });
});

test('triggerEntry on a label trigger has no next time', () => {
  const t: Trigger = { label: 'triage' };
  assert.deepEqual(triggerEntry(t, new Date('2026-11-28T10:00:00Z')), {
    id: triggerId(t),
    kind: 'label',
    text: 'issues labelled triage',
  });
});
