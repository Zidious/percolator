// The Percolator panel: every perc run on this machine, what each needs from you, and the buttons to answer.
// Docked in the layout block `percolator-panel`, or popped out into a window (`props().overlay` is set there).
// Data: `perc status --json`, run as perc.json says (`perc herdr install` writes it); `"fixtures"` reads a file instead.

import { View, div, svg } from 'gpui-kit';
import { v_flex, h_flex, InputState, ScrollHandle, Scrollbar, TextareaState } from 'gpui-base';
import {
  checking,
  closeOverlay,
  exec,
  layout,
  nextCommand,
  openOverlay,
  props,
  panes,
  readTextFile,
  run as command,
  setShared,
  settings,
  shared,
  spaces,
  terminals,
  theme,
} from 'herdr';
import {
  BOARD_RATIO,
  actionArgv,
  actionForKey,
  agreeAll,
  answerArgv,
  askOf,
  cardFile,
  cardKeyOf,
  cardKeyOp,
  cardTabs,
  initialForm,
  noneForm,
  restoreItem,
  setNote,
  tickItem,
  spacesWhere,
  startRepos,
  startedRun,
  activeBox,
  openAgentAt,
  boardHeight,
  boxActions,
  detailParts,
  deleteArgv,
  deleteCommand,
  deleteCommandIds,
  deleteConfirm,
  deleteBusyError,
  deleteFailures,
  deleteFinishedConfirm,
  finishedNotice,
  dragBoard,
  driverPeek,
  fileUrl,
  findNode,
  keyHints,
  panelShape,
  parentLink,
  titleLayout,
  catchUpStep,
  unfoldAfterPick,
  moveRow,
  moveStop,
  needsCount,
  ownsCommands,
  readRatio,
  readerFiles,
  readerMax,
  resolvePath,
  runLabel,
  runningCount,
  selectAfterDelete,
  selectAfterRefresh,
  spaceAfterDelete,
  trackBackSpace,
  showsHere,
  sortRuns,
  visibleRuns,
  watcherState,
} from './model.js';
import { mark } from './mark.js';
import { board } from './board.js';
import { header, pipeline } from './pipeline.js';
import { activeSlot, turn } from './turn.js';
import { addressOf, link, own } from './ui.js';
import { connectSource, fetchStatus, firstLine, watchRuns } from './source.js';
import { startDialog } from './start.js';
import { StartPicker } from './startpicker.js';
import { ConfigTab } from './configtab.js';
import { configView } from './config.js';
import { WatchTab } from './watchtab.js';
import { watchView } from './watch.js';

const LEFT = 330; // the left column of two: the board and the pipeline
const BLOCK = 'percolator-panel';
const WINDOW = 'percolator.window'; // shared: the open window's overlay id, else null
const RATIO = 'percolator.boardRatio'; // shared: the board's height as a ratio of the area under the title bar
const OLD_RATIO = 'board.ratio'; // localStorage, per copy: read when nothing is shared yet
const MIN_BOARD = 106; // two rows of the board's compact cards, in design px
const DIR = 'mods/percolator';
const zoom = () => Number(settings()?.zoom) || 1;
const folderOf = (file) => file.replace(/[\\/][^\\/]*$/, '');

