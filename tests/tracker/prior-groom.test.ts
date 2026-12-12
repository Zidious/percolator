import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IssueComment } from '../../src/tracker/gh.ts';
import { renderGateComment } from '../../src/tracker/gate-comment.ts';
import type { GateComment } from '../../src/tracker/gate-comment.ts';
import { findPriorGroom, parseCommand } from '../../src/tracker/prior-groom.ts';

let n = 0;
const c = (author: string, body: string): IssueComment => ({
  id: n + 1,
  author,
  body,
  createdAt: '2026-01-01T00:00:00.000Z',
  url: `https://github.com/o/r/issues/2#issuecomment-${++n}`,
});

const gate = (run: string, text: string, round = 1, extra = '', step = 'approve-groom') =>
  [
    `<!-- percolator:gate run=${run} step=${step} round=${round} -->`,
    `**Percolator** needs approval to continue run \`${run}\` (step \`${step}\`).`,
    '',
    '### groomed_ticket',
    '',
    text,
    '',
    ...(extra === '' ? [] : [extra, '']),
    'Reply `/percolator approve` to continue, or `/percolator reject <what to change>` to send it back.',
    `Locally: \`perc approve ${run}\` or \`perc reject ${run} "<what to change>"\`.`,
    '',
  ].join('\n');

const edited = (run: string, text: string, extra: Partial<GateComment>) =>
  renderGateComment({ runId: run, stepId: 'approve-groom', round: 1, outputs: `### groomed_ticket

${text}`, rejected: [], ...extra });

const note = (run: string, round: number, decision: 'approve' | 'reject', by: string, step = 'approve-groom') =>
  `<!-- percolator:decision run=${run} step=${step} round=${round} decision=${decision} -->
${decision === 'approve' ? 'Approved' : 'Rejected'} locally by @${by} via \`perc ${decision}\`.
`;

test('no gate comment: no prior groom', () => {
  assert.equal(findPriorGroom([c('alice', 'hello'), c('bot', '/percolator approve')], ['bot']), undefined);
});

test('the latest groomed ticket without a decision is returned unapproved', () => {
  const first = c('bot', gate('r1', '# Old\n\nold text'));
  const second = c('bot', gate('r2', '# New\n\nnew text'));
  assert.deepEqual(findPriorGroom([first, c('alice', 'a remark'), second], ['bot']), {
    text: '# New\n\nnew text',
    gateUrl: second.url,
  });
});

test('an approver replying /percolator approve after it approves it', () => {
  const g = c('bot', gate('r1', 'the ticket'));
  const ok = c('Bot', '/percolator approve');
  assert.deepEqual(findPriorGroom([g, ok], ['bot']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'approve', by: 'Bot', url: ok.url },
  });
});

test('a non-approver, or a command before the gate comment, does not decide it', () => {
  const early = c('bot', '/percolator approve');
  const g = c('bot', gate('r1', 'the ticket'));
  assert.deepEqual(findPriorGroom([early, g, c('mallory', '/percolator approve')], ['bot']), {
    text: 'the ticket',
    gateUrl: g.url,
  });
});

test('the first command decides; a rejection carries its feedback', () => {
  const g = c('bot', gate('r1', 'the ticket'));
  const no = c('bot', '/percolator reject split it in two');
  assert.deepEqual(findPriorGroom([g, no, c('bot', '/percolator approve')], ['bot']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'reject', by: 'bot', url: no.url, feedback: 'split it in two' },
  });
});

test('a local decision note for the same run and round decides it, whoever approves', () => {
  const g = c('perc-bot', gate('r1', 'the ticket', 2));
  const other = c('perc-bot', note('r0', 2, 'reject', 'x'));
  const mine = c('perc-bot', note('r1', 2, 'approve', 'gabe'));
  assert.deepEqual(findPriorGroom([g, other, mine], ['alice']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'approve', by: 'gabe', url: mine.url },
  });
});

test('a decision after a newer gate comment belongs to the newer one', () => {
  const g1 = c('bot', gate('r1', 'one'));
  const g2 = c('bot', gate('r2', 'two'));
  assert.deepEqual(findPriorGroom([g1, g2, c('bot', '/percolator approve')], ['bot'])?.text, 'two');
});

test('the groomed ticket stops at the next output section', () => {
  const g = c('bot', gate('r1', 'the ticket', 1, '### notes\n\nsome notes'));
  assert.equal(findPriorGroom([g], ['bot'])?.text, 'the ticket');
});

