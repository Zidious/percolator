import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  defaultReply,
  gateItem,
  gateItems,
  presetFrom,
  presetReply,
  questionRecommendation,
  readItems,
  writeItems,
  itemsFile,
} from '../../src/tracker/gate-items.ts';
import type { GateItem } from '../../src/tracker/gate-items.ts';
import { DecisionSchema, earlierDecision } from '../../src/tracker/gate-store.ts';
import type { Decision } from '../../src/tracker/gate-store.ts';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'perc-items-'));
const rm = (d: string) => fs.rm(d, { recursive: true, force: true, maxRetries: 5 });

test('gateItem reads a tag from the heading and drops it from the label', () => {
  const a = gateItem('## Split the PR [agree]\n\nbody');
  assert.equal(a.tag, 'agree');
  assert.equal(a.label, 'Split the PR');
  assert.equal(a.id, 'Split');
  assert.equal(a.text, '## Split the PR [agree]\n\nbody');
  assert.equal(gateItem('## F3 Naming [Owner]').tag, 'owner');
  assert.equal(gateItem('## F3 Naming   [DISAGREE]').tag, 'disagree');
  const none = gateItem('## F3 Naming');
  assert.equal(none.tag, undefined);
  assert.equal(none.label, 'F3 Naming');
  assert.equal(none.id, 'F3');
});

test('gateItems splits on ## only; a ### only file stays one item', () => {
  assert.equal(gateItems('### One\n\nx\n\n### Two\n\ny\n').length, 1);
  const items = gateItems('## One\n\nx\n\n## Two [agree]\n\ny\n');
  assert.deepEqual(items.map((i) => i.label), ['One', 'Two']);
  assert.equal(items[1]!.tag, 'agree');
});

test('gateItem reads PR fields and both reply sections', () => {
  const i = gateItem(
    [
      '## F3 Rename it',
      '',
      'Author: @alice',
      'Comment: https://github.com/o/r/pull/1#discussion_r42',
      'Location: src/a.ts:12',
      '',
      '### Reply if fixed',
      'Done in {commit}.',
      '',
      '### Reply if declined',
      'Keeping it, because X.',
    ].join('\n'),
  );
  assert.equal(i.id, 'F3');
  assert.equal(i.author, 'alice');
  assert.equal(i.bot, undefined);
  assert.equal(i.link, 'https://github.com/o/r/pull/1#discussion_r42');
  assert.equal(i.location, 'src/a.ts:12');
  assert.deepEqual(i.reply, { fixed: 'Done in {commit}.', declined: 'Keeping it, because X.' });
});

test('gateItem marks a [bot] author', () => {
  const i = gateItem('## F1 x\n\nAuthor: @github-actions[bot]\n\n### Reply if fixed\nok');
  assert.equal(i.author, 'github-actions[bot]');
  assert.equal(i.bot, true);
  assert.equal(gateItem('## F1 x\n\nAuthor: @Renovate[BOT]').bot, true, 'whatever the case, as the panel reads it');
});

test('defaultReply picks the section for the tick state', () => {
  const link = 'https://github.com/o/r/pull/1#discussion_r1';
  const item: GateItem = { ...gateItem('## F1 x'), author: 'alice', link, reply: { fixed: 'yes', declined: 'no' } };
  assert.deepEqual(defaultReply(item, true), { text: 'yes', post: true });
  assert.deepEqual(defaultReply(item, false), { text: 'no', post: true });
  assert.deepEqual(defaultReply({ ...item, bot: true }, true), { text: 'yes', post: false });
  assert.deepEqual(defaultReply({ ...item, link: undefined }, true), { text: 'yes', post: false });
  assert.equal(defaultReply(gateItem('## F2 y'), true), undefined);
  assert.equal(defaultReply({ ...item, reply: { fixed: 'yes' } }, false), undefined);
});

test('questionRecommendation takes the text after the last Recommended:', () => {
  assert.equal(questionRecommendation('Which? Recommended: B.'), 'B.');
  assert.equal(questionRecommendation('a recommended: x\nrecommended:  y z  '), 'y z');
  assert.equal(questionRecommendation('No advice here'), undefined);
});

