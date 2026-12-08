import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardColumns, columnKey, findColumn, planMove } from '../../src/tracker/board.ts';
import type { BoardCard } from '../../src/tracker/gh.ts';
import { boardCard } from '../helpers/fake-gh.ts';

const COLUMNS = ['Todo', 'In Progress', 'Needs input', 'Has PR', 'Done'];
const card = (at?: string, columns: string[] = COLUMNS): BoardCard => boardCard({ id: 'P1', title: 'Board', columns, at });

test('columnKey ignores case, punctuation and emoji', () => {
  assert.equal(columnKey('🚧 In-Progress!'), 'inprogress');
  assert.equal(columnKey('in progress'), 'inprogress');
});

test('findColumn prefers Status and tries wanted names in order', () => {
  const stage = boardCard({ id: 'P1', title: 'B', columns: ['Doing', 'Done'], field: 'Stage' });
  const status = boardCard({ id: 'P1', title: 'B', columns: ['Todo', 'In Progress'], field: 'Status' });
  const both: BoardCard = { ...stage, fields: [...stage.fields.map((f) => ({ ...f, id: 'stage' })), ...status.fields] };
  const col = findColumn(both, ['WIP', 'Doing', 'In Progress']);
  assert.equal(col?.fieldName, 'Status');
  assert.equal(col?.name, 'In Progress');
  assert.equal(col?.index, 1);
  const order = findColumn(status, ['In Progress', 'Todo']);
  assert.equal(order?.name, 'In Progress');
});

test('findColumn falls back to another single-select field', () => {
  const c = boardCard({ id: 'P1', title: 'B', columns: ['Todo', 'WIP'], field: 'Stage' });
  const col = findColumn(c, ['In Progress', 'Doing', 'WIP']);
  assert.equal(col?.fieldName, 'Stage');
  assert.equal(col?.name, 'WIP');
  assert.equal(col?.index, 1);
  assert.equal(col?.optionId, 'P1:WIP');
});

test('planMove started moves a Todo card to In Progress', () => {
  const p = planMove(card('Todo'), {}, 'started');
  assert.equal(p.kind, 'move');
  assert.equal(p.kind === 'move' && p.to.name, 'In Progress');
  assert.equal(p.kind === 'move' && p.current, 'Todo');
});

test('planMove started moves an unset card to In Progress', () => {
  const p = planMove(card(), {}, 'started');
  assert.equal(p.kind, 'move');
  assert.equal(p.kind === 'move' && p.current, null);
});

test('planMove never moves a card backwards', () => {
  assert.deepEqual(planMove(card('Has PR'), {}, 'started'), { kind: 'stay', current: 'Has PR' });
});

test('planMove pr_opened on a card already in Has PR stays', () => {
  assert.deepEqual(planMove(card('Has PR'), {}, 'pr_opened'), { kind: 'stay', current: 'Has PR' });
});

test('planMove keeps a card in a final column', () => {
  const cols = ['Todo', 'In Progress', 'Has PR', 'Released', 'Shipped'];
  const b = { merged: 'Shipped' };
  assert.deepEqual(planMove(card('Released', cols), b, 'pr_opened'), { kind: 'stay', current: 'Released' });
  assert.deepEqual(planMove(card('Released', cols), b, 'merged'), { kind: 'stay', current: 'Released' });
  for (const e of ['started', 'pr_opened', 'merged'] as const) {
    assert.deepEqual(planMove(card('Shipped', cols), b, e), { kind: 'stay', current: 'Shipped' });
  }
});

test('planMove reports a missing column with the names looked for', () => {
  const cols = ['Todo', 'In Progress', 'Done'];
  assert.deepEqual(planMove(card('Todo', cols), {}, 'pr_opened'), { kind: 'missing', wanted: ['Has PR', 'In review', 'Code review'] });
  assert.deepEqual(planMove(card('Todo', cols), { pr_opened: 'Ready' }, 'pr_opened'), { kind: 'missing', wanted: ['Ready'] });
});

