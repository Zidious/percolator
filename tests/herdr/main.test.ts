import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { deleteView, watchBanner } from '../../herdr/mods/percolator/model.js';

// main.js imports Herdr's host modules, which only exist inside the app: stand them in with exports that call the
// test's fake in `fakes` (by name, `InputState.new` for a static) when it set one, and do nothing otherwise.
const fakes: Record<string, (...a: any[]) => any> = {};
(globalThis as any).hostFakes = fakes;
const HOST: Record<string, string[]> = {
  'gpui-kit': ['div', 'View', 'svg'],
  'gpui-base': ['v_flex', 'h_flex', 'InputState', 'ScrollHandle', 'Scrollbar', 'TextareaState', 'Input', 'Textarea', 'TextView', 'Popover', 'Collapsible'],
  herdr: [
    'checking', 'closeOverlay', 'exec', 'layout', 'nextCommand', 'openOverlay', 'pickFolder', 'props', 'readTextFile', 'run',
    'setShared', 'settings', 'shared', 'spaces', 'terminals', 'theme', 'appHome', 'home', 'watchFolder', 'agents', 'panes',
  ],
};
registerHooks({
  resolve: (specifier, context, next) => (specifier in HOST ? { url: `host:${specifier}`, shortCircuit: true } : next(specifier, context)),
  load: (url, context, next) => {
    if (!url.startsWith('host:')) return next(url, context);
    const names = HOST[url.slice('host:'.length)] ?? [];
    const call = (n: string) => `(...a) => globalThis.hostFakes['${n}']?.(...a)`;
    const source = names
      .map((n) => (n === 'View' ? 'export class View {}' : `export const ${n} = Object.assign(${call(n)}, { new: ${call(`${n}.new`)} });`))
      .join('\n');
    return { format: 'module', source, shortCircuit: true };
  },
});
const MAIN: string = '../../herdr/mods/percolator/main.js'; // untyped: the panel's view has no .d.ts
const { default: Percolator } = await import(MAIN);
const STARTPICKER: string = '../../herdr/mods/percolator/startpicker.js'; // untyped too
const { StartPicker } = await import(STARTPICKER);

/** A panel (`v`, with `panel`'s fields) and its start picker (`p`, with `picker`'s), built without their hosts. */
function pickerOn(panel: Record<string, unknown>, picker: Record<string, unknown> = {}) {
  const v = Object.assign(Object.create(Percolator.prototype), panel);
  const p = Object.assign(Object.create(StartPicker.prototype), { panel: v, start: null, pipes: {}, tops: {}, inputs: {} }, picker);
  v.picker = p;
  return { v, p };
}

/** A panel with one run on `repo` whose pipelines are already listed, and a cx that counts redraws. */
function panelWithListedPipelines() {
  const repo = 'C:/src/app';
  const { p } = pickerOn(
    { runs: [{ id: 'r1', repo, createdAt: '2026-11-23T00:00:00Z' }], typing: false, handle: { focus() {} } },
    { pipes: { [repo]: { ok: true, data: { pipelines: [{ name: 'feature', inputs: [] }] } } }, ticketInput: { set_value() {} } },
  );
  const cx = { redraws: 0, notify() { this.redraws++; }, spawn() { throw new Error('the pipelines are listed: nothing to fetch'); } };
  return { p, cx };
}

test('+ New run opened again after closing it redraws the picker when the pipelines are already listed', () => {
  const { p, cx } = panelWithListedPipelines();
  p.openStart(cx);
  p.openStart(cx); // the same button closes it
  assert.equal(p.start, null);
  const before = cx.redraws;
  p.openStart(cx);
  assert.equal(p.start?.mode, 'new');
  assert.ok(cx.redraws > before, 'reopening the picker must redraw the panel');
});

test("the panel's open spaces sit where their first terminal is now, not where the space was made", () => {
  const { v } = pickerOn({ conn: 'perc' });
  fakes.spaces = () => [{ ...toSpace({ folder: 'C:/src/idle-coffee' }), tabs: [{ id: 't1' }] }];
  fakes.panes = () => [{ pane: 'p1', terminal: 'a', tab: 't1', cwd: 'C:/src/percolator' }];
  try {
    assert.deepEqual(v.openSpaces().map((s: { folder: string }) => s.folder), ['C:/src/percolator']);
  } finally {
    delete fakes.spaces;
    delete fakes.panes;
  }
});

type Space = { folder: string; machine?: string | null; active?: boolean };
const toSpace = (s: Space) => ({ id: s.folder, index: 1, name: '', named: false, folder: s.folder, machine: s.machine ?? null, branch: null, active: s.active ?? false, status: null, tabs: [] });
const listed = { ok: true, data: { pipelines: [{ name: 'feature', inputs: [] }] } };

/**
 * A panel with runs on C:/src/old, the given spaces, and git toplevels from `tops`; a folder in `held`
 * answers only when the test calls `release()`. cx.spawn keeps the jobs so the test can await them.
 */
function panelWithSpaces(spaces: Space[], tops: Record<string, string | null>, held: string[] = []) {
  const asked: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const { v, p } = pickerOn(
    {
      runs: [{ id: 'r1', repo: 'C:/src/old', createdAt: '2026-11-23T00:00:00Z', ticket: { ref: 'owner/old#1' } }],
      typing: false,
      handle: { focus() {} },
      openSpaces: () => spaces.map(toSpace),
    },
    {
      pipes: { 'C:/src/old': listed, 'C:/src/app': listed, 'C:/src/mine': listed, '/src/a': listed, '/notes': listed },
      ticketInput: { text: '', set_value(this: { text: string }, v: string) { this.text = v; }, value(this: { text: string }) { return this.text; } },
      gitTop: async (folder: string) => {
        asked.push(folder);
        if (held.includes(folder)) await gate;
        return tops[folder] ?? null;
      },
    },
  );
  const jobs: Promise<unknown>[] = [];
  const cx = {
    notify() {},
    spawn(fn: (cx: unknown) => Promise<unknown>) {
      jobs.push(fn(this));
    },
  };
  const settle = async () => {
    while (jobs.length) await jobs.shift();
  };
  return { v, p, cx, asked, settle, release };
}

const APP_SPACES: Space[] = [{ folder: '/src/a' }, { folder: 'C:/src/app/.worktrees/t1-x', active: true }];
const APP_TOPS = { '/src/a': '/src/a', 'C:/src/app/.worktrees/t1-x': 'C:/src/app/.worktrees/t1-x' };

test("+ New run preselects the shown space's repo once its folder resolved", async () => {
  const { p, cx, settle } = panelWithSpaces(APP_SPACES, APP_TOPS);
  p.probeSpaces(cx);
  await settle();
  p.openStart(cx);
  assert.equal(p.start.repo, 'C:/src/app');
  assert.equal(p.start.auto, true);
  assert.deepEqual(Object.keys(p.tops).sort(), ['/src/a', 'C:/src/app/.worktrees/t1-x']);
});