export default class Percolator extends View {
  init(_props, cx) {
    this.conn = null; // null (loading) | 'missing' | 'perc' | 'fixtures'
    this.perc = null;
    this.fixture = null;
    this.runs = [];
    this.watcher = null; // watcherState of the last status: the title-bar eye and the Watch tab's header
    this.watcherJson = null; // the last status's `watcher`: what the Watch tab shows as watched
    this.watchStartedAt = null; // when Start succeeded, until the first heartbeat (starting… meanwhile)
    this.loaded = false;
    this.error = null;
    this.filter = 'active';
    this.sel = null;
    this.stopSel = null;
    this.roundSel = null; // the attempt number picked in the stop strip; null = the latest
    this.unfolded = []; // the selected run's stages whose folded hooks show as rows
    this.file = null; // the strip's file, read under the picked stop
    this.boxFile = null; // the file to review, read in the attention box
    this.boxPick = null; // the box file picked by its tab (as perc gave it); null = the first
    this.files = {};
    this.width = 900;
    this.busy = null;
    this.actError = null;
    this.said = null;
    this.notice = null; // beside Delete Finished Runs ↗, seen with or without a selection
    this.deleting = null; // { ids, next, shown, doneAt? }: the delete the owner confirmed and the row to select after it
    this.backSpace = null; // the latest shown space that is no run's: where a delete of the shown run's space goes back to
    this.deleteFailed = null; // { <id>: why }: the last delete failed; its runs' headers say so until retry or another pick
    this.fetches = 0;
    this.historyOpen = false;
    this.subagentsOpen = false; // the sub-agent box shows its earlier sub-agents too
    this.rejecting = false;
    this.rejectError = null;
    this.typing = false;
    this.ratio = null; // the ratio while the divider is held; otherwise the shared one (boardRatio())
    // Heights in design pixels (zoom 1), measured after each layout.
    this.area = 600; // under the title bar
    this.boardPx = 0; // the board
    this.drag = null; // { y, px } while the divider is held
    this.boardScroll = ScrollHandle.new();
    const f = shared('percolator.focus');
    this.seenFocus = f && Date.now() - f.at < 10000 ? 0 : (f?.at ?? 0);

    this.feedback = TextareaState.new({ placeholder: 'What should change? (Ctrl+Enter sends, Esc cancels)', rows: 3 });
    this.feedback.on('focus', (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.feedback.on('blur', (_e, cx) => {
      this.typing = false;
      cx.notify();
    });
    this.feedback.on('change', (_e, cx) => {
      if (this.rejectError) {
        this.rejectError = null;
        cx.notify();
      }
    });
    this.feedback.on('submit', (e, cx) => {
      if (e.secondary) this.sendReject(cx);
    });
    this.cards = {}; // cardKeyOf(run) → { form, tab, cursor, noting, saved, fields }: a card's state, made when its run arrives
    this.cardFocused = false; // the selected run's card has the keys (decision 15)
    this.editing = null; // { key, kind, i }: the card field the keyboard is in
    this.cardFileAt = null; // the file the card's shown raw tab reads
    this.cardScroll = ScrollHandle.new(); // the card's item list (two columns): ↑/↓ scroll the cursor's item into view
    this.startedId = null; // the run Start started: selected once a refresh lists it
    this.picker = new StartPicker(this); // + New run, ▸ Run next…
    this.config = new ConfigTab(this); // the Config tab: perc config show --json, read only
    this.watch = new WatchTab(this); // the Watch tab: what perc watch watches, and Start / Stop
    this.handle = cx.focus_handle();
    this.handle.focus();

    this.connect(cx);
    if (checking()) return;
    this.picker.probeSpaces(cx);
    if (this.inWindow()) {
      // However the window opened (⧉, the cup, the palette), it is now the place: one copy shown, one acting.
      setShared(WINDOW, props().overlay); // the cup reads it: the window is open
      setShared('percolator.place', 'window');
      command('layout.hide', { id: BLOCK });
    }
    // Only the shown copy where the panel lives polls perc (the cup does its own polling, for notices).
    watchRuns(cx, (cx) => this.shown() && this.refresh(cx));
    this.watchShown(cx);
    cx.timer.every(30000, (cx) => cx.notify()); // the "4m ago" clocks
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c !== 'focus' && !ownsCommands(shared('percolator.place'), this.inWindow())) continue;
        this.onCommand(c, cx);
        cx.notify();
      }
    });
  }

  // ── data ────────────────────────────────────────────────────────────

  connect(cx) {
    cx.spawn(async (cx) => {
      const src = await connectSource();
      this.conn = src.conn;
      this.perc = src.perc ?? null;
      this.fixture = src.fixture ?? null;
      cx.notify();
      if (this.shown()) this.refresh(cx);
    });
  }

  /** This copy is where the panel lives and is shown (a window while open; docked while its block isn't hidden). */
  shown() {
    const node = findNode(layout(), BLOCK);
    return showsHere(shared('percolator.place'), this.inWindow(), Boolean(node && !node.hidden));
  }

  /** A hidden block is not rendered, so render alone never sees this copy hidden, nor the moment it is shown again
   *  (docking back sets the place after `layout.show`): check on a short timer too. */
  watchShown(cx) {
    cx.timer.every(250, (cx) => this.catchUp(cx));
  }

  /** Called each frame and every 250ms: refreshes at once when this copy becomes the shown one again (its data went stale). */
  catchUp(cx) {
    const s = catchUpStep(this.wasShown, this.shown());
    this.wasShown = s.wasShown;
    if (s.refresh) this.refresh(cx);
  }

  refresh(cx) {
    if (this.conn !== 'perc' && this.conn !== 'fixtures') return;
    if (this.conn === 'perc' && checking()) return;
    if (this.loading) {
      this.again = true;
      return;
    }
    this.loading = true;
    const seq = ++this.fetches;
    cx.spawn(async (cx) => {
      const got = await fetchStatus(this);
      if (got.ok) {
        this.runs = sortRuns(got.data.runs);
        this.syncAsks();
        this.watcherJson = got.data.watcher ?? { alive: false, repos: [] };
        this.watcher = watcherState(got.data, { startedAt: this.watchStartedAt, now: Date.now(), live: terminals() });
        if (this.watcher.state === 'watching') this.watchStartedAt = null;
        this.watch.onStatus(cx);
        this.notice = finishedNotice(this.notice, this.runs, false);
        this.error = null;
        this.loaded = true;
        const pick = selectAfterRefresh(this.rows(), this.sel, this.deleting);
        // a fetch started after the delete finished has seen all of it
        if (this.deleting?.doneAt !== undefined && seq > this.deleting.doneAt) this.deleting = null;
        if (this.startedId && this.runs.some((r) => r.id === this.startedId)) {
          this.reveal(this.startedId);
          this.select(this.startedId, cx);
          this.startedId = null;
          this.revealRow();
        } else if (pick !== this.sel) {
          // the selected run left the rows (it finished, on Active) or is gone, deleted by a delete that failed on
          // others: keep saying so
          const { actError, deleteFailed } = this;
          this.select(pick, cx);
          if (deleteFailed) Object.assign(this, { actError, deleteFailed });
        } else this.syncReader(cx); // the run moved on: new review files, or none
      } else {
        this.error = got.error; // keep the last good runs
      }
      this.loading = false;
      cx.notify();
      if (this.again) {
        this.again = false;
        this.refresh(cx);
      }
    });
  }

  /** Review and output paths: absolute from perc; relative to the fixture file's folder in fixtures mode. */
  resolve(path) {
    return this.conn === 'fixtures' ? resolvePath(folderOf(this.fixture), path) : path;
  }

  // ── selection ───────────────────────────────────────────────────────

  rows() {
    return visibleRuns(this.runs, this.filter);
  }

  /** Before a run is selected from elsewhere (the cup, its parent, a start): the board, on All when Active hides it. */
  reveal(id) {
    if (this.filter === 'config' || this.filter === 'watch') this.filter = 'active';
    if (!this.rows().some((r) => r.id === id)) this.filter = 'all';
  }

  /** What the area shows in place of the board and the run: 'config', 'watch', 'start' (the picker) or 'runs'. */
  areaShows(ready) {
    if (this.filter === 'config') return 'config';
    if (this.filter === 'watch') return 'watch';
    return ready && this.picker.start ? 'start' : 'runs';
  }

  current() {
    return this.runs.find((r) => r.id === this.sel) ?? null;
  }

  select(id, cx) {
    if (id !== this.sel) {
      this.rejecting = false;
      this.rejectError = null;
      this.actError = null;
      this.deleteFailed = null;
      this.said = null;
      this.feedback.set_value('');
      this.unfolded = [];
      this.boxPick = null;
    }
    this.cardFocused = false; // a click on a run's row, its own too, gives the keys back to the board
    this.sel = id;
    this.stopSel = null;
    this.roundSel = null;
    this.outPick = null;
    this.syncReader(cx);
  }

  /** Selects a stop (null closes the strip and goes back to the run's review file); a stage holding folded hooks
   *  opens them, and folds them again when it is closed. */
  pickStop(id, cx) {
    const r = this.current();
    if (r && r.status !== 'unreadable') {
      this.unfolded = unfoldAfterPick(r, { narrow: this.shape().fold, unfolded: this.unfolded }, this.stopSel, id);
    }
    this.stopSel = id;
    this.roundSel = null;
    this.outPick = null;
    this.syncReader(cx);
  }

  /** An earlier (or later) round of the selected stop, from the strip: its outputs show in the reader. */
  pickRound(n, cx) {
    this.roundSel = n;
    this.outPick = null;
    this.syncReader(cx);
  }

  /** One of the selected stop's outputs, from the strip. */
  pickOutput(path, cx) {
    this.outPick = path;
    this.syncReader(cx);
  }

  /** One of the attention box's files to review, from its tabs. */
  pickBoxFile(path, cx) {
    this.boxPick = path;
    this.syncReader(cx);
  }

  /** Points the readers at what the run needs read now (readerFiles: the file to review in the attention box, the
   *  strip's output under the picked stop) and reads them again: the same path can hold new text (a re-groom rewrites
   *  groomed_ticket.md). */
  syncReader(cx) {
    const r = this.current();
    const raw = r ? readerFiles(r, this.stopSel, this.roundSel, this.outPick ?? null, this.boxPick ?? null) : { box: null, strip: null };
    this.file = raw.strip ? this.resolve(raw.strip) : null;
    this.boxFile = raw.box ? this.resolve(raw.box) : null;
    const card = r ? this.cards?.[cardKeyOf(r)] : null;
    const shown = card ? cardFile(r, card.tab) : null; // only a file the status points at (D6)
    this.cardFileAt = shown ? this.resolve(shown) : null;
    for (const path of new Set([this.file, this.boxFile, this.cardFileAt])) {
      if (!path) continue;
      if (this.files[path] === undefined) this.files[path] = null;
      cx.spawn(async (cx) => {
        const text = await readTextFile(path).catch(() => null);
        this.files[path] = text ?? `_${path} could not be read._`;
        cx.notify();
      });
    }
  }

  /** The inline readers' greatest height, in design px: half the panel. */
  readerMaxH() {
    return readerMax(this.area);
  }

  /** What the pipeline draws under the active stop. */
  activeSlot(t, r, narrow) {
    return activeSlot(this, t, r, narrow);
  }

  /** Opens the selected run's active agent (agent.focus takes Herdr's address): its card, its stop and Enter call
   *  this. In fixtures mode, or with its terminal not live, it says so instead. */
  openAgent() {
    const at = openAgentAt(this.current(), terminals(), this.conn === 'fixtures');
    if (!at) return;
    this.actError = null;
    this.said = null;
    if ('said' in at) this.said = at.said;
    else if ('error' in at) this.actError = at.error;
    else command('agent.focus', { terminal: at.address });
  }

  /** Opens one of a run's sub-agents: `perc subagent` writes its readable view and prints the path, which opens. In
   *  fixtures mode it says so instead. */
  openSubagent(runId, agentId, cx) {
    this.actError = null;
    this.said = null;
    const argv = ['subagent', runId, agentId];
    if (this.conn === 'fixtures') {
      this.said = `Fixtures: would run perc ${argv.join(' ')}`;
      return;
    }
    cx.spawn(async (cx) => {
      const res = await exec(this.perc.node, [this.perc.cli, ...argv], { timeout: 30000 }).catch((e) => ({
        code: -1,
        stdout: '',
        stderr: String(e?.message ?? e),
      }));
      if (res.code === 0) cx.open_url(fileUrl(firstLine(res.stdout)));
      else this.actError = firstLine(res.stderr) || `perc subagent exited ${res.code}`;
      cx.notify();
    });
  }

  /** Opens a Claude session's log. */
  openLog(path, cx) {
    cx.open_url(fileUrl(path));
  }

  /** Peeks at the run's driver terminal: closing a peek leaves the driver running (closing a pane would end it). */
  peekDriver() {
    const peek = driverPeek(this.current());
    if (!peek) return;
    this.actError = null;
    this.said = null;
    if (this.conn === 'fixtures') {
      this.said = `Fixtures: would peek at ${peek.terminal}`;
      return;
    }
    const terminal = addressOf(peek.terminal);
    if (terminal) command('terminal.peek', { terminal });
    else this.actError = `${peek.terminal} is not a live terminal; refresh the panel`;
  }

  // ── acting ──────────────────────────────────────────────────────────

  act(action, cx, pick) {
    const r = this.current();
    if (!r || this.busy) return;
    if (action === 'pick') {
      this.actError = null;
      this.said = null;
      this.perform('pick', actionArgv('pick', r, pick), cx);
      return;
    }
    this.actError = null;
    this.said = null;
    if (action === 'reject') {
      this.rejecting = true;
      this.feedback.focus();
      return;
    }
    if (action === 'clean') {
      openOverlay({
        mod: 'confirm',
        kind: 'dialog',
        width: 440,
        height: 200,
        props: {
          title: `Clean up ${runLabel(r)}?`,
          detail: `Removes the run's terminals and worktree and keeps its branch and run record (perc clean ${r.id}).`,
          command: { name: `percolator.clean/${r.id}` },
        },
      });
      return;
    }
    if (action === 'delete') {
      openOverlay({
        mod: 'confirm',
        kind: 'dialog',
        width: 440,
        height: 220,
        props: { ...deleteConfirm(r), command: { name: `percolator.${deleteCommand([r.id])}` } },
      });
      return;
    }
    this.perform(action, actionArgv(action, r), cx);
  }

  /** The All tab's Delete Finished Runs ↗: one confirm listing them, or a line saying there are none. */
  deleteFinished(cx) {
    if (this.busy) return;
    this.actError = null;
    const confirm = deleteFinishedConfirm(this.runs);
    this.notice = finishedNotice(this.notice, this.runs, true);
    if (confirm === null) {
      cx.notify();
      return;
    }
    openOverlay({
      mod: 'confirm',
      kind: 'dialog',
      width: 440,
      height: 220,
      // the command carries the ids listed here: a run that finishes while the dialog is open is not deleted
      props: { title: confirm.title, detail: confirm.detail, command: { name: `percolator.${deleteCommand(confirm.ids)}` } },
    });
  }

  /** Deletes exactly `ids`; the row to select after is worked out now, from the rows the owner saw. */
  deleteRuns(ids, cx) {
    if (this.busy) {
      // the dialog has closed: say the delete didn't run rather than drop it
      this.actError = deleteBusyError(this.busy);
      cx.notify();
      return;
    }
    this.deleteFailed = null;
    const shown = this.openSpaces().find((s) => s.active)?.id ?? null;
    if (this.conn !== 'fixtures') this.deleting = { ids, next: selectAfterDelete(this.rows(), ids, this.sel), shown };
    this.perform('delete', deleteArgv(ids), cx);
  }

  /** Keeps the space to go back to after a delete: the latest shown one that is no run's (render calls it). */
  trackSpace() {
    this.backSpace = trackBackSpace(this.backSpace ?? null, this.openSpaces(), this.runs);
  }

  /** Once perc ended a deleted run's space while it was shown, shows the space the owner came from instead of the
   *  one Herdr picked (often another run's); the deleted runs are still in `this.runs` until the refresh lands. */
  spaceBack(d) {
    const id = spaceAfterDelete({ shown: d.shown ?? null, back: this.backSpace ?? null }, this.openSpaces(), this.runs, d.ids);
    if (id !== null) command('space.select', { id });
  }

  // ── the card: what a run asks, answered (decision 15) ───────────────

  /** One card per run that has one (cardTabs), kept while the same ask is listed (run, step and attempt): its form as
   *  perc pre-sets it (initialForm), on its first tab, with a text field per answer, note and reply. */
  syncAsks() {
    const next = {};
    for (const r of this.runs) {
      const key = cardKeyOf(r);
      if (key) next[key] = this.cards[key] ?? this.newCard(r, key);
    }
    this.cards = next;
  }

  newCard(r, key) {
    const ask = askOf(r);
    const form = ask ? initialForm(ask) : null;
    const field = (kind, i, value, options, multi = false) =>
      this.textState(
        { ...options, value },
        {
          change: (cx) => this.cardEdited(key, kind, i, cx),
          submit: (cx) => this.cardSubmitted(key, kind, i, cx),
          focus: () => this.cardEditing(key, kind, i),
          blur: () => this.cardLeft(key, kind, i),
        },
        multi,
      );
    const fields = { input: [], note: [], reply: [] };
    (ask?.items ?? []).forEach((_, i) => {
      if (ask.kind === 'questions') fields.input[i] = field('input', i, '', { placeholder: 'Your answer' });
      else {
        fields.note[i] = field('note', i, form.notes[i], { placeholder: 'What should change? (Enter keeps it, Esc drops it)' });
        if (form.replies[i]) fields.reply[i] = field('reply', i, form.replies[i].text, { placeholder: 'Your reply', rows: 2 }, true);
      }
    });
    return { form, tab: cardTabs(r)[0].key, cursor: 0, noting: null, saved: null, fields };
  }

  /** The selected run's card: the run, what it asks (null at a plain gate) and the card's state; null without one. */
  card() {
    const r = this.current();
    const c = r ? this.cards?.[cardKeyOf(r)] : undefined;
    return c ? { r, ask: askOf(r), c } : null;
  }

  /** A card's state as turn.js draws it (nothing is made here: syncAsks makes cards); null when it has none yet. */
  cardOf(r) {
    const c = this.cards?.[cardKeyOf(r)];
    if (!c) return null;
    return { form: c.form, tab: c.tab, cursor: c.cursor, noting: c.noting, focused: this.cardFocused && r.id === this.sel && this.cardShown() };
  }

  /** Whether the selected run's card is in view to take keys: the runs show (no start picker, Config or Watch tab) and
   *  the reject box is not open. */
  cardShown() {
    return this.areaShows(true) === 'runs' && !this.rejecting && this.card() !== null;
  }

  /** The text field `kind` ('input', 'note' or 'reply') of item `i` of the selected run's card. */
  cardField(kind, i) {
    return this.card()?.c.fields[kind][i] ?? null;
  }

  /** Puts `text` in a card field without it counting as the owner's edit. */
  setField(c, kind, i, text) {
    const f = c.fields[kind][i];
    if (!f || f.value() === text) return;
    this.settingField = true;
    try {
      f.set_value(text);
    } finally {
      this.settingField = false;
    }
  }

  /** A reply field showing its form's reply (a tick or a note switches an unedited one to another draft). */
  syncReply(c, i) {
    const r = c.form?.replies[i];
    if (r) this.setField(c, 'reply', i, r.text);
  }

  /** The owner typed in a card field: an answer, a note (which ticks its item) or a reply (now edited). */
  cardEdited(key, kind, i, _cx) {
    const c = this.cards[key];
    const r = this.runs.find((x) => cardKeyOf(x) === key);
    if (!c || !r || this.settingField) return;
    const value = c.fields[kind][i].value();
    const now = kind === 'input' ? c.form.inputs[i] : kind === 'note' ? c.form.notes[i] : c.form.replies[i]?.text;
    if (value === now) return; // a late change from the panel setting the field: no edit
    if (kind === 'input') {
      c.form = { ...c.form, inputs: c.form.inputs.map((v, j) => (j === i ? value : v)) };
      this.actError = null;
    } else if (kind === 'note') {
      c.form = setNote(askOf(r), c.form, i, value);
      this.syncReply(c, i);
    } else {
      c.form = { ...c.form, replies: c.form.replies.map((x, j) => (j === i ? { ...x, text: value, edited: true } : x)) };
    }
  }

  /** Enter in a card field: an answer submits the answers; a note is kept (the keyboard goes back to the card). */
  cardSubmitted(key, kind, _i, cx) {
    if (kind === 'input') {
      // only the selected run's card is drawn: an answer field of another card sends nothing
      if (cardKeyOf(this.current()) === key) this.cardPress({ action: 'answer' }, cx);
    }
    else if (kind === 'note') {
      const c = this.cards[key];
      if (c) Object.assign(c, { noting: null, saved: null });
      this.handle.focus();
    }
  }

  /** The keyboard went into a card field: a note keeps the form as it was, so Escape can drop the edit. */
  cardEditing(key, kind, i) {
    this.editing = { key, kind, i };
    this.cardFocused = true;
    const c = this.cards[key];
    if (c) c.cursor = i;
    if (c && kind === 'note') Object.assign(c, { noting: i, saved: c.form });
  }

  /** The keyboard left a card field. */
  cardLeft(key, kind, i) {
    if (this.editing?.key === key && this.editing.kind === kind && this.editing.i === i) this.editing = null;
    const c = this.cards[key];
    if (c && kind === 'note' && c.noting === i) Object.assign(c, { noting: null, saved: null });
  }

  /** Escape in a card field: a note drops its edit (and the tick it brought); the keyboard goes back to the card. */
  cardEscape(cx) {
    const { key, kind, i } = this.editing;
    const c = this.cards[key];
    if (c && kind === 'note' && c.saved) {
      c.form = restoreItem(c.form, c.saved, i);
      this.setField(c, 'note', i, c.form.notes[i]);
      this.syncReply(c, i);
      Object.assign(c, { noting: null, saved: null });
    }
    this.editing = null;
    this.handle.focus();
    cx.notify();
  }

  cardFocus(cx) {
    this.cardFocused = true;
    cx.notify();
  }

  cardTab(key, cx) {
    const at = this.card();
    if (!at) return;
    at.c.tab = key;
    this.syncReader(cx);
    cx.notify();
  }

  cardTick(i, cx) {
    const at = this.card();
    if (!at?.ask) return;
    at.c.form = tickItem(at.ask, at.c.form, i);
    at.c.cursor = i;
    this.syncReply(at.c, i);
    cx.notify();
  }

  cardNa(i, cx) {
    const at = this.card();
    if (!at?.ask) return;
    at.c.form = { ...at.c.form, na: at.c.form.na.map((v, j) => (j === i ? !v : v)) };
    at.c.cursor = i;
    cx.notify();
  }

  cardExpand(i, cx) {
    const at = this.card();
    if (!at?.ask) return;
    at.c.form = { ...at.c.form, expanded: at.c.form.expanded.map((v, j) => (j === i ? !v : v)) };
    at.c.cursor = i;
    cx.notify();
  }

  /** + note (or n): the item's note field, with the keyboard in it. */
  cardNote(i, cx) {
    const at = this.card();
    if (!at?.ask) return;
    Object.assign(at.c, { noting: i, cursor: i });
    at.c.fields.note[i]?.focus();
    cx.notify();
  }

  cardPost(i, cx) {
    const at = this.card();
    if (!at?.ask) return;
    at.c.form = { ...at.c.form, replies: at.c.form.replies.map((r, j) => (j === i && r ? { ...r, post: !r.post } : r)) };
    cx.notify();
  }

  /** A card button (cardButtons): perc answer with the form (nothing ticked for a `none` one), Agree to all
   *  recommended, or the gate's approve and reject; a form that can't go says why under the buttons. */
  cardPress(b, cx) {
    const at = this.card();
    if (!at || this.busy) return;
    if (b.action === 'approve' || b.action === 'reject') return this.act(b.action, cx);
    const { r, ask, c } = at;
    if (!ask) return;
    if (b.action === 'agree-all') {
      c.form = agreeAll(ask, c.form);
      c.form.inputs.forEach((v, i) => this.setField(c, 'input', i, v));
      cx.notify();
      return;
    }
    this.said = null;
    let argv;
    try {
      argv = answerArgv(r, b.none ? noneForm(ask, c.form) : c.form);
    } catch (err) {
      this.actError = err.message;
      cx.notify();
      return;
    }
    this.actError = null;
    this.perform('answer', argv, cx);
  }

  /** A key while the card has focus (cardKeyOp); false when it is not the card's. */
  cardKey(key, shift, cx) {
    const at = this.card();
    if (!at) {
      this.cardFocused = false;
      return false;
    }
    const op = cardKeyOp(key, shift, at.c, at.r);
    if (!op) return false;
    if (op.op === 'leave') this.cardFocused = false;
    else if (op.op === 'cursor') {
      at.c.cursor = op.i;
      this.cardScroll?.scroll_to_item(op.i);
    }
    else if (op.op === 'tick') this.cardTick(op.i, cx);
    else if (op.op === 'na') this.cardNa(op.i, cx);
    else if (op.op === 'note') this.cardNote(op.i, cx);
    else if (op.op === 'input') at.c.fields.input[op.i]?.focus();
    else if (op.op === 'expand') this.cardExpand(op.i, cx);
    else if (op.op === 'tab') this.cardTab(op.key, cx);
    return true;
  }

  perform(action, argv, cx) {
    if (!argv) return;
    this.actError = null; // an earlier action's error is stale once another starts
    if (this.conn === 'fixtures') {
      this.said = `Fixtures: would run perc ${argv.join(' ')}`;
      if (action === 'reject') this.closeReject();
      return;
    }
    this.busy = action;
    cx.spawn(async (cx) => {
      const res = await exec(this.perc.node, [this.perc.cli, ...argv], { timeout: 120000 }).catch((e) => ({
        code: -1,
        stdout: '',
        stderr: String(e?.message ?? e),
      }));
      this.busy = null;
      if (action === 'delete' && this.deleting) {
        this.deleting.doneAt = this.fetches;
        this.spaceBack(this.deleting);
      }
      // a delete of several runs that exits 1 still removed some: refresh either way
      if (res.code === 0 || action === 'delete') this.refresh(cx);
      if (res.code === 0) {
        this.actError = null;
        if (action === 'delete') this.deleteFailed = null;
        if (action === 'reject') this.closeReject();
        // as Start does: the new run is selected once a refresh lists it
        if (action === 'run-again') this.startedId = startedRun(res.stdout);
      } else {
        const why = firstLine(res.stderr) || `perc ${argv[0]} exited ${res.code}`;
        const ids = action === 'delete' ? (this.deleting?.ids ?? []) : [];
        if (action === 'delete') this.deleteFailed = deleteFailures(ids, res.stderr, why);
        if (action === 'reject') this.rejectError = why;
        // the selected run's header says Delete failed: not again under its buttons; a delete of several may
        // remove the selected run and fail on another, so that one's reason must stay in view
        else if (!(ids.length === 1 && ids[0] === this.sel)) this.actError = why;
      }
      cx.notify();
    });
  }

  // ── text fields, spaces ─────────────────────────────────────────────

  /** A text state that marks the panel as typing while it has the keyboard: one line, or a Textarea when `multi`.
   *  `on.change` runs as it is typed in, `on.submit` on Enter, `on.focus`/`on.blur` as the keyboard comes and goes (the
   *  start picker's fields: picker.textState; the card's fields: newCard). */
  textState(options, on, multi = false) {
    const { value, ...rest } = options;
    const s = multi ? TextareaState.new(rest) : InputState.new(rest);
    if (value) s.set_value(value);
    s.on('focus', (_e, cx) => {
      this.typing = true;
      on.focus?.(cx);
      cx.notify();
    });
    s.on('blur', (_e, cx) => {
      this.typing = false;
      on.blur?.(cx);
      cx.notify();
    });
    const { change, submit } = on;
    s.on('change', (_e, cx) => {
      change(cx);
      cx.notify();
    });
    s.on('submit', (_e, cx) => submit(cx));
    return s;
  }

  /** The spaces open in Herdr, each where its first terminal is now (spacesWhere): none until the panel knows it is
   *  connected to perc, so fixtures and missing modes never probe the machine's real folders. */
  openSpaces() {
    if (this.conn !== 'perc') return [];
    return spacesWhere(spaces() ?? [], panes() ?? []);
  }

  sendReject(cx) {
    const r = this.current();
    if (!r || this.busy) return;
    let argv;
    try {
      argv = actionArgv('reject', r, this.feedback.value());
    } catch (e) {
      this.rejectError = e.message; // "Say what to change"
      cx.notify();
      return;
    }
    this.rejectError = null;
    this.perform('reject', argv, cx);
    cx.notify();
  }

  closeReject() {
    this.rejecting = false;
    this.rejectError = null;
    this.feedback.set_value('');
    this.handle.focus();
  }

  cancelReject(cx) {
    this.closeReject();
    cx.notify();
  }

  // ── keys, commands, places ──────────────────────────────────────────

  /** A key press (or `percolator.key/<key>`); true when it did something. */
  key(key, cx, shift = false) {
    const r = this.current();
    const acts = r ? boxActions(r) : [];
    const card = this.cardShown();
    if (this.cardFocused && card && this.cardKey(key, shift, cx)) return true;
    if (key === 'tab' && card) {
      this.cardFocused = true; // the selected run's card takes the keys
    } else if (key === 'up' || key === 'down') {
      const id = moveRow(this.rows(), this.sel, key === 'up' ? -1 : 1);
      if (id) {
        this.select(id, cx);
        this.revealRow();
      }
    } else if ((key === 'left' || key === 'right') && r) {
      this.pickStop(moveStop(r, this.stopSel, key === 'left' ? -1 : 1, this.unfolded, this.shape().fold), cx);
    } else if (actionForKey(key, acts)) this.act(actionForKey(key, acts), cx);
    else if (key === 'enter' && r && activeBox(r) === 'agent') this.openAgent();
    else if (key === 'escape') {
      if (this.picker.start) this.picker.closeStart();
      else if (this.rejecting) this.closeReject();
      else if (this.stopSel) this.pickStop(null, cx);
      else if (!this.toParent(cx)) this.hide();
    } else if (key === 'backspace') return this.toParent(cx);
    else return false;
    return true;
  }

  /** The panel's key handler: while a text field has the keyboard only typedKey (Esc); otherwise key(). */
  onKeyDown(e, cx) {
    if (this.typing) {
      if (this.typedKey(e.key, cx)) {
        cx.notify();
        cx.stop_propagation();
      }
      return;
    }
    if (e.modifiers?.control || e.modifiers?.alt || e.modifiers?.platform) return;
    if (this.key(e.key, cx, Boolean(e.modifiers?.shift))) {
      cx.notify();
      cx.stop_propagation();
    }
  }

  /** A key while a text field has the keyboard; true when it did something: Escape leaves a card field (a note drops
   *  its edit), else closes the start picker or the reject box. */
  typedKey(key, cx) {
    if (key !== 'escape') return false;
    if (this.editing) this.cardEscape(cx);
    else if (this.picker.start) this.picker.closeStart();
    else this.closeReject();
    return true;
  }

  /** A selected slice's parent: selects it; false when the run is not a slice whose parent is listed. */
  toParent(cx) {
    const r = this.current();
    const up = r && parentLink(r, this.runs);
    if (!up) return false;
    this.reveal(up.run); // as a linked run's line does
    this.select(up.run, cx);
    this.revealRow();
    cx.notify();
    return true;
  }

  onCommand(c, cx) {
    if (c.startsWith('clean/')) {
      const r = this.runs.find((x) => x.id === c.slice(6));
      if (r) this.perform('clean', actionArgv('clean', r), cx);
    } else if (deleteCommandIds(c)) this.deleteRuns(deleteCommandIds(c), cx);
    else if (c.startsWith('key/')) this.key(c.slice(4), cx);
    else if (c === 'new' || c.startsWith('new/')) this.picker.openStart(cx, c.startsWith('new/') ? c.slice(4) : null);
    else if (c === 'next') this.picker.openRunNext(cx);
    else if (c === 'start') this.picker.startRun(cx);
    else if (c === 'config') this.config.open(cx);
    else if (c === 'config/all') this.config.open(cx, null);
    else if (c === 'config/reload') this.config.reload(cx);
    else if (c === 'config/off') this.config.close(cx);
    else if (c.startsWith('config/')) this.config.open(cx, c.slice('config/'.length));
    else if (c === 'watch') this.watch.open(cx);
    else if (c === 'watch/off') this.watch.close(cx);
    else if (c === 'watch/start') this.watch.start(cx);
    else if (c === 'watch/stop') this.watch.stop(cx);
    else if (c === 'watch/restart') this.watch.restart(cx);
    else if (c.startsWith('watch/toggle/')) {
      const [name, pipeline] = c.slice('watch/toggle/'.length).split('/');
      this.watch.toggleNamed(name, pipeline ?? null, cx);
    }
    else if (c === 'focus') this.handle.focus();
    else if (c === 'place' && this.inWindow()) this.dockBack();
    else if (c === 'place') this.popOut();
  }

  async close() {
    if (this.inWindow() && shared(WINDOW) === props().overlay) setShared(WINDOW, null);
  }

  inWindow() {
    return Boolean(props()?.overlay);
  }

  hide() {
    if (this.inWindow()) closeOverlay(props().overlay);
    else command('layout.hide', { id: BLOCK });
  }

  popOut() {
    openOverlay({ kind: 'window', key: 'percolator', keep: true, mod: 'percolator', width: 860, height: 680 });
    command('layout.hide', { id: BLOCK });
    setShared('percolator.place', 'window');
  }

  dockBack() {
    command('layout.show', { id: BLOCK });
    setShared('percolator.place', 'panel');
    closeOverlay(props().overlay);
  }

  /** The cup asks for a run (shared `percolator.focus = { run, at }`): select it. */
  followFocus(cx) {
    const f = shared('percolator.focus');
    if (!f || !(f.at > this.seenFocus) || !this.loaded) return;
    this.seenFocus = f.at;
    if (!this.runs.some((r) => r.id === f.run)) return;
    this.reveal(f.run);
    this.select(f.run, cx);
    this.revealRow();
  }

  /** Keeps a measured height in design pixels (Herdr reports them zoomed); a change draws again. */
  measured(key, size, cx) {
    const h = Math.round(size.height / zoom());
    if (h === this[key]) return;
    this[key] = h;
    cx.notify();
  }

  /** Scrolls the board so the selected row is in view. */
  revealRow() {
    const at = this.rows().findIndex((r) => r.id === this.sel);
    if (at >= 0) this.boardScroll.scroll_to_item(at);
  }

  /** The panel's layout at its width: `narrow`; `cols`, one or two; `fold`, the pipeline folds every passed hook. */
  shape() {
    return panelShape(this.width, zoom());
  }

  // ── the divider between the board and the detail ──────────────────

  /** The board's ratio: the one being dragged, else the shared one, so the docked panel and the window agree. */
  boardRatio() {
    return this.drag ? this.ratio : readRatio(shared(RATIO) ?? localStorage.getItem(OLD_RATIO));
  }

  endDrag() {
    if (!this.drag) return false;
    const from = this.drag.from;
    this.drag = null;
    if (this.ratio !== from) setShared(RATIO, this.ratio);
    return true;
  }

  divider(t) {
    const on = Boolean(this.drag);
    return div()
      .id('divider')
      .flex_none()
      .h(7)
      .flex()
      .items_center()
      .cursor_row_resize()
      .hover((s) => s.bg(t.hover))
      .when(on, (el) => el.bg(t.hover))
      .tooltip('Drag to resize · double-click resets')
      .on_mouse_down('left', (e, cx) => {
        cx.stop_propagation(); // a window drags on presses its mod doesn't stop
        if (!this.typing) this.handle.focus(); // ↑/↓ work right after a drag
        if (e.click_count >= 2) {
          this.drag = null;
          if (this.boardRatio() !== BOARD_RATIO) setShared(RATIO, BOARD_RATIO);
        } else {
          const from = this.boardRatio();
          this.ratio = from;
          this.drag = { y: e.position.y, px: this.boardPx, from };
        }
        cx.notify();
      })
      .child(div().w_full().h(1).bg(on ? t.accent : t.border));
  }

  // ── views ───────────────────────────────────────────────────────────

  titlebar(t, narrow) {
    const needs = needsCount(this.runs);
    const running = runningCount(this.runs);
    const chip = (label, c) =>
      div().flex_none().px(7).py(1).rounded(9).text_size(10.5).font_semibold().bg(c).text_color(t.background).child(label);
    const tab = (id, label) =>
      own(
        div()
          .id(`tab-${id}`)
          .px(8)
          .py(2)
          .rounded(5)
          .text_size(11.5)
          .cursor_pointer()
          .text_color(this.filter === id ? t.foreground : t.muted)
          .when(this.filter === id, (el) => el.bg(t.raised))
          .on_click((_e, cx) => {
            this.notice = null;
            if (id === 'config') return this.config.open(cx, this.config.pipeline);
            if (id === 'watch') return this.watch.open(cx);
            this.filter = id;
            if (!this.rows().some((r) => r.id === this.sel)) this.select(this.rows()[0]?.id ?? null, cx);
            cx.notify();
          })
          .child(label),
      );
    const icon = (id, label, tip, onClick) =>
      own(
        div()
          .id(id)
          .flex_none()
          .px(6)
          .py(2)
          .rounded(4)
          .cursor_pointer()
          .text_color(t.muted)
          .hover((s) => s.text_color(t.foreground).bg(t.hover))
          .tooltip(tip)
          .on_click(onClick)
          .child(label),
      );
    const window = this.inWindow();
    // ⧉ and ✕ never leave: the title truncates, and only under 270 does the chip shorten to "N".
    const fit = titleLayout(this.width / zoom());
    // the tabs' own row, under the bar
    const tabs = h_flex()
      .flex_shrink_1()
      .min_w(0)
      .overflow_hidden()
      .gap(8)
      .items_center()
      .child(tab('active', 'Active'))
      .child(tab('all', 'All'))
      .child(tab('config', 'Config'))
      .child(tab('watch', 'Watch'))
      .when(this.filter === 'all', (el) => el.child(link(t, 'delete-finished', 'Delete Finished Runs ↗', (_e, cx) => this.deleteFinished(cx)).flex_shrink_1().min_w(0).truncate()))
      .when(Boolean(this.notice), (el) => el.child(div().flex_none().text_size(11).text_color(t.muted).child(this.notice)));
    const bar = h_flex()
      .h(38)
      .flex_none()
      .px(12)
      .gap(8)
      .items_center()
      .child(mark(18, t.foreground, needs ? t.blocked : running ? t.working : t.accent, needs > 0))
      .child(div().flex_shrink_1().min_w(0).truncate().font_semibold().text_size(13).child('Percolator'))
      .when(needs > 0, (el) =>
        el.child(chip(fit.chip === 'short' ? String(needs) : `${needs} need${needs === 1 ? 's' : ''} you`, t.blocked)),
      )
      .when(running > 0 && !narrow, (el) => el.child(chip(`${running} running`, t.working)))
      .child(div().flex_1())
      .when(this.conn !== 'missing', (el) =>
        el.child(
          fit.newRun === 'icon'
            ? icon('new-run', '+', 'New run', (_e, cx) => this.picker.openStart(cx)).when(Boolean(this.picker.start), (el) => el.text_color(t.accent))
            : link(t, 'new-run', '+ New run', (_e, cx) => this.picker.openStart(cx)),
        ),
      )
      .when(this.conn === 'perc' || this.conn === 'fixtures', (el) => el.child(this.eye(t)))
      .when(this.conn === 'fixtures' && !narrow, (el) => el.child(div().flex_none().text_size(10).text_color(t.muted).child('Fixtures')))
      .child(
        icon('place', '⧉', window ? 'Dock in the side panel' : 'Pop out into a window', () =>
          window ? this.dockBack() : this.popOut(),
        ),
      )
      .child(icon('close', '✕', 'Hide', () => this.hide()));
    return v_flex()
      .flex_none()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(bar)
      .child(h_flex().h(28).px(12).pb(4).items_center().child(tabs));
  }

  hints(t) {
    return h_flex()
      .flex_none()
      .h(24)
      .px(16)
      .gap(14)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome)
      .text_size(10.5)
      .text_color(t.muted)
      .child(div().min_w(0).truncate().child(this.hintText()));
  }

  /** The key hints for the selected run, its card's while the card has focus. */
  hintText() {
    const r = this.current();
    return keyHints(r, this.runs, r ? this.cardOf(r) : null);
  }

  /** The placeholder while nothing can be shown: not linked yet, or loading. */
  placeholder(t) {
    if (this.conn === 'missing') {
      return v_flex()
        .flex_1()
        .items_center()
        .justify_center()
        .gap(8)
        .child(mark(32, t.dim, t.dim, false))
        .child(div().text_size(13).text_color(t.muted).child('Run perc herdr install once to connect'));
    }
    return v_flex()
      .flex_1()
      .items_center()
      .justify_center()
      .child(div().text_size(12).text_color(t.muted).child(this.error ? '' : 'Loading…'));
  }

  // The measured frames (area, board-frame) are drawn from the first frame on, whatever the state: Herdr reports sizes
  // only for elements it has had since the view's first frame. One column or two, they keep their place (area > left).
  body(t, { narrow, cols, fold }) {
    const two = cols === 'two';
    const ready = this.conn !== 'missing' && this.loaded;
    const r = ready ? this.current() : null;
    const rows = ready ? this.rows() : [];
    const parts = r ? detailParts(r, { cols, narrow: fold, unfolded: this.unfolded, stopSel: this.stopSel }) : null;
    const boardMax = boardHeight(this.boardRatio(), this.area, MIN_BOARD);
    const detail = v_flex()
      .id('detail-body')
      .flex_none()
      .when(!ready && !two, (el) => el.min_h_full().child(this.placeholder(t)))
      .when(Boolean(r), (el) =>
        el
          .when(!two, (el) => el.child(header(this, t, r, narrow)))
          .child(pipeline(this, t, r, fold, narrow, parts.under))
          .when(!two, (el) => el.child(turn(this, t, r, narrow, parts.side))),
      );
    const shows = this.areaShows(ready);
    const configuring = shows === 'config'; // unlinked too: the tab says to link perc
    const watching = shows === 'watch';
    const starting = shows === 'start';
    const away = starting || configuring || watching;
    const leftColumn = v_flex()
      .id('left')
      .min_h(0)
      .when(away, (el) => el.hidden()) // kept, so its frames stay measured
      .when(two, (el) => el.w(LEFT).flex_none().h_full())
      .when(!two, (el) => el.flex_1().min_w(0))
      .child(
        v_flex()
          .id('board-frame')
          .flex_none()
          .when(rows.length > 0, (el) => el.max_h(boardMax))
          .on_size_change((size, cx) => this.measured('boardPx', size, cx))
          .when(ready, (el) => el.child(board(this, t, true, rows))), // always its compact cards
      )
      .when(rows.length > 0, (el) => el.child(this.divider(t)))
      .child(
        // One scroll for the whole detail, filled absolutely: overflow_y_scrollbar() wraps the element, so its flex
        // sizing never reaches the layout.
        div()
          .id('detail-frame')
          .flex_1()
          .min_h(0)
          .relative()
          .child(v_flex().id('detail').absolute().inset_0().overflow_y_scroll().child(detail))
          .child(Scrollbar.vertical('detail').absolute().inset_0()),
      );
    // The right column of two: the run's header, then its box (or how it ended) and the picked stop's strip, whose
    // readers take the height left; it does not scroll as a whole, so the buttons stay in view: an asking box too tall
    // for it shrinks and scrolls its own body instead.
    const rightColumn = () =>
      v_flex()
        .id('right')
        .flex_1()
        .min_w(0)
        .min_h(0)
        .h_full()
        .border_l(1)
        .border_color(t.border)
        .when(away, (el) => el.hidden())
        .when(!ready, (el) => el.child(this.placeholder(t)))
        .when(Boolean(r), (el) =>
          el.child(div().flex_none().child(header(this, t, r, false))).child(turn(this, t, r, false, parts.side, true)),
        );
    return div()
      .id('area')
      .flex()
      .when(two, (el) => el.flex_row().items_stretch())
      .when(!two, (el) => el.flex_col())
      .flex_1()
      .min_h(0)
      .on_size_change((size, cx) => this.measured('area', size, cx))
      .child(leftColumn)
      .when(two, (el) => el.child(rightColumn()))
      .when(starting, (el) => el.child(this.startFrame(t, { narrow, cols, fold })))
      .when(configuring, (el) => el.child(this.configFrame(t, { narrow, fold })))
      .when(watching, (el) => el.child(this.watchFrame(t, { narrow, fold })));
  }

  /** The Config tab in place of the board and the run, scrolling on its own. */
  configFrame(t, at) {
    const view = configView(this.config, t, at, startRepos(this.openSpaces(), this.picker.tops, this.runs));
    return div()
      .id('config-frame')
      .flex_1()
      .min_w(0)
      .min_h(0)
      .relative()
      .child(v_flex().id('config').absolute().inset_0().overflow_y_scroll().child(view))
      .child(Scrollbar.vertical('config').absolute().inset_0());
  }

  /** The Watch tab in place of the board and the run, scrolling on its own. */
  watchFrame(t, at) {
    return div()
      .id('watch-frame')
      .flex_1()
      .min_w(0)
      .min_h(0)
      .relative()
      .child(v_flex().id('watch').absolute().inset_0().overflow_y_scroll().child(watchView(this, t, at.narrow)))
      .child(Scrollbar.vertical('watch').absolute().inset_0());
  }

  /** The title-bar eye: green while watching, grey otherwise, its state in the tooltip; it opens the Watch tab and
   *  starts or stops nothing. */
  eye(t) {
    const w = this.watcher;
    const on = w?.state === 'watching';
    return own(
      div()
        .id('watcher')
        .flex_none()
        .px(5)
        .py(4)
        .rounded(4)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(w?.label ?? 'Not watching')
        .on_click((_e, cx) => {
          this.notice = null;
          this.watch.open(cx);
          cx.notify();
        })
        .child(svg(`${DIR}/eye.svg`).size(14).text_color(on ? t.done : t.dim)),
    );
  }

  /** The start picker in place of the board and the run, scrolling on its own. */
  startFrame(t, at) {
    const dialog = startDialog(this.picker, t, at, this.width / zoom(), startRepos(this.openSpaces(), this.picker.tops, this.runs));
    return div()
      .id('start-frame')
      .flex_1()
      .min_w(0)
      .min_h(0)
      .relative()
      .child(v_flex().id('start').absolute().inset_0().overflow_y_scroll().child(dialog))
      .child(Scrollbar.vertical('start').absolute().inset_0());
  }

  render(cx) {
    const t = theme();
    this.catchUp(cx);
    this.picker.probeSpaces(cx);
    this.trackSpace();
    this.followFocus(cx);
    const at = this.shape();
    const { narrow } = at;
    return v_flex()
      .id('root')
      .size_full()
      .bg(t.surface)
      .text_color(t.foreground)
      .on_size_change((size, cx) => {
        if (size.width !== this.width) {
          this.width = size.width;
          cx.notify();
        }
      })
      .on_mouse_move((e, cx) => {
        if (!this.drag) return;
        const dy = (e.position.y - this.drag.y) / zoom(); // the pointer moves in zoomed pixels
        this.ratio = dragBoard(this.drag.px, dy, this.area, MIN_BOARD);
        cx.notify();
      })
      .on_mouse_up('left', (_e, cx) => {
        if (this.endDrag()) cx.notify();
      })
      .on_hover((hovered, cx) => {
        if (!hovered && this.endDrag()) cx.notify();
      })
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      .child(this.titlebar(t, narrow))
      .when(Boolean(this.error), (el) =>
        el.child(
          div()
            .flex_none()
            .px(14)
            .py(5)
            .bg(t.raised)
            .border_b(1)
            .border_color(t.border)
            .text_size(11.5)
            .text_color(t.blocked)
            .truncate()
            .child(this.error),
        ),
      )
      .child(
        v_flex()
          .id('content')
          .flex_1()
          .min_h(0)
          .on_mouse_down('left', (_e, cx) => {
            this.endDrag(); // a release the panel never heard
            if (!this.typing) this.handle.focus();
            cx.stop_propagation();
          })
          .child(this.body(t, at)),
      )
      .when(!narrow && this.conn !== 'missing', (el) => el.child(this.hints(t)));
  }
}