test('presetFrom matches by label, case-insensitively, and ignores numbers past the lists; a note ticks but is not pre-set (the redo answered it)', () => {
  const earlier = gateItems('## Alpha\n\n## Beta\n\n## Gamma\n');
  const decision: Decision = {
    decision: 'fix',
    agree: [1, 3, 9],
    notes: { '3': 'rename it', '9': 'ghost' },
    replies: { '1': { text: 'done', post: true } },
    by: 'o',
    via: 'local',
  };
  const now = gateItems('## gamma\n\n## Delta\n\n## ALPHA [agree]\n\n## Beta\n');
  assert.deepEqual(presetFrom(now, { items: earlier, decision }), {
    '1': { ticked: true },
    '3': { ticked: true, reply: { text: 'done', post: true } },
    '4': { ticked: false },
  });
});

test('presetFrom: an earlier reply left as its draft becomes the redo\'s new draft, so declining the item now gives the new declined draft', () => {
  const draft = (fixed: string, declined: string) => `\n\n### Reply if fixed\n\n${fixed}\n\n### Reply if declined\n\n${declined}\n`;
  const earlier = gateItems(`## Alpha${draft('Fixed v1.', 'Declined v1.')}\n## Beta${draft('Fixed b1.', 'Declined b1.')}`);
  const decision: Decision = {
    decision: 'fix',
    agree: [1, 2],
    notes: { '1': 'redo it' },
    replies: { '1': { text: 'Fixed v1.', post: false }, '2': { text: 'My own words.', post: true } },
    by: 'o',
    via: 'local',
  };
  // the redo kept both titles but rewrote Alpha's drafts
  const now = gateItems(`## Alpha${draft('Fixed v2.', 'Declined v2.')}\n## Beta${draft('Fixed b2.', 'Declined b2.')}`);
  const preset = presetFrom(now, { items: earlier, decision });
  assert.deepEqual(preset, {
    '1': { ticked: true, reply: { text: 'Fixed v2.', post: false } },
    '2': { ticked: true, reply: { text: 'My own words.', post: true } },
  });
  assert.deepEqual(presetReply(now[0]!, preset['1'], false), { text: 'Declined v2.', post: false });
  assert.deepEqual(presetReply(now[1]!, preset['2'], false), { text: 'My own words.', post: true });
});

test('readItems: missing is undefined, bad JSON is an error naming the file, good round-trips', async () => {
  const dir = await tmp();
  try {
    assert.equal(await readItems(dir), undefined);
    await fs.writeFile(itemsFile(dir), '{nope');
    await assert.rejects(readItems(dir), (e: Error) => {
      assert.match(e.message, new RegExp(`^Items file ${itemsFile(dir).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')} is invalid: .+; delete it and resume the run$`));
      return true;
    });
    const f = { source: 'outputs/x.md', items: gateItems('## One\n'), preset: { '1': { ticked: true } } };
    await writeItems(dir, f);
    assert.deepEqual(await readItems(dir), f);
  } finally {
    await rm(dir);
  }
});

test('DecisionSchema accepts a fix and refuses one without agree', () => {
  const ok = DecisionSchema.safeParse({ decision: 'fix', agree: [1, 2], by: 'o', via: 'local' });
  assert.equal(ok.success, true);
  const bad = DecisionSchema.safeParse({ decision: 'fix', by: 'o', via: 'local' });
  assert.equal(bad.success, false);
  const issue = bad.error!.issues[0]!;
  assert.deepEqual(issue.path, ['agree']);
  assert.equal(issue.message, 'a fix decision lists the ticked items');
  assert.equal(DecisionSchema.safeParse({ decision: 'approve', by: 'o', via: 'local' }).success, true);
});