test('a truncated groomed ticket is skipped', () => {
  const g = c('bot', gate('r1', 'the tick\n… (truncated; full text in steps/groom/1/outputs/groomed_ticket.md of run r1)'));
  assert.equal(findPriorGroom([g], ['bot']), undefined);
});

test('an edited comment approved in place is approved', () => {
  const g = c('bot', edited('r1', 'the ticket', { approvedBy: 'gabe', round: 2 }));
  assert.deepEqual(findPriorGroom([g], ['alice']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'approve', by: 'gabe', url: g.url },
  });
});

test('an edited comment whose current round was rejected carries that feedback', () => {
  const g = c('bot', edited('r1', 'the ticket', {
    round: 2,
    rejected: [{ round: 1, by: 'a', feedback: 'old' }, { round: 2, by: 'b', feedback: 'new' }],
  }));
  assert.deepEqual(findPriorGroom([g], ['bot']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'reject', by: 'b', url: g.url, feedback: 'new' },
  });
});

test('an undecided edited comment ignores later rejects but takes a later approve', () => {
  const g = c('bot', edited('r1', 'the ticket', {}));
  const ok = c('bot', '/percolator approve');
  assert.deepEqual(findPriorGroom([g, c('bot', '/percolator reject old'), ok], ['bot']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'approve', by: 'bot', url: ok.url },
  });
  assert.deepEqual(findPriorGroom([g, c('bot', '/percolator reject old')], ['bot']), { text: 'the ticket', gateUrl: g.url });
});

test('an old multi-comment run followed by an edited comment: the newest wins', () => {
  const old = c('bot', gate('r0', 'one'));
  const oldNote = c('bot', note('r0', 1, 'approve', 'x'));
  const g = c('bot', edited('r1', 'two', {}));
  assert.deepEqual(findPriorGroom([old, oldNote, g], ['bot']), { text: 'two', gateUrl: g.url });
});

test('an edited comment from any step that carries a groomed_ticket section is a groomed ticket', () => {
  const g = c('bot', edited('r1', 'the plan', { stepId: 'approve-plan' }));
  assert.deepEqual(findPriorGroom([g], ['bot']), { text: 'the plan', gateUrl: g.url });
});

test('an edited comment from a renamed gate carrying a groomed ticket is a prior groom', () => {
  const g = c('bot', edited('r1', 'x', { stepId: 'groom-ok', approvedBy: 'alice' }));
  assert.deepEqual(findPriorGroom([g], ['bot']), {
    text: 'x',
    gateUrl: g.url,
    decision: { decision: 'approve', by: 'alice', url: g.url },
  });
});

test('a legacy comment from a renamed gate, decided by its local note', () => {
  const g = c('bot', gate('r1', 'x', 1, '', 'groom-ok'));
  const n1 = c('bot', note('r1', 1, 'approve', 'bob', 'groom-ok'));
  assert.deepEqual(findPriorGroom([g, n1], ['alice']), {
    text: 'x',
    gateUrl: g.url,
    decision: { decision: 'approve', by: 'bob', url: n1.url },
  });
});

test('a note for another step does not decide a legacy groom gate', () => {
  const g = c('bot', gate('r1', 'x', 1, '', 'groom-ok'));
  const other = c('bot', note('r1', 1, 'approve', 'bob', 'approve-plan'));
  assert.deepEqual(findPriorGroom([g, other], ['alice']), { text: 'x', gateUrl: g.url });
});

test('a later gate comment without a groomed_ticket section keeps the earlier groom', () => {
  const g = c('bot', edited('r1', 'the ticket', { approvedBy: 'gabe' }));
  const plan = c('bot', renderGateComment({ runId: 'r1', stepId: 'approve-plan', round: 1, outputs: '### plan\n\nthe plan', rejected: [] }));
  assert.deepEqual(findPriorGroom([g, plan], ['bot']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'approve', by: 'gabe', url: g.url },
  });
});

test('a truncated ticket from a renamed gate hides an older groom', () => {
  const cut = 'the tick\n… (truncated; full text in steps/groom/1/outputs/groomed_ticket.md of run r1)';
  assert.equal(findPriorGroom([c('bot', gate('r0', 'old')), c('bot', edited('r1', cut, { stepId: 'groom-ok' }))], ['bot']), undefined);
});