test('planMove waiting moves a card at or before started', () => {
  const b = { waiting: 'Needs input' };
  const a = planMove(card('In Progress'), b, 'waiting');
  assert.equal(a.kind, 'move');
  assert.equal(a.kind === 'move' && a.to.name, 'Needs input');
  assert.equal(planMove(card('Todo'), b, 'waiting').kind, 'move');
});

test('planMove waiting leaves a card past started', () => {
  assert.deepEqual(planMove(card('Has PR'), { waiting: 'Needs input' }, 'waiting'), { kind: 'stay', current: 'Has PR' });
});

test('planMove waiting with no started column', () => {
  const c = card('Todo', ['Todo', 'Needs input', 'Has PR']);
  assert.deepEqual(planMove(c, { waiting: 'Needs input' }, 'waiting'), { kind: 'no-started' });
});

test('planMove waiting without waiting set is missing with no names', () => {
  assert.deepEqual(planMove(card('Todo'), {}, 'waiting'), { kind: 'missing', wanted: [] });
});

test('planMove waiting on a card already in the waiting column stays', () => {
  assert.deepEqual(planMove(card('Needs input'), { waiting: 'Needs input' }, 'waiting'), { kind: 'stay', current: 'Needs input' });
});

test('planMove started brings a marked card back from waiting', () => {
  const p = planMove(card('Needs input'), { waiting: 'Needs input' }, 'started', { waitingOption: 'P1:Needs input' });
  assert.equal(p.kind, 'move');
  assert.equal(p.kind === 'move' && p.to.name, 'In Progress');
  assert.equal(p.kind === 'move' && p.current, 'Needs input');
});

test('planMove started does not bring back a card the owner moved', () => {
  const o = { waitingOption: 'P1:Needs input' };
  const fwd = planMove(card('Todo'), {}, 'started', o);
  assert.equal(fwd.kind, 'move');
  assert.equal(fwd.kind === 'move' && fwd.to.name, 'In Progress');
  assert.deepEqual(planMove(card('Has PR'), {}, 'started', o), { kind: 'stay', current: 'Has PR' });
});

test('planMove started brings a marked card back in the field it waited in', () => {
  const status = boardCard({ id: 'P1', title: 'B', columns: ['Todo', 'In Progress', 'Has PR'], at: 'Todo' });
  const stage = boardCard({ id: 'P1', title: 'B', columns: ['WIP', 'Needs input'], field: 'Stage', at: 'Needs input' });
  const c: BoardCard = {
    ...status,
    fields: [...status.fields, ...stage.fields.map((f) => ({ ...f, id: 'stage' }))],
    values: { ...status.values, stage: 'P1:Needs input' },
  };
  const p = planMove(c, { waiting: 'Needs input' }, 'started', { waitingOption: 'P1:Needs input' });
  assert.equal(p.kind, 'move');
  assert.equal(p.kind === 'move' && p.to.fieldName, 'Stage');
  assert.equal(p.kind === 'move' && p.to.name, 'WIP');
  assert.equal(p.kind === 'move' && p.current, 'Needs input');
});

test('planMove keeps a card in merged\'s column in a field other than Status', () => {
  const status = boardCard({ id: 'P1', title: 'B', columns: ['Todo', 'Review'], at: 'Todo' });
  const stage = boardCard({ id: 'P1', title: 'B', columns: ['Todo', 'Doing', 'Shipped'], field: 'Stage', at: 'Shipped' });
  const c: BoardCard = {
    ...status,
    fields: [...status.fields, ...stage.fields.map((f) => ({ ...f, id: 'stage' }))],
    values: { ...status.values, stage: 'P1:Shipped' },
  };
  assert.deepEqual(planMove(c, { merged: 'Shipped' }, 'started'), { kind: 'stay', current: 'Shipped' });
});

test('planMove with the waiting column after the PR column', () => {
  const cols = ['Todo', 'In Progress', 'Has PR', 'Needs input', 'Done'];
  const b = { waiting: 'Needs input' };
  const m = planMove(card('In Progress', cols), b, 'waiting');
  assert.equal(m.kind === 'move' && m.to.name, 'Needs input');
  assert.deepEqual(planMove(card('Has PR', cols), b, 'waiting'), { kind: 'stay', current: 'Has PR' });
  const back = planMove(card('Needs input', cols), b, 'started', { waitingOption: 'P1:Needs input' });
  assert.equal(back.kind === 'move' && back.to.name, 'In Progress');
});