test('a probe that resolves after the picker opened moves the automatic preselection', async () => {
  const { p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
  p.probeSpaces(cx);
  p.openStart(cx);
  assert.equal(p.start.repo, 'C:/src/old');
  release();
  await settle();
  assert.equal(p.start.repo, 'C:/src/app');
  assert.equal(p.start.auto, true);
  assert.equal(p.start.pick, 'feature');
});

test("a probe that resolves after the owner picked a repo keeps the owner's pick", async () => {
  const { p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
  p.probeSpaces(cx);
  p.openStart(cx);
  p.pickRepo('C:/src/mine', cx);
  release();
  await settle();
  assert.equal(p.start.repo, 'C:/src/mine');
  assert.equal(p.start.auto, false);
});

test('each space folder is probed once, and remote or empty folders never', async () => {
  const { p, cx, asked, settle } = panelWithSpaces([{ folder: '/a' }, { folder: '/a' }, { folder: '' }, { folder: '/r', machine: 'box' }], { '/a': '/a' });
  p.probeSpaces(cx);
  p.probeSpaces(cx);
  await settle();
  p.probeSpaces(cx);
  await settle();
  assert.deepEqual(asked, ['/a']);
  assert.deepEqual(p.tops, { '/a': '/a' });
});

test("Refresh asks git again about every space folder and moves the automatic preselection to a space's new repo", async () => {
  const spaces: Space[] = [{ folder: '/src/a', active: true }];
  const tops: Record<string, string | null> = {};
  const { p, cx, asked, settle } = panelWithSpaces(spaces, tops);
  p.probeSpaces(cx);
  await settle();
  p.openStart(cx);
  await settle();
  assert.equal(p.start.repo, 'C:/src/old'); // /src/a was not a repo yet
  tops['/src/a'] = '/src/a'; // the owner ran git init there…
  spaces.push({ folder: '/notes' }); // …and added a space
  tops['/notes'] = '/notes';
  p.refreshRepos(cx);
  await settle();
  assert.deepEqual(asked, ['/src/a', '/src/a', '/src/a', '/notes']); // probe, opening, Refresh
  assert.equal(p.start.repo, '/src/a');
  assert.equal(p.start.auto, true);
});

test("Refresh lists the picked repo's pipelines again, so a fixed config shows", async () => {
  const { v, p, cx, settle } = panelWithSpaces([], {});
  Object.assign(v, { conn: 'perc', perc: { node: 'node', cli: 'cli.js' } });
  p.openStart(cx);
  p.pipes['C:/src/old'] = { ok: false, error: 'no profile matches this repository' };
  fakes.exec = async () => ({ code: 0, stdout: JSON.stringify({ schema: 2, pipelines: [{ name: 'feature', inputs: [] }] }), stderr: '' });
  try {
    p.refreshRepos(cx);
    await settle();
  } finally {
    delete fakes.exec;
  }
  assert.equal(p.pipes['C:/src/old'].ok, true);
  assert.equal(p.start.pick, 'feature');
});

test('a probe that resolves after the owner picked a pipeline keeps the repo', async () => {
  const { p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
  p.probeSpaces(cx);
  p.openStart(cx);
  p.pickPipeline('feature', cx);
  release();
  await settle();
  assert.equal(p.start.repo, 'C:/src/old');
  assert.equal(p.start.auto, false);
});

test('a probe that resolves after the owner typed a ticket of the preselected repo keeps the repo', async () => {
  const { p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
  p.probeSpaces(cx);
  p.openStart(cx);
  p.ticketInput.set_value('owner/old#7');
  p.ticketChanged(cx);
  release();
  await settle();
  assert.equal(p.start.repo, 'C:/src/old');
  assert.equal(p.start.auto, false);
});

test("the picker's emptied ticket field (opening it) leaves the preselection automatic", () => {
  const { p, cx } = panelWithSpaces([], {});
  p.openStart(cx);
  p.ticketChanged(cx);
  assert.equal(p.start.auto, true);
});

/** Stubs InputState.new with an input that keeps its text and every handler, so a test can fire its real `change`. */
function fakeInputs() {
  const made: Array<{ text: string; handlers: Record<string, Array<(e: unknown, cx: unknown) => void>>; fire(ev: string, cx: unknown): void }> = [];
  fakes['InputState.new'] = () => {
    const s = {
      text: '',
      handlers: {} as Record<string, Array<(e: unknown, cx: unknown) => void>>,
      on(ev: string, h: (e: unknown, cx: unknown) => void) {
        (s.handlers[ev] ??= []).push(h);
        return true;
      },
      set_value(v: string) {
        s.text = v;
      },
      value() {
        return s.text;
      },
      fire(ev: string, cx: unknown) {
        for (const h of s.handlers[ev] ?? []) h({}, cx);
      },
    };
    made.push(s);
    return s;
  };
  return made;
}

test("the ticket field's change on opening (emptied) leaves the preselection automatic, so a late probe still moves it", async () => {
  fakeInputs();
  try {
    const { p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
    p.ticketInput = p.ticketState();
    p.probeSpaces(cx);
    p.openStart(cx);
    p.ticketInput.fire('change', cx); // set_value('') may emit change after the picker opened
    release();
    await settle();
    assert.equal(p.start.repo, 'C:/src/app');
    assert.equal(p.start.auto, true);
  } finally {
    delete fakes['InputState.new'];
  }
});

test("typing in the ticket field ends the automatic preselection and clears the picker's error", () => {
  fakeInputs();
  try {
    const { p, cx } = panelWithSpaces([], {});
    p.ticketInput = p.ticketState();
    p.openStart(cx);
    p.start.error = 'boom';
    p.ticketInput.set_value('owner/old#7');
    p.ticketInput.fire('change', cx);
    assert.equal(p.start.auto, false);
    assert.equal(p.start.error, null);
  } finally {
    delete fakes['InputState.new'];
  }
});

test('+ New run opened on a named pipeline keeps its repo and pick when a probe answers late', async () => {
  const { p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
  p.pipes['C:/src/old'] = { ok: true, data: { pipelines: [{ name: 'feature', inputs: [] }, { name: 'dd-alert', inputs: [] }] } };
  p.probeSpaces(cx);
  p.openStart(cx, 'dd-alert');
  release();
  await settle();
  assert.equal(p.start.repo, 'C:/src/old');
  assert.equal(p.start.pick, 'dd-alert');
  assert.equal(p.start.auto, false);
});

test('typing in a pipeline input ends the automatic preselection', async () => {
  const handlers: Record<string, (e: unknown, cx: unknown) => void> = {};
  fakes['InputState.new'] = () => ({ on: (ev: string, h: (e: unknown, cx: unknown) => void) => ((handlers[ev] = h), true) });
  try {
    const { p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
    p.probeSpaces(cx);
    p.openStart(cx);
    p.textState({ placeholder: '' });
    handlers.change({}, cx);
    release();
    await settle();
    assert.equal(p.start.repo, 'C:/src/old');
    assert.equal(p.start.auto, false);
  } finally {
    delete fakes['InputState.new'];
  }
});

test('gitTop asks git for the toplevel with an argv, in the folder, with a 10s timeout', async () => {
  const calls: unknown[][] = [];
  const answers: Array<() => Promise<unknown>> = [
    async () => ({ code: 0, stdout: 'C:/src/app\n', stderr: '' }),
    async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository' }),
    async () => {
      throw new Error('no such folder');
    },
  ];
  fakes.exec = (...a: unknown[]) => (calls.push(a), answers.shift()!());
  try {
    const p = Object.create(StartPicker.prototype);
    assert.equal(await p.gitTop('C:/src/app/sub'), 'C:/src/app');
    assert.equal(await p.gitTop('/notes'), null);
    assert.equal(await p.gitTop('/gone'), null);
    assert.deepEqual(calls, [
      ['git', ['rev-parse', '--show-toplevel'], { cwd: 'C:/src/app/sub', timeout: 10000 }],
      ['git', ['rev-parse', '--show-toplevel'], { cwd: '/notes', timeout: 10000 }],
      ['git', ['rev-parse', '--show-toplevel'], { cwd: '/gone', timeout: 10000 }],
    ]);
  } finally {
    delete fakes.exec;
  }
});

test('+ New run asks git again about folders that were not in a repo, and only those', async () => {
  const tops: Record<string, string | null> = { '/notes': null, '/src/a': '/src/a' };
  const { p, cx, asked, settle } = panelWithSpaces([{ folder: '/notes', active: true }, { folder: '/src/a' }], tops);
  p.probeSpaces(cx);
  await settle();
  tops['/notes'] = '/notes'; // git init, or a timeout that has passed
  p.openStart(cx);
  await settle();
  assert.deepEqual(asked, ['/notes', '/src/a', '/notes']);
  assert.equal(p.start.repo, '/notes');
});

test("with no spaces the picker opens on the latest run's repo, as before", () => {
  const { p, cx } = panelWithSpaces([], {});
  p.openStart(cx);
  assert.equal(p.start.repo, 'C:/src/old');
});

test('picking the same repo spelled differently does not reload its pipelines', () => {
  const { p, cx } = panelWithSpaces([], {});
  p.openStart(cx);
  p.start.said = 'started r1';
  p.pickRepo('c:\\src\\old', cx);
  assert.equal(p.start.repo, 'C:/src/old');
  assert.equal(p.start.said, 'started r1', 'the same repo is no new pick: nothing is reset or reloaded');
});

/** Asked items as `perc status --json` (schema 4) gives them. */
const askedItems = (texts: string[]) => texts.map((text) => ({ text, label: text.replace(/^#+\s*/, '') }));

/** A text state as the panel's textState makes it, without Herdr: its value, whether it has the keyboard, and the
 *  handlers the panel gave it, so a test can type in it, focus it or press Enter. */
type Field = { value: () => string; set_value: (x: string) => void; focus: () => void; focused: boolean; multi: boolean; on: Record<string, (cx: unknown) => void> };

/** A panel selecting `run`, with perform recorded instead of spawning perc, and files read recorded. */
function panelAsking(run: any, more: Record<string, unknown> = {}) {
  const p = Object.create(Percolator.prototype);
  const performed: { action: string; argv: string[] }[] = [];
  const read: string[] = [];
  Object.assign(p, {
    runs: [run],
    sel: run.id,
    conn: 'perc',
    busy: null,
    actError: null,
    said: null,
    cards: {},
    cardFocused: false,
    editing: null,
    typing: false,
    files: {},
    stopSel: null,
    roundSel: null,
    unfolded: [],
    rejecting: false,
    handle: { focused: 0, focus() { this.focused++; } },
    feedback: { focused: 0, focus() { this.focused++; }, set_value() {} },
    // keeps the handlers the panel gives its text states, so a test can press Enter or type in one
    textState: (options: { value?: string } = {}, on: Record<string, (cx: unknown) => void> = {}, multi = false): Field => {
      let v = options.value ?? '';
      const f: Field = { value: () => v, set_value: (x: string) => { v = x; on.change?.({ notify() {} }); }, focus() { f.focused = true; }, focused: false, multi, on };
      return f;
    },
    picker: { start: null, startRun: () => performed.push({ action: 'startRun', argv: [] }), closeStart() { this.start = null; } },
    perform: (action: string, argv: string[]) => performed.push({ action, argv }),
    ...more,
  });
  fakes.readTextFile = async (path: string) => (read.push(path), `text of ${path}`);
  const cx = { notify() {}, spawn(fn: (cx: unknown) => unknown) { fn(cx); } };
  return { p, cx, performed, read };
}

const asking = (kind: 'questions' | 'findings') => ({
  id: 'r1',
  repo: 'C:/src/app',
  createdAt: '2026-11-23T00:00:00Z',
  attention: { kind, asked: { step: kind === 'questions' ? 'plan' : 'review', attempt: 1, items: askedItems(['## A', '## B']), tabs: [] as unknown[] }, actions: ['answer'] },
});

/** A run at a findings gate (ticked back to plan): an [agree] item, a PR item with a reply, a bot's item; a plan.md
 *  tab and a tab not written. */
const gateAsking = () => ({
  id: 'r1',
  repo: 'C:/src/app',
  createdAt: '2026-11-23T00:00:00Z',
  attention: {
    kind: 'gate-findings',
    actions: ['answer', 'reject'],
    asked: {
      step: 'approve-plan',
      attempt: 1,
      ticked: 'back',
      backTo: 'plan',
      items: [
        { text: '## F1 Skips the migration [agree]', label: 'F1 Skips the migration', tag: 'agree' },
        { text: '## F2 Rename the flag', label: 'F2 Rename the flag', author: 'alice', link: 'https://github.com/o/r/pull/9#discussion_r11', reply: { fixed: 'Renamed.', declined: 'Keeping it.', post: true } },
        { text: '## F3 Lint', label: 'F3 Lint', author: 'ci[bot]', link: 'https://github.com/o/r/pull/9#discussion_r12', reply: { fixed: 'Fixed.', declined: 'No.', post: false } },
      ],
      tabs: [
        { label: 'plan.md', path: 'steps/plan/1/outputs/plan.md', file: 'C:/runs/r1/steps/plan/1/outputs/plan.md' },
        { label: 'pr_diff.md', path: 'pr_diff.md', missing: true },
      ],
    },
  },
});

test('the panel keeps one card per run, step and attempt, made from initialForm, and drops cards whose ask is gone', () => {
  const { p } = panelAsking(gateAsking());
  p.cards = { 'old/review/1': { form: null } };
  p.syncAsks();
  assert.deepEqual(Object.keys(p.cards), ['r1/approve-plan/1']);
  const card = p.cards['r1/approve-plan/1'];
  assert.deepEqual(card.form.ticks, [true, false, false], 'an [agree] item starts ticked');
  assert.equal(card.tab, 'ask');
  assert.equal(p.cardField('reply', 1).value(), 'Keeping it.', "a reply field holds perc's draft");
  assert.equal(p.cardField('note', 0).value(), '');
  p.syncAsks();
  assert.equal(p.cards['r1/approve-plan/1'], card, 'a card survives a refresh of the same ask');
  const next = gateAsking();
  next.attention.asked.attempt = 2;
  p.runs = [next];
  p.syncAsks();
  assert.deepEqual(Object.keys(p.cards), ['r1/approve-plan/2'], 'a new attempt starts a new card');
});

test('a plain gate with show gets a card with no form, on its first tab; a gate without show none', () => {
  const run: any = { id: 'g1', repo: 'C:/src/app', createdAt: '2026-11-23T00:00:00Z', attention: { kind: 'gate', actions: ['approve', 'reject'], asked: { step: 'approve-groom', attempt: 1, items: [], tabs: [{ label: 'plan.md', path: 'plan.md', file: 'C:/r/plan.md' }] } } };
  const { p } = panelAsking(run);
  p.runs.push({ id: 'g2', repo: 'C:/src/app', createdAt: '2026-11-23T00:00:00Z', attention: { kind: 'gate', actions: ['approve', 'reject'] } });
  p.syncAsks();
  assert.deepEqual(Object.keys(p.cards), ['g1/approve-groom/1']);
  assert.deepEqual(p.cardOf(run), { form: null, tab: 'plan.md', cursor: 0, noting: null, focused: false });
});

test('cardOf makes nothing: null for a run with no card yet, focused only for the selected run while the card has focus', () => {
  const { p } = panelAsking(gateAsking());
  assert.equal(p.cardOf(p.runs[0]), null);
  assert.deepEqual(p.cards, {});
  p.syncAsks();
  p.cardFocused = true;
  assert.equal(p.cardOf(p.runs[0]).focused, true);
  p.sel = 'other';
  assert.equal(p.cardOf(p.runs[0]).focused, false);
});

test('ticking an item switches its unedited reply field to the draft for the new state; an edited reply stays', () => {
  const { p, cx } = panelAsking(gateAsking());
  p.syncAsks();
  p.cardTick(1, cx);
  assert.equal(p.cards['r1/approve-plan/1'].form.ticks[1], true);
  assert.equal(p.cardField('reply', 1).value(), 'Renamed.');
  assert.equal(p.cards['r1/approve-plan/1'].form.replies[1].edited, false, 'the panel setting the field is no edit');
  assert.equal(p.cards['r1/approve-plan/1'].cursor, 1, 'a click moves the cursor to its item');
  p.cardField('reply', 1).set_value('Done in abc.');
  assert.deepEqual(p.cards['r1/approve-plan/1'].form.replies[1], { text: 'Done in abc.', post: true, edited: true });
  p.cardTick(1, cx);
  assert.equal(p.cardField('reply', 1).value(), 'Done in abc.');
});

test('a note typed ticks its item; enter keeps it, escape drops the edit and the tick it brought', () => {
  const { p, cx } = panelAsking(gateAsking());
  p.syncAsks();
  const card = p.cards['r1/approve-plan/1'];
  p.cardNote(1, cx);
  const note = p.cardField('note', 1);
  assert.equal(note.focused, true, 'n opens the note field with the keyboard in it');
  assert.equal(card.noting, 1);
  note.on.focus(cx);
  note.set_value('rename it');
  assert.equal(card.form.ticks[1], true);
  assert.equal(card.form.notes[1], 'rename it');
  assert.ok(p.typedKey('escape', cx));
  assert.equal(card.form.ticks[1], false);
  assert.equal(card.form.notes[1], '');
  assert.equal(note.value(), '');
  assert.equal(card.noting, null);
  assert.equal(p.handle.focused, 1, 'the keyboard goes back to the card');
  p.cardNote(1, cx);
  note.on.focus(cx);
  note.set_value('keep this');
  note.on.submit(cx);
  assert.equal(card.form.notes[1], 'keep this');
  assert.equal(card.noting, null);
  assert.equal(p.handle.focused, 2);
});

test('the card buttons: send answers with the form, the none button with nothing ticked, reject opens the reject box', () => {
  const { p, cx, performed } = panelAsking(gateAsking());
  p.syncAsks();
  p.cardTick(1, cx);
  p.cardPress({ action: 'answer', label: 'Send 2 back to plan' }, cx);
  p.cardPress({ action: 'answer', label: 'Approve as is', none: true }, cx);
  assert.deepEqual(performed, [
    { action: 'answer', argv: ['answer', 'r1', '--agree', '1,2'] },
    { action: 'answer', argv: ['answer', 'r1'] },
  ]);
  p.cardPress({ action: 'reject', label: 'Reject…' }, cx);
  assert.equal(p.rejecting, true);
  assert.equal(p.feedback.focused, 1);
});

test("a reply that can't go says why under the buttons and sends nothing", () => {
  const { p, cx, performed } = panelAsking(gateAsking());
  p.syncAsks();
  p.cardField('reply', 1).set_value('  ');
  p.cardPress({ action: 'answer', label: 'Send 1 back to plan' }, cx);
  assert.equal(p.actError, 'Write the reply to item 2 or untick Post reply');
  assert.deepEqual(performed, []);
  p.cardPost(1, cx);
  p.cardPress({ action: 'answer', label: 'Send 1 back to plan' }, cx);
  assert.deepEqual(performed, [{ action: 'answer', argv: ['answer', 'r1', '--agree', '1', '--no-reply', '2'] }]);
});

test('a plain gate card approves through the approve action', () => {
  const run: any = { id: 'g1', repo: 'C:/src/app', createdAt: '2026-11-23T00:00:00Z', attention: { kind: 'gate', actions: ['approve', 'reject'], asked: { step: 'approve-groom', attempt: 1, items: [], tabs: [{ label: 'plan.md', path: 'plan.md', file: 'C:/r/plan.md' }] } } };
  const { p, cx, performed } = panelAsking(run);
  p.syncAsks();
  p.cardPress({ action: 'approve', label: 'Approve' }, cx);
  assert.deepEqual(performed, [{ action: 'approve', argv: ['approve', 'g1'] }]);
});

test('questions: answers typed and N/A go to perc answer, Agree to all recommended fills the fields, Enter submits', () => {
  const run: any = asking('questions');
  run.attention.asked.items[0].recommendation = 'Postgres';
  const { p, cx, performed } = panelAsking(run);
  p.syncAsks();
  p.cardPress({ action: 'answer', label: 'Submit' }, cx);
  assert.equal(p.actError, 'Answer question 1 or mark it N/A');
  p.cardPress({ action: 'agree-all', label: 'Agree to all recommended' }, cx);
  assert.equal(p.cardField('input', 0).value(), 'Postgres');
  p.cardField('input', 1).set_value('No');
  assert.equal(p.actError, null, 'typing clears the answer error');
  p.cardField('input', 1).on.submit(cx);
  p.cardNa(1, cx);
  p.cardPress({ action: 'answer', label: 'Submit' }, cx);
  assert.deepEqual(performed, [
    { action: 'answer', argv: ['answer', 'r1', '--answer', '1=Postgres', '--answer', '2=No'] },
    { action: 'answer', argv: ['answer', 'r1', '--answer', '1=Postgres', '--na', '2'] },
  ]);
});

test('tab on the board gives the card focus when the selected run asks; its keys then move, tick, expand and switch tabs; escape goes back', () => {
  const { p, cx } = panelAsking(gateAsking());
  p.syncAsks();
  const card = p.cards['r1/approve-plan/1'];
  assert.ok(p.key('tab', cx));
  assert.equal(p.cardFocused, true);
  p.key('down', cx);
  assert.equal(card.cursor, 1);
  assert.equal(p.sel, 'r1', 'the board keeps its row');
  p.key('space', cx);
  assert.equal(card.form.ticks[1], true);
  p.key('enter', cx);
  assert.equal(card.form.expanded[1], true);
  p.key('n', cx);
  assert.equal(p.cardField('note', 1).focused, true);
  p.key('tab', cx, true);
  assert.equal(card.tab, 'pr_diff.md', 'shift-tab goes round to the last tab');
  p.key('right', cx);
  assert.equal(card.tab, 'ask');
  p.key('escape', cx);
  assert.equal(p.cardFocused, false);
  assert.equal(p.sel, 'r1');
});

test('tab does nothing on a run with no card, and selecting another run takes focus off the card', () => {
  const { p, cx } = panelAsking({ id: 'r9', repo: 'C:/src/app', createdAt: '2026-11-23T00:00:00Z', attention: { kind: 'gate', actions: ['approve', 'reject'] } });
  p.syncAsks();
  assert.equal(p.key('tab', cx), false);
  assert.equal(p.cardFocused, false);
  const q = panelAsking(gateAsking());
  q.p.syncAsks();
  q.p.cardFocus(q.cx);
  assert.equal(q.p.cardFocused, true);
  q.p.select('r2', q.cx);
  assert.equal(q.p.cardFocused, false);
});

test("a raw tab reads its file, only the one the status points at; the asking tab and a tab not written read nothing", async () => {
  const { p, cx, read } = panelAsking(gateAsking());
  p.syncAsks();
  p.syncReader(cx);
  assert.deepEqual(read, []);
  p.cardTab('steps/plan/1/outputs/plan.md', cx);
  assert.deepEqual(read, ['C:/runs/r1/steps/plan/1/outputs/plan.md']);
  await new Promise((r) => setImmediate(r));
  assert.equal(p.files['C:/runs/r1/steps/plan/1/outputs/plan.md'], 'text of C:/runs/r1/steps/plan/1/outputs/plan.md');
  p.cardTab('pr_diff.md', cx);
  assert.deepEqual(read, ['C:/runs/r1/steps/plan/1/outputs/plan.md']);
});

test('the key hints show the card keys while it has focus', () => {
  const { p } = panelAsking(gateAsking());
  p.syncAsks();
  p.cardFocused = true;
  assert.equal(p.hintText(), '↑↓ items · space tick · n note · ⏎ expand · tab/←→ tabs · esc board');
});

test('a refused Start also ends the automatic preselection', async () => {
  const { p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
  p.pipes['C:/src/old'] = { ok: true, data: { pipelines: [{ name: 'feature', ticket: 'required', inputs: [] }] } };
  p.probeSpaces(cx);
  p.openStart(cx);
  p.startRun(cx);
  assert.ok(p.start.error, 'Start is refused without a ticket');
  release();
  await settle();
  assert.equal(p.start.repo, 'C:/src/old');
  assert.equal(p.start.auto, false);
});

test('pressing Start ends the automatic preselection, so a late probe leaves its repo alone', async () => {
  const { v, p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
  p.probeSpaces(cx);
  v.conn = 'fixtures'; // says what it would run instead of spawning perc
  p.openStart(cx);
  p.startRun(cx);
  const said = p.start.said;
  assert.match(said, /--repo C:\/src\/old/);
  release();
  await settle();
  assert.equal(p.start.repo, 'C:/src/old');
  assert.equal(p.start.auto, false);
  assert.equal(p.start.said, said, "the would-run message stays under the repo it names");
});

test("fixtures mode lists no open spaces, so it never probes the machine's real folders", () => {
  fakes.spaces = () => [toSpace({ folder: 'C:/src/real', active: true })];
  try {
    const { v, p } = pickerOn({ conn: 'fixtures' });
    const spawned: unknown[] = [];
    p.probeSpaces({ spawn: (fn: unknown) => spawned.push(fn), notify() {} });
    assert.deepEqual(v.openSpaces(), []);
    assert.deepEqual(spawned, []);
    v.conn = 'perc';
    assert.equal(v.openSpaces().length, 1);
  } finally {
    delete fakes.spaces;
  }
});

test("a late probe that moves the automatic repo preselects the new repo's default pipeline", async () => {
  const { p, cx, settle, release } = panelWithSpaces(APP_SPACES, APP_TOPS, ['/src/a', 'C:/src/app/.worktrees/t1-x']);
  p.pipes['C:/src/old'] = { ok: true, data: { pipelines: [{ name: 'feature', default: true, inputs: [] }] } };
  p.pipes['C:/src/app'] = { ok: true, data: { pipelines: [{ name: 'feature', inputs: [] }, { name: 'triage', default: true, inputs: [] }] } };
  p.probeSpaces(cx);
  p.openStart(cx);
  assert.equal(p.start.pick, 'feature');
  release();
  await settle();
  assert.equal(p.start.repo, 'C:/src/app');
  assert.equal(p.start.pick, 'triage');
  assert.equal(p.start.auto, true);
});

test('before the panel knows it is connected to perc it lists and probes no open spaces', () => {
  fakes.spaces = () => [toSpace({ folder: 'C:/src/real', active: true })];
  try {
    const { v, p } = pickerOn({}, { gitTop: async () => null });
    const spawned: unknown[] = [];
    const cx = { spawn: (fn: unknown) => spawned.push(fn), notify() {} };
    for (const conn of [null, 'missing']) {
      v.conn = conn;
      p.probeSpaces(cx);
      assert.deepEqual(v.openSpaces(), [], `conn ${conn}`);
    }
    assert.deepEqual(spawned, []);
    v.conn = 'perc';
    p.probeSpaces(cx);
    assert.equal(spawned.length, 1);
  } finally {
    delete fakes.spaces;
  }
});

test('picking a box tab reads that file; selecting another run goes back to the first', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const all = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'status.json'), 'utf8')).runs;
  const t26 = all.find((r: any) => r.id.startsWith('t26-'));
  const t24 = all.find((r: any) => r.id.startsWith('t24-'));
  const p = Object.create(Percolator.prototype);
  Object.assign(p, { runs: [t26, t24], files: {}, sel: null, conn: 'perc', feedback: { set_value() {} } });
  const cx = { notify() {}, spawn() {} };
  p.select(t26.id, cx);
  assert.equal(p.boxFile, 'samples/findings-sections.md');
  p.pickBoxFile('samples/findings-list.md', cx);
  assert.equal(p.boxFile, 'samples/findings-list.md');
  p.select(t26.id, cx);
  assert.equal(p.boxFile, 'samples/findings-list.md', 'selecting the same run again keeps the pick');
  p.select(t24.id, cx);
  p.select(t26.id, cx);
  assert.equal(p.boxPick, null);
  assert.equal(p.boxFile, 'samples/findings-sections.md');
});

test('Run again starts the run and selects it once a refresh lists it', async () => {
  const p = Object.create(Percolator.prototype);
  let refreshed = 0;
  Object.assign(p, { conn: 'perc', busy: null, actError: null, startedId: null, perc: { node: 'node', cli: 'cli.ts' }, refresh: () => refreshed++ });
  fakes.exec = async () => ({ code: 0, stdout: 'run t9-20261125-120000-ab12 started\n', stderr: '' });
  try {
    let spawned: Promise<void> | undefined;
    const cx = { spawn: (fn: (cx: unknown) => Promise<void>) => (spawned = fn(cx)), notify() {} };
    p.perform('run-again', ['run', 'github.com/o/r#9', '--repo', '/r'], cx);
    await spawned;
    assert.equal(p.startedId, 't9-20261125-120000-ab12');
    assert.equal(refreshed, 1);
  } finally {
    delete fakes.exec;
  }
});

test('the Run again button reads Run again', async () => {
  const { ACTIONS } = await import('../../herdr/mods/percolator/model.js' as string);
  assert.deepEqual(ACTIONS['run-again'], { label: 'Run again', style: 'ok' });
});

const EPIC = 't23-epic-20261121-090000-7c2a';
const HOTFIX = 't21-hotfix-20261121-070000-4b5c';

/** A panel over the fixture's runs with `sel` selected; fake `run` records the Herdr commands it sends. */
async function panelOnFixture(sel: string) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const all = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'status.json'), 'utf8')).runs;
  const p = Object.create(Percolator.prototype);
  Object.assign(p, {
    runs: all, filter: 'all', files: {}, sel, stopSel: null, unfolded: [], picker: { start: null }, rejecting: false, conn: 'perc', width: 900,
    feedback: { set_value() {} }, boardScroll: { scroll_to_item() {} },
  });
  const sent: unknown[][] = [];
  fakes.run = (...a: unknown[]) => sent.push(a);
  return { p, cx: { notify() {}, spawn() {} }, sent };
}

for (const key of ['escape', 'backspace']) {
  test(`${key} on a selected slice selects its parent`, async () => {
    const { p, cx, sent } = await panelOnFixture(`${EPIC}-s2`);
    try {
      assert.equal(p.key(key, cx), true);
      assert.equal(p.sel, EPIC);
      assert.deepEqual(sent, []);
    } finally {
      delete fakes.run;
    }
  });
}

test('going to a failed parent from the Active tab switches to All and redraws', async () => {
  const { p, cx } = await panelOnFixture(`${EPIC}-s2`);
  try {
    p.filter = 'active';
    p.runs = p.runs.map((r: { id: string }) => (r.id === EPIC ? { ...r, status: 'failed', attention: null } : r));
    let notified = 0;
    assert.equal(p.toParent({ ...cx, notify: () => notified++ }), true);
    assert.equal(p.sel, EPIC);
    assert.equal(p.filter, 'all');
    assert.ok(notified > 0, 'going to the parent must redraw the panel');
  } finally {
    delete fakes.run;
  }
});

test('on a run that is not a slice, backspace does nothing and escape still hides the panel', async () => {
  const { p, cx, sent } = await panelOnFixture(HOTFIX);
  try {
    assert.equal(p.key('backspace', cx), false);
    assert.equal(p.sel, HOTFIX);
    assert.equal(p.key('escape', cx), true);
    assert.equal(p.sel, HOTFIX);
    assert.deepEqual(sent, [['layout.hide', { id: 'percolator-panel' }]]);
  } finally {
    delete fakes.run;
  }
});

test('escape on a slice with the stop strip open closes the strip and keeps the slice', async () => {
  const { p, cx } = await panelOnFixture(`${EPIC}-s2`);
  try {
    p.stopSel = 'plan';
    assert.equal(p.key('escape', cx), true);
    assert.equal(p.stopSel, null);
    assert.equal(p.sel, `${EPIC}-s2`);
  } finally {
    delete fakes.run;
  }
});

const HELD_LINE = 'run r1: worktree w is still in use; close what holds it and run perc delete r1 again';

/** A panel on perc with runs r1…r3, `sel` selected; `exec` answers perc; await `done()` for the spawned job. */
function panelDeleting(sel: string | null, exec: (...a: unknown[]) => Promise<unknown>) {
  const p = Object.create(Percolator.prototype);
  Object.assign(p, {
    conn: 'perc', perc: { node: 'node', cli: 'cli.ts' }, busy: null, actError: null, said: null, deleting: null, deleteFailed: null,
    runs: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }], filter: 'all', files: {}, sel, fetches: 0, unfolded: [],
    feedback: { set_value() {} }, refresh() {},
  });
  fakes.exec = exec;
  const jobs: Promise<unknown>[] = [];
  const cx = { notify() {}, spawn: (fn: (cx: unknown) => Promise<unknown>) => jobs.push(fn(cx)) };
  const done = async () => {
    while (jobs.length) await jobs.shift();
  };
  return { p, cx, done };
}
const failing = async () => ({ code: 1, stdout: '', stderr: `${HELD_LINE}\nmore\n` });
const ok = async () => ({ code: 0, stdout: '', stderr: '' });
const pending = () => new Promise(() => {});

test('a failed delete shows Delete failed on the run and not as actError', async () => {
  const { p, cx, done } = panelDeleting('r1', failing);
  try {
    p.deleteRuns(['r1'], cx);
    await done();
    assert.deepEqual(p.deleteFailed, { r1: HELD_LINE });
    assert.equal(p.actError, null);
  } finally {
    delete fakes.exec;
  }
});

test('a timed-out delete is a failure', async () => {
  const { p, cx, done } = panelDeleting('r1', async () => {
    throw new Error('timed out after 120000 ms');
  });
  try {
    p.deleteRuns(['r1'], cx);
    await done();
    assert.deepEqual(p.deleteFailed, { r1: 'timed out after 120000 ms' });
  } finally {
    delete fakes.exec;
  }
});

test('selecting another run clears Delete failed', async () => {
  const { p, cx, done } = panelDeleting('r1', failing);
  try {
    p.deleteRuns(['r1'], cx);
    await done();
    p.select('r2', cx);
    assert.equal(p.deleteFailed, null);
  } finally {
    delete fakes.exec;
  }
});

test('retrying the delete clears Delete failed when it starts', async () => {
  const { p, cx, done } = panelDeleting('r1', failing);
  try {
    p.deleteRuns(['r1'], cx);
    await done();
    fakes.exec = pending;
    p.deleteRuns(['r1'], cx);
    assert.equal(p.deleteFailed, null);
  } finally {
    delete fakes.exec;
  }
});

test('a later successful delete clears Delete failed', async () => {
  const { p, cx, done } = panelDeleting('r1', failing);
  try {
    p.deleteRuns(['r1'], cx);
    await done();
    p.busy = null;
    // the run stays selected: clearing must come from the delete's success, not a new selection
    p.deleting = null;
    fakes.exec = ok;
    p.deleteFailed = { r1: HELD_LINE };
    p.perform('delete', ['delete', 'r2'], cx);
    await done();
    assert.equal(p.deleteFailed, null);
    assert.equal(p.sel, 'r1');
  } finally {
    delete fakes.exec;
  }
});

test('a failed delete of runs not selected sets actError as before', async () => {
  const { p, cx, done } = panelDeleting('r1', async () => ({ code: 1, stdout: '', stderr: 'run r2: boom\n' }));
  try {
    p.deleteRuns(['r2', 'r3'], cx);
    await done();
    assert.equal(p.actError, 'run r2: boom');
  } finally {
    delete fakes.exec;
  }
});

test('a delete of two runs that removes the selected one and fails on the other keeps the failure in view', async () => {
  const stderr = 'run r2: worktree w2 is still in use; close what holds it and run perc delete r2 again\n';
  const { p, cx, done } = panelDeleting('r1', async (_node: unknown, argv: unknown) =>
    (argv as string[]).includes('status')
      ? { code: 0, stdout: JSON.stringify({ schema: 4, runs: [{ id: 'r2' }, { id: 'r3' }] }), stderr: '' }
      : { code: 1, stdout: 'deleted run r1: …\n', stderr },
  );
  fakes.terminals = () => [];
  Object.assign(p, { refresh: Percolator.prototype.refresh, syncAsks() {}, syncReader() {}, revealRow() {}, openSpaces: () => [], notice: null, watchStartedAt: null, loading: false, watch: { onStatus() {} } });
  try {
    p.deleteRuns(['r1', 'r2'], cx);
    await done();
    assert.equal(p.sel, 'r3');
    assert.equal(p.actError, stderr.trim());
    assert.deepEqual(deleteView('r2', p), { kind: 'failed', error: stderr.trim() });
  } finally {
    delete fakes.exec;
    delete fakes.terminals;
  }
});

test("a failed delete of several runs says each run's own reason in its header", async () => {
  const stderr = 'run r2: boom two\nrun r3: boom three\n';
  const { p, cx, done } = panelDeleting('r1', async () => ({ code: 1, stdout: '', stderr }));
  try {
    p.deleteRuns(['r1', 'r2', 'r3'], cx);
    await done();
    assert.equal(deleteView('r1', p), null);
    assert.deepEqual(deleteView('r2', p), { kind: 'failed', error: 'run r2: boom two' });
    assert.deepEqual(deleteView('r3', p), { kind: 'failed', error: 'run r3: boom three' });
  } finally {
    delete fakes.exec;
  }
});

test("an action's error is cleared when the next action starts", () => {
  const { p, cx } = panelDeleting('r1', pending);
  try {
    p.actError = 'invalid run id x';
    p.perform('approve', ['approve', 'r1'], cx);
    assert.equal(p.actError, null);
    p.conn = 'fixtures';
    p.busy = null;
    p.actError = 'invalid run id x';
    p.perform('approve', ['approve', 'r1'], cx);
    assert.equal(p.actError, null);
  } finally {
    delete fakes.exec;
  }
});

const herdrSpace = (id: string, active = false) => ({ id, index: 1, name: '', named: false, folder: '/x', machine: null, branch: null, active, status: null, tabs: [] });

/** A panel on perc whose run r1 lives in space w1:s8; `open` is what spaces() lists, fake `run` records commands. */
function panelWithRunSpace(open: { list: ReturnType<typeof herdrSpace>[] }) {
  const { p, cx, done } = panelDeleting('r1', ok);
  p.runs = [{ id: 'r1', status: 'running', driver: { space: 'w1:s8' } }, { id: 'r2', status: 'running', driver: { space: 'w1:s9' } }];
  const sent: unknown[][] = [];
  fakes.run = (...a: unknown[]) => sent.push(a);
  fakes.spaces = () => open.list;
  return { p, cx, done, sent };
}
const cleanFakes = () => {
  delete fakes.exec;
  delete fakes.run;
  delete fakes.spaces;
};

test("the panel remembers the last shown space that is no run's", () => {
  const open = { list: [herdrSpace('w1:s1', true), herdrSpace('w1:s8')] };
  const { p } = panelWithRunSpace(open);
  try {
    p.backSpace = null;
    p.trackSpace();
    assert.equal(p.backSpace, 'w1:s1');
    open.list = [herdrSpace('w1:s1'), herdrSpace('w1:s8', true)];
    p.trackSpace();
    assert.equal(p.backSpace, 'w1:s1');
  } finally {
    cleanFakes();
  }
});

test("deleting the shown run's space goes back to the space shown before it", async () => {
  const open = { list: [herdrSpace('w1:s1'), herdrSpace('w1:s8', true), herdrSpace('w1:s9')] };
  const { p, cx, done, sent } = panelWithRunSpace(open);
  try {
    p.backSpace = 'w1:s1';
    fakes.exec = async () => {
      // perc ended the space's shell: Herdr closed it and shows another run's space
      open.list = [herdrSpace('w1:s1'), herdrSpace('w1:s9', true)];
      return { code: 0, stdout: '', stderr: '' };
    };
    p.deleteRuns(['r1'], cx);
    await done();
    assert.deepEqual(sent, [['space.select', { id: 'w1:s1' }]]);
  } finally {
    cleanFakes();
  }
});

test("a delete while another space is shown does not switch spaces", async () => {
  const open = { list: [herdrSpace('w1:s1', true), herdrSpace('w1:s8')] };
  const { p, cx, done, sent } = panelWithRunSpace(open);
  try {
    p.backSpace = 'w1:s1';
    fakes.exec = async () => {
      open.list = [herdrSpace('w1:s1', true)];
      return { code: 0, stdout: '', stderr: '' };
    };
    p.deleteRuns(['r1'], cx);
    await done();
    assert.deepEqual(sent, []);
  } finally {
    cleanFakes();
  }
});

test('in fixtures mode a delete sends no space.select', async () => {
  const open = { list: [herdrSpace('w1:s1'), herdrSpace('w1:s8', true)] };
  const { p, cx, done, sent } = panelWithRunSpace(open);
  try {
    p.conn = 'fixtures';
    p.backSpace = 'w1:s1';
    p.deleteRuns(['r1'], cx);
    await done();
    assert.deepEqual(sent, []);
  } finally {
    cleanFakes();
  }
});

/** A docked panel copy whose place and block visibility the test sets; refresh only counts. */
function dockedCopy() {
  const state = { place: 'window' as string, hidden: true };
  fakes.props = () => ({});
  fakes.shared = (key: string) => (key === 'percolator.place' ? state.place : undefined);
  fakes.layout = () => ({ id: 'root', children: [{ id: 'percolator-panel', hidden: state.hidden }] });
  const p = Object.create(Percolator.prototype);
  let refreshes = 0;
  Object.assign(p, { conn: 'fixtures', refresh() { refreshes++; } });
  const done = () => { delete fakes.props; delete fakes.shared; delete fakes.layout; };
  return { p, state, refreshes: () => refreshes, done };
}

test('the docked copy refreshes when it is shown again, without a render', () => {
  const { p, state, refreshes, done } = dockedCopy();
  try {
    p.wasShown = true; // shown before the window popped out, and never rendered while hidden
    p.catchUp({}); // the timer's check while the window is the place
    assert.equal(refreshes(), 0);
    state.place = 'panel';
    state.hidden = false;
    p.catchUp({});
    assert.equal(refreshes(), 1, 'docked back: refreshed at once');
    p.catchUp({});
    assert.equal(refreshes(), 1, 'already shown: no second fetch');
  } finally {
    done();
  }
});

test('the panel checks whether it is shown on a 250ms timer', () => {
  const { p, state, refreshes, done } = dockedCopy();
  try {
    const timers: [number, (cx: unknown) => void][] = [];
    const cx = { timer: { every: (ms: number, f: (cx: unknown) => void) => timers.push([ms, f]) } };
    p.wasShown = true;
    p.watchShown(cx);
    const tick = timers.find(([ms]) => ms === 250)?.[1];
    assert.ok(tick, 'a 250ms timer');
    tick(cx);
    state.place = 'panel';
    state.hidden = false;
    tick(cx);
    assert.equal(refreshes(), 1);
  } finally {
    done();
  }
});

// ---- the Config tab

const CONFIGTAB: string = '../../herdr/mods/percolator/configtab.js'; // untyped, as the view is
const { ConfigTab } = await import(CONFIGTAB);
const MODEL: string = '../../herdr/mods/percolator/model.js';
const { configArgv, configFlow, fileUrl } = await import(MODEL);

const configJson = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema: 1,
    profile: 'work',
    configFile: '/home/you/.percolator/config.yaml',
    repo: 'C:/src/app',
    default: 'feature',
    profiles: ['base', 'work'],
    pipelines: ['feature', 'bugfix'],
    layers: [{ source: 'core', file: null }],
    values: [
      { key: 'bindings.review', value: { agent: 'claude' }, source: 'profile:work', file: '/home/you/.percolator/config.yaml', line: 9, locked: false, pipeline: 'feature' },
      { key: 'pipelines.bugfix.stages', value: ['intake', 'fix', 'deliver'], source: 'profile:work', file: '/home/you/.percolator/config.yaml', line: 20, locked: false, pipeline: 'bugfix' },
      { key: 'tracker', value: { kind: 'github' }, source: 'profile:work', file: '/home/you/.percolator/config.yaml', line: 5, locked: false },
    ],
    ...o,
  });

type Exec = { cmd: string; args: string[]; opts: { timeout?: number }; answer: (r: { code: number; stdout: string; stderr: string }) => void };

/** A Config tab on a panel connected to perc, whose runs are on C:/src/app; perc calls wait until the test answers them. */
function configTabOn(panel: Record<string, unknown> = {}) {
  const calls: Exec[] = [];
  fakes.exec = (cmd: string, args: string[], opts: { timeout?: number }) =>
    new Promise((answer) => calls.push({ cmd, args, opts, answer }));
  const { v } = pickerOn({
    conn: 'perc',
    perc: { node: 'node', cli: 'cli.ts' },
    runs: [{ id: 'r1', repo: 'C:/src/app', createdAt: '2026-11-23T00:00:00Z' }],
    openSpaces: () => [],
    typing: false,
    handle: { focus() {} },
    filter: 'active',
    ...panel,
  });
  const c = Object.assign(Object.create(ConfigTab.prototype), {
    panel: v,
    repo: null,
    profile: null,
    pipeline: null,
    changedOnly: true,
    expanded: null,
    menu: null,
    folds: [],
    view: null,
    error: null,
    loading: false,
    seq: 0,
  });
  v.config = c;
  const jobs: Promise<unknown>[] = [];
  const cx = {
    redraws: 0,
    opened: [] as string[],
    notify() {
      this.redraws++;
    },
    spawn(fn: (cx: unknown) => Promise<unknown>) {
      jobs.push(fn(this));
    },
    open_url(url: string) {
      this.opened.push(url);
    },
  };
  const settle = async () => {
    while (jobs.length) await jobs.shift();
  };
  return { v, c, cx, calls, settle };
}

const showOk = (stdout: string) => ({ code: 0, stdout, stderr: '' });

test('the Config tab runs perc config show --json for the preselected repo', async () => {
  const { v, c, cx, calls, settle } = configTabOn();
  try {
    c.open(cx);
    assert.equal(v.filter, 'config');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, 'node');
    assert.deepEqual(calls[0]!.args, ['cli.ts', ...configArgv({ repo: 'C:/src/app', profile: null, pipeline: null })]);
    assert.equal(calls[0]!.opts.timeout, 30000);
    assert.equal(c.loading, true);
    calls[0]!.answer(showOk(configJson()));
    await settle();
    assert.equal(c.loading, false);
    assert.equal(c.view.profile, 'work');
    assert.deepEqual(c.view.pipelines, ['feature', 'bugfix']);
  } finally {
    delete fakes.exec;
  }
});

