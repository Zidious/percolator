import type { Trigger } from '../config/schema.ts';
import { onTrigger, triggerKind } from '../config/triggers.ts';
import type { TriggerKind } from '../config/triggers.ts';
import { nextTick, parseCron, wallText } from '../util/cron.ts';
import { triggerId } from './poll.ts';

/** A trigger as `perc pipelines --json` lists it: plain words, and a schedule's next time. */
export type TriggerEntry = { id: string; kind: TriggerKind; text: string; next?: string; nextText?: string };

const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];

function scheduleText(expr: string): string {
  const f = expr.trim().split(/\s+/);
  if (f.length === 5 && /^\d+$/.test(f[0]) && /^\d+$/.test(f[1]) && f[2] === '*' && f[3] === '*') {
    const at = `${f[1].padStart(2, '0')}:${f[0].padStart(2, '0')}`;
    if (f[4] === '*') return `every day at ${at}`;
    if (f[4] === '1-5') return `weekdays at ${at}`;
    if (/^[0-7]$/.test(f[4])) return `${DAYS[Number(f[4])]} at ${at}`;
  }
  return `schedule ${f.join(' ')}`;
}

/** A trigger in plain words, without backticks (the panel draws plain text). */
export function triggerText(t: Trigger): string {
  return onTrigger(t, {
    schedule: (s) => scheduleText(s.schedule) + (s.timezone ? ` ${s.timezone}` : ''),
    label: (l) => `issues labelled ${l.label}`,
    pr_opened: (p) => {
      const skip = p.pr_opened === true ? [] : (p.pr_opened.not_author ?? []);
      return skip.length > 0 ? `PRs opened (not ${skip.join(', ')})` : 'PRs opened';
    },
    dependabot: () => 'Dependabot PRs',
    stack: () => 'stacked PRs of its runs',
    check_failed: (c) => `failed checks on ${c.check_failed.branch}${c.check_failed.workflow ? ` (${c.check_failed.workflow})` : ''}`,
  });
}

/** `t` as listed at `now`; a schedule with a next tick within a year gets `next` and `nextText` (a broken one none). */
export function triggerEntry(t: Trigger, now: Date): TriggerEntry {
  const entry: TriggerEntry = { id: triggerId(t), kind: triggerKind(t), text: triggerText(t) };
  if ('schedule' in t) {
    let n: ReturnType<typeof nextTick>;
    try {
      n = nextTick(parseCron(t.schedule), now, t.timezone);
    } catch {
      // a bad expression or time zone: the pipeline's validation error says so, and it has no next time
    }
    if (n) {
      entry.next = n.at.toISOString();
      entry.nextText = wallText(n.wall);
    }
  }
  return entry;
}