test('earlierDecision stops at the newest earlier attempt that decided: a fix is returned, an approve or reject is not', async () => {
  const root = await tmp();
  try {
    const at = (n: number) => path.join(root, String(n));
    for (const n of [1, 2, 3, 4, 5]) await fs.mkdir(at(n));
    const d = (decision: string, extra = {}) => JSON.stringify({ decision, by: 'o', via: 'local', ...extra });
    await fs.writeFile(path.join(at(1), 'decision.json'), d('fix', { agree: [1] }));
    await fs.writeFile(path.join(at(2), 'decision.json'), d('fix', { agree: [2] }));
    await writeItems(at(2), { items: gateItems('## One\n\n## Two\n') });
    // attempt 3 escalated before anyone decided: it is skipped
    await writeItems(at(3), { items: gateItems('## One\n') });
    await fs.writeFile(path.join(at(4), 'decision.json'), d('fix', { agree: [9] }));
    const got = await earlierDecision(at(4));
    assert.deepEqual(got?.decision.agree, [2]);
    assert.equal(got?.items?.items.length, 2);
    assert.equal(await earlierDecision(at(1)), undefined);
    // a reject, or an approve, after the fix replaced that answer
    for (const later of ['reject', 'approve']) {
      await fs.writeFile(path.join(at(4), 'decision.json'), d(later, { via: 'comment', url: 'https://x/c' }));
      assert.equal(await earlierDecision(at(5)), undefined, later);
    }
  } finally {
    await rm(root);
  }
});

test('gateItem reads PR fields only before the reply sections', () => {
  const i = gateItem(
    [
      '## F4 x',
      '',
      'Comment: https://github.com/o/r/pull/1#discussion_r7',
      '',
      '### Reply if fixed',
      'Comment: https://example.com/not-the-field',
      'Author: @mallory',
      'Location: nowhere:1',
    ].join('\n'),
  );
  assert.equal(i.link, 'https://github.com/o/r/pull/1#discussion_r7');
  assert.equal(i.author, undefined);
  assert.equal(i.location, undefined);
  assert.equal(gateItem('## F5 y\n\n### Reply if fixed\nComment: https://x.y/z').link, undefined);
});

test('writeDecision refuses, by type, a fix without agree', async () => {
  const { writeDecision } = await import('../../src/tracker/gate-store.ts');
  // @ts-expect-error a fix decision must list the ticked items
  const bad = () => writeDecision('x', { decision: 'fix', by: 'o' });
  assert.equal(typeof bad, 'function');
});

test('gateItems reads "No findings." as no items', () => {
  for (const text of ['No findings.', 'no findings', '  No Findings.\n']) assert.deepEqual(gateItems(text), []);
  assert.deepEqual(gateItems('No findings. But one thing:\n\n## A').map((i) => i.label), ['A']);
});

test('gateItem drops trailing punctuation from the id', () => {
  assert.equal(gateItem('## F3: Rename it').id, 'F3');
  assert.equal(gateItem('## F4. Rename it').id, 'F4');
  assert.equal(gateItem('## 5) Rename it').id, '5');
  assert.equal(gateItem('## F6, F7 Rename them').id, 'F6');
  assert.equal(gateItem('## F3: Rename it').label, 'F3: Rename it');
});

test('gateItem takes the id from the heading without markdown emphasis', () => {
  assert.equal(gateItem('## **F1** Rename it').id, 'F1');
  assert.equal(gateItem('## `F2` Typo').id, 'F2');
  assert.equal(gateItem('## __F3__: Rename it').id, 'F3');
  assert.equal(gateItem('## **F4:** Rename it [agree]').id, 'F4');
  assert.equal(gateItem('## 5) Rename it').id, '5');
});

test('gateItems labels a numbered, bold findings file without the list marker or **', () => {
  const items = gateItems('1. **Missing test** [agree]\n   no test covers x\n2. __Rename__ the flag\n');
  assert.deepEqual(
    items.map((i) => ({ label: i.label, id: i.id, tag: i.tag })),
    [
      { label: 'Missing test', id: '1', tag: 'agree' },
      { label: 'Rename the flag', id: '2', tag: undefined },
    ],
  );
});