test('picking a pipeline in the Config tab does not run perc again', async () => {
  const { c, cx, calls, settle } = configTabOn();
  try {
    c.open(cx);
    calls[0]!.answer(showOk(configJson()));
    await settle();
    c.expanded = 'x';
    c.pickPipeline('bugfix', cx);
    assert.equal(calls.length, 1);
    assert.equal(c.shown(), 'bugfix');
    assert.equal(c.expanded, null);
  } finally {
    delete fakes.exec;
  }
});

test('the Config tab shows the default pipeline until one is picked, and falls back when the picked one is gone', async () => {
  const { c, cx, calls, settle } = configTabOn();
  try {
    assert.equal(c.shown(), null, 'no view, nothing shown');
    c.open(cx);
    calls[0]!.answer(showOk(configJson()));
    await settle();
    assert.equal(c.shown(), 'feature');
    c.pickPipeline('gone', cx);
    assert.equal(c.shown(), 'feature');
    c.pickPipeline('bugfix', cx);
    assert.equal(c.shown(), 'bugfix');
    c.view = { ...c.view, default: null };
    c.pipeline = null;
    assert.equal(c.shown(), 'feature', 'no default: the first pipeline');
  } finally {
    delete fakes.exec;
  }
});

test('toggleChanged and expand flip the tab state', () => {
  const { c, cx } = configTabOn();
  const before = cx.redraws;
  assert.equal(c.changedOnly, true);
  c.toggleChanged(cx);
  assert.equal(c.changedOnly, false);
  c.toggleChanged(cx);
  assert.equal(c.changedOnly, true);
  c.expand('bindings.review', cx);
  assert.equal(c.expanded, 'bindings.review');
  c.expand('tracker', cx);
  assert.equal(c.expanded, 'tracker');
  c.expand('tracker', cx);
  assert.equal(c.expanded, null);
  assert.equal(cx.redraws, before + 5);
  delete fakes.exec;
});