test('a legacy decision note does not decide an edited comment', () => {
  const g = c('bot', edited('r1', 'x', {}));
  assert.deepEqual(findPriorGroom([g, c('bot', note('r1', 1, 'reject', 'z'))], ['bot']), { text: 'x', gateUrl: g.url });
});

test('a truncated edited ticket is skipped, and hides an older groom', () => {
  const cut = 'the tick\n… (truncated; full text in steps/groom/1/outputs/groomed_ticket.md of run r1)';
  assert.equal(findPriorGroom([c('bot', edited('r1', cut, {}))], ['bot']), undefined);
  assert.equal(findPriorGroom([c('bot', gate('r0', 'old')), c('bot', edited('r1', cut, {}))], ['bot']), undefined);
});

test('an approve from round 1 does not decide an edited comment now at a later round', () => {
  // round 1: alice rejects (the gate takes it), bob approves too late; the run dies waiting at round 2
  const g = c('bot', edited('r1', 'round two ticket', { round: 2, rejected: [{ round: 1, by: 'alice', feedback: 'x' }] }));
  const bob = c('bob', '/percolator approve');
  assert.deepEqual(findPriorGroom([g, c('alice', '/percolator reject x'), bob], ['alice', 'bob']), {
    text: 'round two ticket',
    gateUrl: g.url,
  });
  const unrejected = c('bot', edited('r1', 'round two ticket', { round: 2 }));
  assert.deepEqual(findPriorGroom([unrejected, c('bob', '/percolator approve')], ['bob']), {
    text: 'round two ticket',
    gateUrl: unrejected.url,
  });
});

test('an edited comment takes its groomed ticket from its outputs, not its rejection history', () => {
  const g = c('bot', renderGateComment({
    runId: 'r1',
    stepId: 'approve-groom',
    round: 1,
    outputs: '### other\n\nnot a ticket',
    rejected: [{ round: 1, by: 'a', feedback: 'x\n### groomed_ticket' }],
    approvedBy: 'gabe',
  }));
  assert.equal(findPriorGroom([g], ['gabe']), undefined);
});

test('parseCommand reads no decision in a fix: the groom gate has no items and refuses it', () => {
  assert.equal(parseCommand('/percolator fix 1, 3 7="x"\n\nmore'), undefined);
  assert.equal(parseCommand('/percolator fix 3=oops\nwhy'), undefined);
  assert.equal(parseCommand('/percolator fix'), undefined);
  assert.equal(parseCommand('/percolator fixit 1'), undefined);
  assert.deepEqual(parseCommand('/percolator reject too wide'), { decision: 'reject', feedback: 'too wide' });
});

test('a gate comment that recorded a fix counts as a reject with the fix as feedback', () => {
  const feedback = 'fix 1, 3\n3="shorter"\n\nkeep it short';
  const g = c('bot', edited('r1', 'the ticket', {
    items: [{ n: 1, label: 'A' }, { n: 2, label: 'B' }, { n: 3, label: 'C' }], ticked: 'back', backTo: 'groom',
    rejected: [{ round: 1, by: 'alice', feedback }],
  }));
  assert.deepEqual(findPriorGroom([g], ['bot']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'reject', by: 'alice', url: g.url, feedback },
  });
});

test('an edited comment approved in place by a fix that went on is approved', () => {
  const g = c('bot', edited('r1', 'the ticket', { approvedBy: 'gabe', approved: '1 of 3 items go on.', round: 2 }));
  assert.deepEqual(findPriorGroom([g], ['alice']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'approve', by: 'gabe', url: g.url },
  });
});

test('a command naming another run does not decide this groomed ticket; one naming its run does', () => {
  const g = c('bot', gate('t2-20261204-042211-d6f4', 'the ticket'));
  const other = c('bot', '/percolator approve t2-20261204-042211-aaaa');
  assert.deepEqual(findPriorGroom([g, other], ['bot']), { text: 'the ticket', gateUrl: g.url });
  const mine = c('bot', '/percolator reject t2-20261204-042211-d6f4 split it');
  assert.deepEqual(findPriorGroom([g, other, mine], ['bot']), {
    text: 'the ticket',
    gateUrl: g.url,
    decision: { decision: 'reject', by: 'bot', url: mine.url, feedback: 'split it' },
  });
});

test('a groomed ticket in a comment naming its run in the reply line is found', () => {
  const g = c('bot', edited('r1', 'the ticket', {}));
  assert.match(g.body, /Reply `\/percolator approve r1`/);
  assert.equal(findPriorGroom([g], ['bot'])?.text, 'the ticket');
});