test('boardColumns lists common names and explicit columns', () => {
  assert.deepEqual(boardColumns({}), {
    started: ['In Progress', 'Doing', 'WIP'],
    pr_opened: ['Has PR', 'In review', 'Code review'],
    merged: ['Done', 'Closed', 'Released'],
  });
  const b = boardColumns({ waiting: 'Needs input', merged: 'Shipped' });
  assert.equal(b.waiting, 'Needs input');
  assert.equal(b.merged, 'Shipped');
});

test('findColumn matches an emoji-only column by its name', () => {
  const c = card(undefined, ['🚧', '👀', '✅']);
  assert.equal(findColumn(c, ['👀'])?.name, '👀');
  assert.equal(findColumn(c, ['—']), undefined);
  assert.equal(findColumn(card(undefined, ['🏗 In progress']), ['In Progress'])?.name, '🏗 In progress');
});

test('planMove waiting moves to an emoji-only waiting column', () => {
  const c = card('In Progress', ['Todo', 'In Progress', '🚧', '👀', 'Done']);
  const p = planMove(c, { waiting: '👀' }, 'waiting');
  assert.equal(p.kind === 'move' && p.to.name, '👀');
});

test('planMove keeps a Done card when the wanted column is missing', () => {
  assert.deepEqual(planMove(card('Done', ['Todo', 'Done']), {}, 'started'), { kind: 'stay', current: 'Done' });
});

test('planMove keeps a card that is final in another field', () => {
  const status = boardCard({ id: 'P1', title: 'B', columns: ['Todo', 'Done'], at: 'Done' });
  const stage = boardCard({ id: 'P1', title: 'B', columns: ['Doing', 'Review'], field: 'Stage' });
  const c: BoardCard = { ...status, fields: [...status.fields, ...stage.fields.map((f) => ({ ...f, id: 'stage' }))] };
  for (const e of ['started', 'pr_opened'] as const) {
    assert.deepEqual(planMove(c, {}, e), { kind: 'stay', current: 'Done' });
  }
  const shipped = boardCard({ id: 'P1', title: 'B', columns: ['Todo', 'Shipped'], at: 'Shipped' });
  const s: BoardCard = { ...shipped, fields: [...shipped.fields, ...stage.fields.map((f) => ({ ...f, id: 'stage' }))] };
  assert.deepEqual(planMove(s, { merged: 'Shipped' }, 'started'), { kind: 'stay', current: 'Shipped' });
});

test('planMove ignores a Done option in a side field that is neither Status nor the target', () => {
  const status = boardCard({ id: 'P1', title: 'B', columns: ['Todo', 'In Progress', 'In review', 'Done'], at: 'Todo' });
  const design = boardCard({ id: 'P1', title: 'B', columns: ['Todo', 'Done'], field: 'Design', at: 'Done' });
  const c: BoardCard = {
    ...status,
    fields: [...status.fields, ...design.fields.map((f) => ({ ...f, id: 'design' }))],
    values: { ...status.values, design: 'P1:Done' },
  };
  const want = { started: 'In Progress', pr_opened: 'In review', merged: 'Done' } as const;
  for (const e of ['started', 'pr_opened', 'merged'] as const) {
    const p = planMove(c, {}, e);
    assert.equal(p.kind, 'move', e);
    assert.equal(p.kind === 'move' && p.to.fieldName, 'Status');
    assert.equal(p.kind === 'move' && p.to.name, want[e]);
  }
});

test('findColumn matches an emoji with and without a variation selector', () => {
  const c = card(undefined, ['Todo', '⏸️', 'Done']);
  assert.equal(findColumn(c, ['⏸'])?.name, '⏸️');
  assert.equal(findColumn(card(undefined, ['⏸']), ['⏸︎'])?.name, '⏸');
});