test('one breadcrumb menu is open at a time, and a pick closes it', () => {
  const { c, cx } = configTabOn();
  try {
    const before = cx.redraws;
    c.setMenu('repo', true, cx);
    assert.equal(c.menu, 'repo');
    c.setMenu('pipeline', true, cx);
    assert.equal(c.menu, 'pipeline');
    c.setMenu('repo', false, cx);
    assert.equal(c.menu, 'pipeline', 'closing another menu leaves the open one');
    c.setMenu('pipeline', false, cx);
    assert.equal(c.menu, null);
    assert.equal(cx.redraws, before + 4);
    c.menu = 'pipeline';
    c.pickPipeline('bugfix', cx);
    assert.equal(c.menu, null);
    c.menu = 'profile';
    c.pickProfile('base', cx);
    assert.equal(c.menu, null);
    c.menu = 'repo';
    c.pickRepo('C:/src/other', cx);
    assert.equal(c.menu, null);
  } finally {
    delete fakes.exec;
  }
});

test('a folded section opens and closes on its own, closed until clicked', () => {
  const { c, cx } = configTabOn();
  try {
    const before = cx.redraws;
    assert.equal(c.isOpen('Rules'), false);
    c.toggleFold('Rules', cx);
    c.toggleFold('Mappings', cx);
    assert.equal(c.isOpen('Rules'), true);
    assert.equal(c.isOpen('Mappings'), true);
    c.toggleFold('Rules', cx);
    assert.equal(c.isOpen('Rules'), false);
    assert.equal(c.isOpen('Mappings'), true);
    assert.equal(cx.redraws, before + 3);
  } finally {
    delete fakes.exec;
  }
});

test('picking a profile and a pipeline passes --profile only; the pipeline is picked client-side', async () => {
  const { c, cx, calls, settle } = configTabOn();
  try {
    c.open(cx);
    calls[0]!.answer(showOk(configJson()));
    await settle();
    c.pickProfile('base', cx);
    calls[1]!.answer(showOk(configJson({ profile: 'base' })));
    await settle();
    assert.deepEqual(calls[1]!.args, ['cli.ts', 'config', 'show', '--repo', 'C:/src/app', '--profile', 'base', '--json']);
    c.pickPipeline('bugfix', cx);
    assert.equal(calls.length, 2);
    c.pickProfile(null, cx);
    assert.deepEqual(calls[2]!.args, ['cli.ts', 'config', 'show', '--repo', 'C:/src/app', '--json']);
    c.pickRepo('C:/src/other', cx);
    assert.deepEqual(calls[3]!.args, ['cli.ts', 'config', 'show', '--repo', 'C:/src/other', '--json']);
  } finally {
    delete fakes.exec;
  }
});

test('Reload re-runs show and redraws', async () => {
  const { c, cx, calls, settle } = configTabOn();
  try {
    c.open(cx);
    calls[0]!.answer(showOk(configJson()));
    await settle();
    const before = cx.redraws;
    c.reload(cx);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1]!.args, calls[0]!.args);
    calls[1]!.answer(showOk(configJson({ profile: 'edited' })));
    await settle();
    assert.equal(c.view.profile, 'edited');
    assert.ok(cx.redraws > before);
  } finally {
    delete fakes.exec;
  }
});

test('a failed show shows its first stderr line and keeps the last good view', async () => {
  const { c, cx, calls, settle } = configTabOn();
  try {
    c.open(cx);
    calls[0]!.answer(showOk(configJson()));
    await settle();
    c.reload(cx);
    calls[1]!.answer({ code: 1, stdout: '', stderr: '\n/home/you/.percolator/config.yaml:3: bad thing\nmore\n' });
    await settle();
    assert.equal(c.error, 'perc config show --json failed: /home/you/.percolator/config.yaml:3: bad thing');
    assert.equal(c.view.profile, 'work');
    c.reload(cx);
    calls[2]!.answer(showOk('not json'));
    await settle();
    assert.equal(c.error, 'perc config show --json returned invalid JSON');
    c.reload(cx);
    calls[3]!.answer(showOk(configJson()));
    await settle();
    assert.equal(c.error, null, 'a good answer clears the error');
  } finally {
    delete fakes.exec;
  }
});

test('an answer for a repo or pick the owner has left is dropped', async () => {
  const { c, cx, calls, settle } = configTabOn();
  try {
    c.open(cx);
    c.pickRepo('C:/src/other', cx);
    calls[1]!.answer(showOk(configJson({ repo: 'C:/src/other' })));
    calls[0]!.answer(showOk(configJson({ repo: 'C:/src/app' })));
    await settle();
    assert.equal(c.view.repo, 'C:/src/other');
    assert.equal(c.loading, false);
    c.reload(cx);
    c.reload(cx);
    calls[3]!.answer(showOk(configJson()));
    calls[2]!.answer({ code: 1, stdout: '', stderr: 'late failure' });
    await settle();
    assert.equal(c.error, null, 'a late failure of a left pick is dropped too');
  } finally {
    delete fakes.exec;
  }
});

test('onCommand config/bugfix opens the tab on bugfix; config/all, config/reload and config/off', async () => {
  const { v, c, cx, calls, settle } = configTabOn();
  try {
    v.onCommand('config/bugfix', cx);
    assert.equal(v.filter, 'config');
    assert.equal(c.pipeline, 'bugfix');
    assert.deepEqual(calls[0]!.args.slice(-2), ['C:/src/app', '--json']);
    v.onCommand('config/all', cx);
    assert.equal(c.pipeline, null);
    v.onCommand('config/reload', cx);
    assert.equal(calls.length, 3);
    v.onCommand('config/off', cx);
    assert.equal(v.filter, 'active');
    v.onCommand('config', cx);
    assert.equal(v.filter, 'config');
    assert.equal(c.pipeline, null);
    for (const call of calls) call.answer(showOk(configJson()));
    await settle();
  } finally {
    delete fakes.exec;
  }
});

test('in fixtures mode the Config tab reads config.json beside the fixture and keeps every pipeline', async () => {
  const read: string[] = [];
  fakes.readTextFile = async (file: string) => {
    read.push(file);
    return configJson();
  };
  const { c, cx, calls, settle } = configTabOn({ conn: 'fixtures', fixture: 'C:/fx/status.json', perc: null });
  try {
    c.open(cx, 'bugfix');
    await settle();
    assert.deepEqual(read, ['C:/fx/config.json']);
    assert.equal(calls.length, 0, 'fixtures never run perc');
    assert.deepEqual(c.view.pipelines, ['feature', 'bugfix']);
    assert.deepEqual(
      c.view.values.map((x: { key: string }) => x.key),
      ['bindings.review', 'pipelines.bugfix.stages', 'tracker'],
    );
    fakes.readTextFile = async () => {
      throw new Error('ENOENT');
    };
    c.reload(cx);
    await settle();
    assert.equal(c.error, 'C:/fx/config.json not found; put config.json beside the status fixture');
  } finally {
    delete fakes.readTextFile;
    delete fakes.exec;
  }
});

test('Open file opens the value\'s file', () => {
  const { c, cx } = configTabOn();
  c.openFile('C:\\Users\\you\\.percolator\\config.yaml', cx);
  assert.deepEqual(cx.opened, [fileUrl('C:\\Users\\you\\.percolator\\config.yaml')]);
  delete fakes.exec;
});

test('picking another repo or profile while narrowed clears the picked pipeline and the open row', async () => {
  const { c, cx, calls, settle } = configTabOn();
  try {
    c.open(cx, 'bugfix');
    c.pickRepo('C:/src/other', cx);
    assert.equal(c.pipeline, null);
    assert.equal(c.expanded, null);
    assert.deepEqual(calls[1]!.args, ['cli.ts', 'config', 'show', '--repo', 'C:/src/other', '--json']);
    c.pickPipeline('bugfix', cx);
    c.expanded = 'tracker';
    c.pickProfile('base', cx);
    assert.equal(c.pipeline, null);
    assert.equal(c.expanded, null);
    assert.deepEqual(calls[2]!.args, ['cli.ts', 'config', 'show', '--repo', 'C:/src/other', '--profile', 'base', '--json']);
    for (const call of calls) call.answer(showOk(configJson()));
    await settle();
  } finally {
    delete fakes.exec;
  }
});

// ---- leaving the Config tab

test('+ New run on the Config tab leaves it, so the start picker is drawn', () => {
  const { p, cx } = panelWithListedPipelines();
  const v = p.panel;
  v.filter = 'config';
  v.conn = 'perc';
  p.openStart(cx);
  assert.equal(v.filter, 'active');
  assert.equal(v.areaShows(true), 'start');
});

test('Run next on the Config tab leaves it, so the start picker is drawn', () => {
  const { p, cx } = panelWithListedPipelines();
  const v = p.panel;
  Object.assign(v, { filter: 'config', conn: 'perc', sel: 'r1' });
  p.openRunNext(cx);
  assert.equal(v.filter, 'active');
  assert.equal(v.areaShows(true), 'start');
});

for (const [id, filter] of [['t2-20261121-005347-f0ab', 'active'], ['t3-20261120-142211-e012', 'all']] as const) {
  test(`a run picked in the cup while on the Config tab shows the board on ${filter} with it selected`, async () => {
    const { p, cx } = await panelOnFixture(HOTFIX);
    Object.assign(p, { filter: 'config', loaded: true, seenFocus: 0 });
    fakes.shared = (key: string) => (key === 'percolator.focus' ? { run: id, at: 1 } : undefined);
    try {
      p.followFocus(cx);
      assert.equal(p.sel, id);
      assert.equal(p.filter, filter);
      assert.equal(p.areaShows(true), 'runs');
    } finally {
      delete fakes.run;
      delete fakes.shared;
    }
  });
}

test("a slice's parent picked while on the Config tab shows the board on Active", async () => {
  const { p, cx } = await panelOnFixture(`${EPIC}-s2`);
  try {
    p.filter = 'config';
    assert.equal(p.toParent(cx), true);
    assert.equal(p.sel, EPIC);
    assert.equal(p.filter, 'active');
  } finally {
    delete fakes.run;
  }
});

test('a run started while on the Config tab shows the board with it selected', () => {
  const { v } = pickerOn({ runs: [{ id: 'r1', status: 'running' }], filter: 'config' });
  v.reveal('r1');
  assert.equal(v.filter, 'active');
});

test('the Config tab is drawn when perc is not linked, and says to link it', async () => {
  const { v, c, cx, settle } = configTabOn({ conn: 'missing', perc: null });
  c.open(cx);
  await settle();
  assert.equal(v.areaShows(false), 'config');
  assert.equal(c.error, 'Run perc herdr install once to connect');
});

// ---- the Watch tab

const WATCHTAB: string = '../../herdr/mods/percolator/watchtab.js'; // untyped, as the view is
const { WatchTab } = await import(WATCHTAB);
const WATCHVIEW: string = '../../herdr/mods/percolator/watch.js'; // untyped too
const { watchView } = await import(WATCHVIEW);

const listingOf = (repo: string, pipes: [string, string[]][]) =>
  JSON.stringify({
    schema: 2,
    repo,
    profile: 'default',
    pipelines: pipes.map(([name, texts]) => ({
      name,
      default: false,
      router: false,
      ticket: 'required',
      inputs: [],
      exit: 'pr',
      exits: ['pr'],
      steps: [],
      loops: [],
      triggers: texts.map((text, i) => ({ id: `t${i}`, kind: 'label', text, ...(text.startsWith('every') ? { next: '2026-11-30T06:00:00.000Z', nextText: 'Mon 30 Nov 06:00' } : {}) })),
    })),
  });

/** A Watch tab on a panel connected to perc with one run on /a; `perc pipelines` answers from `listings` by --repo, any
 *  other perc call from `answers` in order (default: ok). Shared state lives in `store`. */
function watchTabOn(o: { panel?: Record<string, unknown>; listings?: Record<string, string>; answers?: { code: number; stdout: string; stderr: string }[]; store?: Record<string, unknown> } = {}) {
  const calls: string[][] = [];
  const store: Record<string, unknown> = o.store ?? {};
  const writes: [string, unknown][] = [];
  const listings = o.listings ?? { '/a': listingOf('/a', [['triage', ['issues labelled triage']], ['nightly', ['every day at 06:00']]]) };
  const answers = [...(o.answers ?? [])];
  fakes.exec = async (_cmd: string, args: string[]) => {
    calls.push(args);
    if (args[1] === 'pipelines') {
      const repo = args[args.indexOf('--repo') + 1]!;
      return repo in listings ? { code: 0, stdout: listings[repo], stderr: '' } : { code: 1, stdout: '', stderr: `no config in ${repo}` };
    }
    return answers.shift() ?? { code: 0, stdout: '', stderr: '' };
  };
  fakes.shared = (k: string) => store[k];
  fakes.setShared = (k: string, v: unknown) => {
    writes.push([k, v]);
    store[k] = v;
  };
  const { v } = pickerOn({
    conn: 'perc',
    perc: { node: 'node', cli: 'cli.ts' },
    runs: [{ id: 'r1', repo: '/a', createdAt: '2026-11-23T00:00:00Z', status: 'completed', pipeline: 'feature', ticket: null, trigger: null }],
    openSpaces: () => [],
    typing: false,
    handle: { focus() {} },
    filter: 'active',
    watcher: { state: 'off', label: 'Not watching', line: 'Not watching', button: 'start' },
    watcherJson: { alive: false, repos: [] },
    watchStartedAt: null,
    refresh() {},
    ...o.panel,
  });
  const w = new WatchTab(v);
  v.watch = w;
  const jobs: Promise<unknown>[] = [];
  const cx = {
    redraws: 0,
    notify() {
      this.redraws++;
    },
    spawn(fn: (cx: unknown) => Promise<unknown>) {
      jobs.push(fn(this));
    },
  };
  const settle = async () => {
    while (jobs.length) await jobs.shift();
  };
  const done = () => {
    delete fakes.exec;
    delete fakes.shared;
    delete fakes.setShared;
    delete fakes.pickFolder;
  };
  return { v, w, cx, calls, store, writes, settle, done };
}

test('the title-bar eye opens the Watch tab and starts nothing', async () => {
  const { v, cx, calls, settle, done } = watchTabOn();
  try {
    v.onCommand('watch', cx);
    await settle();
    assert.equal(v.filter, 'watch');
    assert.deepEqual(calls.filter((a) => a[1] === 'watch'), []);
  } finally {
    done();
  }
});

test('Start runs perc watch with the ticked pipelines and says Starting… until the heartbeat', async () => {
  const { v, w, cx, calls, store, settle, done } = watchTabOn();
  try {
    w.open(cx);
    await settle();
    w.toggle('/a', 'triage', cx);
    w.start(cx);
    await settle();
    assert.deepEqual(calls.find((a) => a[1] === 'watch'), ['cli.ts', 'watch', '--repo', '/a', '--pipeline', 'triage']);
    assert.equal(typeof v.watchStartedAt, 'number');
    assert.deepEqual(store['percolator.watch'], { added: [], ticked: { '/a': ['triage'] }, baseline: ['/a'] });
  } finally {
    done();
  }
});

test('Start is refused while nothing is ticked', async () => {
  const { w, cx, calls, settle, done } = watchTabOn();
  try {
    w.open(cx);
    await settle();
    w.start(cx);
    await settle();
    assert.deepEqual(calls.filter((a) => a[1] === 'watch'), []);
  } finally {
    done();
  }
});

const ALIVE = { alive: true, since: '2026-11-28T09:00:00.000Z', intervalS: 60, repos: [{ dir: '/a', pipelines: ['triage'] }] };

test('a tick clicked while a repo watched whole is not listed yet keeps that repo watched whole', async () => {
  const watcherJson = { alive: true, since: '2026-11-28T09:00:00.000Z', intervalS: 60, repos: [{ dir: '/a', pipelines: null }, { dir: '/b', pipelines: null }] };
  const listings: Record<string, string> = { '/a': listingOf('/a', [['triage', ['issues labelled triage']], ['nightly', ['every day at 06:00']]]) };
  const { w, cx, calls, settle, done } = watchTabOn({ panel: { watcherJson }, listings });
  try {
    w.open(cx);
    await settle();
    w.toggle('/a', 'triage', cx);
    // while /b is still not listed, Restart keeps watching it whole
    w.restart(cx);
    await settle();
    assert.deepEqual(calls.filter((a) => a[1] === 'watch').at(-1), ['cli.ts', 'watch', '--repo', '/a', '--pipeline', 'nightly', '--repo', '/b']);
    listings['/b'] = listingOf('/b', [['fix-ci', ['failed checks on main']]]);
    await w.load(cx);
    const b = w.rows().find((r: { repo: string }) => r.repo === '/b');
    assert.deepEqual(b.pipelines.map((p: { name: string; ticked: boolean }) => [p.name, p.ticked]), [['fix-ci', true]]);
    assert.deepEqual(watchBanner(w.rows(), watcherJson, ['/a', '/b']), { changes: 'Ticks changed: −triage in a', fresh: [] });
  } finally {
    done();
  }
});

test('Restart stops the watcher, then starts it with the new ticks, and stores the baseline', async () => {
  const { w, cx, calls, store, settle, done } = watchTabOn({ panel: { watcherJson: ALIVE } });
  try {
    w.open(cx);
    await settle();
    w.toggle('/a', 'nightly', cx);
    w.restart(cx);
    await settle();
    assert.deepEqual(calls.filter((a) => a[1] === 'watch'), [
      ['cli.ts', 'watch', 'stop'],
      ['cli.ts', 'watch', '--repo', '/a', '--pipeline', 'triage', '--pipeline', 'nightly'],
    ]);
    assert.deepEqual((store['percolator.watch'] as { baseline: string[] }).baseline, ['/a']);
  } finally {
    done();
  }
});

test('a failed stop on Restart shows its first stderr line and starts nothing', async () => {
  const { w, cx, calls, settle, done } = watchTabOn({
    panel: { watcherJson: ALIVE },
    answers: [{ code: 1, stdout: '', stderr: 'the watcher (pid 9) did not stop within 30s; end pid 9\nmore' }],
  });
  try {
    w.open(cx);
    await settle();
    w.toggle('/a', 'nightly', cx);
    w.restart(cx);
    await settle();
    assert.deepEqual(calls.filter((a) => a[1] === 'watch'), [['cli.ts', 'watch', 'stop']]);
    assert.equal(w.error, 'the watcher (pid 9) did not stop within 30s; end pid 9');
  } finally {
    done();
  }
});

test('ticking stores the choice in shared state percolator.watch', async () => {
  const { w, cx, writes, settle, done } = watchTabOn();
  try {
    w.open(cx);
    await settle();
    w.toggle('/a', null, cx);
    assert.deepEqual(writes.at(-1), ['percolator.watch', { added: [], ticked: { '/a': ['triage', 'nightly'] }, baseline: null }]);
    w.toggle('/a', 'nightly', cx);
    assert.deepEqual(writes.at(-1), ['percolator.watch', { added: [], ticked: { '/a': ['triage'] }, baseline: null }]);
  } finally {
    done();
  }
});

test('the tab reads the choice it stored', async () => {
  const { w, cx, settle, done } = watchTabOn({ store: { 'percolator.watch': { added: [], ticked: { '/a': ['nightly'] }, baseline: null } } });
  try {
    w.open(cx);
    await settle();
    assert.deepEqual(w.rows().map((r: { tick: string }) => r.tick), ['part']);
  } finally {
    done();
  }
});

test('fixtures mode keeps ticks on the view, never writes shared state, and says what Start would run', async () => {
  const { v, w, cx, calls, writes, settle, done } = watchTabOn({ panel: { conn: 'fixtures', fixture: 'C:/fx/status.json' } });
  fakes.readTextFile = async (file: string) => {
    assert.equal(file, 'C:/fx/watch-pipelines.json');
    return JSON.stringify({ '/a': JSON.parse(listingOf('/a', [['triage', ['issues labelled triage']]])) });
  };
  try {
    w.open(cx);
    await settle();
    w.toggle('/a', null, cx);
    w.start(cx);
    await settle();
    assert.deepEqual(writes, []);
    assert.deepEqual(calls, []);
    assert.equal(v.notice, 'Fixtures: would run perc watch --repo /a --pipeline triage');
  } finally {
    delete fakes.readTextFile;
    done();
  }
});

test('+ Add folder… adds the folder once and lists it', async () => {
  const { w, cx, calls, store, settle, done } = watchTabOn({ listings: { '/a': listingOf('/a', [['triage', ['x']]]), 'C:/src/web': listingOf('C:/src/web', [['review-pr', ['PRs opened']]]) } });
  fakes.pickFolder = async (o: { prompt: string }) => {
    assert.equal(o.prompt, 'Repo to watch');
    return 'C:/src/web';
  };
  try {
    w.open(cx);
    await settle();
    w.addFolder(cx);
    await settle();
    w.addFolder(cx);
    await settle();
    assert.deepEqual((store['percolator.watch'] as { added: string[] }).added, ['C:/src/web']);
    assert.ok(calls.some((a) => a[1] === 'pipelines' && a.includes('C:/src/web')));
    assert.deepEqual(w.rows().map((r: { name: string }) => r.name), ['a', 'web']);
    assert.equal(w.error, null);
  } finally {
    done();
  }
});

test('a folder with no triggers says "<name> has no pipelines with triggers"', async () => {
  const { w, cx, settle, done } = watchTabOn({ listings: { '/a': listingOf('/a', [['triage', ['x']]]), '/plain': listingOf('/plain', [['feature', []]]) } });
  fakes.pickFolder = async () => '/plain';
  try {
    w.open(cx);
    await settle();
    w.addFolder(cx);
    await settle();
    assert.equal(w.error, 'plain has no pipelines with triggers');
  } finally {
    done();
  }
});

test('clicking a run in the Watch tab selects it on Active as a board row does', () => {
  const { v, w, cx, done } = watchTabOn();
  const seen: string[] = [];
  Object.assign(v, {
    filter: 'watch',
    rows() {
      return [{ id: 'r9' }];
    },
    select(id: string) {
      seen.push(`select ${id}`);
    },
    revealRow() {
      seen.push('revealRow');
    },
  });
  try {
    w.openRun('r9', cx);
    assert.equal(v.filter, 'active');
    assert.deepEqual(seen, ['select r9', 'revealRow']);
  } finally {
    done();
  }
});

test('a status refresh lists the pipelines again once a shown next time has passed', async () => {
  const { w, cx, calls, settle, done } = watchTabOn();
  try {
    w.open(cx);
    await settle();
    const listed = () => calls.filter((a) => a[1] === 'pipelines').length;
    const before = listed();
    w.onStatus(cx, Date.parse('2026-11-30T05:00:00Z'));
    await settle();
    assert.equal(listed(), before);
    w.onStatus(cx, Date.parse('2026-11-30T06:00:00Z'));
    await settle();
    assert.equal(listed(), before + 1);
  } finally {
    done();
  }
});

test('the first status that shows a live watcher started elsewhere stores the offered repos as the baseline', async () => {
  const { v, w, cx, store, settle, done } = watchTabOn();
  try {
    w.open(cx);
    await settle();
    v.watcherJson = ALIVE;
    w.onStatus(cx, Date.parse('2026-11-28T10:00:00Z'));
    assert.deepEqual((store['percolator.watch'] as { baseline: string[] }).baseline, ['/a']);
  } finally {
    done();
  }
});

test('the watch/toggle/<repo>/<pipeline> command clicks that tick', async () => {
  const { v, w, cx, settle, done } = watchTabOn();
  try {
    v.onCommand('watch', cx);
    await settle();
    v.onCommand('watch/toggle/a/nightly', cx);
    assert.deepEqual(w.ticks(), { '/a': ['nightly'] });
    v.onCommand('watch/toggle/a', cx);
    assert.deepEqual(w.ticks(), { '/a': ['triage', 'nightly'] });
    v.onCommand('watch/off', cx);
    assert.equal(v.filter, 'active');
  } finally {
    done();
  }
});

// ---- drawing

/** Stands in Herdr's element builders with one chainable element whose `when` runs its branch, and a theme whose every
 *  colour is a string, so a view's drawing code runs end to end. */
async function drawable() {
  const base = (await import('gpui-base' as string)) as { Scrollbar: Record<string, unknown>; TextView: Record<string, unknown> };
  const ids: unknown[] = [];
  const texts: string[] = [];
  const clicks: Record<string, (...a: unknown[]) => unknown> = {}; // by the id set last before on_click
  const wheels: Record<string, (e: unknown, cx: unknown) => unknown> = {}; // by the id set last before on_scroll_wheel
  const el: any = new Proxy(function () {}, {
    get: (_t, k) => {
      if (k === 'when') return (c: unknown, f: (e: unknown) => unknown) => (c ? f(el) : el);
      if (k === 'id') return (id: unknown) => (ids.push(id), el);
      if (k === 'on_click') return (f: (...a: unknown[]) => unknown) => ((clicks[String(ids.at(-1))] = f), el);
      if (k === 'on_scroll_wheel') return (f: (e: unknown, cx: unknown) => unknown) => ((wheels[String(ids.at(-1))] = f), el);
      if (k === 'child') return (c: unknown) => (typeof c === 'string' && texts.push(c), el);
      return () => el;
    },
  });
  for (const n of ['div', 'v_flex', 'h_flex', 'svg', 'InputState.new', 'Input.new', 'Textarea.new', 'TextareaState.new', 'TextView.new', 'ScrollHandle.new', 'Popover.new', 'Collapsible.new']) fakes[n] = () => el;
  base.Scrollbar.vertical = () => el;
  base.TextView.markdown = () => el;
  const t = new Proxy({}, { get: () => '#888' });
  return {
    t,
    ids,
    texts,
    clicks,
    wheels,
    el,
    done() {
      for (const n of ['div', 'v_flex', 'h_flex', 'svg', 'InputState.new', 'Input.new', 'Textarea.new', 'TextareaState.new', 'TextView.new', 'ScrollHandle.new', 'Popover.new', 'Collapsible.new']) delete fakes[n];
      delete base.Scrollbar.vertical;
      delete base.TextView.markdown;
    },
  };
}

type Node = { calls: { name: string; args: unknown[] }[]; kids: unknown[] };
const NODE = Symbol('node');
const BUILDERS = ['div', 'v_flex', 'h_flex', 'svg', 'InputState.new', 'Input.new', 'Textarea.new', 'TextareaState.new', 'TextView.new', 'ScrollHandle.new', 'Popover.new', 'Collapsible.new'];

/** Like drawable(), but every builder call makes a new node that records its calls and children, so a test can ask
 *  where an element sits in the tree. */
async function drawTree() {
  const base = (await import('gpui-base' as string)) as { Scrollbar: Record<string, unknown>; TextView: Record<string, unknown> };
  const make = (): any => {
    const node: Node = { calls: [], kids: [] };
    const el: any = new Proxy(function () {}, {
      get: (_t, k) => {
        if (k === NODE) return node;
        if (k === 'when') return (c: unknown, f: (e: unknown) => unknown) => (c ? f(el) : el);
        if (k === 'child') return (c: unknown) => (node.kids.push(c), el);
        if (k === 'children') return (list: unknown[]) => (node.kids.push(...list), el);
        return (...args: unknown[]) => (node.calls.push({ name: String(k), args }), el);
      },
    });
    return el;
  };
  for (const n of BUILDERS) fakes[n] = () => make();
  fakes.terminals = () => [];
  fakes.agents = () => [];
  base.Scrollbar.vertical = () => make();
  base.TextView.markdown = () => make();
  const t = new Proxy({}, { get: () => '#888' });
  return {
    t,
    done() {
      for (const n of [...BUILDERS, 'terminals', 'agents']) delete fakes[n];
      delete base.Scrollbar.vertical;
      delete base.TextView.markdown;
    },
  };
}

const nodeOf = (x: any): Node | null => (typeof x === 'function' && x[NODE]) || null;
/** The nodes from `root` to the one with id `id`, else null. */
function pathTo(root: unknown, id: string): Node[] | null {
  const n = nodeOf(root);
  if (!n) return null;
  if (n.calls.some((c) => c.name === 'id' && c.args[0] === id)) return [n];
  for (const k of n.kids) {
    const p = pathTo(k, id);
    if (p) return [n, ...p];
  }
  return null;
}
/** Whether `root`'s subtree holds the text `text`. */
function holdsText(root: unknown, text: string): boolean {
  if (root === text) return true;
  const n = nodeOf(root);
  return Boolean(n && n.kids.some((k) => holdsText(k, text)));
}
const callsOf = (n: Node) => n.calls.map((c) => c.name);
const idsIn = (root: unknown): string[] => {
  const n = nodeOf(root);
  if (!n) return [];
  return [...n.calls.filter((c) => c.name === 'id').map((c) => String(c.args[0])), ...n.kids.flatMap(idsIn)];
};

const TURN: string = '../../herdr/mods/percolator/turn.js'; // untyped too
const { askOf: askOfCard, initialForm: firstFormOf } = await import('../../herdr/mods/percolator/model.js' as string);
const { activeSlot, historyFold, turn } = await import(TURN);

const PLAN = { step: 'plan', key: 'plan', path: 'C:/r/plan.md' };
const SIX = ['One?', 'Two?', 'Three?', 'Four?', 'Five?', 'Six?'];
/** A panel asking `kind` (six items, a file to read unless `review` is empty), ready to draw its box. */
function boxPanel(kind: 'questions' | 'findings', items = SIX, review: unknown[] = [PLAN]) {
  const run: any = asking(kind);
  run.attention.asked.items = askedItems(items);
  run.attention.review = review;
  run.attention.asked.tabs = review.length ? [{ label: 'plan.md', path: 'steps/plan/1/outputs/plan.md', file: 'C:/r/plan.md' }] : [];
  const made = panelAsking(run);
  made.p.syncAsks();
  const ask = askOfCard(run);
  const card = { form: firstFormOf(ask), tab: 'ask', cursor: 0, noting: null, focused: false };
  Object.assign(made.p, {
    cardScroll: { scroll_to_item() {} },
    cardOf: () => card,
    cardField: () => ({}),
    readerMaxH: () => 300,
    inWindow: () => false,
    area: 600,
    files: { 'C:/r/plan.md': '# Plan\n\nText.' },
    boxFile: review.length ? 'C:/r/plan.md' : null,
    resolve: (x: string) => x,
    rejecting: false,
    feedback: {},
  });
  return { ...made, run, card };
}
/** `id`'s path from `root`, failing with the ids drawn when it is not there. */
function must(root: unknown, id: string): Node[] {
  const p = pathTo(root, id);
  assert.ok(p, `${id} is not drawn: ${idsIn(root).join(' | ')}`);
  return p;
}
const under = (path: Node[], id: string) => path.some((n) => n.calls.some((c) => c.name === 'id' && c.args[0] === id));

test('in two columns an asking box scrolls its questions and reader and keeps Submit and the error in view (#60)', async () => {
  const d = await drawTree();
  try {
    const { p, run, card } = boxPanel('questions');
    p.actError = 'Answer question 6 or mark it N/A';
    const root = turn(p, d.t, run, false, ['box'], true);
    const body = must(root, 'card-body').at(-1)!;
    assert.ok(callsOf(body).includes('overflow_y_scroll') && !callsOf(body).includes('flex_none'), `it shrinks to the room left: ${callsOf(body).join(' ')}`);
    assert.ok(body.calls.some((c) => c.name === 'track_scroll' && c.args[0] === p.cardScroll), 'the cursor can scroll its item into view');
    assert.ok(under(must(root, 'card-na-6'), 'card-body'), 'the sixth N/A tick scrolls in the card');
    assert.ok(!under(must(root, 'card-tab-ask'), 'card-body'), 'the tabs stay above the items');
    card.tab = 'steps/plan/1/outputs/plan.md';
    const read = turn(p, d.t, run, false, ['box'], true);
    assert.ok(under(must(read, 'card-reader-frame'), 'card-body'), "a raw tab's reader scrolls in the card");
    assert.ok(!under(must(read, 'card-tab-ask'), 'card-reader-frame'), 'the tabs stay above it');
    const answer = must(root, 'card-btn-answer');
    assert.ok(under(answer, 'attention-box') && !under(answer, 'card-body'), 'Submit is in the box, outside the scroll');
    const box = must(root, 'attention-box').at(-1)!;
    assert.ok(callsOf(box).includes('min_h') && !callsOf(box).includes('flex_none'), callsOf(box).join(' '));
    const outside = box.kids.filter((k) => !pathTo(k, 'card-body'));
    assert.ok(outside.some((k) => holdsText(k, 'Answer question 6 or mark it N/A')), 'the error is outside the scroll');
  } finally {
    d.done();
  }
});

test('in two columns a box with little in it stays as tall as its content, the buttons right under it (#59)', async () => {
  const d = await drawTree();
  try {
    const { p, run } = boxPanel('questions', ['One?', 'Two?'], []);
    const root = turn(p, d.t, run, false, ['box'], true);
    const box = must(root, 'attention-box').at(-1)!;
    assert.ok(!callsOf(box).includes('flex_1') && !callsOf(box).includes('flex_grow'), callsOf(box).join(' '));
    const at = box.kids.findIndex((k) => pathTo(k, 'card-body'));
    assert.ok(at >= 0, idsIn(root).join(' | '));
    assert.ok(pathTo(box.kids[at + 1], 'card-btn-answer'), 'the buttons come right after the card');
  } finally {
    d.done();
  }
});

test('in two columns the findings ticks and a gate reader scroll while Submit, Send and Cancel stay in view', async () => {
  const d = await drawTree();
  try {
    const f = boxPanel('findings');
    const froot = turn(f.p, d.t, f.run, false, ['box'], true);
    assert.ok(under(must(froot, 'card-tick-6'), 'card-body'), 'the sixth tick scrolls');
    assert.ok(!under(must(froot, 'card-btn-answer'), 'card-body'), 'the buttons stay in view');
    const g = boxPanel('questions');
    g.run.attention = { kind: 'gate', message: 'groom is waiting for you', actions: ['approve', 'reject'], review: [PLAN] };
    g.p.rejecting = true;
    const groot = turn(g.p, d.t, g.run, false, ['box'], true);
    assert.ok(under(must(groot, 'box-reader-frame'), 'box-body'), 'the reader scrolls');
    for (const id of ['reject-send', 'reject-cancel']) {
      const at = must(groot, id);
      assert.ok(under(at, 'attention-box') && !under(at, 'box-body'), `${id} stays in view`);
    }
  } finally {
    d.done();
  }
});

test('in one column the asking box is drawn as before: no inner scroll, everything in the one box', async () => {
  const d = await drawTree();
  try {
    const { p, run } = boxPanel('questions');
    const root = activeSlot(p, d.t, run, false);
    assert.equal(pathTo(root, 'box-body'), null);
    assert.ok(callsOf(must(root, 'attention-box').at(-1)!).includes('flex_none'));
    for (const id of ['card-na-6', 'card-btn-answer']) assert.ok(under(must(root, id), 'attention-box'), id);
  } finally {
    d.done();
  }
});

test('a box whose detail names its transcript draws the text after the link without its leading comma', async () => {
  const d = await drawTree();
  try {
    const { p, run } = boxPanel('questions', ['One?'], []);
    run.attention.detail = 'the agent stopped; see S/t.txt,saved screens';
    run.attention.transcript = 'S/t.txt';
    for (const fill of [false, true]) {
      const root = activeSlot(p, d.t, run, false, fill);
      assert.ok(holdsText(root, 'saved screens'), `fill ${fill}`);
    }
  } finally {
    d.done();
  }
});

// ── the card (#96): turn.js draws it from model.js and calls the panel's card handlers ──

const { askOf: askOfRun, initialForm: firstForm } = await import(MODEL);

const CARD_TABS = [
  { label: 'plan.md', path: 'steps/plan/1/outputs/plan.md', file: 'C:/runs/x/steps/plan/1/outputs/plan.md' },
  { label: 'pr_diff.md', path: 'pr_diff.md', missing: true },
];
const CARD_ITEMS = [
  { text: '## F1 Skips the migration [agree]\n\nwhy', label: 'F1 Skips the migration', tag: 'agree' },
  {
    text: '## F2 Rename the flag',
    label: 'F2 Rename the flag',
    author: 'alice',
    link: 'https://github.com/o/r/pull/9#discussion_r11',
    location: 'src/a.ts:3',
    reply: { fixed: 'Renamed.', declined: 'Keeping it.', post: true },
  },
  { text: '## F3 Lint [owner]', label: 'F3 Lint', tag: 'owner', author: 'ci[bot]', link: 'https://github.com/o/r/pull/9#discussion_r12', reply: { fixed: 'Fixed.', declined: 'No.', post: false } },
];

/** A run whose attention is `attention`, and a panel drawing its card: `state` is what cardOf gives, every handler
 *  call is recorded in `calls`. */
function cardPanel(attention: Record<string, unknown>, state: Record<string, unknown> = {}) {
  const run: any = { id: 'r1', repo: 'C:/src/app', status: 'paused', createdAt: '2026-11-23T00:00:00Z', attention: { since: '2026-11-23T00:00:00Z', message: 'm', ...attention } };
  const ask = askOfRun(run);
  const calls: unknown[][] = [];
  const rec = (name: string) => (...args: unknown[]) => void calls.push([name, ...args.slice(0, -1)]);
  const card = { form: ask ? firstForm(ask) : null, tab: 'ask', cursor: 0, noting: null, focused: false, ...state };
  const p: any = {
    area: 600,
    files: { 'C:/runs/x/steps/plan/1/outputs/plan.md': '# Plan' },
    resolve: (x: string) => x,
    readerMaxH: () => 300,
    inWindow: () => false,
    busy: null,
    actError: null,
    said: null,
    rejecting: false,
    feedback: {},
    boxFile: null,
    cardOf: (r: unknown) => (r === run ? card : null),
    cardField: (kind: string, i: number) => ({ field: kind, i }),
    ...Object.fromEntries(['cardFocus', 'cardTab', 'cardTick', 'cardNa', 'cardExpand', 'cardNote', 'cardPost', 'cardPress'].map((n) => [n, rec(n)])),
  };
  return { run, p, card, calls };
}
/** Clicks the element with id `id` under `root`. */
function clickOn(root: unknown, id: string) {
  const el = must(root, id).at(-1)!;
  const on = el.calls.find((c) => c.name === 'on_click');
  assert.ok(on, `${id} takes no click`);
  (on.args[0] as (e: unknown, cx: unknown) => void)(null, { notify() {}, open_url() {} });
}
const clickable = (root: unknown, id: string) => must(root, id).at(-1)!.calls.some((c) => c.name === 'on_click');
const GATE_FINDINGS = { kind: 'gate-findings', actions: ['answer', 'reject'], asked: { step: 'approve-plan', attempt: 1, items: CARD_ITEMS, tabs: CARD_TABS, ticked: 'back', backTo: 'plan' } };

test('a findings gate draws one card: its tabs, each item with tick, tag, who and where, reply, and the buttons cardButtons gives', async () => {
  const d = await drawTree();
  try {
    const { run, p } = cardPanel(GATE_FINDINGS);
    const root = activeSlot(p, d.t, run, false);
    for (const text of ['Concerns · 3', 'plan.md', 'pr_diff.md', '1. F1 Skips the migration', 'agree', 'owner', '@alice · src/a.ts:3', 'Post reply'])
      assert.ok(holdsText(root, text), text);
    for (const [id, label] of [['card-btn-answer', 'Send 1 back to plan'], ['card-btn-answer-none', 'Approve as is'], ['card-btn-reject', 'Reject…']])
      assert.ok(must(root, id).at(-1)!.kids.includes(label), label);
    assert.equal(pathTo(root, 'act-answer'), null, "the attention's own buttons give way to the card's");
    assert.ok(must(root, 'card-reply-2'), 'a PR item shows its reply field');
    assert.equal(pathTo(root, 'card-reply-1'), null, 'no reply without a drafted one');
    assert.ok(clickable(root, 'card-post-2'));
    assert.ok(!clickable(root, 'card-post-3'), "a bot's Post reply is not switchable (R19)");
  } finally {
    d.done();
  }
});

test('clicking the card calls its handlers: focus, tab, tick, expand, note, post, buttons', async () => {
  const d = await drawTree();
  try {
    const { run, p, calls } = cardPanel(GATE_FINDINGS);
    const root = activeSlot(p, d.t, run, false);
    for (const id of ['card', 'card-tab-steps/plan/1/outputs/plan.md', 'card-tick-2', 'card-label-2', 'card-note-2', 'card-post-2', 'card-btn-answer-none', 'card-btn-reject'])
      clickOn(root, id);
    assert.deepEqual(calls, [
      ['cardFocus'],
      ['cardTab', 'steps/plan/1/outputs/plan.md'],
      ['cardTick', 1],
      ['cardExpand', 1],
      ['cardNote', 1],
      ['cardPost', 1],
      ['cardPress', { action: 'answer', label: 'Approve as is', none: true }],
      ['cardPress', { action: 'reject', label: 'Reject…' }],
    ]);
  } finally {
    d.done();
  }
});

test('an item shows its full text expanded, and its note field while noted or being noted', async () => {
  const d = await drawTree();
  try {
    const { run, p, card } = cardPanel(GATE_FINDINGS, { noting: 0 });
    (card.form as any).expanded[1] = true;
    (card.form as any).notes[2] = 'mine';
    const root = activeSlot(p, d.t, run, false);
    assert.ok(must(root, 'card-text-2'));
    assert.equal(pathTo(root, 'card-text-1'), null);
    assert.ok(must(root, 'card-note-field-1'), 'the note being written');
    assert.ok(must(root, 'card-note-field-3'), 'a note written');
    assert.equal(pathTo(root, 'card-note-field-2'), null);
  } finally {
    d.done();
  }
});

test('a raw tab shows its file in the reader, a missing one says it was not written', async () => {
  const d = await drawTree();
  try {
    const a = cardPanel(GATE_FINDINGS, { tab: 'steps/plan/1/outputs/plan.md' });
    const shown = activeSlot(a.p, d.t, a.run, false);
    assert.ok(must(shown, 'card-reader-frame'));
    assert.equal(pathTo(shown, 'card-tick-1'), null, 'the items are on their own tab');
    const b = cardPanel(GATE_FINDINGS, { tab: 'pr_diff.md' });
    const missing = activeSlot(b.p, d.t, b.run, false);
    assert.ok(holdsText(missing, 'pr_diff.md — not written'));
    assert.equal(pathTo(missing, 'card-reader-frame'), null);
  } finally {
    d.done();
  }
});

test('questions draw an answer field, its recommendation and N/A each, and Agree to all recommended', async () => {
  const d = await drawTree();
  try {
    const items = [{ text: 'Which db?', label: 'Which db?', recommendation: 'Postgres' }, { text: 'Why?', label: 'Why?' }];
    const { run, p, calls } = cardPanel({ kind: 'questions', actions: ['answer'], asked: { step: 'plan', attempt: 1, items, tabs: [] } });
    const root = activeSlot(p, d.t, run, false);
    for (const text of ['Questions · 2', 'Recommended: Postgres', 'Agree to all recommended', 'Submit']) assert.ok(holdsText(root, text), text);
    assert.ok(must(root, 'card-input-1') && must(root, 'card-input-2'));
    clickOn(root, 'card-na-2');
    clickOn(root, 'card-btn-agree-all');
    clickOn(root, 'card-btn-answer');
    assert.deepEqual(calls, [['cardNa', 1], ['cardPress', { action: 'agree-all', label: 'Agree to all recommended' }], ['cardPress', { action: 'answer', label: 'Submit' }]]);
  } finally {
    d.done();
  }
});

test('a plain gate with show draws only its tabs and Approve / Reject…; one without show keeps its reader', async () => {
  const d = await drawTree();
  try {
    const { run, p, calls } = cardPanel(
      { kind: 'gate', actions: ['approve', 'reject'], asked: { step: 'approve-groom', attempt: 1, items: [], tabs: CARD_TABS } },
      { tab: 'steps/plan/1/outputs/plan.md' },
    );
    const root = activeSlot(p, d.t, run, false);
    assert.ok(holdsText(root, 'plan.md') && holdsText(root, 'pr_diff.md'));
    assert.ok(must(root, 'card-reader-frame'));
    clickOn(root, 'card-btn-approve');
    assert.deepEqual(calls, [['cardPress', { action: 'approve', label: 'Approve' }]]);
    assert.equal(pathTo(root, 'act-approve'), null);
    const old = cardPanel({ kind: 'gate', actions: ['approve', 'reject'], review: [PLAN] });
    old.p.boxFile = 'C:/r/plan.md';
    old.p.files['C:/r/plan.md'] = '# Plan';
    const oroot = activeSlot(old.p, d.t, old.run, false);
    assert.ok(must(oroot, 'box-reader-frame') && must(oroot, 'act-approve'));
    assert.equal(pathTo(oroot, 'card'), null);
  } finally {
    d.done();
  }
});

const BOARD: string = '../../herdr/mods/percolator/board.js'; // untyped too
const { board } = await import(BOARD);

for (const filter of ['active', 'all'] as const) {
  test(`the empty board on ${filter} offers + New run, which opens the start picker, instead of the perc run line`, async () => {
    const d = await drawable();
    try {
      const opened: unknown[] = [];
      const p = { filter, picker: { openStart: (cx: unknown) => opened.push(cx) } };
      board(p, d.t, true, []);
      assert.ok(d.ids.includes('empty-new-run'), d.ids.join(' | '));
      assert.ok(d.texts.includes('+ New run'), d.texts.join(' | '));
      assert.ok(!d.texts.includes('perc run <ticket> [--pipeline <name>]'), d.texts.join(' | '));
      const cx = { notify() {} };
      d.clicks['empty-new-run'](null, cx);
      assert.deepEqual(opened, [cx]);
    } finally {
      d.done();
    }
  });
}

for (const shows of ['runs', 'start', 'config', 'watch'] as const) {
  test(`the panel's body draws the ${shows} area without throwing`, async () => {
    const { v, cx, settle, done } = watchTabOn();
    const d = await drawable();
    try {
      v.loaded = true;
      v.area = { height: 600 };
      Object.assign(v, { drag: true, ratio: 0.4 }); // the board ratio of a drag: no localStorage outside Herdr
      const fs = await import('node:fs');
      const path = await import('node:path');
      const fixture = path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'status.json');
      v.runs = [...JSON.parse(fs.readFileSync(fixture, 'utf8')).runs, ...v.runs]; // r1 (on /a) stays for the picker
      v.sel = HOTFIX;
      Object.assign(v, { files: {}, stopSel: null, unfolded: [], rejecting: false, width: 900 });
      if (shows === 'watch') {
        v.watch.open(cx);
        await settle();
      }
      v.config = new ConfigTab(v);
      if (shows === 'config') v.filter = 'config';
      if (shows === 'start') v.picker.start = { repo: '/a' };
      assert.equal(v.areaShows(true), shows);
      for (const cols of ['one', 'two']) assert.ok(v.body(d.t, { narrow: false, cols, fold: false }));
    } finally {
      d.done();
      done();
    }
  });
}

const CONFIGVIEW: string = '../../herdr/mods/percolator/config.js'; // untyped too
const { configView } = await import(CONFIGVIEW);

test('the Config tab draws each fixture pipeline as a flow, and a clicked stage opens its details and file', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const view = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'config.json'), 'utf8'));
  const { c, cx } = configTabOn();
  try {
    c.view = view;
    c.repo = view.repo;
    for (const pipeline of view.pipelines) {
      for (const changedOnly of [true, false]) {
        for (const at of [{ narrow: false, fold: false }, { narrow: true, fold: true }]) {
          const d = await drawable();
          try {
            Object.assign(c, { pipeline, changedOnly, expanded: null, folds: ['Rules', 'Profile work'] });
            configView(c, d.t, at, []);
            assert.ok(d.texts.includes(pipeline === view.default ? `${pipeline} (default)` : pipeline), d.texts.join(' | '));
            assert.ok(d.texts.includes('INTAKE'), `${pipeline}: ${d.texts.join(' | ')}`);
            assert.equal(d.texts.includes('ENDS WITH ONE OF (first that matches)'), pipeline === 'release-notes', pipeline);
            assert.ok(!d.texts.includes('Open ↗'), 'Open ↗ only on the expanded row');
          } finally {
            d.done();
          }
        }
      }
    }
    const d = await drawable();
    try {
      Object.assign(c, { pipeline: 'feature', changedOnly: true, expanded: null });
      configView(c, d.t, { narrow: false, fold: false }, []);
      const implementId = configFlow(view, 'feature', { changedOnly: true }).stages.find((s: { name: string }) => s.name === 'implement')!.id;
      d.clicks[`cfg-row-${implementId}`](null, cx);
      assert.equal(c.expanded, implementId);
    } finally {
      d.done();
    }
    const e = await drawable();
    try {
      configView(c, e.t, { narrow: false, fold: false }, []);
      assert.ok(e.texts.includes('bindings.implement'), e.texts.join(' | '));
      assert.ok(e.texts.includes('Open ↗'), e.texts.join(' | '));
      assert.ok(e.texts.some((x) => x.startsWith('set in profile:work · ')), e.texts.join(' | '));
      e.clicks[`cfg-open-${c.expanded}`](null, cx);
      const implement = view.values.find((v: { key: string }) => v.key === 'bindings.implement');
      assert.deepEqual(cx.opened, [fileUrl(implement.file)]);
    } finally {
      e.done();
    }
  } finally {
    delete fakes.exec;
  }
});

test('the Config tab shows a stage prompt in the docked panel (narrow) and hides it only when folded', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const view = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'config.json'), 'utf8'));
  const { c } = configTabOn();
  const prompt = 'Groom the ticket into acceptance criteria.';
  try {
    Object.assign(c, { view, repo: view.repo, pipeline: 'feature', changedOnly: true, expanded: null });
    for (const [at, shown] of [[{ narrow: true, fold: false }, true], [{ narrow: true, fold: true }, false]] as const) {
      const d = await drawable();
      try {
        configView(c, d.t, at, []);
        assert.equal(d.texts.includes(prompt), shown, JSON.stringify(at));
      } finally {
        d.done();
      }
    }
  } finally {
    delete fakes.exec;
  }
});

test('two statuses in a row while a next time is due start one listing, not one each', async () => {
  const { w, cx, calls, settle, done } = watchTabOn();
  try {
    w.open(cx);
    await settle();
    const listed = () => calls.filter((a) => a[1] === 'pipelines').length;
    const before = listed();
    w.onStatus(cx, Date.parse('2026-11-30T06:00:00Z'));
    w.onStatus(cx, Date.parse('2026-11-30T06:00:01Z'));
    await settle();
    assert.equal(listed(), before + 1);
    assert.notEqual(w.lists['/a'], 'loading');
  } finally {
    done();
  }
});

test('a stored baseline survives a fresh Watch tab seeing the watcher alive', async () => {
  const stored = { added: [], ticked: { '/a': ['triage'] }, baseline: ['/old'] };
  const { v, w, cx, store, settle, done } = watchTabOn({ store: { 'percolator.watch': stored } });
  try {
    w.open(cx);
    await settle();
    v.watcherJson = ALIVE;
    w.onStatus(cx, Date.parse('2026-11-28T10:00:00Z'));
    assert.deepEqual((store['percolator.watch'] as { baseline: string[] }).baseline, ['/old']);
  } finally {
    done();
  }
});

test('the Watch tab offers Restart to apply only when the ticks differ from what is watched, not for the new-repo note alone', async () => {
  const b = listingOf('/b', [['triage', ['issues labelled triage']]]);
  for (const [ticked, restart] of [[['triage'], false], [['triage', 'nightly'], true]] as const) {
    const store = { 'percolator.watch': { added: ['/b'], ticked: { '/a': ticked }, baseline: ['/a'] } };
    const { v, w, cx, settle, done } = watchTabOn({ store, listings: { '/a': listingOf('/a', [['triage', ['issues labelled triage']], ['nightly', ['every day at 06:00']]]), '/b': b } });
    const d = await drawable();
    try {
      w.open(cx);
      await settle();
      v.watcherJson = ALIVE;
      watchView(v, d.t, false);
      assert.ok(d.texts.includes('b has triggers but is not watched · tick it to watch it'), d.texts.join(' | '));
      assert.equal(d.ids.includes('watch-restart'), restart, `ticked ${ticked.join(', ')}`);
    } finally {
      d.done();
      done();
    }
  }
});

// ---- a step's sub-agents


/** A panel (`conn`) whose perc calls wait until the test answers them, and a cx that records opened URLs. */
function panelOpening(conn: 'perc' | 'fixtures') {
  const calls: Exec[] = [];
  fakes.exec = (cmd: string, args: string[], opts: { timeout?: number }) => new Promise((answer) => calls.push({ cmd, args, opts, answer }));
  const p = Object.assign(Object.create(Percolator.prototype), { conn, perc: { node: 'node', cli: 'cli.ts' }, actError: 'stale', said: 'stale', subagentsOpen: false });
  const jobs: Promise<unknown>[] = [];
  const cx = {
    opened: [] as string[],
    notify() {},
    spawn(fn: (cx: unknown) => Promise<unknown>) {
      jobs.push(fn(this));
    },
    open_url(url: string) {
      this.opened.push(url);
    },
  };
  const settle = async () => {
    while (jobs.length) await jobs.shift();
  };
  return { p, cx, calls, settle, done: () => delete fakes.exec };
}

test('opening a sub-agent in fixtures mode says what perc it would run', () => {
  const { p, cx, calls, done } = panelOpening('fixtures');
  try {
    p.openSubagent('t16-20261121-040000-1a2b', 'a8b6c3d45f7a9e1a', cx);
    assert.equal(p.said, 'Fixtures: would run perc subagent t16-20261121-040000-1a2b a8b6c3d45f7a9e1a');
    assert.equal(p.actError, null);
    assert.deepEqual([calls.length, cx.opened], [0, []]);
  } finally {
    done();
  }
});

test('opening a sub-agent runs perc subagent and opens the path it prints, as the Config tab opens a file', async () => {
  const { p, cx, calls, settle, done } = panelOpening('perc');
  try {
    p.openSubagent('t16-20261121-040000-1a2b', 'a8b6c3d45f7a9e1a', cx);
    assert.deepEqual([calls[0]!.cmd, calls[0]!.args], ['node', ['cli.ts', 'subagent', 't16-20261121-040000-1a2b', 'a8b6c3d45f7a9e1a']]);
    const file = 'C:\\Users\\me\\My Runs\\t16\\subagents\\a8b6c3d45f7a9e1a.md';
    calls[0]!.answer({ code: 0, stdout: `${file}\r\n`, stderr: '' });
    await settle();
    const c = Object.assign(Object.create(ConfigTab.prototype), {});
    const seen = { opened: [] as string[], open_url(u: string) { this.opened.push(u); } };
    c.openFile(file, seen);
    assert.deepEqual(cx.opened, seen.opened);
    assert.equal(cx.opened[0], 'file:///C:/Users/me/My%20Runs/t16/subagents/a8b6c3d45f7a9e1a.md');
    assert.deepEqual([p.actError, p.said], [null, null]);
  } finally {
    done();
  }
});

test('a failed perc subagent shows the first line of its stderr and opens nothing', async () => {
  const { p, cx, calls, settle, done } = panelOpening('perc');
  try {
    p.openSubagent('t16-20261121-040000-1a2b', 'nope', cx);
    calls[0]!.answer({ code: 1, stdout: '', stderr: 'run t16-20261121-040000-1a2b: no sub-agent nope; run perc status\nmore\n' });
    await settle();
    assert.equal(p.actError, 'run t16-20261121-040000-1a2b: no sub-agent nope; run perc status');
    assert.deepEqual(cx.opened, []);
  } finally {
    done();
  }
});

test("opening a session log opens the log's file", () => {
  const { p, cx, done } = panelOpening('perc');
  try {
    p.openLog('C:\\Users\\me\\.claude\\projects\\a b\\s.jsonl', cx);
    assert.deepEqual(cx.opened, ['file:///C:/Users/me/.claude/projects/a%20b/s.jsonl']);
  } finally {
    done();
  }
});

const fixtureRun = async (prefix: string) => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const fixture = path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'status.json');
  return JSON.parse(fs.readFileSync(fixture, 'utf8')).runs.find((r: { id: string }) => r.id.startsWith(prefix));
};

test("the running step's sub-agents sit under its agent card, each opens, and the earlier ones unfold and fold back", async () => {
  const run = await fixtureRun('t16');
  const opened: string[][] = [];
  const logs: string[] = [];
  const p = { subagentsOpen: false, openSubagent: (r: string, a: string) => opened.push([r, a]), openLog: (f: string) => logs.push(f), openAgent() {} };
  const cx = { redraws: 0, notify() { this.redraws++; } };
  fakes.terminals = () => [];
  fakes.agents = () => [];
  const d = await drawable();
  try {
    activeSlot(p, d.t, run, false);
    for (const text of ['Sub-agents · 7 of 8 done', 'Session log ↗', 'Fix the coverage threshold', 'Write tests for the check order', '3 earlier ▾']) {
      assert.ok(d.texts.includes(text), `${text}: ${d.texts.join(' | ')}`);
    }
    assert.ok(!d.texts.includes('Explore the coverage gaps'), 'folded away');
    d.clicks['subagent-a8b6c3d45f7a9e1a'](null, cx);
    assert.deepEqual(opened, [[run.id, 'a8b6c3d45f7a9e1a']]);
    d.clicks['subagents-log'](null, cx);
    assert.deepEqual(logs, [run.timeline.at(-1).session.log]);
    d.clicks['subagents-earlier'](null, cx);
    assert.equal(p.subagentsOpen, true);
    assert.ok(cx.redraws > 0);
  } finally {
    d.done();
  }
  const e = await drawable();
  try {
    activeSlot(p, e.t, run, false);
    assert.ok(e.texts.includes('Explore the coverage gaps'), e.texts.join(' | '));
    assert.ok(!e.texts.includes('3 earlier ▾'), e.texts.join(' | '));
    e.clicks['subagents-fewer'](null, cx);
    assert.equal(p.subagentsOpen, false);
  } finally {
    e.done();
  }
  const f = await drawable();
  try {
    activeSlot(p, f.t, run, false);
    assert.ok(f.texts.includes('3 earlier ▾'), f.texts.join(' | '));
    assert.ok(!f.texts.includes('Show fewer ▴'), f.texts.join(' | '));
    assert.ok(!f.texts.includes('Explore the coverage gaps'), 'folded away again');
  } finally {
    f.done();
    delete fakes.terminals;
    delete fakes.agents;
  }
});

test('a running step without sub-agents draws no sub-agent box', async () => {
  const run = await fixtureRun('t16');
  const timeline = run.timeline.map((x: Record<string, unknown>, i: number, all: unknown[]) => (i === all.length - 1 ? { ...x, session: null } : x));
  fakes.terminals = () => [];
  fakes.agents = () => [];
  const d = await drawable();
  try {
    activeSlot({ subagentsOpen: false, openAgent() {} }, d.t, { ...run, timeline }, false);
    assert.ok(!d.texts.some((x) => x.startsWith('Sub-agents')), d.texts.join(' | '));
    assert.ok(!d.ids.includes('subagents-log'), d.ids.join(' | '));
  } finally {
    d.done();
    delete fakes.terminals;
    delete fakes.agents;
  }
});

test("a history row notes its attempt's sub-agents as a link that opens the session log", async () => {
  const run = await fixtureRun('t16');
  const logs: string[] = [];
  const p = { historyOpen: true, openLog: (f: string) => logs.push(f) };
  const d = await drawable();
  try {
    historyFold(p, d.t, run);
    assert.ok(d.texts.includes('2 sub-agents · log ↗'), d.texts.join(' | '));
    d.clicks['history-log-plan#1'](null, { notify() {} });
    assert.deepEqual(logs, [run.timeline.find((x: { step: string }) => x.step === 'plan').session.log]);
  } finally {
    d.done();
  }
});

// ---- nested scroll areas keep the wheel (#26)

const UI: string = '../../herdr/mods/percolator/ui.js'; // untyped too
const { scrollY, inlineReader } = await import(UI);

const wheel = { delta: { x: 0, y: 40 }, touch_phase: 'moved', position: { x: 0, y: 0 }, modifiers: {} };
const stopper = () => ({ stops: 0, stop_propagation() { this.stops++; } });

test('a wheel over a nested scroll area stops there, up or down, so the panel around it does not scroll', async () => {
  const d = await drawable();
  try {
    scrollY('history', d.el);
    const cx = stopper();
    d.wheels['history-area']!(wheel, cx);
    d.wheels['history-area']!({ ...wheel, delta: { x: 0, y: -40 } }, cx);
    assert.equal(cx.stops, 2);
    assert.ok(!('history' in d.wheels), 'the wheel is caught around the area, not on it: its own scrolling runs first');
  } finally {
    d.done();
  }
});

for (const fill of [false, true]) {
  test(`the ${fill ? 'filling' : 'capped'} reader keeps the wheel: the box reader and the strip reader`, async () => {
    const d = await drawable();
    try {
      const path = 'C:/runs/r/steps/groom/1/outputs/groomed_ticket.md';
      const p = { files: { [path]: '# Doc' }, inWindow: () => false, readerMaxH: () => 300, popOut() {} };
      for (const id of ['box-reader', 'strip-reader']) {
        inlineReader(p, d.t, path, id, fill);
        const cx = stopper();
        d.wheels[`${id}-area`]!(wheel, cx);
        assert.equal(cx.stops, 1, id);
      }
    } finally {
      d.done();
    }
  });
}

test('the open run history keeps the wheel', async () => {
  const run = await fixtureRun('t16');
  const d = await drawable();
  try {
    historyFold({ historyOpen: true, openLog() {} }, d.t, run);
    const cx = stopper();
    d.wheels['history-area']!(wheel, cx);
    assert.equal(cx.stops, 1);
  } finally {
    d.done();
  }
});

test("the panel's own scroll areas don't catch the wheel", async () => {
  const { v, done } = watchTabOn();
  const d = await drawable();
  try {
    v.loaded = true;
    v.area = { height: 600 };
    Object.assign(v, { drag: true, ratio: 0.4 });
    const fs = await import('node:fs');
    const path = await import('node:path');
    const fixture = path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'status.json');
    v.runs = [...JSON.parse(fs.readFileSync(fixture, 'utf8')).runs, ...v.runs];
    v.sel = HOTFIX;
    Object.assign(v, { files: {}, stopSel: null, unfolded: [], rejecting: false, width: 900, historyOpen: false });
    v.config = new ConfigTab(v);
    for (const cols of ['one', 'two']) v.body(d.t, { narrow: false, cols, fold: false });
    // body draws these three only while their tab shows; drawn here directly, each adds no wheel handler at all
    const at = { narrow: false, cols: 'one', fold: false };
    v.picker.start = { mode: 'new', run: null, repo: '/a', auto: false, pick: null, tickets: [], ticket: '', error: null, said: null };
    for (const frame of ['configFrame', 'watchFrame', 'startFrame']) {
      const before = Object.keys(d.wheels).join();
      v[frame](d.t, at);
      assert.equal(Object.keys(d.wheels).join(), before, `${frame} catches no wheel`);
    }
    for (const id of ['detail', 'config', 'watch', 'start']) {
      assert.ok(d.ids.includes(id), `${id} was drawn`);
      assert.ok(!(id in d.wheels), `${id} catches no wheel`);
    }
  } finally {
    d.done();
    done();
  }
});

test("the panel's own card state draws an asking run's card and its keyed item outline, without throwing", async () => {
  const d = await drawTree();
  try {
    const { p } = panelAsking(gateAsking(), { area: 600, readerMaxH: () => 300, inWindow: () => false, resolve: (x: string) => x, boxFile: null });
    p.syncAsks();
    p.cardFocused = true;
    const root = activeSlot(p, d.t, p.runs[0], false);
    for (const id of ['card', 'card-tick-1', 'card-reply-2', 'card-btn-answer', 'card-btn-answer-none', 'card-btn-reject']) must(root, id);
    assert.ok(holdsText(root, 'Send 1 back to plan'));
  } finally {
    d.done();
  }
});

test('a run that asks with nothing listed to answer offers no Submit: the card is the only way to answer', async () => {
  const d = await drawTree();
  try {
    const run: any = { id: 'r1', repo: 'C:/src/app', createdAt: '2026-11-23T00:00:00Z', attention: { kind: 'findings', since: '2026-11-23T00:00:00Z', message: 'm', actions: ['answer'] } };
    const { p } = panelAsking(run, { area: 600, readerMaxH: () => 300, inWindow: () => false, resolve: (x: string) => x, boxFile: null });
    p.syncAsks();
    const root = activeSlot(p, d.t, run, false);
    must(root, 'attention-box');
    assert.equal(pathTo(root, 'act-answer'), null);
  } finally {
    d.done();
  }
});

// ── fix round 1 (10c review) ──

test('a focused card gives up the keys while the start picker is open: Esc closes the picker, space ticks nothing, hints are the board\'s', () => {
  const { p, cx } = panelAsking(gateAsking());
  p.syncAsks();
  const card = p.cards['r1/approve-plan/1'];
  p.cardFocus(cx);
  p.picker.start = { mode: 'new' };
  p.key('space', cx);
  assert.deepEqual(card.form.ticks, [true, false, false], 'the hidden card ticks nothing');
  assert.ok(!p.hintText().startsWith('↑↓ items'), p.hintText());
  p.key('escape', cx);
  assert.equal(p.picker.start, null, 'Esc closes the picker first');
  p.key('down', cx);
  assert.equal(card.cursor, 1, 'back on the runs, the card has the keys again');
});

test('Tab does not give the card the keys while the reject box is open or another tab shows', () => {
  const { p, cx } = panelAsking(gateAsking());
  p.syncAsks();
  p.rejecting = true;
  p.key('tab', cx);
  assert.equal(p.cardFocused, false);
  p.rejecting = false;
  p.filter = 'config';
  p.key('tab', cx);
  assert.equal(p.cardFocused, false);
  p.filter = 'active';
  p.key('tab', cx);
  assert.equal(p.cardFocused, true);
  p.rejecting = true;
  p.key('escape', cx);
  assert.equal(p.rejecting, false, 'Esc closes the reject box, not the card');
  assert.equal(p.cardFocused, true);
});

test('a late change event from the panel setting a reply field is no edit', () => {
  const { p, cx } = panelAsking(gateAsking());
  p.syncAsks();
  p.cardTick(1, cx);
  p.cardField('reply', 1).on.change(cx); // Herdr may emit it after set_value returned
  assert.equal(p.cards['r1/approve-plan/1'].form.replies[1].edited, false);
});

test('while an answer is being sent, the buttons and Enter in an answer field send nothing more', () => {
  const { p, cx, performed } = panelAsking(asking('questions'));
  p.syncAsks();
  p.cardField('input', 0).set_value('a');
  p.cardField('input', 1).set_value('b');
  p.busy = 'answer';
  p.cardPress({ action: 'answer', label: 'Submit' }, cx);
  p.cardField('input', 1).on.submit(cx);
  assert.deepEqual(performed, []);
});

test('while a card field has the keyboard, space and n type, and Esc leaves the field through typedKey', () => {
  const { p, cx } = panelAsking(gateAsking());
  p.syncAsks();
  const card = p.cards['r1/approve-plan/1'];
  p.cardNote(1, cx);
  const note = p.cardField('note', 1);
  note.on.focus(cx);
  p.typing = true;
  note.set_value('x');
  const stop = { notify() {}, stop_propagation() {}, stopped: 0 };
  for (const key of ['space', 'n']) p.onKeyDown({ key, modifiers: {} }, stop);
  assert.deepEqual(card.form.ticks, [true, true, false], 'only the note ticked item 2');
  assert.equal(card.noting, 1);
  p.onKeyDown({ key: 'escape', modifiers: {} }, stop);
  assert.deepEqual(card.form.ticks, [true, false, false], 'Esc dropped the note and its tick');
  assert.equal(note.value(), '');
});

test("clicking the selected run's own board row gives the keys back to the board", () => {
  const { p, cx } = panelAsking(gateAsking());
  p.syncAsks();
  p.cardFocus(cx);
  p.select('r1', cx);
  assert.equal(p.cardFocused, false);
});

test("Enter in an answer field of a card that is not the selected run's sends nothing", () => {
  const other: any = asking('questions');
  other.id = 'r2';
  const { p, cx, performed } = panelAsking(asking('questions'));
  p.runs.push(other);
  p.syncAsks();
  const field = p.cards['r2/plan/1'].fields.input[0];
  field.set_value('a');
  field.on.submit(cx);
  assert.deepEqual(performed, []);
  assert.equal(p.actError, null);
});

test('moving the cursor scrolls its item into view', () => {
  const scrolled: number[] = [];
  const { p, cx } = panelAsking(gateAsking(), { cardScroll: { scroll_to_item: (i: number) => scrolled.push(i) } });
  p.syncAsks();
  p.cardFocus(cx);
  p.key('down', cx);
  p.key('down', cx);
  p.key('up', cx);
  assert.deepEqual(scrolled, [1, 2, 1]);
});
