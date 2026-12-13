import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  builtinWords,
  configArgv,
  configFlow,
  configFixture,
  guardWords,
  layerColor,
  nodeWho,
  readConfig,
  settingWords,
  sourceChip,
  yamlish,
} from '../../herdr/mods/percolator/model.js';
import type { ConfigShowJson } from '../../src/config/show.ts';
import {
  STAGES,
  ACTIONS,
  ATTENTION,
  actionForKey,
  actionArgv,
  answerArgv,
  askOf,
  agreeAll,
  cardButtons,
  cardItems,
  cardTabs,
  initialForm,
  replyFor,
  tickItem,
  setNote,
  noneForm,
  itemLabel,
  ago,
  attentionTag,
  BOARD_RATIO,
  boardHeight,
  dragBoard,
  titleLayout,
  catchUpStep,
  readerText,
  reasonParts,
  fileUrl,
  readRatio,
  clock,
  timelineRows,
  subagentBox,
  SUBAGENTS_SHOWN,
  driverPeek,
  deleteArgv,
  deleteConfirm,
  deleteBusyError,
  deleteFinishedConfirm,
  finishedNotice,
  duration,
  isFinished,
  selectAfterDelete,
  selectAfterRefresh,
  deleteCommand,
  deleteCommandIds,
  ownsCommands,
  roundOf,
  roundPill,
  loopSpans,
  stageName,
  triggerLine,
  inputRows,
  moveRow,
  canPick,
  moveStop,
  pipelineRows,
  pipelineSpans,
  hookNote,
  stageNote,
  roundNote,
  unfoldAfterPick,
  pipelineMarks,
  nowTone,
  roundView,
  stepAttempts,
  timelineOf,
  rowState,
  showsHere,
  terminalAddress,
  activeBox,
  agentCard,
  agentAddress,
  openAgentAt,
  agentTone,
  textTone,
  boxActions,
  runAgainArgv,
  boxOutside,
  columns,
  detailParts,
  panelShape,
  readerFiles,
  boxFiles,
  readerMax,
  slotOpensAgent,
  showsOutcome,
  boxAsks,
  programInitial,
  agentNote,
  boxDriver,
  historyLabel,
  readFullShown,
  ticketTitle,
  outcomeOf,
  pipelineChip,
  sortRuns,
  stepTone,
  took,
  visibleRuns,
} from '../../herdr/mods/percolator/model.js';
import {
  cupLabel,
  cupMoves,
  findNode,
  needsCount,
  needsYou,
  newlyNeeding,
  notice,
  parseStatus,
  readStatus,
  resolvePath,
  runningCount,
  runLabel,
  pipelinesFixture,
  readPipelines,
} from '../../herdr/mods/percolator/status.js';
import type { RunStatusJson, StatusJson } from '../../src/run/status-json.ts';
import type { CardFinding, Loop, PipeRow } from '../../herdr/mods/percolator/model.d.ts';
import { driverName } from '../../src/run/meta.ts';
import { terminalName } from '../../src/runtime/herdr-runtime.ts';
import {
  canStart,
  commandLine,
  guessRepo,
  knownRepos,
  mainRepo,
  repoChoices,
  spacesWhere,
  repoKey,
  sameRepo,
  startRepo,
  startRepos,
  linkedLine,
  stackRows,
  stackAnchor,
  parentLink,
  trackBackSpace,
  spaceAfterDelete,
  deleteView,
  deleteFailures,
  keyHints,
  pipelineOption,
  startedRun,
  startPick,
  sliceRows,
  fanOutRow,
  watcherState,
  readWatchMemory,
  watchOffered,
  effectiveTicks,
  toggleTick,
  watchRows,
  watchArgv,
  tickCount,
  startLabel,
  watchBanner,
  nextDue,
  wouldStart,
  previewRun,
  previewSide,
  runNextChoices,
  startArgv,
  startFields,
  ticketRepo,
  cardKeyOf,
  cardFile,
  cardKeyOp,
  restoreItem,
} from '../../herdr/mods/percolator/model.js';
import type { Pipeline, PipelinesJson, SpaceInfo } from '../../herdr/mods/percolator/model.d.ts';

const FIXTURE = path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'status.json');
const RAW = fs.readFileSync(FIXTURE, 'utf8');
const load = (): StatusJson => JSON.parse(RAW) as StatusJson;
const runs = () => load().runs;
const byId = (prefix: string): RunStatusJson => runs().find((r) => r.id.startsWith(`${prefix}-`))!;
type Readable = Exclude<RunStatusJson, { status: 'unreadable' }>;
const readable = (prefix: string) => byId(prefix) as Readable;
const ids = (rs: { id: string }[]) => rs.map((r) => r.id.split('-')[0]);

test('the fixture covers every attention kind, a running run, a completed run and an unreadable entry', () => {
  const kinds = runs().flatMap((r) => ('attention' in r && r.attention ? [r.attention.kind] : []));
  assert.deepEqual([...new Set(kinds)].sort(), ['agent', 'cap', 'failed', 'findings', 'gate', 'gate-findings', 'paused', 'questions', 'stalled']);
  assert.ok(runs().some((r) => r.status === 'running' && !('attention' in r && r.attention)));
  assert.ok(runs().some((r) => r.status === 'completed'));
  assert.ok(runs().some((r) => r.status === 'unreadable'));
});

test('the fixture has a run before intake wrote its title and url, one read from history, and a cleaned failed run', () => {
  const rs = runs().filter((r): r is Readable => r.status !== 'unreadable');
  assert.ok(rs.some((r) => r.ticket !== null && r.ticket.title === undefined && r.ticket.url === undefined));
  assert.ok(rs.some((r) => r.graph === 'history'));
  assert.ok(rs.some((r) => r.status === 'failed' && r.attention === undefined));
});

test("the fixture's terminals are named as perc names them (names, not Herdr addresses)", () => {
  for (const r of runs()) {
    if (r.status === 'unreadable') continue;
    // a ticketless run's terminals are named after its pipeline
    const ticket = r.ticket?.ref ?? r.pipeline;
    assert.equal(r.driver.terminal, driverName(r.id, ticket), r.id);
    for (const [step, name] of Object.entries(r.terminals)) {
      const st = r.steps.find((s) => s.id === step);
      // without a timeline, `attempts` counts finished records, so a live step runs attempt `attempts + 1`
      const live = !Array.isArray(r.timeline) && (st?.status === 'running' || st?.status === 'waiting');
      const attempts: number = (st?.attempts ?? 0) + (live ? 1 : 0);
      assert.equal(name, step === 'driver' ? driverName(r.id, ticket) : terminalName(r.id, ticket, step, attempts), `${r.id} ${step}`);
    }
    if (r.attention?.terminal !== undefined) assert.equal(r.attention.terminal, r.terminals[r.currentStep!], r.id);
  }
});

test('terminalAddress finds a terminal by its hc name or its address; null when it is not live', () => {
  const live = [
    { address: 'w1:p3', name: 't8_review_a1_9f2a' },
    { address: 'w1:p4', name: null },
  ];
  assert.equal(terminalAddress(live, 't8_review_a1_9f2a'), 'w1:p3');
  assert.equal(terminalAddress(live, 'w1:p4'), 'w1:p4');
  assert.equal(terminalAddress(live, 't8_driver_a0_0000'), null);
  assert.equal(terminalAddress(live, undefined), null);
  assert.equal(terminalAddress(live, ''), null);
});

test("ticketTitle is the issue's title, else its ref (before intake reads the issue)", () => {
  assert.equal(ticketTitle(readable('t8')), 'add a security scan after implement');
  assert.equal(ticketTitle(readable('t14')), 'github.com/zidious/percolator#14');
});

test('showsHere: the copy where the panel lives, and only while it is shown', () => {
  assert.equal(showsHere('panel', false, true), true);
  assert.equal(showsHere(null, false, true), true, 'docked by default');
  assert.equal(showsHere('panel', false, false), false, 'a hidden docked block');
  assert.equal(showsHere('window', false, true), false, 'the docked copy while the window is the place');
  assert.equal(showsHere('window', true, false), true, 'the window, whatever the block');
  assert.equal(showsHere('panel', true, true), false, 'a window left over after docking back');
});

test('STAGES lists the six core stages in order', () => {
  assert.deepEqual([...STAGES], ['intake', 'groom', 'plan', 'implement', 'review', 'deliver']);
});

test('parseStatus returns the parsed data for good JSON', () => {
  assert.deepEqual(parseStatus(RAW), { ok: true, data: load() });
});

test('parseStatus refuses text that is not JSON', () => {
  assert.deepEqual(parseStatus('{"schema": 1, "ru'), { ok: false, error: 'perc status --json returned invalid JSON' });
});

test('parseStatus refuses JSON without a runs list', () => {
  for (const bad of ['null', '[]', '{"schema":1}', '{"schema":1,"runs":3}']) {
    assert.deepEqual(parseStatus(bad), { ok: false, error: 'perc status --json returned invalid JSON' }, bad);
  }
});

test('sortRuns puts attention first, then running, then the rest, each newest first; unreadable last', () => {
  const input = runs();
  const before = ids(input);
  assert.deepEqual(ids(sortRuns(input)), ['t60', 'nightly', 't26', 't24', 't97', 't25', 't98', 't22', 'dd', 't27', 't12', 't2', 't96', 'pr', 't100', 't11', 't9', 't4', 'review', 't31', 't23', 't23', 't21', 't17', 't16', 't14', 't13', 't8', 'pr', 't47', 't23', 't21', 't15', 'audit', 't3', 't5']);
  assert.deepEqual(ids(input), before, 'sortRuns does not mutate its input');
});

test('visibleRuns "active" hides completed and failed runs unless they need attention', () => {
  const rs = runs();
  const failedQuiet = { ...readable('t9'), id: 't99-quiet' } as Readable;
  delete failedQuiet.attention;
  assert.deepEqual(ids(visibleRuns([...rs, failedQuiet], 'active')), ['t8', 't2', 't4', 't12', 't27', 't25', 't60', 't24', 't26', 't96', 't97', 't98', 'pr', 't100', 't9', 't11', 't13', 't14', 't16', 't17', 'dd', 't21', 't22', 't23', 't23', 'nightly', 't31', 'review', 't5']);
});

test('visibleRuns "all" keeps everything in order', () => {
  assert.deepEqual(ids(visibleRuns(runs(), 'all')), ids(runs()));
});

test('rowState gives the tone and the board text for each kind of run', () => {
  const cases: [string, string, string, string?][] = [
    ['t2', 'blocked', 'Your turn · approve-groom'],
    ['t4', 'blocked', 'Paused · review at cap'],
    ['t12', 'blocked', 'Paused · plan'],
    ['t25', 'blocked', 'Your turn · plan has questions'],
    ['t24', 'blocked', 'Your turn · review findings at cap'],
    ['t26', 'blocked', 'Your turn · review findings at cap'], // two slots: the stage, not only the slot that decided
    ['t9', 'blocked', 'Failed · implement'],
    ['t11', 'blocked', 'Stalled · driver stopped'],
    ['t13', 'working', 'groom'],
    ['t8', 'working', 'review', 'Round 3/3'],
    ['t3', 'muted', 'Delivered · PR #7'],
    ['t5', 'muted', 'Unreadable · state.json: Unexpected end of JSON input'],
  ];
  for (const [id, tone, text, round] of cases) assert.deepEqual(rowState(byId(id)), { tone, text, ...(round ? { round } : {}) }, id);
});

test('rowState capitalises a bare status: a run with nothing more to say', () => {
  const failed = { ...readable('t3'), status: 'failed', attention: undefined } as Readable;
  assert.deepEqual(rowState(failed), { tone: 'muted', text: 'Failed' });
});

test('textTone gives text a readable colour: dim (and no tone) read as muted, other tones stay', () => {
  assert.deepEqual(['dim', null, undefined, 'muted', 'working', 'blocked', 'done'].map(textTone), [
    'muted',
    'muted',
    'muted',
    'muted',
    'working',
    'blocked',
    'done',
  ]);
});

test('rowState for a running step outside a loop shows only the step', () => {
  assert.deepEqual(rowState({ ...readable('t8'), currentStep: 'implement' }), { tone: 'working', text: 'implement' });
});

test('rowState for a completed run without a PR says delivered', () => {
  assert.deepEqual(rowState({ ...readable('t3'), pr: null }), { tone: 'muted', text: 'Delivered' });
});

test('rowState for a completed router says where it routed; a ticketless run that opened nothing says done', () => {
  const triage = runs().find((r) => r.id === TRIAGE) as Readable;
  assert.deepEqual(rowState(triage), { tone: 'muted', text: 'Routed → hotfix' });
  assert.deepEqual(rowState({ ...triage, children: [] }), { tone: 'muted', text: 'Routed' });
  const dd = { ...readable('dd'), status: 'completed', attention: undefined, currentStep: undefined } as Readable;
  assert.deepEqual(rowState(dd), { tone: 'muted', text: 'Done' });
  // a ticketless run whose exit opened issues delivered them
  assert.deepEqual(rowState(readable('audit')), { tone: 'muted', text: 'Delivered' });
});

test("a completed run's outcome box says what rowState says: delivered, routed or done", () => {
  assert.deepEqual(outcomeOf(readable('t3')), { tag: 'DELIVERED', text: 'Opened Zidious/percolator/pull/7' });
  assert.deepEqual(outcomeOf({ ...readable('t3'), pr: null }), { tag: 'DELIVERED', text: 'Done.' });
  const triage = runs().find((r) => r.id === TRIAGE) as Readable;
  assert.deepEqual(outcomeOf(triage), { tag: 'ROUTED', text: '→ hotfix' });
  assert.deepEqual(outcomeOf({ ...triage, children: [] }), { tag: 'ROUTED', text: '' });
  const dd = { ...readable('dd'), status: 'completed', attention: undefined, currentStep: undefined } as Readable;
  assert.deepEqual(outcomeOf(dd), { tag: 'DONE', text: '' });
  assert.deepEqual(outcomeOf(readable('audit')), { tag: 'DELIVERED', text: 'Done.' });
});

test('newlyNeeding is empty on the first load', () => {
  assert.deepEqual(newlyNeeding(null, runs()), []);
});

test('newlyNeeding returns a run that gained attention', () => {
  const prev = runs().map((r) => {
    if (!r.id.startsWith('t2-')) return r;
    const quiet = { ...(r as Readable) };
    delete quiet.attention;
    return quiet;
  });
  assert.deepEqual(ids(newlyNeeding(prev, runs())), ['t2']);
});

test('newlyNeeding returns a new run that arrives needing attention', () => {
  const next = runs();
  const prev = next.filter((r) => !r.id.startsWith('t12-'));
  assert.deepEqual(ids(newlyNeeding(prev, next)), ['t12']);
});

test('newlyNeeding is empty when nothing changed', () => {
  assert.deepEqual(newlyNeeding(runs(), runs()), []);
});

test('actionArgv maps each action to the perc argv', () => {
  const r = byId('t2');
  assert.deepEqual(actionArgv('approve', r), ['approve', r.id]);
  assert.deepEqual(actionArgv('reject', r, 'split it'), ['reject', r.id, '--', 'split it']);
  assert.deepEqual(actionArgv('grant', r), ['resume', r.id]);
  assert.deepEqual(actionArgv('resume', r), ['resume', r.id]);
  assert.deepEqual(actionArgv('clean', r), ['clean', r.id]);
});

test('actionArgv has no perc call for open-pane', () => {
  assert.equal(actionArgv('open-pane', byId('t13')), null);
});

test('rejectArgv keeps feedback whole', () => {
  const r = byId('t2');
  const feedback = '-x "quoted"\nline2';
  assert.deepEqual(actionArgv('reject', r, feedback), ['reject', r.id, '--', feedback]);
});

test('actionArgv refuses a reject without feedback', () => {
  for (const fb of [undefined, '', '  \n ']) {
    assert.throws(() => actionArgv('reject', byId('t2'), fb), { message: 'Say what to change' });
  }
});

test('needsCount counts runs with attention; runningCount counts running runs that need nothing', () => {
  assert.equal(needsCount(runs()), 18);
  assert.equal(runningCount(runs()), 10);
  assert.equal(needsCount([]), 0);
  assert.equal(runningCount([]), 0);
});

test('readStatus accepts schema 4', () => {
  assert.deepEqual(readStatus(RAW), { ok: true, data: load() });
});

test('readStatus refuses schema 3', () => {
  assert.deepEqual(readStatus('{"schema":3,"runs":[]}'), {
    ok: false,
    error: 'perc status --json returned schema 3; update the Percolator panel',
  });
});

test('readStatus refuses another schema and says to update the panel', () => {
  assert.deepEqual(readStatus('{"schema":5,"runs":[]}'), {
    ok: false,
    error: 'perc status --json returned schema 5; update the Percolator panel',
  });
});

test('status and model functions handle ticket: null', () => {
  const dd = readable('dd-alert');
  assert.equal(dd.ticket, null);
  assert.deepEqual(rowState(dd), { tone: 'blocked', text: 'Your turn · sign-off' });
  assert.equal(ticketTitle(dd), 'dd-alert · https://app.datadoghq.com/monitors/1234…');
  assert.equal(ticketTitle(dd).length, 'dd-alert · '.length + 40);
  assert.deepEqual(notice(dd), {
    title: 'dd-alert needs you',
    body: 'approve or reject here (no issue to comment on)',
    level: 'warning',
    action: { name: `percolator-cup.open/${dd.id}` },
  });
  assert.deepEqual(cupLabel([dd]), { text: '1 needs you', tone: 'blocked' });
  assert.equal(runLabel(dd), 'dd-alert');
  assert.equal(runLabel(readable('t2')), '#2');
  assert.deepEqual(deleteConfirm(dd), {
    title: 'Delete dd-alert?',
    detail: `Deletes run ${dd.id}: its terminals, worktree and record. Uncommitted changes in the worktree are lost. The branch ${dd.branch} is kept. The run is stopped first.`,
  });
  assert.equal(deleteFinishedConfirm([{ ...dd, status: 'completed' }])!.detail.startsWith(`Deletes ${dd.id} (dd-alert): `), true);
  assert.equal(guessRepo('github.com/zidious/percolator#99', [dd]), null);
  assert.equal(runNextChoices({ ...dd, status: 'completed' }, [], [dd]), null);
});

test('ticketTitle of a ticketless run without inputs is its pipeline', () => {
  assert.equal(ticketTitle({ ...readable('dd-alert'), inputs: {} }), 'dd-alert');
  assert.equal(ticketTitle({ ...readable('dd-alert'), inputs: { alert_url: 'short' } }), 'dd-alert · short');
});

test('pipelineChip is null on feature and the name otherwise', () => {
  assert.equal(pipelineChip(readable('t2')), null);
  assert.equal(pipelineChip(readable('t21')), 'hotfix');
  assert.equal(pipelineChip(readable('dd-alert')), 'dd-alert');
});

test('readStatus passes on parseStatus errors', () => {
  assert.deepEqual(readStatus('nope'), { ok: false, error: 'perc status --json returned invalid JSON' });
});

test('duration rounds to the largest unit', () => {
  assert.deepEqual([0, 12.4, 59, 61, 3599, 3600, 7300, 86400, 200000].map(duration), [
    '0s', '12s', '59s', '1m', '60m', '1h', '2h', '1d', '2d',
  ]);
});

test('ago is the time since an ISO date, never negative; empty without one', () => {
  const now = Date.parse('2026-11-21T01:00:00.000Z');
  assert.equal(ago('2026-11-21T00:55:00.000Z', now), '5m');
  assert.equal(ago('2026-11-21T02:00:00.000Z', now), '0s');
  assert.equal(ago(undefined, now), '');
});

test('took is a finished step duration, or how long a running step has run; empty otherwise', () => {
  const now = Date.parse('2026-11-21T00:44:10.000Z');
  const step = (id: string) => readable('t8').steps.find((s) => s.id === id)!;
  assert.equal(took(step('groom'), now), '2m');
  assert.equal(took(step('review'), now), '3m');
  assert.equal(took(step('deliver'), now), '');
  assert.equal(took(step('setup'), now), '');
});

test('stepTone maps a step status to a theme colour name', () => {
  const tones = ['pass', 'running', 'waiting', 'fail', 'escalate', 'contract_error', 'pending'].map(stepTone);
  assert.deepEqual(tones, ['done', 'working', 'blocked', 'blocked', 'blocked', 'blocked', null]);
});

test('resolvePath keeps absolute paths and joins relative ones to the base folder', () => {
  assert.equal(resolvePath('C:/x/fixtures', 'samples/a.md'), 'C:/x/fixtures/samples/a.md');
  assert.equal(resolvePath('/x/fixtures/', 'samples/a.md'), '/x/fixtures/samples/a.md');
  for (const abs of ['/home/me/a.md', 'C:\\Users\\a.md', 'c:/a.md', '\\\\server\\share\\a.md']) {
    assert.equal(resolvePath('/x', abs), abs);
  }
});

test('attentionTag names each attention kind', () => {
  assert.deepEqual(['gate', 'cap', 'paused', 'failed', 'stalled', 'agent'].map(attentionTag), [
    'GATE', 'PAUSED', 'PAUSED', 'FAILED', 'STALLED', 'NEEDS YOU',
  ]);
});

test('moveStop walks the train in execution order from the selected stop, else the current step', () => {
  const r = byId('t8');
  assert.equal(moveStop(r, null, 1), 'review');
  assert.equal(moveStop(r, null, -1), 'security-scan');
  assert.equal(moveStop(r, 'setup', -1), 'setup');
  assert.equal(moveStop(r, 'approve-groom', 1), 'plan');
  assert.equal(moveStop(readable('t3'), null, 1), 'deliver');
  assert.equal(moveStop(byId('t5'), null, 1), null);
});

test('canPick refuses a stop that has not started', () => {
  assert.equal(canPick({ status: 'pending' }), false);
  for (const s of ['running', 'waiting', 'pass', 'fail', 'escalate', 'contract_error']) assert.equal(canPick({ status: s }), true);
});

test('moveStop never lands on a stop that has not started', () => {
  const r = readable('t2'); // waiting at approve-groom; plan onwards pending
  assert.equal(moveStop(r, 'approve-groom', 1), 'approve-groom');
  assert.equal(moveStop(r, null, 1), 'approve-groom');
  assert.equal(moveStop(r, 'groom', 1), 'approve-groom');
});

test('moveStop is null when nothing has started', () => {
  const r = readable('t14');
  assert.equal(moveStop({ ...r, steps: r.steps.map((s) => ({ ...s, status: 'pending' })) }, null, 1), null);
});

test('moveRow moves the selection within the shown rows and stays at the ends', () => {
  const rows = runs();
  assert.equal(moveRow(rows, rows[0]!.id, -1), rows[0]!.id);
  assert.equal(moveRow(rows, rows[0]!.id, 1), rows[1]!.id);
  assert.equal(moveRow(rows, rows.at(-1)!.id, 1), rows.at(-1)!.id);
  assert.equal(moveRow(rows, 'gone', 1), rows[0]!.id);
  assert.equal(moveRow([], 'gone', 1), null);
});

test('the fixture has timelines for t8, t3, t2, t4, t24, t96, t97, pr-feedback, t100, t16, t17, dd-alert, t21 (hotfix and triage), t22, t23 (epic and two slices), audit, pr-review, t47 and nightly, and none for the rest (an older perc)', () => {
  assert.deepEqual(runs().filter((r) => 'timeline' in r).map((r) => (r.id.startsWith('pr-') ? r.id.split('-').slice(0, 2).join('-') : r.id.split('-')[0])), ['t8', 't3', 't2', 't4', 't24', 't96', 't97', 'pr-feedback', 't100', 't16', 't17', 'dd', 't21', 't21', 't22', 't23', 't23', 't23', 'audit', 'pr-review', 't47', 'nightly']);
});

test('roundView defaults to the latest round and marks it running', () => {
  const v = roundView(readable('t8'), 'review', null)!;
  assert.deepEqual([v.attempt.attempt, v.n, v.of, v.mark, v.prev, v.next], [3, 3, 3, 'running', 2, null]);
});

test('roundView shows a picked earlier round, unmarked, with both neighbours', () => {
  const v = roundView(readable('t8'), 'review', 2)!;
  assert.deepEqual([v.attempt.status, v.n, v.mark, v.prev, v.next], ['fail', 2, null, 1, 3]);
});

test('roundView marks a finished last round latest, and a waiting one waiting', () => {
  assert.equal(roundView(readable('t3'), 'review', null)!.mark, 'latest');
  assert.equal(roundView(readable('t2'), 'approve-groom', null)!.mark, 'waiting');
});

test('roundView falls back to the latest round when the picked one is not there', () => {
  assert.equal(roundView(readable('t8'), 'review', 9)!.n, 3);
});

test('roundView is null for a step that has not run', () => {
  assert.equal(roundView(readable('t2'), 'plan', null), null);
});

test('without a timeline (older perc) a step that ran is one round from its own data', () => {
  const v = roundView(readable('t9'), 'implement', null)!; // t9 has no timeline
  assert.deepEqual([v.attempt.status, v.of, v.mark], ['contract_error', 1, 'latest']);
});

test('timelineOf is the run timeline, else one attempt per step that ran, in order; empty when unreadable', () => {
  assert.deepEqual(timelineOf(readable('t8')), readable('t8').timeline);
  assert.deepEqual(
    timelineOf(readable('t9')).map((e) => e.kind === 'attempt' && [e.step, e.attempt, e.status]),
    [['intake', 1, 'pass'], ['groom', 1, 'pass'], ['approve-groom', 1, 'pass'], ['plan', 1, 'pass'], ['implement', 1, 'contract_error']],
  );
  assert.deepEqual(timelineOf(byId('t5')), []);
});

test('stepAttempts is one step attempts in order', () => {
  assert.deepEqual(stepAttempts(readable('t8'), 'review').map((a) => a.attempt), [1, 2, 3]);
  assert.deepEqual(stepAttempts(readable('t8'), 'deliver'), []);
});

test('cupLabel says how many need you, else how many run, else Percolator, with its tone', () => {
  assert.deepEqual(cupLabel(runs()), { text: '18 need you', tone: 'blocked' });
  assert.deepEqual(cupLabel([readable('t2')]), { text: '1 needs you', tone: 'blocked' });
  assert.deepEqual(cupLabel([readable('t8'), readable('t3')]), { text: '1 running', tone: 'working' });
  assert.deepEqual(cupLabel([readable('t3'), byId('t5')]), { text: 'Percolator', tone: 'muted' });
  assert.deepEqual(cupLabel([]), { text: 'Percolator', tone: 'muted' });
});

test('notice asks for the run by number, with its message, and opens it through the cup', () => {
  assert.deepEqual(notice(readable('t2')), {
    title: '#2 needs you',
    body: 'approve-groom is waiting for approval',
    level: 'warning',
    action: { name: 'percolator-cup.open/t2-20261121-005347-f0ab' },
  });
});

test('findNode finds a layout node by id anywhere in the tree, else null', () => {
  const tree = { id: 'root', children: [{ id: 'a', children: [{ id: 'b', hidden: true }] }, { id: 'c' }] };
  assert.deepEqual(findNode(tree, 'b'), { id: 'b', hidden: true });
  assert.equal(findNode(tree, 'root'), tree);
  assert.equal(findNode(tree, 'gone'), null);
  assert.equal(findNode(null, 'b'), null);
});

test('cupMoves: a click hides what is open, else shows the panel where it was last', () => {
  const none = { panel: false, window: false };
  assert.deepEqual(cupMoves('panel', none, 'click'), ['show-panel']);
  assert.deepEqual(cupMoves(null, none, 'click'), ['show-panel'], 'docked is the default place');
  assert.deepEqual(cupMoves('window', none, 'click'), ['open-window']);
  assert.deepEqual(cupMoves('window', { panel: true, window: false }, 'click'), ['hide-panel']);
  assert.deepEqual(cupMoves('panel', { panel: false, window: true }, 'click'), ['close-window']);
  assert.deepEqual(cupMoves('panel', { panel: true, window: true }, 'click'), ['hide-panel', 'close-window']);
});

test('cupMoves: open shows the panel where it was last, and leaves an open one as it is', () => {
  assert.deepEqual(cupMoves('panel', { panel: false, window: false }, 'open'), ['show-panel']);
  assert.deepEqual(cupMoves('window', { panel: false, window: false }, 'open'), ['open-window']);
  assert.deepEqual(cupMoves('window', { panel: true, window: false }, 'open'), []);
  assert.deepEqual(cupMoves('panel', { panel: false, window: true }, 'open'), []);
});

test('ownsCommands: only the copy where the panel lives (shared percolator.place) acts on percolator commands', () => {
  assert.equal(ownsCommands('window', true), true);
  assert.equal(ownsCommands('window', false), false, 'the docked copy stays out while the window is the place');
  assert.equal(ownsCommands('panel', false), true);
  assert.equal(ownsCommands('panel', true), false, 'a window opened beside the docked panel stays out');
  assert.equal(ownsCommands(undefined, false), true, 'docked is the default place');
  assert.equal(ownsCommands(undefined, true), false);
});

test('boardHeight: the stored ratio of the area, at least the minimum, at most 70% of the area', () => {
  assert.equal(boardHeight(0.3, 1000, 90), 300);
  assert.equal(boardHeight(0.05, 1000, 90), 90, 'never under two rows');
  assert.equal(boardHeight(0.95, 1000, 90), 700, 'never over 70%');
  assert.equal(boardHeight(0.5, 100, 90), 90, 'a tiny area still shows the minimum');
  assert.equal(boardHeight(0.333, 601, 90), 200, 'whole pixels');
});

test('dragBoard: the ratio a divider drag leaves, from the height at the press plus the pointer move, clamped', () => {
  assert.equal(dragBoard(300, 100, 1000, 90), 0.4);
  assert.equal(dragBoard(300, -100, 1000, 90), 0.2);
  assert.equal(dragBoard(300, -500, 1000, 90), 0.09, 'stops at the minimum');
  assert.equal(dragBoard(300, 900, 1000, 90), 0.7, 'stops at 70%');
  assert.equal(boardHeight(dragBoard(300, 900, 1000, 90), 1000, 90), 700, 'the dragged ratio gives the dragged height back');
  assert.ok(Number.isFinite(dragBoard(300, 50, 0, 90)), 'an area not measured yet gives a number, not Infinity');
});

test('readRatio: a stored ratio between 0 and 1, else the default', () => {
  assert.equal(readRatio('0.42'), 0.42);
  assert.equal(readRatio(null), BOARD_RATIO);
  assert.equal(readRatio('nope'), BOARD_RATIO);
  assert.equal(readRatio('0'), BOARD_RATIO);
  assert.equal(readRatio('1.5'), BOARD_RATIO);
  assert.equal(readRatio(0.42), 0.42, 'a number from shared state');
  assert.equal(readRatio(undefined), BOARD_RATIO, 'nothing shared yet');
  assert.equal(BOARD_RATIO, 0.3);
});

test('titleLayout: + New run is an icon under 800px; the "N need you" chip shortens to "N" only under 270px', () => {
  assert.deepEqual(titleLayout(380), { chip: 'long', newRun: 'icon' }, 'the default 380px panel reads N need you');
  assert.deepEqual(titleLayout(270).chip, 'long', 'the 280 panel');
  assert.deepEqual(titleLayout(269), { chip: 'short', newRun: 'icon' });
  assert.deepEqual(titleLayout(799).newRun, 'icon');
  assert.deepEqual(titleLayout(800), { chip: 'long', newRun: 'text' }, 'the window');
});

const hhmm = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

test('clock is the local HH:MM of a date, empty without one', () => {
  assert.equal(clock('2026-11-21T00:15:03.000Z'), hhmm('2026-11-21T00:15:03.000Z'));
  assert.equal(clock(undefined), '');
});

test('timelineRows lists every attempt newest first, with round, start, duration and decision', () => {
  const rows = timelineRows(readable('t8'), Date.parse('2026-11-21T00:41:10.000Z') + 120000);
  assert.deepEqual(rows[0], {
    key: 'review#3',
    mark: '●',
    tone: 'working',
    step: 'review',
    round: 'Round 3',
    status: 'running',
    started: hhmm('2026-11-21T00:41:10.000Z'),
    took: '2m',
    note: '',
    subagents: '',
    log: null,
  });
  assert.equal(rows.find((r) => r.key === 'approve-groom#1')!.note, 'Approved by @zidious');
  assert.equal(rows.at(-1)!.step, 'setup');
});

test('timelineRows shows a cap as its own row', () => {
  const cap = timelineRows(readable('t4'), 0).find((r) => r.status === 'cap')!;
  assert.deepEqual([cap.mark, cap.tone, cap.step, cap.note], ['↺', 'blocked', 'review', 'review → implement hit its cap of 3 rounds']);
});

const T16_LOG = '/home/me/.claude/projects/-home-me-src-percolator--worktrees-t16-20261121-040000-1a2b/9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f.jsonl';
const T16_SUBS = T16_LOG.replace(/\.jsonl$/, '/subagents/');
const withLive = (session: unknown): RunStatusJson => {
  const run = readable('t16');
  const timeline = run.timeline!.map((e, i, all) => (i === all.length - 1 ? { ...e, session } : e));
  return { ...run, timeline } as RunStatusJson;
};

test("subagentBox shows the live attempt's last sub-agents, done and running, with how many are folded away", () => {
  const now = Date.parse('2026-11-21T04:30:00.000Z');
  assert.equal(SUBAGENTS_SHOWN, 5);
  assert.deepEqual(subagentBox(byId('t16'), now, false), {
    label: 'Sub-agents · 7 of 8 done',
    log: T16_LOG,
    rows: [
      { id: 'a4d2e9f01b3c5a76', mark: '✓', tone: 'done', name: 'Write tests for the check order', depth: 1, time: '4m' },
      { id: 'a5e3f0a12c4d6b87', mark: '✓', tone: 'done', name: 'Search for flaky timeouts', depth: 2, time: '40s' },
      { id: 'a6f4a1b23d5e7c98', mark: '✓', tone: 'done', name: 'Run the focused tests', depth: 1, time: '1m' },
      { id: 'a7a5b2c34e6f8d09', mark: '✓', tone: 'done', name: 'Check Windows path handling', depth: 1, time: '2m' },
      { id: 'a8b6c3d45f7a9e1a', mark: '●', tone: 'working', name: 'Fix the coverage threshold', depth: 1, time: 'running 8m' },
    ],
    earlier: 3,
    fold: null,
  });
});

test('subagentBox open shows every sub-agent and folds none away', () => {
  const box = subagentBox(byId('t16'), Date.parse('2026-11-21T04:30:00.000Z'), true)!;
  assert.deepEqual(box.rows.map((r) => r.name), [
    'Explore the coverage gaps',
    'Read the review findings',
    'Find the lint-baseline config',
    'Write tests for the check order',
    'Search for flaky timeouts',
    'Run the focused tests',
    'Check Windows path handling',
    'Fix the coverage threshold',
  ]);
  assert.equal(box.earlier, 0);
  assert.equal(box.fold, 'Show fewer ▴');
});

test('subagentBox is null without a live attempt, without a session or without sub-agents', () => {
  assert.equal(subagentBox(byId('t3'), 0, false), null, 'finished: no live attempt');
  assert.equal(subagentBox(byId('t8'), 0, false), null, 'live attempt without a session');
  assert.equal(subagentBox(withLive({ id: 's', log: T16_LOG, earlier: [], subagents: [] }), 0, false), null);
  assert.equal(subagentBox(byId('t9'), 0, false), null, 'no timeline');
});

test('subagentBox counts a running sub-agent without a start as just running', () => {
  const session = { id: 's', log: T16_LOG, earlier: [], subagents: [{ id: 'x', name: 'n', type: '', depth: 1, status: 'running', log: `${T16_SUBS}agent-x.jsonl` }] };
  assert.deepEqual(subagentBox(withLive(session), 0, false), {
    label: 'Sub-agents · 0 of 1 done',
    log: T16_LOG,
    rows: [{ id: 'x', mark: '●', tone: 'working', name: 'n', depth: 1, time: 'running' }],
    earlier: 0,
    fold: null,
  });
});

test("timelineRows notes each attempt's sub-agents and its session log", () => {
  const rows = timelineRows(byId('t16'), Date.parse('2026-11-21T04:30:00.000Z'));
  const row = (key: string) => rows.find((r) => r.key === key)!;
  assert.deepEqual([row('implement#2').subagents, row('implement#2').log], ['8 sub-agents · log ↗', T16_LOG]);
  assert.deepEqual([row('plan#1').subagents, row('plan#1').log], ['2 sub-agents · log ↗', T16_LOG.replace('9f1c2d3e', '7e0b1c2d')]);
  assert.deepEqual([row('intake#1').subagents, row('intake#1').log], ['', null], 'no session');
  const one = { id: 's', log: T16_LOG, earlier: [], subagents: [{ id: 'x', name: 'n', type: '', depth: 1, status: 'done', log: `${T16_SUBS}agent-x.jsonl` }] };
  assert.equal(timelineRows(withLive(one), 0)[0]!.subagents, '1 sub-agent · log ↗');
  assert.deepEqual(
    [timelineRows(withLive({ id: 's', log: T16_LOG, earlier: [], subagents: [] }), 0)[0]].map((r) => [r!.subagents, r!.log]),
    [['log ↗', T16_LOG]],
  );
  assert.deepEqual(
    [timelineRows(withLive({ id: 's', log: null, earlier: [], subagents: [] }), 0)[0]].map((r) => [r!.subagents, r!.log]),
    [['', null]],
    'a session Claude wrote no log for',
  );
  const cap = timelineRows(readable('t4'), 0).find((r) => r.status === 'cap')!;
  assert.deepEqual([cap.subagents, cap.log], ['', null]);
});

test('timelineRows notes a session with a log but no subagents key as just its log', () => {
  const rows = timelineRows(withLive({ id: 's', log: T16_LOG, earlier: [] }), 0);
  assert.deepEqual([rows[0]!.subagents, rows[0]!.log], ['log ↗', T16_LOG]);
});

test('#41 timelineRows counts a cap of one round in the singular', () => {
  const run = readable('t4');
  const timeline = (run.timeline ?? []).map((e) => (e.kind === 'cap' ? { ...e, max: 1 } : e));
  const cap = timelineRows({ ...run, timeline }, 0).find((r) => r.status === 'cap')!;
  assert.equal(cap.note, 'review → implement hit its cap of 1 round');
});

test('timelineRows without a timeline lists the steps that ran, newest first', () => {
  assert.deepEqual(timelineRows(readable('t9'), 0).map((r) => r.key), ['implement#1', 'plan#1', 'approve-groom#1', 'groom#1', 'intake#1']);
});

test('timelineRows without a timeline counts a live step as the attempt in progress', () => {
  const first = timelineRows(readable('t14'), 0).find((r) => r.key === 'intake#1');
  assert.equal(first?.round, 'Round 1');
  assert.equal(stepAttempts(readable('t11'), 'implement').at(-1)!.attempt, 1);
  assert.equal(stepAttempts(readable('t11'), 'plan').at(-1)!.attempt, 1, 'a finished step keeps its attempts');
});

test('rowState keeps the round apart from a long step name, so it is never cut', () => {
  const r = readable('t8');
  const long = { ...r, currentStep: 'security-scan-extended', loops: [{ ...r.loops[0]!, from: 'security-scan-extended' }] };
  assert.deepEqual(rowState(long), { tone: 'working', text: 'security-scan-extended', round: 'Round 3/3' });
});

const T8_DRIVER = 't8_driver_a0_b65d';
const withDriver = (driver: Partial<Readable['driver']>, terminals?: Record<string, string>): Readable => {
  const r = readable('t8');
  return { ...r, driver: { alive: true, terminal: T8_DRIVER, shown: false, ...driver }, ...(terminals !== undefined ? { terminals } : {}) };
};

// a peek closes without ending the terminal; closing a pane in the space ended the driver and stopped the run
test('driverPeek offers the live driver terminal as a peek', () => {
  assert.deepEqual(driverPeek(withDriver({ space: 'w1:s3' })), { terminal: T8_DRIVER, label: 'Driver pane ↗' });
});

test('driverPeek needs no space: the peek floats over whatever is open', () => {
  assert.deepEqual(driverPeek(withDriver({})), { terminal: T8_DRIVER, label: 'Driver pane ↗' });
});

test('driverPeek is null when terminals has no driver or a different one', () => {
  assert.equal(driverPeek(withDriver({}, {})), null);
  assert.equal(driverPeek(withDriver({}, { driver: 'someone_else' })), null);
});

test('driverPeek is null for a finished run and an unreadable entry', () => {
  assert.equal(driverPeek({ ...readable('t3'), driver: { alive: false, terminal: 't3_driver_a0_53dd', space: 'w1:s3', shown: false } }), null);
  assert.equal(driverPeek(byId('t5')), null);
});

test('driverPeek is null when no run is selected', () => {
  assert.equal(driverPeek(null), null);
  assert.equal(driverPeek(undefined), null);
});

test('deleteArgv deletes exactly the ids given, always with --yes', () => {
  assert.deepEqual(deleteArgv(['r1']), ['delete', 'r1', '--yes']);
  assert.deepEqual(deleteArgv(['r1', 'r2']), ['delete', 'r1', 'r2', '--yes']);
});

test('deleteCommand carries the confirmed ids, and deleteCommandIds reads them back', () => {
  assert.equal(deleteCommand(['r1']), 'delete/r1');
  assert.equal(deleteCommand(['r1', 'r2']), 'delete/r1,r2');
  assert.deepEqual(deleteCommandIds('delete/r1,r2'), ['r1', 'r2']);
  assert.deepEqual(deleteCommandIds('delete/r1'), ['r1']);
  assert.equal(deleteCommandIds('delete/'), null);
  assert.equal(deleteCommandIds('clean/r1'), null);
});

test('isFinished is true for completed and failed runs only', () => {
  assert.deepEqual(
    runs().filter(isFinished).map((r) => r.id.split('-')[0]),
    ['t3', 't9', 't15', 't21', 't23', 'audit', 'pr', 't47'],
  );
});

test('deleteConfirm names the run, says what is lost and kept, and that an active run is stopped', () => {
  const done = readable('t3');
  assert.deepEqual(deleteConfirm(done), {
    title: 'Delete #3?',
    detail: `Deletes run ${done.id} (${done.ticket!.ref}): its terminals, worktree and record. Uncommitted changes in the worktree are lost. The branch ${done.branch} is kept.`,
  });
  for (const id of ['t8', 't2', 't4']) {
    const r = readable(id);
    assert.equal(
      deleteConfirm(r).detail,
      `Deletes run ${r.id} (${r.ticket!.ref}): its terminals, worktree and record. Uncommitted changes in the worktree are lost. The branch ${r.branch} is kept. The run is stopped first.`,
      id,
    );
  }
  const bad = byId('t5');
  assert.deepEqual(deleteConfirm(bad), {
    title: `Delete ${bad.id}?`,
    detail: `Deletes run ${bad.id}: its terminals, its worktree if its record still names one (uncommitted changes there are lost), and its record. The branch percolator/${bad.id} is kept.`,
  });
});

test('deleteFinishedConfirm lists the finished runs, or is null when there are none', () => {
  const [a, b, c] = ['t3', 't9', 't15'].map((id) => byId(id).id);
  const d = 't21-triage-20261121-065800-9e3a';
  const s = 't23-epic-20261121-090000-7c2a-s1';
  const e = 'audit-20261120-180000-2d7c';
  const g = 'pr-review-20261127-100000-5a6b';
  const f = 't47-ask-20261126-090000-c0e1';
  assert.deepEqual(deleteFinishedConfirm(runs()), {
    title: 'Delete 8 finished run(s)?',
    detail: `Deletes ${a} (#3), ${b} (#9), ${c} (#15), ${d} (#21), ${s} (#23), ${e} (audit), ${g} (pr-review), ${f} (#47): their terminals, worktrees and records. Uncommitted changes are lost; their branches are kept.`,
    ids: [a, b, c, d, s, e, g, f],
  });
  assert.equal(deleteFinishedConfirm(runs().filter((r) => !isFinished(r))), null);
});

test('finishedNotice says No finished runs until a finished run is listed; another notice stays', () => {
  const unfinished = runs().filter((r) => !isFinished(r));
  assert.equal(finishedNotice(null, unfinished, true), 'No finished runs');
  assert.equal(finishedNotice(null, runs(), true), null);
  assert.equal(finishedNotice('No finished runs', unfinished, false), 'No finished runs');
  assert.equal(finishedNotice('No finished runs', runs(), false), null);
  assert.equal(finishedNotice(null, unfinished, false), null);
});

test('deleteBusyError tells the owner a confirmed delete did not run', () => {
  assert.equal(deleteBusyError('approve'), 'Another action is running; try Delete again');
  assert.equal(deleteBusyError(null), null);
});

test('selectAfterDelete moves to the next row, else the previous, else none; an unrelated selection stays', () => {
  const rows = ['a', 'b', 'c'].map((id) => ({ id }) as RunStatusJson);
  assert.equal(selectAfterDelete(rows, ['b'], 'b'), 'c');
  assert.equal(selectAfterDelete(rows, ['c'], 'c'), 'b');
  assert.equal(selectAfterDelete(rows, ['b', 'c'], 'b'), 'a');
  assert.equal(selectAfterDelete([rows[0]!], ['a'], 'a'), null);
  assert.equal(selectAfterDelete(rows, ['b'], 'a'), 'a');
  assert.equal(selectAfterDelete(rows, ['b'], null), null);
});

test('selectAfterRefresh keeps a selection the rows list, else takes the one planned at the delete, else the first row', () => {
  const rows = (...ids: string[]) => ids.map((id) => ({ id }) as RunStatusJson);
  // the deleted run is gone from fresh runs: the row planned when the owner confirmed, not the first row
  assert.equal(selectAfterRefresh(rows('a', 'c'), 'b', { ids: ['b'], next: 'c' }), 'c');
  // a refresh that still lists the deleted run keeps it selected until it goes
  assert.equal(selectAfterRefresh(rows('a', 'b', 'c'), 'b', { ids: ['b'], next: 'c' }), 'b');
  // the planned row went too: the first row
  assert.equal(selectAfterRefresh(rows('a'), 'b', { ids: ['b'], next: 'c' }), 'a');
  assert.equal(selectAfterRefresh(rows('a', 'c'), 'b', null), 'a');
  assert.equal(selectAfterRefresh([], 'b', null), null);
  // a run that left the rows (it finished, on Active) is no longer the selection: the first row, else none
  assert.equal(selectAfterRefresh(rows('a'), 'b', null), 'a');
});

test('roundOf counts the round the engine is in', () => {
  const l = { id: 'review', from: 'review', to: 'implement', max: 3, atCap: 'escalate', round: 0 } as Loop;
  assert.deepEqual(roundOf(l), { n: 1, max: 3, taken: false, atCap: false });
  assert.deepEqual(roundOf({ ...l, round: 1 }), { n: 2, max: 3, taken: true, atCap: false });
  assert.deepEqual(roundOf({ ...l, round: 3 }), { n: 3, max: 3, taken: true, atCap: true });
});

test('roundPill sits on the loop from step', () => {
  assert.equal(roundPill(byId('t2'), 'review'), null); // review has not run yet
  assert.deepEqual(roundPill(byId('t16'), 'review'), { text: 'Round 2/3', tone: 'working' });
  assert.deepEqual(roundPill(byId('t4'), 'review'), { text: 'Round 3/3 · cap', tone: 'blocked' });
  assert.equal(roundPill(byId('t4'), 'implement'), null);
});

test('loopSpans lists every loop with its tone', () => {
  assert.deepEqual(loopSpans(byId('t2')), [{ id: 'review', from: 'review', to: 'implement', tone: 'dim' }]);
  assert.deepEqual(loopSpans(byId('t3')).length, 1);
  assert.deepEqual(loopSpans(byId('t5')), []);
});

test('rowState gives the round the engine is in', () => {
  assert.equal(rowState({ ...readable('t16'), currentStep: 'review' }).round, 'Round 2/3');
});

test('an agent-blocked run is a running run to the panel', () => {
  const t13 = byId('t13');
  assert.equal(needsYou(t13), false);
  assert.deepEqual(rowState(t13), { tone: 'working', text: 'groom' });
  assert.equal(newlyNeeding([], [t13]).length, 0);
  assert.equal(sortRuns([byId('t3'), t13])[0]!.id, t13.id); // running ranks above completed
});

test('nowTone: the active stop rings blocked when the run needs you or failed, else working', () => {
  assert.equal(nowTone(byId('t2')), 'blocked'); // a gate waits on you
  assert.equal(nowTone(byId('t9')), 'blocked'); // failed, with a box
  assert.equal(nowTone(byId('t15')), 'blocked'); // failed, no attention
  assert.equal(nowTone(byId('t13')), 'working'); // an agent-blocked run is running
  assert.equal(nowTone(byId('t8')), 'working');
});

const WIDE = { narrow: false, unfolded: [] as string[] };
const rowIds = (rows: PipeRow[]) => rows.map((r) => r.step.id);
const row = (rows: PipeRow[], id: string) => rows.find((r) => r.step.id === id)!;
const whereOf = (r: PipeRow) => (r.type === 'hook' ? r.where : r.type);
const foldedOf = (r: PipeRow) => (r.type === 'stage' ? r.folded.map((s) => s.id) : null);

test('pipelineRows puts before-all hooks first, then each stage in run order, then after-all hooks', () => {
  const rows = pipelineRows(byId('t8'), WIDE);
  // the fixture runs lint-plan before implement and security-scan after it
  assert.deepEqual(rowIds(rows), ['setup', 'intake', 'groom', 'approve-groom', 'plan', 'lint-plan', 'implement', 'security-scan', 'review', 'deliver', 'notify']);
  assert.deepEqual(rows.map(whereOf), ['before-all', 'stage', 'stage', 'after', 'stage', 'before', 'stage', 'after', 'stage', 'stage', 'after-all']);
});

test('pipelineRows gives each row its state, gate and the round pill on stage rows', () => {
  const rows = pipelineRows(byId('t8'), WIDE);
  assert.deepEqual(
    rows.map((r) => r.state),
    ['past', 'past', 'past', 'past', 'past', 'past', 'past', 'past', 'active', 'future', 'future'],
  );
  assert.deepEqual(rows.filter((r) => r.gate).map((r) => r.step.id), ['approve-groom']);
  const review = row(rows, 'review');
  assert.equal(review.type === 'stage' && review.round?.text, 'Round 3/3');
  const plan = row(rows, 'plan');
  assert.equal(plan.type === 'stage' && plan.round, null);
  assert.deepEqual(foldedOf(plan), []);
});

test('pipelineRows folds a side with more than 3 passed hooks into the stage row, unless the stage is unfolded', () => {
  const rows = pipelineRows(byId('t16'), WIDE);
  assert.deepEqual(foldedOf(row(rows, 'implement')), ['lint-baseline', 'deps-audit', 'license-check', 'format-check']);
  assert.deepEqual(rowIds(rows), ['intake', 'groom', 'plan', 'implement', 'typecheck', 'coverage', 'review', 'deliver']);
  assert.deepEqual([row(rows, 'typecheck').type, row(rows, 'typecheck').state], ['hook', 'future']);
  assert.deepEqual([row(rows, 'coverage').type, row(rows, 'coverage').state], ['hook', 'failed']);

  const open = pipelineRows(byId('t16'), { narrow: false, unfolded: ['implement'] });
  assert.deepEqual(rowIds(open), ['intake', 'groom', 'plan', 'lint-baseline', 'deps-audit', 'license-check', 'format-check', 'implement', 'typecheck', 'coverage', 'review', 'deliver']);
  assert.deepEqual(open.slice(3, 9).map(whereOf), ['before', 'before', 'before', 'before', 'stage', 'after']);
  assert.deepEqual(foldedOf(row(open, 'implement')), []);
});

test('pipelineRows narrow folds every passed hook, before-all into intake and after-all into deliver', () => {
  const t8 = readable('t8');
  const done = { ...t8, status: 'completed', steps: t8.steps.map((s) => ({ ...s, status: 'pass' })) } as RunStatusJson;
  const rows = pipelineRows(done, { narrow: true, unfolded: [] });
  assert.deepEqual(rowIds(rows), ['intake', 'groom', 'plan', 'implement', 'review', 'deliver']);
  assert.deepEqual(rows.map(foldedOf), [['setup'], ['approve-groom'], [], ['lint-plan', 'security-scan'], [], ['notify']]);
  assert.deepEqual(rowIds(pipelineRows(done, { narrow: true, unfolded: ['intake', 'deliver'] })), ['setup', 'intake', 'groom', 'plan', 'implement', 'review', 'deliver', 'notify']);
});

test('pipelineRows narrow keeps the active gate as a row', () => {
  const rows = pipelineRows(byId('t2'), { narrow: true, unfolded: [] });
  const gate = row(rows, 'approve-groom');
  assert.deepEqual([gate.type, whereOf(gate), gate.state, gate.gate], ['hook', 'after', 'active', true]);
  assert.deepEqual(foldedOf(row(rows, 'groom')), []);
});

test('pipelineRows never folds the active step, even when it passed', () => {
  const t2 = readable('t2');
  const r = { ...t2, steps: t2.steps.map((s) => (s.id === 'approve-groom' ? { ...s, status: 'pass' } : s)) } as RunStatusJson;
  const gate = row(pipelineRows(r, { narrow: true, unfolded: [] }), 'approve-groom');
  assert.deepEqual([gate.type, gate.state], ['hook', 'active']);
});

test('pipelineRows makes each core step of a multi-step stage a stage row; folded hooks go on the first', () => {
  const rows = pipelineRows(byId('t17'), WIDE);
  assert.deepEqual(rowIds(rows), ['intake', 'groom', 'plan', 'prep', 'implement.0', 'implement.1', 'post', 'review', 'deliver']);
  assert.deepEqual(rows.slice(3, 7).map(whereOf), ['before', 'stage', 'stage', 'after']);
  assert.deepEqual([row(rows, 'implement.0').state, row(rows, 'implement.1').state], ['past', 'active']);

  const narrow = pipelineRows(byId('t17'), { narrow: true, unfolded: [] });
  assert.deepEqual(rowIds(narrow), ['intake', 'groom', 'plan', 'implement.0', 'implement.1', 'post', 'review', 'deliver']);
  assert.deepEqual(foldedOf(row(narrow, 'implement.0')), ['prep']);
  assert.deepEqual(foldedOf(row(narrow, 'implement.1')), []);
});

test('pipelineRows lists the nodes of a stage with no core step as before, where its first node appears, unfolded', () => {
  const t3 = readable('t3');
  const sketch = { ...t3.steps[0]!, id: 'sketch', stage: 'plan', role: 'node', kind: 'script', status: 'pass' } as Readable['steps'][number];
  const steps = [...t3.steps.filter((s) => s.stage !== 'plan'), sketch];
  const rows = pipelineRows({ ...t3, steps } as RunStatusJson, { narrow: true, unfolded: [] });
  assert.deepEqual(rowIds(rows), ['intake', 'groom', 'implement', 'review', 'deliver', 'sketch']);
  assert.equal(whereOf(row(rows, 'sketch')), 'before');
  assert.deepEqual(foldedOf(row(rows, 'groom')), ['approve-groom']);
});

test('pipelineRows orders stages by where their first core step appears in the run', () => {
  const t3 = readable('t3');
  const steps = [...t3.steps.filter((s) => s.stage !== 'plan'), ...t3.steps.filter((s) => s.stage === 'plan')];
  assert.deepEqual(rowIds(pipelineRows({ ...t3, steps } as RunStatusJson, WIDE)), ['intake', 'groom', 'approve-groom', 'implement', 'review', 'deliver', 'plan']);
});

test('pipelineRows places a stage at its first core step, not at a node listed earlier', () => {
  const t8 = readable('t8');
  const lint = t8.steps.find((s) => s.id === 'lint-plan')!;
  const steps = t8.steps.filter((s) => s !== lint);
  steps.splice(steps.findIndex((s) => s.id === 'plan'), 0, lint); // an implement node listed before plan
  assert.deepEqual(rowIds(pipelineRows({ ...t8, steps } as RunStatusJson, WIDE)).slice(4, 8), ['plan', 'lint-plan', 'implement', 'security-scan']);
});

test('pipelineRows of the t4 run carries the capped round on review', () => {
  const review = row(pipelineRows(byId('t4'), WIDE), 'review');
  assert.deepEqual(review.type === 'stage' && review.round, { text: 'Round 3/3 · cap', tone: 'blocked' });
  assert.equal(review.state, 'active');
});

test('pipelineRows marks a step that is not current failed when it failed, escalated or broke its contract', () => {
  const t3 = readable('t3');
  for (const status of ['fail', 'escalate', 'contract_error'] as const) {
    const r = { ...t3, steps: t3.steps.map((s) => (s.id === 'plan' ? { ...s, status } : s)) } as RunStatusJson;
    assert.equal(row(pipelineRows(r, WIDE), 'plan').state, 'failed', status);
  }
});

test('pipelineRows shows a loop start that sent the run back, under its cap, as past, not failed', () => {
  assert.equal(row(pipelineRows(byId('t16'), WIDE), 'review').state, 'past'); // review failed, round 2/3: the loop goes on
  const t4 = readable('t4'); // review escalated at the cap
  const capped = { ...t4, currentStep: 'deliver' } as RunStatusJson;
  assert.equal(row(pipelineRows(capped, WIDE), 'review').state, 'failed');
  const t3 = readable('t3'); // a loop not taken: a failed review is failed
  const failed = { ...t3, steps: t3.steps.map((s) => (s.id === 'review' ? { ...s, status: 'fail' } : s)) } as RunStatusJson;
  assert.equal(row(pipelineRows(failed, WIDE), 'review').state, 'failed');
});

test('pipelineRows shows a gate rejected into its stage loop, under the cap, as past, not failed', () => {
  const t16 = readable('t16');
  const at = t16.steps.findIndex((s) => s.id === 'review');
  const qa = { ...t16.steps[at]!, id: 'qa', role: 'node', kind: 'gate', status: 'fail' };
  const steps = [...t16.steps.slice(0, at + 1), qa, ...t16.steps.slice(at + 1)];
  const loop = { ...t16.loops[0]!, atCap: 'continue' };
  const sent = { ...t16, steps, loops: [loop] } as RunStatusJson; // the owner rejected qa after review: round 2
  assert.equal(row(pipelineRows(sent, WIDE), 'qa').state, 'past');
  const untaken = { ...sent, loops: [{ ...loop, round: 0 }] } as RunStatusJson;
  assert.equal(row(pipelineRows(untaken, WIDE), 'qa').state, 'failed');
});

test('pipelineRows has no active row for a completed run or a current step that is not listed', () => {
  assert.deepEqual(pipelineRows(byId('t3'), WIDE).filter((r) => r.state === 'active'), []);
  const lost = { ...readable('t8'), currentStep: 'nope' } as RunStatusJson;
  assert.deepEqual(pipelineRows(lost, WIDE).filter((r) => r.state === 'active'), []);
});

test('pipelineRows is empty for an unreadable run and a run with no steps', () => {
  assert.deepEqual(pipelineRows(byId('t5'), WIDE), []);
  assert.deepEqual(pipelineRows({ ...readable('t3'), steps: [] } as RunStatusJson, WIDE), []);
});

test('pipelineSpans gives a loop as the indexes of its from and to stage rows', () => {
  const r = byId('t4');
  assert.deepEqual(pipelineSpans(pipelineRows(r, WIDE), r), [{ from: 5, to: 4, tone: 'blocked' }]);
});

test('pipelineSpans ends a loop on the hook row it targets', () => {
  const r = byId('t8'); // the loop goes back to lint-plan, the first step of the implement region
  const rows = pipelineRows(r, WIDE);
  assert.deepEqual(pipelineSpans(rows, r), [{ from: rowIds(rows).indexOf('review'), to: rowIds(rows).indexOf('lint-plan'), tone: 'working' }]);
  assert.deepEqual(pipelineSpans(rows, r), [{ from: 8, to: 5, tone: 'working' }]);
});

test('pipelineSpans ends a loop that targets a folded hook on the row holding it', () => {
  const r = byId('t16'); // the loop goes back to lint-baseline, folded into implement
  assert.deepEqual(pipelineSpans(pipelineRows(r, WIDE), r), [{ from: 6, to: 3, tone: 'working' }]);
  assert.deepEqual(pipelineSpans(pipelineRows(r, { narrow: false, unfolded: ['implement'] }), r), [{ from: 10, to: 3, tone: 'working' }]);
});

test('pipelineSpans drops a loop whose end is not in the pipeline', () => {
  const r = readable('t4');
  const noTo = { ...r, steps: r.steps.filter((s) => s.id !== 'implement') } as RunStatusJson;
  assert.deepEqual(pipelineSpans(pipelineRows(noTo, WIDE), noTo), []);
  const noFrom = { ...r, loops: [{ ...r.loops[0]!, from: 'nope' }] } as RunStatusJson;
  assert.deepEqual(pipelineSpans(pipelineRows(noFrom, WIDE), noFrom), []);
  const t16 = readable('t16');
  const noHook = { ...t16, loops: [{ ...t16.loops[0]!, to: 'nope' }] } as RunStatusJson;
  assert.deepEqual(pipelineSpans(pipelineRows(noHook, WIDE), noHook), []);
  assert.deepEqual(pipelineSpans([], byId('t5')), []);
});

test('moveStop walks the pipeline rows that have started', () => {
  assert.equal(moveStop(byId('t8'), 'groom', 1), 'approve-groom');
  assert.equal(moveStop(byId('t8'), 'lint-plan', 1), 'implement');
  // t16: the passed before:implement hooks fold away; typecheck has not started, coverage failed
  assert.equal(moveStop(byId('t16'), 'implement', 1), 'coverage');
  assert.equal(moveStop(byId('t16'), 'coverage', 1), 'review');
});

test('moveStop reaches the hooks of an unfolded stage', () => {
  assert.equal(moveStop(byId('t16'), 'plan', 1), 'implement');
  assert.equal(moveStop(byId('t16'), 'plan', 1, ['implement']), 'lint-baseline');
});

test('moveStop walks the rows a folding (under 320px) pipeline shows', () => {
  assert.equal(moveStop(byId('t8'), 'groom', 1, [], true), 'plan'); // approve-groom folds into groom
  assert.equal(moveStop(byId('t8'), 'groom', 1, ['groom'], true), 'approve-groom');
  assert.equal(moveStop(byId('t8'), 'groom', 1, [], false), 'approve-groom');
});

test('activeBox names what shows under the active stop', () => {
  const box = (p: string) => activeBox(byId(p));
  assert.equal(box('t2'), 'gate');
  assert.equal(box('t4'), 'cap');
  assert.equal(box('t12'), 'paused');
  assert.equal(box('t25'), 'questions');
  assert.equal(box('t24'), 'findings');
  assert.equal(box('t9'), 'failed');
  assert.equal(box('t11'), 'stalled');
  assert.equal(box('t13'), 'agent');
  assert.equal(box('t16'), 'agent');
  assert.equal(box('t3'), null);
  assert.equal(box('t5'), null);
});

test('agentCard links the active stop to its agent terminal', () => {
  const now = Date.parse('2026-11-21T04:30:00.000Z');
  const name = 't16_implement_a2_4a92';
  const step = readable('t16').steps.find((s) => s.id === 'implement')!;
  const since = took(step, now);
  assert.ok(since);
  assert.deepEqual(agentCard(byId('t16'), [], [], now), { address: null, name, status: 'not open', program: 'Agent', since });
  const live = [{ address: 'w1:7', name }];
  const agents = [{ address: 'w1:7', status: 'working', program: { name: 'Claude Code' } }];
  assert.deepEqual(agentCard(byId('t16'), live, agents, now), { address: 'w1:7', name, status: 'working', program: 'Claude Code', since });
  assert.equal(agentCard(byId('t16'), live, [], now)!.status, 'open');
  assert.equal(agentCard(byId('t3'), live, agents, now), null);
  assert.equal(agentCard(byId('t17'), [], [], now)!.name, 't17_implement-1_a1_0641');
});

test('agentCard and agentAddress fall back to the attention terminal when the step lists none', () => {
  const t13 = readable('t13'); // agent blocked in groom; attention.terminal names its terminal
  const r = { ...t13, terminals: { driver: t13.terminals.driver } } as RunStatusJson;
  const live = [{ address: 'w1:9', name: 't13_groom_a1_cc4e' }];
  assert.equal(agentCard(r, live, [], Date.parse('2026-11-21T04:30:00.000Z'))!.name, 't13_groom_a1_cc4e');
  assert.equal(agentAddress(r, live), 'w1:9');
});

test('hookNote says where a hook runs, the gate decision and its time', () => {
  const now = Date.parse('2026-11-21T03:54:45.575Z');
  const t8 = pipelineRows(byId('t8'), WIDE);
  assert.equal(hookNote(byId('t8'), row(t8, 'approve-groom'), now), 'After · approved by @zidious');
  assert.equal(hookNote(byId('t8'), row(t8, 'security-scan'), now), 'After · 34s');
  assert.equal(hookNote(byId('t8'), row(t8, 'notify'), now), 'after-all');
  const t2 = pipelineRows(byId('t2'), WIDE);
  assert.equal(hookNote(byId('t2'), row(t2, 'approve-groom'), Date.parse('2026-11-21T03:54:45.575Z')), 'After · waiting 3h');
});

test('roundNote gives a loop target past round 1 its round and its latest attempt time', () => {
  const now = Date.parse('2026-11-21T05:00:00.000Z');
  assert.equal(roundNote(byId('t4'), 'implement', now), 'Round 3 · 4m'); // its third attempt took 3m50s
  assert.equal(roundNote(byId('t16'), 'lint-baseline', now), 'Round 2 · 4s');
  assert.equal(roundNote(byId('t3'), 'implement', now), '', 'round 1');
  assert.equal(roundNote(byId('t4'), 'review', now), '', 'a loop start, not its target');
  const t4 = readable('t4');
  const untimed = { ...t4, timeline: [] } as RunStatusJson;
  assert.equal(roundNote(untimed, 'implement', now), 'Round 3', 'no time to show');
});

test('hookNote carries the round of a hook a loop goes back to', () => {
  const now = Date.parse('2026-11-21T05:00:00.000Z');
  const r = byId('t16');
  const open = pipelineRows(r, { narrow: false, unfolded: ['implement'] });
  assert.equal(hookNote(r, row(open, 'lint-baseline'), now), 'Before · round 2 · 4s');
  assert.equal(hookNote(r, row(open, 'deps-audit'), now), 'Before · 15s');
});

test('unfoldAfterPick opens a picked stage that holds folded hooks, and folds it again when it is closed', () => {
  const t16 = byId('t16');
  assert.deepEqual(unfoldAfterPick(t16, WIDE, null, 'implement'), ['implement']);
  assert.deepEqual(unfoldAfterPick(t16, { narrow: false, unfolded: ['implement'] }, 'implement', 'lint-baseline'), ['implement']);
  assert.deepEqual(unfoldAfterPick(t16, { narrow: false, unfolded: ['implement'] }, 'implement', null), []);
  assert.deepEqual(unfoldAfterPick(t16, WIDE, null, 'plan'), []);
  assert.deepEqual(unfoldAfterPick(byId('t8'), { narrow: true, unfolded: [] }, null, 'intake'), ['intake']);
  assert.deepEqual(unfoldAfterPick(byId('t8'), { narrow: true, unfolded: ['groom'] }, 'groom', 'plan'), ['groom']);
});

test('pipelineMarks finds the active row, the last reached row and the row the stop strip opens under', () => {
  const t16 = pipelineRows(byId('t16'), WIDE);
  assert.deepEqual(pipelineMarks(t16, null), { active: 3, reached: 3, stripAt: -1 });
  // a picked visible hook opens its strip on its own row; one folded into its stage, on the stage's row
  assert.deepEqual(pipelineMarks(t16, 'coverage'), { active: 3, reached: 3, stripAt: 5 });
  assert.deepEqual(pipelineMarks(t16, 'deps-audit'), { active: 3, reached: 3, stripAt: 3 });
  assert.deepEqual(pipelineMarks(t16, 'nope'), { active: 3, reached: 3, stripAt: -1 });

  // no active row: the spine is reached up to the last row that is not future
  assert.deepEqual(pipelineMarks(pipelineRows(byId('t3'), WIDE), 'plan'), { active: -1, reached: 6, stripAt: 3 });
  const t3 = readable('t3');
  const undelivered = { ...t3, steps: t3.steps.map((s) => (s.id === 'deliver' ? { ...s, status: 'pending' as const } : s)) };
  assert.deepEqual(pipelineMarks(pipelineRows(undelivered, WIDE), null), { active: -1, reached: 5, stripAt: -1 });

  assert.deepEqual(pipelineMarks(pipelineRows(byId('t5'), WIDE), 'intake'), { active: -1, reached: -1, stripAt: -1 });
  assert.deepEqual(pipelineMarks([], null), { active: -1, reached: -1, stripAt: -1 });
});

test('agentTone colours the agent status Herdr reports', () => {
  assert.deepEqual(['blocked', 'working', 'idle', 'done', 'open', 'not open'].map(agentTone), [
    'blocked',
    'working',
    'muted',
    'muted',
    'muted',
    'muted',
  ]);
});

test('openAgentAt focuses a live agent terminal, else says why it did not', () => {
  const name = 't16_implement_a2_4a92';
  const live = [{ address: 'w1:7', name }];
  assert.deepEqual(openAgentAt(byId('t16'), live, false), { address: 'w1:7' });
  assert.deepEqual(openAgentAt(byId('t16'), [], false), { error: `${name} is not a live terminal; refresh the panel` });
  assert.deepEqual(openAgentAt(byId('t16'), live, true), { said: `Fixtures: would open ${name}` });
  assert.equal(openAgentAt(byId('t11'), live, false), null, 'the step has no terminal');
  assert.equal(openAgentAt(byId('t5'), live, true), null, 'unreadable');
});

test('agentAddress is the live terminal of the current step, else null: Open terminal is off without one', () => {
  const name = 't16_implement_a2_4a92';
  assert.equal(agentAddress(byId('t16'), [{ address: 'w1:7', name }]), 'w1:7');
  assert.equal(agentAddress(byId('t16'), []), null, 'not live');
  assert.equal(agentAddress(byId('t11'), [{ address: 'w1:7', name }]), null, 'the step has no terminal');
  assert.equal(agentAddress(byId('t5'), [{ address: 'w1:7', name }]), null, 'unreadable');
});

test('boxActions are the attention buttons without open-pane (Open terminal ↗ does that)', () => {
  assert.deepEqual(boxActions(byId('t2')), ['approve', 'reject']);
  assert.deepEqual(boxActions(byId('t13')), []);
  const both = { ...readable('t4'), attention: { ...readable('t4').attention!, actions: ['grant', 'open-pane'] } } as Readable;
  assert.deepEqual(boxActions(both), ['grant']);
  assert.deepEqual(boxActions(byId('t8')), []);
  assert.deepEqual(boxActions(byId('t9')), ['run-again', 'clean'], 'a failed run offers Run again');
});

test('boxFiles: one per reviewed file, labelled by step when the steps differ; none when the box asks nothing', () => {
  assert.deepEqual(boxFiles(byId('t26')), [
    { path: 'samples/findings-sections.md', label: 'review.0' },
    { path: 'samples/findings-list.md', label: 'review.1' },
  ]);
  assert.equal(boxFiles(byId('t24')).length, 1);
  assert.deepEqual(boxFiles(byId('t13')), [], 'an agent card reads nothing');
  const t26 = readable('t26');
  const same = {
    ...t26,
    attention: { ...t26.attention!, review: [{ step: 'groom', key: 'a', path: 'x/a.md' }, { step: 'groom', key: 'b', path: 'x/b.md' }] },
  } as RunStatusJson;
  assert.deepEqual(boxFiles(same).map((f) => f.label), ['groom · a', 'groom · b']);
});

test('readerFiles: the box reads the picked review file, else the first', () => {
  assert.equal(readerFiles(byId('t26'), null, null, null).box, 'samples/findings-sections.md');
  assert.equal(readerFiles(byId('t26'), null, null, null, 'samples/findings-list.md').box, 'samples/findings-list.md');
});

test('readerFiles: a picked box file that is no longer reviewed falls back to the first', () => {
  assert.equal(readerFiles(byId('t24'), null, null, null, 'samples/findings-list.md').box, 'samples/findings-sections.md');
});

test("t26's asked items are its two files split, review.0's first, with clean labels", async () => {
  const { findingItems } = await import('../../src/util/sections.ts');
  const read = (f: string) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'herdr', 'fixtures', f), 'utf8');
  const r = readable('t26');
  assert.deepEqual(r.attention!.asked!.items.map((i) => i.text), [...findingItems(read('samples/findings-sections.md')), ...findingItems(read('samples/findings-list.md'))]);
  assert.deepEqual(askOf(r)!.items.map((i) => i.label), [
    'Retry only transient errors',
    'Missing test for the retry ceiling',
    'Answers lost on a contract error (src/engine/engine.ts:75).',
    'Enter in an answer field starts a run (herdr/mods/percolator/main.js:445).',
    'The summary says "answered 1 questions".',
  ]);
});

test('readerFiles: the box reads the first review file; the strip its picked output, else its round first output', () => {
  assert.deepEqual(readerFiles(byId('t2'), null, null, null), { box: 'samples/groomed_ticket.md', strip: null });
  assert.deepEqual(readerFiles(byId('t12'), null, null, null), { box: null, strip: null }, 'nothing to review');
  assert.deepEqual(readerFiles(byId('t13'), null, null, null), { box: null, strip: null }, 'an agent card reads nothing');
  const groom = Object.values(stepAttempts(byId('t2'), 'groom').at(-1)!.outputs ?? {});
  assert.ok(groom.length > 0);
  assert.equal(groom[0], 'samples/groomed_ticket.md');
  assert.deepEqual(readerFiles(byId('t2'), 'groom', null, null), { box: 'samples/groomed_ticket.md', strip: null }, 'the box already reads it');
  assert.deepEqual(readerFiles(byId('t2'), 'groom', null, 'samples/groomed_ticket.md'), { box: 'samples/groomed_ticket.md', strip: null });
  assert.deepEqual(readerFiles(byId('t2'), 'groom', null, 'x/other.md'), { box: 'samples/groomed_ticket.md', strip: 'x/other.md' });
  assert.deepEqual(readerFiles(byId('t2'), 'plan', null, null), { box: 'samples/groomed_ticket.md', strip: null }, 'not run: no review fallback');
  assert.deepEqual(readerFiles(byId('t2'), null, null, 'x/other.md'), { box: 'samples/groomed_ticket.md', strip: null }, 'no stop: no strip');
});

test('readerMax: the inline reader is at most half the panel', () => {
  assert.equal(readerMax(600), 300);
  assert.equal(readerMax(601), 301);
  assert.equal(readerMax(0), 0);
});

test('readFullShown: Read full ↗ pops the panel out, so it shows only when docked', () => {
  assert.equal(readFullShown(false), true);
  assert.equal(readFullShown(true), false);
});

test('boxOutside: an active box with no active row in the pipeline shows below it instead', () => {
  assert.equal(boxOutside(byId('t2'), WIDE), false, 'under its stop');
  assert.equal(boxOutside(byId('t3'), WIDE), false, 'no box');
  const lost = { ...readable('t9'), currentStep: 'gone' } as Readable;
  assert.equal(boxOutside(lost, WIDE), true);
  assert.equal(boxOutside(byId('t5'), WIDE), false, 'unreadable');
});

test('readerFiles reads the step outputs of an older perc, and the picked round', () => {
  const gate = readable('t2');
  const { timeline: _t, ...older } = gate; // an older perc: the steps' own outputs are read
  const out = { ...older, steps: gate.steps.map((s) => (s.id === 'groom' ? { ...s, outputs: { groomed_ticket: '/abs/g.md' } } : s)) } as unknown as Readable;
  assert.equal(readerFiles(out, 'groom', null, null).strip, '/abs/g.md');
  assert.equal(readerFiles(out, 'intake', null, null).strip, null, 'no outputs: no review fallback');
  assert.equal(readerFiles(readable('t8'), 'review', 2, null).strip, 'samples/findings.md');
  assert.equal(readerFiles(readable('t8'), 'review', null, null).strip, null, 'the running round has no outputs yet');
});

test('slotOpensAgent: the active stop opens the agent while one works there in a live terminal', () => {
  const name = 't16_implement_a2_4a92';
  assert.equal(slotOpensAgent(byId('t16'), [{ address: 'w1:7', name }]), true);
  assert.equal(slotOpensAgent(byId('t16'), []), false, 'not live');
  const t13 = readable('t13');
  assert.equal(slotOpensAgent(t13, [{ address: 'w1:2', name: t13.terminals.groom! }]), true, 'a blocked agent');
  assert.equal(slotOpensAgent(byId('t2'), [{ address: 'w1:1', name: 't2_driver_a0_b90e' }]), false, 'a gate');
  assert.equal(slotOpensAgent(byId('t5'), []), false);
});

test('boxAsks and showsOutcome: what the lower half shows besides the history', () => {
  assert.deepEqual(['t2', 't4', 't12', 't9', 't11', 't13', 't16', 't3', 't14', 't15', 't5'].map((p) => boxAsks(byId(p))), [
    true, true, true, true, true, false, false, false, false, false, false,
  ]);
  assert.deepEqual(['t2', 't16', 't3', 't14', 't15', 't5'].map((p) => showsOutcome(byId(p))), [false, false, true, false, true, true]);
});

test('programInitial is the badge letter of the agent program', () => {
  assert.equal(programInitial('Claude Code'), 'C');
  assert.equal(programInitial('codex'), 'C');
  assert.equal(programInitial('  amp'), 'A');
  assert.equal(programInitial(''), '?');
});

test('agentNote says the agent has not started when the active stop has no agent terminal', () => {
  assert.equal(agentNote(null), 'Agent not started');
  assert.equal(agentNote({ address: null, name: 'x', status: 'not open', program: 'Agent', since: '' }), null);
});

test('boxDriver: a failed or stalled box offers the driver peek when there is one', () => {
  const t11 = readable('t11');
  const drv = 't11_driver_a0_1111';
  const stalled = { ...t11, driver: { ...t11.driver, terminal: drv }, terminals: { driver: drv } } as Readable;
  assert.deepEqual(boxDriver(stalled), { terminal: drv, label: 'Driver pane ↗' });
  const t9 = readable('t9');
  const failed = { ...t9, driver: { ...t9.driver, terminal: drv }, terminals: { driver: drv } } as Readable;
  assert.deepEqual(boxDriver(failed), { terminal: drv, label: 'Driver pane ↗' });
  assert.equal(boxDriver(byId('t11')), null, 'no live driver');
  assert.equal(boxDriver(byId('t2')), null, 'a gate: the header has it');
  assert.equal(boxDriver(byId('t16')), null);
});

test('historyLabel counts the attempts, singular for one, none for an empty history', () => {
  assert.equal(historyLabel(byId('t3'), false), 'History ▸ 7 attempts');
  assert.equal(historyLabel(byId('t3'), true), 'History ▾ 7 attempts');
  assert.equal(historyLabel(byId('t14'), false), 'History ▸ 1 attempt');
  assert.equal(historyLabel(byId('t5'), false), 'History ▸');
  assert.equal(historyLabel(byId('t5'), true), 'History ▾');
  assert.equal(historyLabel(byId('t4'), false), 'History ▸ 10 attempts', 'its loop-cap row is not an attempt');
});

test('columns: two columns from 720px wide (the window, a wide panel), else one', () => {
  assert.equal(columns(719), 'one');
  assert.equal(columns(720), 'two');
  assert.equal(columns(860), 'two');
  assert.equal(columns(380), 'one');
});

test('panelShape: narrow, columns and fold all measure design px, so they agree at any zoom', () => {
  assert.deepEqual(panelShape(570, 1.5), { narrow: true, cols: 'one', fold: false });
  assert.deepEqual(panelShape(1080, 1.5), { narrow: false, cols: 'two', fold: false });
  assert.deepEqual(panelShape(750, 1.5), { narrow: true, cols: 'one', fold: false });
  assert.deepEqual(panelShape(720, 1), { narrow: false, cols: 'two', fold: false });
  assert.deepEqual(panelShape(380, 1), { narrow: true, cols: 'one', fold: false });
  assert.deepEqual(panelShape(700, 0.8), { narrow: false, cols: 'two', fold: false });
  assert.deepEqual(panelShape(575.99, 0.8), { narrow: false, cols: 'two', fold: false }); // 720 at zoom 0.8, measured in floats
});

test('panelShape folds every passed hook only under 320 design px; the 330px left column of two does not', () => {
  assert.equal(panelShape(319, 1).fold, true);
  assert.equal(panelShape(320, 1).fold, false);
  assert.equal(panelShape(450, 1.5).fold, true); // 300 design px
  assert.equal(panelShape(255.99, 0.8).fold, false); // 320 at zoom 0.8
});

test('detailParts: one column keeps the box and strip under their rows; two columns move them to the right column', () => {
  const one = (stopSel: string | null) => ({ cols: 'one' as const, narrow: false, unfolded: [] as string[], stopSel });
  const two = (stopSel: string | null) => ({ cols: 'two' as const, narrow: true, unfolded: [] as string[], stopSel });
  assert.deepEqual(detailParts(byId('t2'), one(null)), { under: true, side: [] }, 'the gate box sits under its stop');
  assert.deepEqual(detailParts(byId('t2'), one('groom')), { under: true, side: [] }, 'the strip sits under its row');
  assert.deepEqual(detailParts(byId('t3'), one('review')), { under: true, side: ['outcome'] });
  const lost = { ...readable('t9'), currentStep: 'gone' } as Readable;
  assert.deepEqual(detailParts(lost, one(null)), { under: true, side: ['box'] }, 'no active row: the box shows below');

  assert.deepEqual(detailParts(byId('t2'), two(null)), { under: false, side: ['box'] }, 'the gate box moves right');
  assert.deepEqual(detailParts(byId('t2'), two('groom')), { under: false, side: ['box', 'strip'] }, 'the strip under it');
  assert.deepEqual(detailParts(lost, two(null)), { under: false, side: ['box'] });
  assert.deepEqual(detailParts(byId('t16'), two(null)), { under: false, side: ['box'] }, 'the agent card moves right');
  assert.deepEqual(detailParts(byId('t3'), two(null)), { under: false, side: ['outcome'] });
  assert.deepEqual(detailParts(byId('t3'), two('review')), { under: false, side: ['outcome', 'strip'] });
  assert.deepEqual(detailParts(byId('t3'), two('gone')), { under: false, side: ['outcome'] }, 'a stop not in the run');
  assert.deepEqual(detailParts(byId('t5'), two(null)), { under: false, side: ['outcome'] }, 'unreadable');
});

// ── the start dialog (perc pipelines --json) ──

const PIPES_RAW = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'pipelines.json'), 'utf8');
const pipe = (name: string) => (JSON.parse(PIPES_RAW).pipelines as Pipeline[]).find((p) => p.name === name)!;
const started = (o: { id: string; repo: string; createdAt: string; ref?: string }) =>
  ({ ...readable('t3'), id: o.id, repo: o.repo, createdAt: o.createdAt, ticket: o.ref ? { ref: o.ref, number: 1 } : null }) as unknown as Readable;

test('readPipelines reads perc pipelines --json and refuses what it does not know', () => {
  const read = readPipelines(PIPES_RAW);
  assert.ok(read.ok);
  assert.equal(read.data.pipelines.length, 5);
  assert.deepEqual(readPipelines('nope'), { ok: false, error: 'perc pipelines --json returned invalid JSON' });
  assert.deepEqual(readPipelines('{"schema":1}'), { ok: false, error: 'perc pipelines --json returned invalid JSON' });
  assert.deepEqual(readPipelines('{"schema":1,"pipelines":[]}'), {
    ok: false,
    error: 'perc pipelines --json returned schema 1; update the Percolator panel',
  });
  assert.deepEqual(readPipelines('{"schema":3,"pipelines":[]}'), {
    ok: false,
    error: 'perc pipelines --json returned schema 3; update the Percolator panel',
  });
});

test('pipelinesFixture is pipelines.json beside the status fixture', () => {
  assert.equal(pipelinesFixture('/home/me/fx/status.json'), '/home/me/fx/pipelines.json');
  assert.equal(pipelinesFixture('C:\\fx\\status.json'), 'C:\\fx/pipelines.json');
});

test('pipelinesFixture of a bare file name is pipelines.json beside it', () => {
  assert.equal(pipelinesFixture('status.json'), 'pipelines.json');
});

test('startFields: the ticket field (hidden when the pipeline takes none) and each input with its description', () => {
  assert.deepEqual(startFields(pipe('feature')), { ticket: 'required', inputs: [] });
  assert.deepEqual(startFields(pipe('dd-alert')), {
    ticket: 'hidden',
    inputs: [{ name: 'alert_url', required: true, description: 'Datadog alert URL' }],
  });
  assert.deepEqual(startFields(pipe('spike')), {
    ticket: 'optional',
    inputs: [
      { name: 'question', required: false, description: 'What to find out' },
      { name: 'depth', required: false, description: '' },
    ],
  });
});

test('knownRepos lists each repo once, most recent run first, and skips unreadable runs', () => {
  const rs = [
    started({ id: 'a', repo: '/src/a', createdAt: '2026-11-01T00:00:00.000Z' }),
    started({ id: 'b', repo: '/src/b', createdAt: '2026-11-10T00:00:00.000Z' }),
    started({ id: 'c', repo: '/src/a', createdAt: '2026-11-20T00:00:00.000Z' }),
    { id: 'd', status: 'unreadable', error: 'bad' } as RunStatusJson,
  ];
  assert.deepEqual(knownRepos(rs), ['/src/a', '/src/b']);
  assert.deepEqual(knownRepos(runs()), ['/home/me/src/percolator']);
  assert.deepEqual(knownRepos([]), []);
});

const space = (o: { folder: string; machine?: string | null; active?: boolean }): SpaceInfo => ({
  id: o.folder,
  index: 1,
  name: '',
  named: false,
  folder: o.folder,
  machine: o.machine ?? null,
  branch: null,
  active: o.active ?? false,
  status: null,
  tabs: [],
});

test('repoKey compares Windows paths without case or separator differences', () => {
  assert.equal(repoKey('C:\\src\\App\\'), repoKey('c:/src/app'));
  assert.equal(repoKey('//server/Share/x'), repoKey('\\\\server\\share\\X'));
  assert.notEqual(repoKey('/home/me/App'), repoKey('/home/me/app'));
  assert.equal(repoKey('/home/me/app/'), '/home/me/app');
});

test('mainRepo maps a run worktree to its repo and leaves other folders alone', () => {
  assert.equal(mainRepo('C:/src/app/.worktrees/t29-20261125-004821-7ec1'), 'C:/src/app');
  assert.equal(mainRepo('C:\\src\\app\\.worktrees\\t1-x\\'), 'C:\\src\\app');
  assert.equal(mainRepo('/home/me/app/.worktrees/t1-x'), '/home/me/app');
  assert.equal(mainRepo('/home/me/app'), '/home/me/app');
  assert.equal(mainRepo('/home/me/app/.worktrees'), '/home/me/app/.worktrees');
});

test("spacesWhere puts each space at its first terminal's live folder, in tab order, else leaves its own folder", () => {
  const sp = (id: string, folder: string, tabs: string[]): SpaceInfo => ({ ...space({ folder }), id, tabs: tabs.map((t) => ({ id: t })) });
  const spaces = [
    sp('s1', 'C:/src/idle-coffee', ['t1', 't2']), // made in idle-coffee, its shell went to percolator
    sp('s2', 'C:/src/app', ['t3']), // only a mod pane and a terminal whose folder is unknown
    sp('s3', 'C:/src/other', []),
  ];
  const panes = [
    { pane: 'p0', terminal: null, mod: 'percolator', tab: 't1', cwd: null },
    { pane: 'p1', terminal: 'a', tab: 't2', cwd: 'C:/src/far' },
    { pane: 'p2', terminal: 'b', tab: 't1', cwd: 'C:/src/percolator' },
    { pane: 'p3', terminal: 'c', tab: 't1', cwd: 'C:/src/later' },
    { pane: 'p4', terminal: 'd', tab: 't3', cwd: null },
  ];
  assert.deepEqual(
    spacesWhere(spaces, panes).map((s) => [s.id, s.folder]),
    [
      ['s1', 'C:/src/percolator'],
      ['s2', 'C:/src/app'],
      ['s3', 'C:/src/other'],
    ],
  );
});

test('repoChoices names each repo by its folder, with the path under it only when two share a name', () => {
  assert.deepEqual(
    repoChoices([
      { repo: 'C:/Users/me/github.com/idle-coffee', open: true },
      { repo: 'C:\\Users\\me\\percolator\\', open: false },
      { repo: '/src/app', open: false },
      { repo: 'C:/work/app', open: false },
    ]),
    [
      { repo: 'C:/Users/me/github.com/idle-coffee', open: true, name: 'idle-coffee', under: '' },
      { repo: 'C:\\Users\\me\\percolator\\', open: false, name: 'percolator', under: '' },
      { repo: '/src/app', open: false, name: 'app', under: '/src/app' },
      { repo: 'C:/work/app', open: false, name: 'app', under: 'C:/work/app' },
    ],
  );
});

test('startRepos: open spaces first in space order, then earlier runs, each repo once', () => {
  const spaces = [space({ folder: 'C:/a' }), space({ folder: 'C:/b/sub' })];
  const tops = { 'C:/a': 'C:/a', 'C:/b/sub': 'C:/b' };
  const rs = [
    started({ id: 'r1', repo: 'C:\\B', createdAt: '2026-11-10T00:00:00.000Z' }),
    started({ id: 'r2', repo: 'C:/c', createdAt: '2026-11-01T00:00:00.000Z' }),
  ];
  assert.deepEqual(startRepos(spaces, tops, rs), [
    { repo: 'C:/a', open: true },
    { repo: 'C:/b', open: true },
    { repo: 'C:/c', open: false },
  ]);
});

test('startRepos skips non-repos, home, remote and unresolved spaces, and folds worktrees into their repo', () => {
  const spaces = [
    space({ folder: '/home/me/notes' }),
    space({ folder: '' }),
    space({ folder: '/srv/x', machine: 'box' }),
    space({ folder: '/home/me/new' }),
    space({ folder: '/home/me/app/.worktrees/t1-x/src' }),
    space({ folder: '/home/me/app' }),
  ];
  const tops = {
    '/home/me/notes': null,
    '/srv/x': '/srv/x',
    '/home/me/new': 'loading',
    '/home/me/app/.worktrees/t1-x/src': '/home/me/app/.worktrees/t1-x',
    '/home/me/app': '/home/me/app',
  };
  assert.deepEqual(startRepos(spaces, tops, []), [{ repo: '/home/me/app', open: true }]);
});

test('startRepo: the shown space, else the first open repo, else the latest run, else null', () => {
  const rs = [started({ id: 'r', repo: '/src/r', createdAt: '2026-11-10T00:00:00.000Z' })];
  const a = space({ folder: '/src/a' });
  const b = space({ folder: '/src/b', active: true });
  const tops = { '/src/a': '/src/a', '/src/b': '/src/b' };
  assert.equal(startRepo([a, b], tops, rs), '/src/b');
  assert.equal(startRepo([a, { ...b, folder: '/notes' }], { ...tops, '/notes': null }, rs), '/src/a');
  assert.equal(startRepo([], {}, rs), '/src/r');
  assert.equal(startRepo([b], { '/src/b': 'loading' }, rs), '/src/r');
  assert.equal(startRepo([], {}, []), null);
});

test('sameRepo is true only for two spellings of one repo', () => {
  assert.equal(sameRepo('C:\\x', 'c:/x'), true);
  assert.equal(sameRepo('/x', '/y'), false);
  assert.equal(sameRepo(null, '/x'), false);
});

test('ticketRepo is the lower-cased host/owner/repo of a ticket URL or ref, else null', () => {
  assert.equal(ticketRepo('https://github.com/O/R/issues/3'), 'github.com/o/r');
  assert.equal(ticketRepo('  https://ghe.example.com/a/b/pull/2 '), 'ghe.example.com/a/b');
  assert.equal(ticketRepo('o/r#3'), 'github.com/o/r');
  assert.equal(ticketRepo('github.com/Zidious/percolator#16'), 'github.com/zidious/percolator');
  for (const t of ['', '#3', '3', 'not a ticket', 'https://github.com/o']) assert.equal(ticketRepo(t), null, t);
});

test('guessRepo is the repo of the most recent run on the same GitHub repo, else null', () => {
  const rs = [
    started({ id: 'old', repo: '/src/r-old', createdAt: '2026-11-01T00:00:00.000Z', ref: 'github.com/o/r#1' }),
    started({ id: 'new', repo: '/src/r', createdAt: '2026-11-10T00:00:00.000Z', ref: 'github.com/o/r#2' }),
    started({ id: 'rx', repo: '/src/rx', createdAt: '2026-11-20T00:00:00.000Z', ref: 'github.com/o/rx#5' }),
    started({ id: 'none', repo: '/src/x', createdAt: '2026-11-21T00:00:00.000Z' }),
    { id: 'bad', status: 'unreadable', error: 'bad' } as RunStatusJson,
  ];
  assert.equal(guessRepo('https://github.com/o/r/issues/3', rs), '/src/r');
  assert.equal(guessRepo('o/rx#9', rs), '/src/rx');
  assert.equal(guessRepo('https://github.com/o/q/issues/3', rs), null);
  assert.equal(guessRepo('nonsense', rs), null);
  assert.equal(guessRepo('zidious/percolator#99', runs()), '/home/me/src/percolator');
});

test('startArgv: the ticket if any, repo, pipeline, then inputs in declared order without empty optional ones', () => {
  assert.deepEqual(startArgv({ pipeline: pipe('dd-alert'), inputs: { alert_url: 'https://x/a b' }, repo: '/src/r' }), [
    'run', '--repo', '/src/r', '--pipeline', 'dd-alert', '--input', 'alert_url=https://x/a b',
  ]);
  assert.deepEqual(startArgv({ pipeline: pipe('feature'), ticket: ' o/r#3 ', inputs: {}, repo: '/src/r' }), [
    'run', 'o/r#3', '--repo', '/src/r', '--pipeline', 'feature',
  ]);
  assert.deepEqual(startArgv({ pipeline: pipe('spike'), ticket: '', inputs: { depth: '2', question: 'why q' }, repo: '/r' }), [
    'run', '--repo', '/r', '--pipeline', 'spike', '--input', 'question=why q', '--input', 'depth=2',
  ]);
  assert.deepEqual(startArgv({ pipeline: pipe('spike'), inputs: { depth: '2', question: '  ' }, repo: '/r' }), [
    'run', '--repo', '/r', '--pipeline', 'spike', '--input', 'depth=2',
  ]);
});

test('commandLine quotes an argument holding whitespace or a double quote', () => {
  assert.equal(commandLine(['run', '--input', 'q=a b']), 'perc run --input "q=a b"');
  assert.equal(commandLine(['run', '--input', 'q=say "hi"']), 'perc run --input "q=say \\"hi\\""');
  assert.equal(commandLine(['run', '--repo', 'C:\\My Repos\\r']), 'perc run --repo "C:\\My Repos\\r"');
  assert.equal(commandLine(['run', 'o/r#3', '--pipeline', 'feature']), 'perc run o/r#3 --pipeline feature');
});

test('canStart says what is missing: the repo, then the ticket, then the first empty required input', () => {
  assert.deepEqual(canStart({ pipeline: pipe('dd-alert'), inputs: {}, repo: '/r' }), { ok: false, why: 'Enter alert_url' });
  assert.deepEqual(canStart({ pipeline: pipe('dd-alert'), inputs: { alert_url: ' ' }, repo: '/r' }), { ok: false, why: 'Enter alert_url' });
  assert.deepEqual(canStart({ pipeline: pipe('dd-alert'), inputs: { alert_url: 'https://x' }, repo: '/r' }), { ok: true });
  assert.deepEqual(canStart({ pipeline: pipe('dd-alert'), inputs: {}, repo: null }), { ok: false, why: 'Pick a repo' });
  assert.deepEqual(canStart({ pipeline: pipe('feature'), ticket: '', inputs: {}, repo: '' }), { ok: false, why: 'Pick a repo' });
  assert.deepEqual(canStart({ pipeline: pipe('feature'), ticket: '  ', inputs: {}, repo: '/r' }), { ok: false, why: 'Enter a ticket' });
  assert.deepEqual(canStart({ pipeline: pipe('feature'), ticket: 'o/r#3', inputs: {}, repo: '/r' }), { ok: true });
  assert.deepEqual(canStart({ pipeline: pipe('spike'), inputs: {}, repo: '/r' }), { ok: true });
});

test('canStart refuses a ticket starting with -, which perc run would read as a flag', () => {
  assert.deepEqual(canStart({ pipeline: pipe('feature'), ticket: ' --help', inputs: {}, repo: '/r' }), { ok: false, why: 'A ticket cannot start with -' });
  assert.deepEqual(canStart({ pipeline: pipe('spike'), ticket: '-x', inputs: {}, repo: '/r' }), { ok: false, why: 'A ticket cannot start with -' });
});

test('startPick keeps the wanted pipeline while it is listed and pickable, else the default, else the first pickable', () => {
  const all = ALL_PIPES_START();
  assert.equal(startPick(all, 'hotfix'), 'hotfix');
  assert.equal(startPick(all, 'gone'), 'feature', 'a pipeline the repo no longer has falls back to the default');
  assert.equal(startPick(all, 'broken'), 'feature', 'a broken pipeline cannot be picked');
  assert.equal(startPick(all, null), 'feature');
  const noDefault = all.map((p) => ('error' in p ? p : { ...p, default: false }));
  assert.equal(startPick(noDefault.slice(1), null), 'hotfix');
  assert.equal(startPick([{ name: 'broken', error: 'x', triggers: [] }], null), null);
  // run next: only the names it offers
  assert.equal(startPick(all, null, ['hotfix', 'spike']), 'hotfix');
  assert.equal(startPick(all, 'spike', ['hotfix', 'spike']), 'spike');
  assert.equal(startPick(all, 'dd-alert', ['hotfix', 'spike']), 'hotfix');
});

test('pipelineOption gives a picker row its tags and its note: the description, else the exit, else the error', () => {
  assert.deepEqual(pipelineOption(pipe('feature')), {
    name: 'feature',
    tags: ['Default'],
    note: 'Groom, plan, implement and review a ticket, then open a PR',
    error: false,
  });
  assert.deepEqual(pipelineOption(pipe('dd-alert')).tags, ['No ticket']);
  assert.deepEqual(pipelineOption(pipe('spike')), { name: 'spike', tags: ['Ticket optional'], note: 'Ends with none', error: false });
  assert.deepEqual(pipelineOption({ name: 'broken', error: 'pipelines.broken: no exit', triggers: [] }), {
    name: 'broken',
    tags: [],
    note: 'pipelines.broken: no exit',
    error: true,
  });
});

test('startedRun reads the run id perc run prints, else null', () => {
  assert.equal(startedRun('run t3-hotfix-20261122-101500-ab12 started\n  terminal t3_driver\n'),'t3-hotfix-20261122-101500-ab12');
  assert.equal(startedRun('something else'), null);
  assert.equal(startedRun(''), null);
});

test('wouldStart says what a fixture-mode Start would run', () => {
  assert.equal(
    wouldStart(['run', '--repo', '/r', '--pipeline', 'dd-alert', '--input', 'alert_url=a b']),
    'Fixture: would run perc run --repo /r --pipeline dd-alert --input "alert_url=a b"',
  );
});

const ALL_PIPES_START = () => [...(JSON.parse(PIPES_RAW).pipelines as Pipeline[]), { name: 'broken', error: 'pipelines.broken: no exit', triggers: [] }];

// ── run next and the pipeline preview ──

const ALL_PIPES = () => [...(JSON.parse(PIPES_RAW).pipelines as Pipeline[]), { name: 'broken', error: 'pipelines.broken: no exit', triggers: [] }];
const T3 = 'github.com/zidious/percolator#3';

test('run next is hidden while the ticket has a live run', () => {
  const done = readable('t3');
  for (const status of ['running', 'waiting', 'paused'] as const) {
    const live = { ...readable('t8'), id: `t3-${status}`, status, ticket: { ref: T3, number: 3 } } as Readable;
    assert.equal(runNextChoices(done, ALL_PIPES(), [...runs(), live]), null, status);
  }
  assert.equal(runNextChoices(readable('t8'), ALL_PIPES(), runs()), null, 'a running run offers no run next');
  assert.equal(runNextChoices(byId('t5'), ALL_PIPES(), runs()), null, 'an unreadable run offers none');
  const old = { ...readable('t9'), id: 't3-old', ticket: { ref: T3, number: 3 } } as Readable;
  assert.notEqual(runNextChoices(done, ALL_PIPES(), [...runs(), old]), null, 'a failed run on the ticket is not live');
});

test('run next lists only pipelines that take a ticket', () => {
  assert.deepEqual(runNextChoices(readable('t3'), ALL_PIPES(), runs()), { tickets: [T3], pipelines: ['feature', 'hotfix', 'spike'] });
  assert.deepEqual(runNextChoices(readable('t9'), ALL_PIPES(), runs()), {
    tickets: ['github.com/zidious/percolator#9'],
    pipelines: ['feature', 'hotfix', 'spike'],
  });
});

test('run next offers the issues an issue exit opened', () => {
  const opened = [
    { ref: 'github.com/o/r#40', url: 'https://github.com/o/r/issues/40' },
    { ref: 'github.com/o/r#41', url: 'https://github.com/o/r/issues/41' },
  ];
  const withIssues = { ...readable('t3'), opened } as unknown as Readable;
  assert.deepEqual(runNextChoices(withIssues, ALL_PIPES(), runs())?.tickets, [T3, 'github.com/o/r#40', 'github.com/o/r#41']);
  const ticketless = { ...readable('t3'), ticket: null, opened } as unknown as Readable;
  assert.deepEqual(runNextChoices(ticketless, ALL_PIPES(), runs())?.tickets, ['github.com/o/r#40', 'github.com/o/r#41']);
  assert.equal(runNextChoices({ ...ticketless, opened: [] } as unknown as Readable, ALL_PIPES(), runs()), null);
  assert.equal(runNextChoices({ ...readable('t3'), ticket: null } as unknown as Readable, ALL_PIPES(), runs()), null);
});

test('previewRun draws through pipelineRows', () => {
  const run = previewRun(pipe('hotfix'));
  assert.deepEqual(
    { id: run.id, status: run.status, ticket: run.ticket, pipeline: (run as any).pipeline, timeline: run.timeline },
    { id: 'preview', status: 'pending', ticket: null, pipeline: 'hotfix', timeline: [] },
  );
  assert.deepEqual(run.steps[1], { id: 'reproduce', stage: 'reproduce', role: 'core', kind: 'agent', status: 'pending', attempts: 0, outputs: {} });
  assert.deepEqual(run.loops, [{ id: 'review', from: 'review', to: 'fix', max: 3, atCap: 'continue', round: 0 }]);
  const rows = pipelineRows(run, { narrow: false, unfolded: [] });
  const shown = rows.map((r) => r.step.id);
  for (const id of ['reproduce', 'fix', 'deliver']) assert.ok(shown.includes(id), id);
  assert.deepEqual(shown, ['intake', 'reproduce', 'fix', 'review', 'deliver']);
  assert.ok(rows.every((r) => r.state === 'future'));
  assert.deepEqual(pipelineSpans(rows, run), [{ from: 3, to: 2, tone: 'dim' }]);
  assert.deepEqual(pipelineMarks(rows, null), { active: -1, reached: -1, stripAt: -1 });
  const feature = pipelineRows(previewRun(pipe('feature')), { narrow: false, unfolded: [] });
  assert.deepEqual(feature.map((r) => [r.type, r.step.id]).slice(1, 3), [['stage', 'groom'], ['hook', 'approve-groom']]);
});

test('previewSide is below at 280 and 380 and right at 720', () => {
  assert.equal(previewSide(280), 'below');
  assert.equal(previewSide(380), 'below');
  assert.equal(previewSide(719), 'below');
  assert.equal(previewSide(720), 'right');
  assert.equal(previewSide(1200), 'right');
});

test('actionArgv pick approves the gate with the picked pipeline', () => {
  const r = byId('t22');
  assert.deepEqual(actionArgv('pick', r, 'hotfix'), ['approve', r.id, '--pipeline', 'hotfix']);
  for (const name of [undefined, '', '  ']) assert.throws(() => actionArgv('pick', r, name), { message: 'Pick a pipeline' });
});

const HOTFIX = 't21-hotfix-20261121-070000-4b5c';
const TRIAGE = 't21-triage-20261121-065800-9e3a';

test('linkedLine for a child and for a parent', () => {
  const rs = runs();
  const of = (id: string) => rs.find((r) => r.id === id)!;
  // the parent is on the child's own ticket, so the line names its pipeline
  assert.deepEqual(linkedLine(of(HOTFIX), rs), { text: '↳ from triage', run: TRIAGE });
  assert.deepEqual(linkedLine(of(TRIAGE), rs), { text: '→ 1 run', run: HOTFIX });
  assert.equal(linkedLine(readable('t8'), rs), null);
  assert.equal(linkedLine(byId('t5'), rs), null);
});

test('linkedLine names a parent on another ticket by its number, a ticketless one by its pipeline, a gone one by its id', () => {
  const child = { ...readable('t8'), parent: 'p1' } as Readable;
  const parent = (over: Partial<Readable>) => ({ ...readable('t3'), id: 'p1', children: [], ...over }) as Readable;
  assert.deepEqual(linkedLine(child, [child, parent({})]), { text: '↳ from #3', run: 'p1' });
  assert.deepEqual(linkedLine(child, [child, parent({ ticket: null, pipeline: 'spike' })]), { text: '↳ from spike', run: 'p1' });
  assert.deepEqual(linkedLine(child, [child]), { text: '↳ from p1', run: null });
  const two = parent({ children: [{ id: 'c1', pipeline: 'hotfix', status: 'running' }, { id: 'c2', pipeline: 'hotfix', status: 'completed' }] });
  // neither child is listed: nothing to select
  assert.deepEqual(linkedLine(two, [two]), { text: '→ 2 runs', run: null });
});

const EPIC = 't23-epic-20261121-090000-7c2a';

test('linkedLine on a fan-out parent counts its slices and how many started; clicking it picks the first listed child', () => {
  const rs = runs();
  const of = (id: string) => rs.find((r) => r.id === id)!;
  assert.deepEqual(linkedLine(of(EPIC), rs), { text: '→ 3 slices · 2 started', run: `${EPIC}-s1` });
  // slice 1 deleted: the first listed child is slice 2
  const gone = rs.filter((r) => r.id !== `${EPIC}-s1`);
  assert.deepEqual(linkedLine(of(EPIC), gone), { text: '→ 3 slices · 2 started', run: `${EPIC}-s2` });
  // none listed: nothing to select
  assert.deepEqual(linkedLine(of(EPIC), [of(EPIC)]), { text: '→ 3 slices · 2 started', run: null });
  const all = { ...(of(EPIC) as Readable), children: (of(EPIC) as Readable).children.map((c) => ({ ...c, status: 'running' as const })) };
  assert.deepEqual(linkedLine(all, rs), { text: '→ 3 slices', run: `${EPIC}-s1` });
});

test('linkedLine on a slice names its index, the parent ticket and its title', () => {
  const rs = runs();
  const s2 = rs.find((r) => r.id === `${EPIC}-s2`)!;
  assert.deepEqual(linkedLine(s2, rs), { text: '↳ slice 2 of #23: Panel rows', run: EPIC });
  const parent = { ...(rs.find((r) => r.id === EPIC) as Readable), ticket: null };
  assert.deepEqual(linkedLine(s2, [s2, parent]), { text: '↳ slice 2 of epic: Panel rows', run: EPIC });
});

test('linkedLine on a routed fan-out parent says where it came from and its slices', () => {
  const rs = runs();
  const epic = { ...(rs.find((r) => r.id === EPIC) as Readable), parent: TRIAGE };
  assert.deepEqual(linkedLine(epic, [...rs.filter((r) => r.id !== EPIC), epic]), { text: '↳ from #21 · → 3 slices · 2 started', run: TRIAGE });
});

test('parentLink on a slice of a listed parent links back to it', () => {
  const rs = runs();
  const s2 = rs.find((r) => r.id === `${EPIC}-s2`)!;
  assert.deepEqual(parentLink(s2, rs), { text: '↳ slice 2 of #23: Panel rows · back to parent', run: EPIC });
  const parent = { ...(rs.find((r) => r.id === EPIC) as Readable), ticket: null };
  assert.deepEqual(parentLink(s2, [s2, parent]), { text: '↳ slice 2 of epic: Panel rows · back to parent', run: EPIC });
});

test('parentLink is null for a non-slice child, a run with no parent, a slice whose parent is not listed and an unreadable run', () => {
  const rs = runs();
  const of = (id: string) => rs.find((r) => r.id === id)!;
  assert.equal(parentLink(of(HOTFIX), rs), null);
  assert.equal(parentLink(readable('t8'), rs), null);
  assert.equal(parentLink(of(`${EPIC}-s2`), [of(`${EPIC}-s2`)]), null);
  assert.equal(parentLink(byId('t5'), rs), null);
});

test('the key hints end with esc parent on a slice, else esc close', () => {
  const rs = runs();
  const base = '↑↓ runs · ←→ stops · ⏎ open agent · a approve · r reject · g grant / resume';
  assert.equal(keyHints(rs.find((r) => r.id === `${EPIC}-s2`)!, rs), `${base} · esc parent`);
  assert.equal(keyHints(rs.find((r) => r.id === HOTFIX)!, rs), `${base} · esc close`);
  assert.equal(keyHints(null, rs), `${base} · esc close`);
});

test('deleteView says Deleting… while the delete of the run runs, and Delete failed once it failed', () => {
  const deleting = { ids: ['r1', 'r2'] };
  assert.deepEqual(deleteView('r2', { busy: 'delete', deleting, deleteFailed: null }), { kind: 'deleting' });
  assert.equal(deleteView('r2', { busy: null, deleting: { ...deleting, doneAt: 3 }, deleteFailed: null }), null);
  assert.equal(deleteView('r2', { busy: 'delete', deleting: { ...deleting, doneAt: 3 }, deleteFailed: null }), null);
  assert.equal(deleteView('r2', { busy: 'approve', deleting, deleteFailed: null }), null);
  assert.equal(deleteView('r3', { busy: 'delete', deleting, deleteFailed: null }), null);
  const deleteFailed = { r1: 'run r1: worktree w is still in use' };
  assert.deepEqual(deleteView('r1', { busy: null, deleting: null, deleteFailed }), { kind: 'failed', error: 'run r1: worktree w is still in use' });
  assert.equal(deleteView('r2', { busy: null, deleting: null, deleteFailed }), null);
  assert.equal(deleteView('constructor', { busy: null, deleting: null, deleteFailed }), null);
});

test("deleteFailures gives each run the stderr line that names it, else every run the fallback", () => {
  const stderr = 'run r2: boom two\nsomething else\nrun r9: not asked\nrun r3: boom three\nrun r2: later\n';
  assert.deepEqual(deleteFailures(['r1', 'r2', 'r3'], stderr, 'run r2: boom two'), { r2: 'run r2: boom two', r3: 'run r3: boom three' });
  assert.deepEqual(deleteFailures(['r1', 'r2'], 'gh: not logged in\r\n', 'gh: not logged in'), { r1: 'gh: not logged in', r2: 'gh: not logged in' });
});

const sp = (id: string, active = false) =>
  ({ id, index: 1, name: '', named: false, folder: '/x', machine: null, branch: null, active, status: null, tabs: [] }) as SpaceInfo;
const onSpace = (id: string, space: string) => ({ ...readable('t8'), id, driver: { ...readable('t8').driver, space } }) as RunStatusJson;
const SPACE_RUNS = [onSpace('r1', 'w1:s8'), onSpace('r2', 'w1:s9')];

test("trackBackSpace keeps the shown space unless it is a run's space", () => {
  assert.equal(trackBackSpace(null, [sp('w1:s1', true), sp('w1:s8')], SPACE_RUNS), 'w1:s1');
  assert.equal(trackBackSpace('w1:s1', [sp('w1:s1'), sp('w1:s8', true)], SPACE_RUNS), 'w1:s1');
  assert.equal(trackBackSpace('w1:s1', [sp('w1:s2', true)], SPACE_RUNS), 'w1:s2');
  assert.equal(trackBackSpace('w1:s1', [sp('w1:s2')], SPACE_RUNS), 'w1:s1');
});

test("spaceAfterDelete switches only when the deleted run's shown space closed", () => {
  const open = [sp('w1:s1'), sp('w1:s9', true)];
  // the shown space was not a deleted run's
  assert.equal(spaceAfterDelete({ shown: 'w1:s1', back: 'w1:s1' }, open, SPACE_RUNS, ['r1']), null);
  assert.equal(spaceAfterDelete({ shown: 'w1:s9', back: 'w1:s1' }, open, SPACE_RUNS, ['r1']), null);
  // it is still open
  assert.equal(spaceAfterDelete({ shown: 'w1:s8', back: 'w1:s1' }, [...open, sp('w1:s8')], SPACE_RUNS, ['r1']), null);
  assert.equal(spaceAfterDelete({ shown: null, back: 'w1:s1' }, open, SPACE_RUNS, ['r1']), null);
  assert.equal(spaceAfterDelete({ shown: 'w1:s8', back: 'w1:s1' }, open, SPACE_RUNS, ['r1']), 'w1:s1');
});

test('spaceAfterDelete falls back to the first open space that is no run\'s, else none', () => {
  assert.equal(spaceAfterDelete({ shown: 'w1:s8', back: 'w1:s5' }, [sp('w1:s9', true), sp('w1:s3'), sp('w1:s4')], SPACE_RUNS, ['r1']), 'w1:s3');
  assert.equal(spaceAfterDelete({ shown: 'w1:s8', back: null }, [sp('w1:s9', true), sp('w1:s3')], SPACE_RUNS, ['r1']), 'w1:s3');
  assert.equal(spaceAfterDelete({ shown: 'w1:s8', back: 'w1:s5' }, [sp('w1:s9', true)], SPACE_RUNS, ['r1']), null);
});

test("sliceRows shows each slice's step and PR", () => {
  const rs = runs();
  const of = (id: string) => rs.find((r) => r.id === id)!;
  assert.deepEqual(sliceRows(of(EPIC), rs), [
    { index: 1, title: 'Status field', id: `${EPIC}-s1`, status: 'completed', stepLabel: 'Done', prUrl: 'https://github.com/Zidious/percolator/pull/31' },
    { index: 2, title: 'Panel rows', id: `${EPIC}-s2`, status: 'running', stepLabel: 'review' },
    { index: 3, title: 'Docs', id: `${EPIC}-s3`, status: 'pending', stepLabel: 'Not started' },
  ]);
  // a linked run that is not a slice, a run with no children and an unreadable one have none
  assert.deepEqual(sliceRows(of(TRIAGE), rs), []);
  assert.deepEqual(sliceRows(readable('t8'), rs), []);
  assert.deepEqual(sliceRows(byId('t5'), rs), []);
});

test('sliceRows reads a slice no longer listed from its child entry', () => {
  const parent = {
    ...readable('t3'),
    children: [
      { id: 'p-s1', pipeline: 'feature', status: 'completed', slice: { index: 1, title: 'A' } },
      { id: 'p-s2', pipeline: 'feature', status: 'failed', slice: { index: 2, title: 'B' } },
    ],
  } as Readable;
  assert.deepEqual(sliceRows(parent, [parent]), [
    { index: 1, title: 'A', id: 'p-s1', status: 'completed', stepLabel: 'Done' },
    { index: 2, title: 'B', id: 'p-s2', status: 'failed', stepLabel: 'Failed' },
  ]);
});

test('fanOutRow is the row of the last stage, where the fan-out step sits; -1 without one', () => {
  const epic = runs().find((r) => r.id === EPIC)!;
  const rows = pipelineRows(epic, { narrow: false, unfolded: [] });
  assert.equal(rows[fanOutRow(rows)]!.step.id, 'implement');
  assert.equal(fanOutRow([]), -1);
});

test('watcherState gives each state its label, header line and button', () => {
  const st = load();
  assert.deepEqual(watcherState(st), {
    state: 'watching',
    label: 'Watching 2 repos',
    line: `Watching since ${clock('2026-11-21T05:00:00.000Z')} · every 60 s`,
    button: 'stop',
  });
  const one = { ...st, watcher: { alive: true, since: '2026-11-21T05:00:00.000Z', intervalS: 30, repos: [{ dir: '/a', pipelines: null }] } };
  assert.equal(watcherState(one).label, 'Watching 1 repo');
  assert.equal(watcherState(one).line, `Watching since ${clock('2026-11-21T05:00:00.000Z')} · every 30 s`);
  const off = { ...st, watcher: { alive: false, repos: [] } };
  assert.deepEqual(watcherState(off), { state: 'off', label: 'Not watching', line: 'Not watching', button: 'start' });
  // a perc without the watcher field reads as not watching
  const { watcher: _w, ...older } = st;
  assert.equal(watcherState(older as StatusJson).state, 'off');
  const now = Date.parse('2026-11-21T10:00:00.000Z');
  const live = [{ address: 'w:1', name: 'percolator-watch' }];
  assert.deepEqual(watcherState(off, { startedAt: now - 5_000, now, live }), { state: 'starting', label: 'Starting…', line: 'Starting…', button: null });
  // the heartbeat came: watching
  assert.equal(watcherState(st, { startedAt: now - 5_000, now, live }).state, 'watching');
  // a minute without a heartbeat: starting is over, and a live watcher terminal is not responding
  assert.deepEqual(watcherState(off, { startedAt: now - 61_000, now, live }), {
    state: 'stale',
    label: 'Watcher not responding',
    line: 'Watcher not responding',
    button: 'stop',
  });
  assert.equal(watcherState(off, { startedAt: null, now: 0, live: [{ address: 'x', name: 'other' }] }).state, 'off');
});

test('attentionTag names questions and findings', () => {
  assert.equal(attentionTag('questions'), 'QUESTIONS');
  assert.equal(attentionTag('findings'), 'FINDINGS');
});

test('itemLabel is the first non-empty line without its heading marker, else a numbered name', () => {
  assert.equal(itemLabel('## Missing test\n\nwhy', 1, 'findings'), 'Missing test');
  assert.equal(itemLabel('\n  Which DB?\nmore', 1, 'questions'), 'Which DB?');
  assert.equal(itemLabel('', 2, 'findings'), 'Finding 2');
  assert.equal(itemLabel('  ', 3, 'questions'), 'Question 3');
});

test('itemLabel drops a list marker and **, __ and backticks, for ## titles too', () => {
  assert.equal(itemLabel('1. **Answers lost on a contract error** (`src/engine/engine.ts:75`).\n   more', 1, 'findings'), 'Answers lost on a contract error (src/engine/engine.ts:75).');
  assert.equal(itemLabel('2) __Bold__ thing', 2, 'findings'), 'Bold thing');
  assert.equal(itemLabel('## Unclear name `doIt`\n\nwhy', 1, 'findings'), 'Unclear name doIt');
  assert.equal(itemLabel('1. ', 4, 'findings'), 'Finding 4');
});

test("itemLabel on t25's split findings gives clean labels, no doubled number", async () => {
  const { findingItems } = await import('../../src/util/sections.ts');
  const r1 = findingItems(fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'findings', 't25-review-1.md'), 'utf8'));
  const labels = r1.map((t, i) => itemLabel(t, i + 1, 'findings'));
  assert.equal(labels[0], "The owner's answers are lost when the re-run step does not finish cleanly (src/engine/engine.ts:75).");
  for (const l of labels) assert.doesNotMatch(l, /^\d+[.)]|\*\*|__|`/);
});

test('askOf gives what a run asks, keyed by run, step and attempt; null otherwise', () => {
  const run = byId('t24');
  assert.deepEqual(askOf(run), {
    kind: 'findings',
    step: 'review',
    attempt: 3,
    key: `${run.id}/review/3`,
    items: [
      {
        n: 1,
        label: 'Retry only transient errors',
        text: '## Retry only transient errors\n\nsrc/tracker/gh.ts retries `gh issue comment` on a 422, which is not transient. Retry only on 5xx and network errors.',
        ticked: false,
      },
      {
        n: 2,
        label: 'Missing test for the retry ceiling',
        text: '## Missing test for the retry ceiling\n\ntests/tracker/gh.test.ts: add one that asserts the third failure surfaces the original error text.',
        ticked: false,
      },
    ],
  });
  assert.equal(askOf(byId('t25'))!.kind, 'questions');
  assert.equal(askOf(byId('t12')), null);
});

test('askOf keeps the backslashes of a Windows path in label and text', () => {
  const WIN = String.raw`C:\Users\me\.percolator\runs\t95-x\steps\plan\1\artifacts\d.md`;
  const run = JSON.parse(JSON.stringify(byId('t25'))) as Readable;
  run.attention!.asked!.items = [{ text: `Read ${WIN}?`, label: `Read ${WIN}?` }];
  const item = askOf(run)!.items[0]!;
  assert.equal(item.label, `Read ${WIN}?`);
  assert.equal(item.text, `Read ${WIN}?`);
});

test('answerArgv builds perc answer from the form', () => {
  const q = byId('t25');
  const qf = { ...initialForm(askOf(q)!), inputs: ['Postgres', ''], na: [false, true] };
  assert.deepEqual(answerArgv(q, qf), ['answer', q.id, '--answer', '1=Postgres', '--na', '2']);
  assert.throws(() => answerArgv(q, { ...qf, inputs: ['Postgres', '  '], na: [false, false] }), { message: 'Answer question 2 or mark it N/A' });
  const f = byId('t24');
  const ff = initialForm(askOf(f)!);
  assert.deepEqual(answerArgv(f, { ...ff, ticks: [true, false] }), ['answer', f.id, '--agree', '1']);
  assert.deepEqual(answerArgv(f, { ...ff, ticks: [true, true] }), ['answer', f.id, '--agree', '1,2']);
  assert.deepEqual(answerArgv(f, { ...ff, ticks: [false, false] }), ['answer', f.id]);
});

test('actionArgv leaves answer to the form', () => {
  assert.equal(actionArgv('answer', byId('t25')), null);
});

test('itemLabel drops a heading marker and then a list marker, so a numbered ## section is not numbered twice', () => {
  assert.equal(itemLabel('## 2. Retry bug\n\nx', 2, 'findings'), 'Retry bug');
  assert.equal(itemLabel('### 3) Typo', 3, 'findings'), 'Typo');
});

test('itemLabel unwraps __ before a full stop, as it does **', () => {
  assert.equal(itemLabel('1. __Bug__.', 1, 'findings'), 'Bug.');
  assert.equal(itemLabel('1. **Bug**.', 1, 'findings'), 'Bug.');
});

test('itemLabel unwraps paired marks only, and strips a list marker only where the splitter sees one', () => {
  assert.equal(itemLabel('## `__dirname` is undefined', 1, 'findings'), '__dirname is undefined');
  assert.equal(itemLabel('## __init__.py is missing', 1, 'findings'), '__init__.py is missing');
  assert.equal(itemLabel('    1. indented code, not a marker', 1, 'findings'), '1. indented code, not a marker');
  assert.equal(itemLabel('1. a stray ` stays', 1, 'findings'), 'a stray ` stays');
});

test('runAgainArgv starts the same kind of run, each input one unquoted argv element', () => {
  const t9 = readable('t9');
  const ticketless = { ...t9, ticket: null, pipeline: 'dry-fail', inputs: { note: 'a b', q: 'say "hi"' }, repo: '/r' } as Readable;
  assert.deepEqual(runAgainArgv(ticketless), ['run', '--pipeline', 'dry-fail', '--input', 'note=a b', '--input', 'q=say "hi"', '--repo', '/r', '--profile', 'default']);
  const feature = { ...t9, ticket: { ref: 'github.com/o/r#9', number: 9 }, pipeline: 'feature', inputs: {}, repo: '/r' } as Readable;
  assert.deepEqual(runAgainArgv(feature), ['run', 'github.com/o/r#9', '--pipeline', 'feature', '--repo', '/r', '--profile', 'default']);
  assert.deepEqual(actionArgv('run-again', ticketless), runAgainArgv(ticketless));
});

test('actionArgv run-again on an unreadable run is null: it has no pipeline or repo to start again', () => {
  assert.equal(actionArgv('run-again', { id: 'x', status: 'unreadable', error: 'bad meta.json' }), null);
});

test('runAgainArgv names feature (a profile may mark another pipeline default) and keeps the profile and config of the run', () => {
  const t9 = readable('t9');
  const base = { ...t9, ticket: { ref: 'github.com/o/r#9', number: 9 }, pipeline: 'feature', inputs: {}, repo: '/r' };
  const work = { ...base, profile: 'work', config: 'C:\My Configs\p.yaml' } as Readable;
  assert.deepEqual(runAgainArgv(work), [
    'run',
    'github.com/o/r#9',
    '--pipeline',
    'feature',
    '--repo',
    '/r',
    '--config',
    'C:\My Configs\p.yaml',
    '--profile',
    'work',
  ]);
  const byDefault = { ...base, profile: 'default', config: null } as Readable;
  assert.deepEqual(runAgainArgv(byDefault), ['run', 'github.com/o/r#9', '--pipeline', 'feature', '--repo', '/r', '--profile', 'default']);
});

test('catchUpStep: refreshes when the copy becomes shown, never while hidden or already shown', () => {
  assert.deepEqual(catchUpStep(true, true), { refresh: false, wasShown: true });
  assert.deepEqual(catchUpStep(true, false), { refresh: false, wasShown: false }, 'hidden: remembered, no fetch');
  assert.deepEqual(catchUpStep(false, true), { refresh: true, wasShown: true }, 'docked back');
  assert.deepEqual(catchUpStep(undefined, true), { refresh: true, wasShown: true }, 'first check');
  assert.deepEqual(catchUpStep(undefined, false), { refresh: false, wasShown: false });
});

test('readerText: pick.md fields each get a line of their own; other files are unchanged', () => {
  const pick = 'pipeline: dry-ticket\nunsure: true\nThe ticket asks for a dry run.\nSecond line.';
  assert.equal(readerText('C:\\runs\\x\\steps\\route.1\\1\\outputs\\pick.md', pick),
    'pipeline: dry-ticket\n\nunsure: true\n\nThe ticket asks for a dry run.\nSecond line.');
  assert.equal(readerText('/r/pick.md', 'pipeline: a\r\nunsure: false\r\nwhy'), 'pipeline: a\n\nunsure: false\n\nwhy');
  assert.equal(readerText('/r/pick.md', 'pipeline: a\n\nunsure: false\n\nwhy'), 'pipeline: a\n\nunsure: false\n\nwhy', 'already apart');
  assert.equal(readerText('/r/pick.md', 'pipeline: a\n'), 'pipeline: a\n', 'nothing after the fields');
  assert.equal(readerText('/r/plan.md', 'a\nb'), 'a\nb');
  assert.equal(readerText('/r/notpick.md', 'pipeline: a\nunsure: true'), 'pipeline: a\nunsure: true');
});

test('reasonParts: splits the detail around the transcript path', () => {
  const p = 'C:\\Users\\John Doe\\.percolator\\runs\\r\\steps\\implement\\1\\transcript.txt';
  assert.deepEqual(reasonParts(`agent exited; full screen in ${p}`, p), { before: 'agent exited; full screen in ', after: '' });
  assert.deepEqual(reasonParts(`task was not delivered; check its screen in ${p}, then resume`, p),
    { before: 'task was not delivered; check its screen in ', after: ', then resume' });
  assert.equal(reasonParts('escalate: plan', undefined), null);
  assert.equal(reasonParts('escalate: plan', p), null, 'the path is not in the text');
});

test('fileUrl: a file URL the system opens, spaces escaped', () => {
  assert.equal(fileUrl('C:\\Users\\John Doe\\t.txt'), 'file:///C:/Users/John%20Doe/t.txt');
  assert.equal(fileUrl('/home/me/t.txt'), 'file:///home/me/t.txt');
  assert.equal(fileUrl('C:\\a#b\\t?.txt'), 'file:///C:/a%23b/t%3F.txt', '# and ? do not cut the URL');
});

test("notice: a paused run's toast keeps why it paused; a gate's body is its message", () => {
  const run = { ...readable('t12'), attention: { ...readable('t12').attention!, kind: 'paused' as const, message: 'plan paused', detail: 'escalate: plan' } };
  assert.equal(notice(run).body, 'plan paused: escalate: plan');
  const bare = { ...run, attention: { ...run.attention, detail: undefined } };
  assert.equal(notice(bare).body, 'plan paused');
  assert.equal(notice(readable('t2')).body, 'approve-groom is waiting for approval');
});

/** `run` with `over` merged in, and its step `id` set to `status`. */
const withStep = (run: Readable, id: string, status: string, over: Record<string, unknown> = {}) =>
  ({ ...run, ...over, steps: run.steps.map((st) => (st.id === id ? { ...st, status } : st)) }) as RunStatusJson;

test('roundPill and loopSpans draw a finished run muted, at its cap or not', () => {
  const t4 = readable('t4'); // review at its cap, escalated
  for (const status of ['completed', 'failed'] as const) {
    const done = { ...t4, status } as RunStatusJson;
    assert.deepEqual(roundPill(done, 'review'), { text: 'Round 3/3 · cap', tone: 'dim' }, status);
    assert.deepEqual(loopSpans(done).map((l) => l.tone), ['dim'], status);
    const taken = { ...readable('t16'), status } as RunStatusJson; // round 2/3, review failed
    assert.deepEqual(roundPill(taken, 'review'), { text: 'Round 2/3', tone: 'dim' }, status);
    assert.deepEqual(loopSpans(taken).map((l) => l.tone), ['dim'], status);
  }
  assert.equal(roundPill(byId('t4'), 'review')!.tone, 'blocked');
  assert.equal(roundPill(byId('t16'), 'review')!.tone, 'working');
  assert.deepEqual(loopSpans(byId('t16')).map((l) => l.tone), ['working']);
});

test('timelineRows draws a cap row muted on a finished run', () => {
  const capOf = (run: RunStatusJson) => timelineRows(run, 0).find((x) => x.status === 'cap')!;
  assert.equal(capOf({ ...readable('t4'), status: 'completed' } as RunStatusJson).tone, 'dim');
  assert.equal(capOf({ ...readable('t4'), status: 'failed' } as RunStatusJson).tone, 'dim');
  assert.equal(capOf({ ...readable('t4'), status: 'running' } as RunStatusJson).tone, 'blocked');
});

test("a failed run's failed step still reads failed", () => {
  const failed = withStep(readable('t4'), 'review', 'fail', { status: 'failed', currentStep: 'deliver' });
  assert.equal(row(pipelineRows(failed, WIDE), 'review').state, 'failed');
});

test('roundPill shows no round on a loop start until it has run or is the current step', () => {
  const t3 = readable('t3');
  const running = { ...t3, status: 'running', currentStep: 'implement' } as Readable;
  assert.equal(roundPill(withStep(running, 'review', 'pending'), 'review'), null);
  assert.deepEqual(roundPill(withStep(running, 'review', 'running', { currentStep: 'review' }), 'review'), { text: 'Round 1/3', tone: 'dim' });
  assert.deepEqual(roundPill(withStep(running, 'review', 'pass'), 'review'), { text: 'Round 1/3', tone: 'dim' });
  assert.deepEqual(roundPill(withStep(running, 'review', 'fail'), 'review'), { text: 'Round 1/3', tone: 'dim' });
});

test('stageName is the stage of a <stage>.<n> step, else the step id', () => {
  assert.equal(stageName({ id: 'route.3', stage: 'route' }), 'route');
  assert.equal(stageName({ id: 'implement.0', stage: 'implement' }), 'implement');
  assert.equal(stageName({ id: 'pick-pipeline', stage: 'route' }), 'pick-pipeline');
  assert.equal(stageName({ id: 'review', stage: 'review' }), 'review');
  assert.equal(stageName({ id: 'lint.2', stage: 'implement' }), 'lint.2');
});

const COMMENT = 'https://github.com/Zidious/percolator/issues/47#issuecomment-1';

test('a completed run whose exit posted a comment is COMMENTED, with a link to it', () => {
  const run = { ...readable('t3'), pr: null, ticket: { ref: 'github.com/zidious/percolator#47', number: 47 }, comment: { url: COMMENT } } as RunStatusJson;
  assert.deepEqual(outcomeOf(run), { tag: 'COMMENTED', text: '#47 ↗', url: COMMENT });
  assert.deepEqual(rowState(run), { tone: 'muted', text: 'Commented' });
  assert.deepEqual(outcomeOf({ ...run, comment: null } as RunStatusJson), { tag: 'DELIVERED', text: 'Done.' });
  // a PR wins over a comment
  assert.deepEqual(outcomeOf({ ...readable('t3'), comment: { url: COMMENT } } as RunStatusJson), { tag: 'DELIVERED', text: 'Opened Zidious/percolator/pull/7' });
});

test('a ticketless run whose exit posted a comment links it as Comment', () => {
  const run = { ...readable('t3'), pr: null, ticket: null, comment: { url: COMMENT } } as RunStatusJson;
  assert.deepEqual(outcomeOf(run), { tag: 'COMMENTED', text: 'Comment ↗', url: COMMENT });
});

test('triggerLine names the trigger that started the run, with its detail', () => {
  const line = (trigger: unknown) => triggerLine({ ...readable('t3'), trigger } as RunStatusJson);
  assert.equal(line({ kind: 'schedule', detail: '0 9 * * 1' }), 'Started by schedule 0 9 * * 1');
  assert.equal(line({ kind: 'schedule', detail: '0 9 * * 1 Europe/London' }), 'Started by schedule 0 9 * * 1 Europe/London');
  assert.equal(line({ kind: 'label', detail: 'ready' }), 'Started by label ready');
  assert.equal(line({ kind: 'pr_opened', detail: '#12' }), 'Started by PR #12');
  assert.equal(line({ kind: 'dependabot', detail: '#12' }), 'Started by Dependabot PR #12');
  assert.equal(line({ kind: 'check_failed', detail: 'main' }), 'Started by failed check on main');
  assert.equal(line({ kind: 'stack', detail: 'merged #12' }), 'Started by stack event merged #12');
  assert.equal(line({ kind: 'stack' }), 'Started by stack event');
  assert.equal(line({ kind: 'label' }), 'Started by label');
  assert.equal(line({ kind: 'check_failed' }), 'Started by failed check');
  assert.equal(line(null), null);
  assert.equal(line({ kind: 'cron', detail: 'x' }), null);
  const { trigger: _t, ...noKey } = readable('t3') as Readable & { trigger?: unknown };
  assert.equal(triggerLine(noKey as RunStatusJson), null);
  assert.equal(triggerLine(byId('t5')), null);
});

test('inputRows lists each input as a history row: name, value on one line, the full value on hover', () => {
  const run = { ...readable('t3'), inputs: { pr: 'https://github.com/o/r/pull/12', note: 'a\nb' } } as RunStatusJson;
  assert.deepEqual(inputRows(run), [
    { key: 'input:pr', mark: '·', tone: 'dim', step: 'pr', round: '', status: '', started: '', took: '', note: 'https://github.com/o/r/pull/12', subagents: '', log: null, title: 'https://github.com/o/r/pull/12' },
    { key: 'input:note', mark: '·', tone: 'dim', step: 'note', round: '', status: '', started: '', took: '', note: 'a b', subagents: '', log: null, title: 'a\nb' },
  ]);
  assert.deepEqual(inputRows({ ...readable('t3'), inputs: {} } as RunStatusJson), []);
  const { inputs: _i, ...noKey } = readable('t3');
  assert.deepEqual(inputRows(noKey as RunStatusJson), []);
  assert.deepEqual(inputRows(byId('t5')), []);
});

test('historyLabel counts attempts only, not inputs', () => {
  const run = { ...readable('t3'), inputs: { a: 'b' }, timeline: [], steps: readable('t3').steps.map((st) => ({ ...st, status: 'pending', attempts: 0 })) } as RunStatusJson;
  assert.equal(historyLabel(run, false), 'History ▸');
});

test('ATTENTION has one entry per attention kind a box shows: its tag, whether it asks (a form), whether it offers the driver', () => {
  assert.deepEqual(
    Object.entries(ATTENTION).map(([k, v]) => [k, v.tag, v.asks === true, v.driver === true]),
    [
      ['gate', 'GATE', false, false],
      ['gate-findings', 'FINDINGS', true, false],
      ['cap', 'PAUSED', false, false],
      ['paused', 'PAUSED', false, false],
      ['questions', 'QUESTIONS', true, false],
      ['findings', 'FINDINGS', true, false],
      ['failed', 'FAILED', false, true],
      ['stalled', 'STALLED', false, true],
    ],
  );
});

test('ACTIONS gives each action its button label and style, and the key that takes it', () => {
  assert.deepEqual(
    Object.entries(ACTIONS).map(([k, v]) => [k, v.label, v.style, v.key ?? null]),
    [
      ['approve', 'Approve', 'ok', 'a'],
      ['reject', 'Reject…', 'no', 'r'],
      ['grant', 'Grant a round & resume', 'ok', 'g'],
      ['resume', 'Resume', 'ok', 'g'],
      ['answer', 'Submit', 'ok', null],
      ['clean', 'Clean up', '', null],
      ['run-again', 'Run again', 'ok', null],
    ],
  );
});

test('actionForKey picks the offered action a key takes, grant before resume', () => {
  assert.equal(actionForKey('a', ['approve', 'reject']), 'approve');
  assert.equal(actionForKey('r', ['approve', 'reject']), 'reject');
  assert.equal(actionForKey('g', ['resume']), 'resume');
  assert.equal(actionForKey('g', ['resume', 'grant']), 'grant');
  assert.equal(actionForKey('a', ['reject']), undefined);
  assert.equal(actionForKey('x', ['approve']), undefined);
});

// ── skipped steps, guards and more than one exit ──

const REASON = 'reviewers is 2, needs < 2';
const T = (s: number) => `2026-11-27T10:00:${String(s).padStart(2, '0')}.000Z`;
const ranStep = (id: string, o: Record<string, unknown> = {}) => ({
  id,
  stage: id,
  role: 'core',
  kind: 'builtin',
  status: 'pass',
  attempts: 1,
  outputs: {},
  startedAt: T(1),
  endedAt: T(2),
  ...o,
});
/** A completed pr-review run: its guarded pr_review exit was skipped, so its none exit ran. */
const skippedRun = () =>
  ({
    ...readable('audit'),
    id: 'pr-review-20261127-100000-5a6b',
    pipeline: 'pr-review',
    opened: [],
    steps: [
      ranStep('intake'),
      ranStep('review', { kind: 'agent', outputs: { reviewers: 'samples/reviewers.md' } }),
      ranStep('nudge', { stage: 'review', role: 'node', kind: 'agent', when: 'output reviewers < 2', status: 'skipped', skipReason: REASON }),
      ranStep('post', { when: 'output reviewers < 2', status: 'skipped', skipReason: REASON }),
      ranStep('done'),
    ],
    timeline: [
      { kind: 'attempt', step: 'post', attempt: 1, status: 'skipped', startedAt: T(3), endedAt: T(3), outputs: {} },
      { kind: 'attempt', step: 'done', attempt: 1, status: 'pass', startedAt: T(4), endedAt: T(5), outputs: {} },
    ],
  }) as unknown as Readable;

test('a skipped step is dim and not failed', () => {
  assert.equal(stepTone('skipped'), 'dim');
  const run = skippedRun();
  const rows = pipelineRows(run, { narrow: false, unfolded: [] });
  assert.deepEqual(
    rows.map((r) => [r.step.id, r.state]),
    [['intake', 'past'], ['review', 'past'], ['nudge', 'skipped'], ['post', 'skipped'], ['done', 'past']],
  );
  assert.deepEqual(rowState(run), { tone: 'muted', text: 'Done' });
  const post = timelineRows(run, 0).find((r) => r.step === 'post')!;
  assert.deepEqual([post.mark, post.tone, post.status], ['–', 'dim', 'skipped']);
  // a skipped hook stays in sight when the others fold: it says why it did not run
  const narrow = pipelineRows(run, { narrow: true, unfolded: [] });
  assert.ok(narrow.some((r) => r.step.id === 'nudge'));
});

test('a step another step did instead reads as done by it, not skipped', () => {
  const base = skippedRun();
  const run = {
    ...base,
    steps: base.steps.map((s) => (s.id === 'post' ? { ...s, skipReason: '3 stacked PRs', doneBy: 'stack-open' } : s)),
  } as unknown as Readable;
  const row = pipelineRows(run, { narrow: false, unfolded: [] }).find((r) => r.step.id === 'post')!;
  assert.equal(row.state, 'past');
  assert.equal(stageNote(run, row, 0), 'Done by stack-open · 3 stacked PRs');
});

test("a skipped step's row says why", () => {
  const run = skippedRun();
  const rows = pipelineRows(run, { narrow: false, unfolded: [] });
  const row = (id: string) => rows.find((r) => r.step.id === id)!;
  assert.equal(stageNote(run, row('post'), 0), `Skipped: ${REASON}`);
  assert.equal(hookNote(run, row('nudge'), 0), `Skipped: ${REASON}`);
  // a skipped step without a reason still says so; a step that ran says how long it took
  const bare = { ...run, steps: run.steps.map((s) => (s.id === 'post' ? { ...s, skipReason: undefined } : s)) } as Readable;
  assert.equal(stageNote(bare, pipelineRows(bare, { narrow: false, unfolded: [] }).find((r) => r.step.id === 'post')!, 0), 'Skipped');
  assert.equal(stageNote(run, row('done'), Date.parse(T(9))), '1s');
});

test('the start picker names every exit', () => {
  const two = { ...pipe('spike'), exit: 'pr_review', exits: ['pr_review', 'none'] };
  assert.equal(pipelineOption(two).note, 'Ends with pr_review or none');
  const three = { ...two, exits: ['pr_review', 'comment', 'none'] };
  assert.equal(pipelineOption(three).note, 'Ends with pr_review, comment or none');
});

test('the preview marks guarded steps and lists the exits as alternatives', () => {
  const pl: Pipeline = {
    name: 'pr-review',
    default: false,
    router: false,
    ticket: 'none',
    inputs: [{ name: 'pr', required: true }],
    exit: 'pr_review',
    exits: ['pr_review', 'none'],
    steps: [
      { id: 'intake', stage: 'intake', role: 'core', kind: 'builtin' },
      { id: 'review', stage: 'review', role: 'core', kind: 'agent' },
      { id: 'nudge', stage: 'review', role: 'node', kind: 'agent', when: 'output reviewers < 2' },
      { id: 'post', stage: 'post', role: 'core', kind: 'builtin', when: 'output reviewers < 2', exit: true },
      { id: 'done', stage: 'done', role: 'core', kind: 'builtin', exit: true },
    ],
    loops: [],
    triggers: [],
  };
  const run = previewRun(pl);
  const rows = pipelineRows(run, { narrow: false, unfolded: [] });
  assert.deepEqual(rows.map((r) => [r.type, stageName(r.step)]), [['stage', 'intake'], ['stage', 'review'], ['hook', 'nudge'], ['stage', 'pr_review | none']]);
  const nudge = rows.find((r) => r.step.id === 'nudge')!;
  assert.equal(nudge.when, 'output reviewers < 2');
  assert.equal(hookNote(run, nudge, 0), 'After · when output reviewers < 2');
  // the exits row stands for every exit: no one guard of them
  assert.equal(rows.at(-1)!.when, undefined);
  assert.equal(stageNote(run, rows.at(-1)!, 0), '');
  // a guarded core step that is not an exit says its guard
  const guarded = previewRun({ ...pl, steps: pl.steps.map((s) => (s.id === 'review' ? { ...s, when: 'input pr' } : s)) });
  const review = pipelineRows(guarded, { narrow: false, unfolded: [] }).find((r) => r.step.id === 'review')!;
  assert.equal(stageNote(guarded, review, 0), 'When input pr');
  // one exit stays its own row
  assert.deepEqual(pipelineRows(previewRun(pipe('hotfix')), { narrow: false, unfolded: [] }).map((r) => stageName(r.step)).at(-1), 'deliver');
});

test('the preview of a fan-out pipeline with two exits keeps its steps: it ends at its fan-out step, marked as no exit', () => {
  const pl: Pipeline = {
    name: 'epic',
    default: false,
    router: false,
    ticket: 'none',
    inputs: [],
    exit: 'pr',
    exits: ['pr', 'none'],
    steps: [
      { id: 'intake', stage: 'intake', role: 'core', kind: 'builtin' },
      { id: 'plan', stage: 'plan', role: 'core', kind: 'agent' },
      { id: 'implement', stage: 'implement', role: 'core', kind: 'builtin' },
    ],
    loops: [],
    triggers: [],
  };
  const rows = pipelineRows(previewRun(pl), { narrow: false, unfolded: [] });
  assert.deepEqual(rows.map((r) => stageName(r.step)), ['intake', 'plan', 'implement']);
  assert.equal(pipelineOption(pl).note, 'Ends with pr or none');
});

test('itemLabel keeps ** and __ inside code spans (#38)', () => {
  assert.equal(itemLabel('1. `x**2` and `y**2` overflow', 1, 'findings'), 'x**2 and y**2 overflow');
  assert.equal(itemLabel('1. `a __b__ c` here', 1, 'findings'), 'a __b__ c here');
});

test('itemLabel labels a folded group finding by its marker line, not the group heading (#38)', () => {
  assert.equal(itemLabel('### Nits\nMinor:\n1. c', 4, 'findings'), 'c');
  assert.equal(itemLabel('### Summary\nAll fine.', 1, 'findings'), 'Summary');
  assert.equal(itemLabel('## Bug\n\n1. step one', 1, 'findings'), 'Bug');
});

test("itemLabel labels a folded group by its top-level numbered line, never a nested or fenced one (#38)", () => {
  assert.equal(itemLabel('### G\n- note\n  1. sub\n2. b', 2, 'findings'), 'b');
  assert.equal(itemLabel('### Nits\n- note\n  1. sub\n  2. sub2', 2, 'findings'), 'Nits');
  assert.equal(itemLabel('### Context\n```\n1. code\n```\nIntro\n2. real', 1, 'findings'), 'real');
});

test('itemLabel keeps a question heading as its label, even over a numbered list (#38)', () => {
  assert.equal(itemLabel('### Database choice\n1. Postgres\n2. SQLite', 1, 'questions'), 'Database choice');
});

test('itemLabel labels a group intro over an indented list by its first marker (#38)', () => {
  assert.equal(itemLabel('### G\nIntro\n  1. x', 2, 'findings'), 'x');
});

// ---- the Config tab (perc config show --json)

const cfgValue = (o: Record<string, unknown>) => ({ file: '/home/you/.percolator/config.yaml', locked: false, ...o }) as any;
const CONFIG: ConfigShowJson = {
  schema: 1,
  profile: 'work',
  configFile: '/home/you/.percolator/config.yaml',
  repo: '/home/you/src/app',
  default: 'feature',
  profiles: ['base', 'work'],
  pipelines: ['feature', 'bugfix'],
  layers: [
    { source: 'core', file: null },
    { source: 'profile:work', file: '/home/you/.percolator/config.yaml' },
  ],
  values: [
    cfgValue({ key: 'pipelines.feature.exit', value: 'pr', source: 'core', file: null, pipeline: 'feature' }),
    cfgValue({
      key: 'bindings.review',
      value: { agent: 'claude', model: 'opus', prompt: 'Review the diff against the plan', max_rounds: 3 },
      source: 'ground:policy/graph.yaml@c0123456789a',
      file: '/home/you/.percolator/grounds/policy@c0123456789a/graph.yaml',
      line: 2,
      locked: true,
      lockedBy: 'ground:policy/graph.yaml@c0123456789a',
      pipeline: 'feature',
    }),
    cfgValue({ key: 'nodes.lint', value: { command: ['echo', 'lint'], after: 'implement' }, source: 'profile:work', line: 21, pipeline: 'feature' }),
    cfgValue({ key: 'pipelines.bugfix.stages', value: ['intake', 'fix', 'deliver'], source: 'profile:work', line: 26, pipeline: 'bugfix' }),
    cfgValue({ key: 'pipelines.bugfix.bindings.fix', value: { agent: 'claude' }, source: 'profile:work', line: 30, pipeline: 'bugfix' }),
    cfgValue({ key: 'pipelines.bugfix.rules', value: { allowed_agents: ['claude'] }, source: 'profile:work', line: 31, pipeline: 'bugfix' }),
    cfgValue({ key: 'rules', value: { allowed_agents: ['claude'] }, source: 'profile:work', line: 22 }),
    cfgValue({ key: 'use.0', value: { from: 'policy', file: 'graph.yaml', as: 'graph' }, source: 'profile:work', line: 14 }),
    cfgValue({ key: 'grounds.policy', value: { path: '/home/you/policy', version: 'local' }, source: 'config', line: 3 }),
    cfgValue({ key: 'tracker', value: { kind: 'github', approvers: ['alice'] }, source: 'profile:base', line: 6 }),
  ],
};

test('configArgv runs perc config show --json for the repo, with --profile and --pipeline when picked', () => {
  assert.deepEqual(configArgv({ repo: '/r', profile: null, pipeline: null }), ['config', 'show', '--repo', '/r', '--json']);
  assert.deepEqual(configArgv({ repo: '/r', profile: 'work', pipeline: 'bugfix' }), [
    'config',
    'show',
    '--repo',
    '/r',
    '--profile',
    'work',
    '--pipeline',
    'bugfix',
    '--json',
  ]);
});

test('readConfig reads schema 1 and refuses anything else', () => {
  assert.deepEqual(readConfig(JSON.stringify(CONFIG)), { ok: true, data: CONFIG });
  assert.deepEqual(readConfig('nope'), { ok: false, error: 'perc config show --json returned invalid JSON' });
  assert.deepEqual(readConfig('{"schema":1}'), { ok: false, error: 'perc config show --json returned invalid JSON' });
  assert.deepEqual(readConfig('null'), { ok: false, error: 'perc config show --json returned invalid JSON' });
  assert.deepEqual(readConfig('{"schema":2,"values":[]}'), {
    ok: false,
    error: 'perc config show --json returned schema 2; update the Percolator panel',
  });
});

test('configFixture is config.json beside the status fixture', () => {
  assert.equal(configFixture('/home/me/fx/status.json'), '/home/me/fx/config.json');
  assert.equal(configFixture('C:\\fx\\status.json'), 'C:\\fx/config.json');
  assert.equal(configFixture('status.json'), 'config.json');
});

test('sourceChip shortens a source to its layer', () => {
  assert.equal(sourceChip('core'), 'core');
  assert.equal(sourceChip('ground:policy/graph.yaml@c0123456789a'), 'ground:policy');
  assert.equal(sourceChip('profile:work'), 'profile:work');
  assert.equal(sourceChip('repo:.percolator/percolator.yaml'), 'repo');
  assert.equal(sourceChip('config'), 'config');
});

// ── the Watch tab ──

type Listed = { ok: true; data: PipelinesJson } | { ok: false; error: string } | 'loading';
const trig = (text: string, o: { next?: string; nextText?: string } = {}) => ({ id: `x-${text}`, kind: 'label' as const, text, ...o });
const listing = (repo: string, pipes: [string, ReturnType<typeof trig>[]][]): Listed => ({
  ok: true,
  data: {
    schema: 2,
    repo,
    profile: 'default',
    pipelines: pipes.map(([name, triggers]) => ({ ...pipe('feature'), name, default: false, triggers })),
  },
});
const PERC = '/home/me/src/percolator';
const API = '/home/me/src/api';
const WEB = '/home/me/src/web';
const LISTS: Record<string, Listed> = {
  [repoKey(PERC)]: listing(PERC, [
    ['feature', []],
    ['triage', [trig('issues labelled triage')]],
    ['nightly', [trig('weekdays at 06:00 Europe/London', { next: '2026-11-30T06:00:00.000Z', nextText: 'Mon 30 Nov 06:00' })]],
    ['review-pr', [trig('Dependabot PRs')]],
  ]),
  [repoKey(API)]: listing(API, [['fix-ci', [trig('failed checks on main (ci.yml)')]]]),
  [repoKey(WEB)]: listing(WEB, [['review-pr', [trig('PRs opened (not alice)')]]]),
};
const watching = (repos: { dir: string; pipelines: string[] | null; polledAt?: string; error?: string }[]) => ({
  alive: true,
  since: '2026-11-21T05:00:00.000Z',
  intervalS: 60,
  repos,
});
const NOT_WATCHING = { alive: false, repos: [] };
const rowsOf = (o: { offered?: string[]; lists?: Record<string, Listed>; watcher?: any; ticks?: Record<string, string[]>; runs?: RunStatusJson[] }) =>
  watchRows({
    offered: o.offered ?? [PERC, API, WEB],
    lists: o.lists ?? LISTS,
    watcher: o.watcher ?? NOT_WATCHING,
    ticks: o.ticks ?? {},
    runs: o.runs ?? [],
    now: Date.parse('2026-11-28T10:15:00Z'),
  });

test('readWatchMemory reads malformed shared state as nothing stored', () => {
  const empty = { added: [], ticked: null, baseline: null };
  for (const bad of [undefined, null, 3, 'x', [], { added: 'x', ticked: [], baseline: {} }]) assert.deepEqual(readWatchMemory(bad), empty);
  assert.deepEqual(readWatchMemory({ added: ['/a', 3], ticked: { '/a': ['x', 1], '/b': 'y' }, baseline: ['/a', null] }), {
    added: ['/a'],
    ticked: { '/a': ['x'] },
    baseline: ['/a'],
  });
});

test('watchOffered: the watcher\'s repos, then the open spaces\' and earlier runs\', then the added folders, each once', () => {
  const space = { id: 's1', index: 0, name: 'web', named: true, folder: '/w', machine: null, branch: null, active: true, status: null, tabs: [] };
  const offered = watchOffered(
    watching([{ dir: 'C:\\src\\api', pipelines: null }]),
    [space],
    { '/w': '/home/me/src/web' },
    [started({ id: 'r1', repo: PERC, createdAt: '2026-11-28T10:00:00Z' })],
    ['c:/src/api/', '/extra', PERC],
  );
  assert.deepEqual(offered, ['C:\\src\\api', '/home/me/src/web', PERC, '/extra']);
});

test('watchRows dedupes repos by repoKey and matches watcher dirs spelled differently', () => {
  const lists = { [repoKey('C:\\src\\api')]: listing('C:\\src\\api', [['fix-ci', [trig('failed checks on main')]]]) };
  const rows = rowsOf({
    offered: ['C:\\src\\api', 'c:/src/api/'],
    lists,
    watcher: watching([{ dir: 'c:/src/api/', pipelines: null, polledAt: '2026-11-28T10:14:00.000Z' }]),
    ticks: { [repoKey('C:\\src\\api')]: ['fix-ci'] },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.watched, true);
  assert.equal(rows[0]!.tick, 'on');
  assert.deepEqual(rows[0]!.pipelines.map((p) => [p.name, p.watched, p.note]), [['fix-ci', true, '']]);
});

test('watchRows hides repos without triggers, and a failed listing unless watched or ticked', () => {
  const lists = {
    ...LISTS,
    [repoKey('/plain')]: listing('/plain', [['feature', []]]),
    [repoKey('/broken')]: { ok: false as const, error: 'config.yaml:3: nope' },
    [repoKey('/ticked')]: { ok: false as const, error: 'config.yaml:4: nope' },
  };
  const rows = rowsOf({ offered: [PERC, '/plain', '/broken', '/ticked', '/loading'], lists, ticks: { [repoKey('/ticked')]: ['x'] } });
  assert.deepEqual(rows.map((r) => [r.name, r.error]), [
    ['percolator', null],
    ['ticked', 'config.yaml:4: nope'],
  ]);
  // only the pipelines with triggers are listed
  assert.deepEqual(rows[0]!.pipelines.map((p) => p.name), ['triage', 'nightly', 'review-pr']);
});

test('a watched repo whose listing fails is listed with its error', () => {
  const rows = rowsOf({
    offered: [API],
    lists: { [repoKey(API)]: { ok: false, error: 'config.yaml:31: pipelines.fix-ci.triggers.0: set ticket: none' } },
    watcher: watching([{ dir: API, pipelines: null, polledAt: '2026-11-28T10:14:02.000Z', error: 'config.yaml:31: pipelines.fix-ci.triggers.0: set ticket: none' }]),
  });
  assert.deepEqual(rows.map((r) => [r.name, r.watched, r.poll, r.pollError, r.error, r.pipelines]), [
    [
      'api',
      true,
      `polled ${clock('2026-11-28T10:14:02.000Z')} · failed`,
      'config.yaml:31: pipelines.fix-ci.triggers.0: set ticket: none',
      'config.yaml:31: pipelines.fix-ci.triggers.0: set ticket: none',
      [],
    ],
  ]);
});

test('effectiveTicks: nothing stored and not watching ticks nothing', () => {
  assert.deepEqual(effectiveTicks({ added: [], ticked: null, baseline: null }, NOT_WATCHING, LISTS), {});
});

test('effectiveTicks reads a null pick as every listed pipeline with triggers', () => {
  const w = watching([
    { dir: PERC, pipelines: null },
    { dir: API, pipelines: ['fix-ci'] },
  ]);
  assert.deepEqual(effectiveTicks({ added: [], ticked: null, baseline: null }, w, LISTS), {
    [repoKey(PERC)]: ['triage', 'nightly', 'review-pr'],
    [repoKey(API)]: ['fix-ci'],
  });
  // and so shows no banner
  const ticks = effectiveTicks({ added: [], ticked: null, baseline: null }, w, LISTS);
  assert.deepEqual(watchBanner(rowsOf({ offered: [PERC, API], watcher: w, ticks }), w, [repoKey(PERC), repoKey(API)]), { changes: null, fresh: [] });
});

test('effectiveTicks: a stored choice wins over the watcher\'s', () => {
  const stored = { [repoKey(PERC)]: ['triage'] };
  assert.deepEqual(effectiveTicks({ added: [], ticked: stored, baseline: null }, watching([{ dir: API, pipelines: null }]), LISTS), stored);
});

test('toggleTick: a repo tick ticks all from empty or partial, unticks all from full; a pipeline tick toggles it', () => {
  const k = repoKey(PERC);
  const all = ['triage', 'nightly', 'review-pr'];
  assert.deepEqual(toggleTick({}, PERC, null, LISTS), { [k]: all });
  assert.deepEqual(toggleTick({ [k]: ['nightly'] }, PERC, null, LISTS), { [k]: all });
  assert.deepEqual(toggleTick({ [k]: all }, PERC, null, LISTS), {});
  assert.deepEqual(toggleTick({ [k]: ['triage'] }, PERC, 'nightly', LISTS), { [k]: ['triage', 'nightly'] });
  assert.deepEqual(toggleTick({ [k]: ['triage'] }, PERC, 'triage', LISTS), {});
  const other = { [repoKey(API)]: ['fix-ci'] };
  assert.deepEqual(toggleTick(other, PERC, 'triage', LISTS), { ...other, [k]: ['triage'] });
  // the repo tick shows ✓, ■ or nothing
  assert.deepEqual(rowsOf({ offered: [PERC], ticks: { [k]: all } }).map((r) => r.tick), ['on']);
  assert.deepEqual(rowsOf({ offered: [PERC], ticks: { [k]: ['triage'] } }).map((r) => r.tick), ['part']);
  assert.deepEqual(rowsOf({ offered: [PERC] }).map((r) => r.tick), ['off']);
});

for (const api of [{ ok: false, error: 'no config in api' }, 'loading'] as const) {
  test(`toggleTick leaves the ticks of a repo whose listing ${api === 'loading' ? 'is loading' : 'failed'} as they are`, () => {
    const lists = { ...LISTS, [repoKey(API)]: api };
    const ticks = { [repoKey(API)]: ['nightly'] };
    assert.deepEqual(toggleTick(ticks, API, null, lists), ticks);
    assert.deepEqual(toggleTick(ticks, API, 'nightly', lists), ticks);
    const rows = rowsOf({ offered: [API], lists, ticks: toggleTick(ticks, API, null, lists) });
    assert.deepEqual(watchArgv(rows, ticks), ['watch', '--repo', API, '--pipeline', 'nightly']);
  });
}

test('watchRows marks pipeline notes while watching: not watched, after restart, stops after restart', () => {
  const w = watching([{ dir: PERC, pipelines: ['triage', 'nightly'], polledAt: '2026-11-28T10:14:00.000Z' }]);
  const rows = rowsOf({ offered: [PERC, API], watcher: w, ticks: { [repoKey(PERC)]: ['triage', 'review-pr'] } });
  assert.deepEqual(rows[0]!.pipelines.map((p) => [p.name, p.ticked, p.watched, p.note, p.runs === null]), [
    ['triage', true, true, '', false],
    ['nightly', false, true, 'stops after restart', false],
    ['review-pr', true, false, 'after restart', true],
  ]);
  assert.equal(rows[0]!.poll, `polled ${clock('2026-11-28T10:14:00.000Z')} · ok`);
  assert.deepEqual([rows[1]!.watched, rows[1]!.poll, rows[1]!.pipelines[0]!.note], [false, 'not watched', 'not watched']);
  // before its first poll
  assert.equal(rowsOf({ offered: [PERC], watcher: watching([{ dir: PERC, pipelines: null }]) })[0]!.poll, 'first poll…');
  // not watching: no notes and no poll line
  const off = rowsOf({ offered: [PERC] })[0]!;
  assert.deepEqual([off.poll, off.pipelines.map((p) => p.note)], [null, ['', '', '']]);
});

test('watchRows puts each active run under its trigger\'s pipeline and repo, finished and manual runs left out', () => {
  const base = readable('t22');
  const run = (id: string, o: Partial<Readable>) => ({ ...base, id, ...o }) as RunStatusJson;
  const createdAt = '2026-11-28T10:02:00.000Z';
  const rs = [
    run('t62-a', { ticket: { ref: 'o/r#62', number: 62 }, pipeline: 'triage', repo: PERC, trigger: { kind: 'label', detail: 'triage' }, createdAt, currentStep: 'groom' }),
    run('t63-done', { pipeline: 'triage', repo: PERC, trigger: { kind: 'label', detail: 'triage' }, status: 'completed', attention: undefined }),
    run('t64-manual', { pipeline: 'triage', repo: PERC, trigger: null }),
    run('t65-api', { pipeline: 'triage', repo: API, trigger: { kind: 'label', detail: 'triage' } }),
    run('t66-nostep', { ticket: { ref: 'o/r#66', number: 66 }, pipeline: 'nightly', repo: PERC, trigger: { kind: 'schedule', detail: '0 6 * * 1-5' }, createdAt, currentStep: undefined, attention: undefined }),
  ];
  const w = watching([{ dir: PERC, pipelines: null }]);
  const rows = rowsOf({ offered: [PERC], watcher: w, ticks: { [repoKey(PERC)]: ['triage', 'nightly', 'review-pr'] }, runs: rs });
  assert.equal(needsYou(rs[0]!), true);
  assert.deepEqual(rows[0]!.pipelines[0]!.runs, [{ id: 't62-a', text: `#62 groom · needs you ${clock(createdAt)}`, needs: true }]);
  assert.deepEqual(rows[0]!.pipelines[1]!.runs, [{ id: 't66-nostep', text: `#66 ${clock(createdAt)}`, needs: false }]);
  assert.deepEqual(rows[0]!.pipelines[2]!.runs, []);
});

test('watchRows shows a schedule with its next time', () => {
  assert.deepEqual(rowsOf({ offered: [PERC] })[0]!.pipelines[1]!.triggers, ['weekdays at 06:00 Europe/London · next Mon 30 Nov 06:00']);
});

test('watchArgv drops remembered ticks of pipelines no longer listed, and returns null with nothing ticked', () => {
  const rows = rowsOf({});
  const ticks = { [repoKey(PERC)]: ['gone', 'triage', 'nightly'], [repoKey(API)]: ['fix-ci'], [repoKey('/elsewhere')]: ['x'] };
  assert.deepEqual(watchArgv(rows, ticks), ['watch', '--repo', PERC, '--pipeline', 'triage', '--pipeline', 'nightly', '--repo', API, '--pipeline', 'fix-ci']);
  assert.equal(tickCount(rows, ticks), 3);
  assert.equal(watchArgv(rows, {}), null);
  assert.equal(watchArgv(rows, { [repoKey(PERC)]: ['gone'] }), null);
});

test('startLabel counts in the singular and plural', () => {
  assert.equal(startLabel(3), '▶ Start (3 pipelines)');
  assert.equal(startLabel(1), '▶ Start (1 pipeline)');
  assert.equal(startLabel(0), '▶ Start');
});

test('watchBanner lists tick changes in row order', () => {
  const w = watching([
    { dir: PERC, pipelines: ['triage'] },
    { dir: API, pipelines: null },
  ]);
  const ticks = { [repoKey(PERC)]: ['triage', 'review-pr'] };
  const rows = rowsOf({ offered: [PERC, API], watcher: w, ticks });
  assert.deepEqual(watchBanner(rows, w, [repoKey(PERC), repoKey(API)]), {
    changes: 'Ticks changed: +review-pr in percolator, −fix-ci in api',
    fresh: [],
  });
  assert.deepEqual(watchBanner(rows, NOT_WATCHING, null), { changes: null, fresh: [] });
});

test('watchBanner names a new unwatched, unticked repo outside the baseline', () => {
  const w = watching([{ dir: PERC, pipelines: null }]);
  const all = { [repoKey(PERC)]: ['triage', 'nightly', 'review-pr'] };
  const base = [repoKey(PERC), repoKey(API)];
  const rows = rowsOf({ offered: [PERC, API, WEB], watcher: w, ticks: all });
  assert.deepEqual(watchBanner(rows, w, base), { changes: null, fresh: ['web has triggers but is not watched · tick it to watch it'] });
  const ticked = rowsOf({ offered: [PERC, API, WEB], watcher: w, ticks: { ...all, [repoKey(WEB)]: ['review-pr'] } });
  assert.deepEqual(watchBanner(ticked, w, base), { changes: 'Ticks changed: +review-pr in web', fresh: [] });
  assert.deepEqual(watchBanner(rows, w, [...base, repoKey(WEB)]), { changes: null, fresh: [] });
});

for (const api of [{ ok: false, error: 'no config in api' }, 'loading'] as const) {
  test(`a watched repo whose listing is ${api === 'loading' ? 'still loading' : 'one that failed'} keeps its ticked pipelines in Start and Restart`, () => {
    const w = watching([
      { dir: PERC, pipelines: ['triage'] },
      { dir: API, pipelines: ['fix-ci'] },
    ]);
    const ticks = { [repoKey(PERC)]: ['triage', 'review-pr'], [repoKey(API)]: ['fix-ci'] };
    const rows = rowsOf({ offered: [PERC, API], lists: { ...LISTS, [repoKey(API)]: api }, watcher: w, ticks });
    assert.deepEqual(watchArgv(rows, ticks), ['watch', '--repo', PERC, '--pipeline', 'triage', '--pipeline', 'review-pr', '--repo', API, '--pipeline', 'fix-ci']);
    assert.equal(tickCount(rows, ticks), 3);
    assert.deepEqual(watchBanner(rows, w, [repoKey(PERC), repoKey(API)]), { changes: 'Ticks changed: +review-pr in percolator', fresh: [] });
  });
}

test('a watched repo whose listing failed and has no ticks is named in the banner, as Restart drops it', () => {
  const w = watching([
    { dir: PERC, pipelines: ['triage'] },
    { dir: API, pipelines: null },
  ]);
  const ticks = { [repoKey(PERC)]: ['triage', 'review-pr'] };
  const rows = rowsOf({ offered: [PERC, API], lists: { ...LISTS, [repoKey(API)]: { ok: false, error: 'no config in api' } }, watcher: w, ticks });
  assert.deepEqual(watchArgv(rows, ticks), ['watch', '--repo', PERC, '--pipeline', 'triage', '--pipeline', 'review-pr']);
  assert.deepEqual(watchBanner(rows, w, [repoKey(PERC), repoKey(API)]), {
    changes: 'Ticks changed: +review-pr in percolator, −api (its pipelines could not be listed)',
    fresh: [],
  });
});

test('watchBanner names a watched pipeline the listing no longer has with triggers, as Restart drops it', () => {
  const w = watching([{ dir: PERC, pipelines: ['triage', 'old'] }]);
  const ticks = { [repoKey(PERC)]: ['triage', 'old'] };
  const rows = rowsOf({ offered: [PERC], watcher: w, ticks });
  assert.deepEqual(rows[0]!.gone, ['old']);
  assert.deepEqual(watchArgv(rows, ticks), ['watch', '--repo', PERC, '--pipeline', 'triage']);
  assert.deepEqual(watchBanner(rows, w, [repoKey(PERC)]), { changes: 'Ticks changed: −old in percolator (not listed with triggers)', fresh: [] });
  // a repo that is not listed keeps its ticks, so nothing is gone
  const loading = rowsOf({ offered: [PERC], lists: { [repoKey(PERC)]: 'loading' }, watcher: w, ticks });
  assert.deepEqual(loading[0]!.gone, []);
  assert.deepEqual(watchBanner(loading, w, [repoKey(PERC)]), { changes: null, fresh: [] });
});

test('nextDue is true once a shown next time has passed', () => {
  assert.equal(nextDue(LISTS, Date.parse('2026-11-30T05:59:59Z')), false);
  assert.equal(nextDue(LISTS, Date.parse('2026-11-30T06:00:00Z')), true);
  assert.equal(nextDue({ x: 'loading', y: { ok: false, error: 'e' } }, Date.parse('2030-01-01T00:00:00Z')), false);
});

// ---- the Config tab's plain words

test('layerColor colours layers in order, core and unknown sources dim', () => {
  const layers = [{ source: 'core' }, { source: 'profile:base' }, { source: 'ground:policy/graph.yaml@local' }, { source: 'profile:work' }, { source: 'repo:.percolator/percolator.yaml' }];
  assert.deepEqual(
    layers.map((l) => layerColor(layers, l.source)),
    ['dim', 'ansi4', 'ansi6', 'ansi5', 'ansi3'],
  );
  assert.equal(layerColor(layers, 'config'), 'dim');
  const six = [...layers, { source: 'a' }, { source: 'b' }];
  assert.deepEqual([layerColor(six, 'a'), layerColor(six, 'b')], ['ansi2', 'ansi4']);
});

test('builtinWords names every builtin in plain words', () => {
  const words: Record<string, string> = {
    'github.intake': 'GitHub intake',
    'github.open_pr': 'Open a pull request',
    'github.comment': 'Post a comment',
    'github.open_issues': 'Open issues',
    'percolator.report': 'Write a report',
    'github.release': 'Publish a release',
    'github.pr_review': 'Review the pull request',
    'github.private_fork_pr': 'Open a private fork pull request',
    'stack.promote': 'Mark the stacked pull request ready',
    'github.pr_comment': 'Comment on the pull request',
    'percolator.route_rules': 'Route by label',
    'percolator.route': 'Hand off to the picked pipeline',
    'percolator.fan_out': 'Fan out into slices',
    'percolator.seed': 'Seed the slices',
  };
  for (const [name, text] of Object.entries(words)) assert.equal(builtinWords(name), text);
  assert.equal(builtinWords('x.y'), 'builtin x.y');
});

test('nodeWho says who runs a node in plain words', () => {
  assert.deepEqual(nodeWho({ agent: 'claude', model: 'opus', effort: 'high' }), { who: 'Claude · opus · high effort', detail: null });
  assert.deepEqual(nodeWho({ agent: 'claude', max_rounds: 3 }), { who: 'Claude · up to 3 rounds', detail: null });
  assert.deepEqual(nodeWho({ agent: 'codex', prompt: { from: 'policy', file: 'graph.yaml' } }), { who: 'Codex', detail: 'prompt from policy · graph.yaml' });
  assert.deepEqual(nodeWho({ agent: 'claude', prompt: { file: 'prompts/groom.md' } }), { who: 'Claude', detail: 'prompt groom.md' });
  assert.deepEqual(nodeWho({ agent: 'claude', prompt: 'Groom it.' }), { who: 'Claude', detail: 'Groom it.' });
  assert.deepEqual(nodeWho({ command: ['pnpm', 'lint'], after: 'implement' }), { who: 'pnpm lint', detail: null });
  assert.deepEqual(nodeWho({ kind: 'gate', after: 'groom' }), { who: 'Approval gate', detail: null });
  assert.deepEqual(nodeWho({ builtin: 'github.open_pr' }), { who: 'Open a pull request', detail: null });
  assert.deepEqual(nodeWho([{ builtin: 'github.intake' }, { agent: 'claude' }]), { who: 'GitHub intake → Claude', detail: null });
});

test('guardWords reads a guard aloud', () => {
  assert.equal(guardWords({ output: 'risk', is: 'high' }), 'output risk is high');
  assert.equal(guardWords({ input: 'mode', is: 'pr' }), 'input mode is pr');
  assert.equal(guardWords({ output: 'k', in: ['a', 'b', 'c'] }), 'output k is a, b or c');
  assert.equal(guardWords({ output: 'n', lt: 3 }), 'output n is under 3');
  assert.equal(guardWords({ output: 'n', lte: 3 }), 'output n is at most 3');
  assert.equal(guardWords({ output: 'n', gt: 3 }), 'output n is over 3');
  assert.equal(guardWords({ output: 'n', gte: 3 }), 'output n is at least 3');
  assert.equal(guardWords({ not: { output: 'risk', is: 'high' } }), 'not (output risk is high)');
});

test('settingWords says exit, ticket and inputs plainly', () => {
  const exits: Record<string, string> = {
    pr: 'ends with a pull request',
    comment: 'ends with a comment',
    issue: 'ends with issues',
    none: 'ends without output',
    release: 'ends with a release',
    pr_review: 'ends with a pull request review',
    private_fork_pr: 'ends with a private fork pull request',
    stack_promote: 'ends by promoting a stacked pull request',
    pr_comment: 'ends with a comment on a pull request',
  };
  for (const [k, text] of Object.entries(exits)) assert.equal(settingWords('exit', k), text);
  assert.equal(settingWords('ticket', 'required'), 'needs a ticket');
  assert.equal(settingWords('ticket', 'optional'), 'ticket optional');
  assert.equal(settingWords('ticket', 'none'), 'no ticket');
  assert.equal(settingWords('inputs', {}), 'no inputs');
  assert.equal(settingWords('inputs', undefined), 'no inputs');
  assert.equal(settingWords('inputs', { mode: { default: 'pr' }, scope: {} }), 'inputs: mode, scope');
});

test('yamlish writes nested values as indented lines', () => {
  assert.equal(yamlish({ agent: 'codex', prompt: { from: 'policy', file: 'graph.yaml' } }), 'agent: codex\nprompt:\n  from: policy\n  file: graph.yaml');
  assert.equal(yamlish({ command: ['pnpm', 'lint'], n: 3 }), 'command:\n  - pnpm\n  - lint\nn: 3');
  assert.equal(yamlish(['a', 'b']), '- a\n- b');
  assert.equal(yamlish({}), '{}');
  assert.equal(yamlish(true), 'true');
});

// ---- the Config tab's flow (configFlow)

const CONFIG_FIXTURE = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../../herdr/fixtures/config.json'), 'utf8')) as ConfigShowJson;
const flowView = (pipeline: string, values: unknown[]) =>
  ({ ...CONFIG_FIXTURE, pipelines: [pipeline], values: values.map((v) => cfgValue({ pipeline, source: 'profile:work', line: 1, ...(v as object) })) }) as ConfigShowJson;
const SHOW_ALL = { changedOnly: false };

test('configFlow draws feature as six stages with the gate and hooks after the stage they follow', () => {
  const flow = configFlow(CONFIG_FIXTURE, 'feature', SHOW_ALL);
  assert.equal(flow.pipeline, 'feature');
  assert.equal(flow.description, null);
  assert.deepEqual(flow.stages.map((s) => s.name), ['intake', 'groom', 'plan', 'implement', 'review', 'deliver']);
  assert.deepEqual(flow.exits, []);
  const [intake, groom, , implement, review] = flow.stages;
  assert.equal(intake.who, 'GitHub intake');
  assert.equal(groom.who, 'Claude · opus');
  assert.equal(groom.detail, 'Groom the ticket into acceptance criteria.');
  assert.equal(groom.after[0].who, 'Approval gate');
  assert.equal(groom.after[0].locked, false);
  assert.deepEqual(implement.after.map((h) => h.name), ['lint', 'repo-check']);
  assert.deepEqual(implement.after.map((h) => h.color), ['ansi5', 'ansi3']);
  assert.equal(implement.after[0].who, 'pnpm lint');
  assert.equal(review.locked, true);
  assert.equal(review.lockTip, 'Locked by ground:policy');
  assert.equal(review.chip, 'ground:policy');
  assert.equal(review.color, 'ansi6');
  assert.equal(review.place, '/home/you/.percolator/policy/graph.yaml:2');
  assert.equal(review.yaml, 'agent: claude\nmax_rounds: 3\nrequired: true');
  assert.equal(review.hollow, false);
  assert.equal(review.when, null);
});

test('configFlow places hooks where they run', () => {
  const view = flowView('feature', [
    { key: 'pipelines.feature.stages', value: ['intake', 'plan', 'deliver'] },
    { key: 'bindings.plan', value: { agent: 'claude' } },
    { key: 'nodes.pre', value: { command: ['echo', 'a'], before: 'plan' } },
    { key: 'nodes.first', value: { command: ['echo', 'b'], before: 'all' } },
    { key: 'nodes.last', value: { command: ['echo', 'c'], after: 'all' } },
    { key: 'nodes.loose', value: { command: ['echo', 'd'] } },
    { key: 'nodes.guarded', value: { command: ['echo', 'e'], after: 'plan', when: { output: 'risk', is: 'high' } } },
    { key: 'nodes.unless', value: { command: ['echo', 'f'], after: 'plan', when: { not: { input: 'mode', is: 'pr' } } } },
  ]);
  const flow = configFlow(view, 'feature', SHOW_ALL);
  const plan = flow.stages.find((s) => s.name === 'plan')!;
  assert.deepEqual(plan.before.map((h) => h.name), ['pre']);
  assert.deepEqual(plan.after.map((h) => h.name), ['guarded', 'unless']);
  assert.equal(plan.after[0].when, 'only if output risk is high');
  assert.equal(plan.after[0].hollow, true);
  assert.equal(plan.after[1].when, 'unless input mode is pr');
  assert.deepEqual(flow.start.map((h) => h.name), ['first']);
  assert.deepEqual(flow.end.map((h) => h.name), ['last']);
  const nodes = flow.folds.find((f) => f.title === 'Nodes')!;
  assert.deepEqual(nodes.rows.map((r) => r.name), ['loose']);
});

test('configFlow falls back to binding order', () => {
  const view = flowView('p', [
    { key: 'pipelines.p.bindings.intake', value: { builtin: 'github.intake' } },
    { key: 'pipelines.p.bindings.work', value: { agent: 'claude' } },
    { key: 'pipelines.p.bindings.deliver', value: { builtin: 'github.open_pr' } },
  ]);
  assert.deepEqual(configFlow(view, 'p', SHOW_ALL).stages.map((s) => s.name), ['intake', 'work', 'deliver']);
});

test('configFlow shows an unbound stage as not bound', () => {
  const view = flowView('p', [{ key: 'pipelines.p.stages', value: ['intake', 'work'] }, { key: 'pipelines.p.bindings.intake', value: { builtin: 'github.intake' } }]);
  const work = configFlow(view, 'p', SHOW_ALL).stages[1];
  assert.equal(work.name, 'work');
  assert.equal(work.who, 'not bound');
  assert.equal(work.color, 'dim');
  assert.equal(work.locked, false);
});

test('configFlow branches guarded exits', () => {
  const view = flowView('p', [
    { key: 'pipelines.p.stages', value: ['intake', 'work', 'ship-pr', 'ship-comment'] },
    { key: 'pipelines.p.bindings.intake', value: { builtin: 'github.intake' } },
    { key: 'pipelines.p.bindings.work', value: { agent: 'claude' } },
    { key: 'pipelines.p.bindings.ship-pr', value: { builtin: 'github.open_pr', when: { input: 'mode', is: 'pr' } } },
    { key: 'pipelines.p.bindings.ship-comment', value: { builtin: 'github.comment' } },
  ]);
  const flow = configFlow(view, 'p', SHOW_ALL);
  assert.deepEqual(flow.stages.map((s) => s.name), ['intake', 'work']);
  assert.deepEqual(flow.exits.map((s) => s.name), ['ship-pr', 'ship-comment']);
  assert.equal(flow.exits[0].when, 'if input mode is pr');
  assert.equal(flow.exits[0].hollow, true);
  assert.equal(flow.exits[0].who, 'Open a pull request');
  assert.equal(flow.exits[1].when, 'otherwise');
  assert.equal(flow.exits[1].hollow, false);
});

test('configFlow puts the stack.promote and github.pr_comment exits in the exit tail', () => {
  const view = flowView('p', [
    { key: 'pipelines.p.stages', value: ['intake', 'work', 'promote', 'say'] },
    { key: 'pipelines.p.bindings.intake', value: { builtin: 'github.intake' } },
    { key: 'pipelines.p.bindings.work', value: { agent: 'claude' } },
    { key: 'pipelines.p.bindings.promote', value: { builtin: 'stack.promote', when: { input: 'mode', is: 'promote' } } },
    { key: 'pipelines.p.bindings.say', value: { builtin: 'github.pr_comment' } },
  ]);
  const flow = configFlow(view, 'p', SHOW_ALL);
  assert.deepEqual(flow.stages.map((s) => s.name), ['intake', 'work']);
  assert.deepEqual(flow.exits.map((s) => [s.name, s.who]), [['promote', 'Mark the stacked pull request ready'], ['say', 'Comment on the pull request']]);
});

test('configFlow ends a router with route', () => {
  const view = flowView('triage', [
    { key: 'pipelines.triage.router', value: true },
    { key: 'pipelines.triage.stages', value: ['intake'] },
    { key: 'pipelines.triage.bindings.intake', value: { builtin: 'github.intake' } },
  ]);
  const flow = configFlow(view, 'triage', SHOW_ALL);
  assert.deepEqual(flow.stages.map((s) => s.name), ['intake', 'route']);
  assert.equal(flow.stages[1].who, 'Hand off to the picked pipeline');
  assert.equal(flow.stages[1].note, 'picks a pipeline and starts it');
  assert.equal(flow.folds.find((f) => f.title === 'Settings')!.rows[0].who, 'true');
});

test('configFlow marks the fan-out stage', () => {
  const view = flowView('big', [
    { key: 'pipelines.big.stages', value: ['intake', 'slice', 'deliver'] },
    { key: 'pipelines.big.fan_out', value: { stage: 'slice', from: 'slices' } },
    { key: 'pipelines.big.bindings.slice', value: { agent: 'claude' } },
  ]);
  const flow = configFlow(view, 'big', SHOW_ALL);
  assert.equal(flow.stages.find((s) => s.name === 'slice')!.note, 'fans out into slices; each runs on to the end');
  assert.equal(flow.stages[0].note, null);
  const settings = flow.folds.find((f) => f.title === 'Settings')!;
  assert.deepEqual(settings.rows.map((r) => [r.name, r.who]), [['stages', 'intake → slice → deliver'], ['fan_out', '{"stage":"slice","from":"slices"}']]);
});

test('configFlow puts settings, rules, mappings and the profile in folds', () => {
  const flow = configFlow(CONFIG_FIXTURE, 'bugfix', SHOW_ALL);
  assert.equal(flow.description, 'Fix a bug without grooming');
  assert.deepEqual(flow.folds.map((f) => f.title), ['Settings', 'Rules', 'Mappings', 'Profile work']);
  assert.deepEqual(flow.folds[1].rows.map((r) => r.key), ['pipelines.bugfix.rules', 'rules']);
  assert.deepEqual(flow.folds[3].rows.map((r) => r.key), ['grounds.policy', 'extends', 'match', 'trust_repo_config', 'tracker', 'runtime']);
  assert.equal(flow.folds[3].rows[0].color, 'dim');
});

test('configFlow hides core values when changedOnly', () => {
  assert.deepEqual(configFlow(CONFIG_FIXTURE, 'feature', SHOW_ALL).pills.map((p) => p.text), ['ends with a pull request', 'needs a ticket', 'no inputs']);
  assert.deepEqual(configFlow(CONFIG_FIXTURE, 'feature', { changedOnly: true }).pills, []);
  const bug = configFlow(CONFIG_FIXTURE, 'bugfix', { changedOnly: true });
  assert.deepEqual(bug.pills.map((p) => [p.text, p.key, p.source, p.color]), [
    ['ends with a pull request', 'exit', 'profile:work', 'ansi5'],
    ['ticket optional', 'ticket', 'profile:work', 'ansi5'],
  ]);
  const core = bug.stages.find((s) => s.name === 'deliver')!;
  assert.equal(core.color, 'dim', 'stages show whatever changedOnly says');
  const folded = configFlow(CONFIG_FIXTURE, 'bugfix', { changedOnly: true }).folds.find((f) => f.title === 'Rules')!;
  assert.equal(folded.rows.length, 2);
});

test('configFlow legend colours the layers', () => {
  const legend = configFlow(CONFIG_FIXTURE, 'feature', SHOW_ALL).legend;
  assert.deepEqual(legend.map((l) => [l.chip, l.color]), [['core', 'dim'], ['profile:base', 'ansi4'], ['ground:policy', 'ansi6'], ['profile:work', 'ansi5'], ['repo', 'ansi3']]);
  assert.equal(legend[0].file, null);
  assert.equal(legend[2].source, 'ground:policy/graph.yaml@local');
});

test('configFlow keeps the stages value reachable as a Settings row', () => {
  const settings = configFlow(CONFIG_FIXTURE, 'bugfix', SHOW_ALL).folds.find((f) => f.title === 'Settings')!;
  const stages = settings.rows.find((r) => r.key === 'pipelines.bugfix.stages')!;
  assert.equal(stages.name, 'stages');
  assert.equal(stages.who, 'intake → fix → deliver');
  assert.equal(stages.place, '/home/you/.percolator/config.yaml:29');
});

test('configFlow hides core rows of the Nodes fold when changedOnly', () => {
  const view = flowView('p', [
    { key: 'nodes.mine', value: { command: ['echo', 'a'] } },
    { key: 'nodes.builtin', value: { command: ['echo', 'b'] }, source: 'core', file: null },
  ]);
  const names = (changedOnly: boolean) => configFlow(view, 'p', { changedOnly }).folds.find((f) => f.title === 'Nodes')!.rows.map((r) => r.name);
  assert.deepEqual(names(false), ['mine', 'builtin']);
  assert.deepEqual(names(true), ['mine']);
});

test('configFlow keys an unbound stage as show.ts writes it', () => {
  const unbound = (pipeline: string, stages: string[]) =>
    configFlow(flowView(pipeline, [{ key: `pipelines.${pipeline}.stages`, value: stages }]), pipeline, SHOW_ALL).stages.map((s) => s.key);
  assert.deepEqual(unbound('p', ['intake', 'work']), ['pipelines.p.bindings.intake', 'pipelines.p.bindings.work']);
  assert.deepEqual(unbound('feature', ['intake', 'work']), ['bindings.intake', 'pipelines.feature.bindings.work']);
});

test('configFlow reads a gate with when_output as conditional', () => {
  const view = flowView('feature', [
    { key: 'pipelines.feature.stages', value: ['intake', 'plan'] },
    { key: 'nodes.ask', value: { kind: 'gate', after: 'plan', when_output: 'questions' } },
  ]);
  const gate = configFlow(view, 'feature', SHOW_ALL).stages[1].after[0];
  assert.equal(gate.who, 'Approval gate');
  assert.equal(gate.when, 'only if output questions was written');
  assert.equal(gate.hollow, true);
});

test('configFlow gives every row its own id: one rules value per layer, and the route stage and its Settings row', () => {
  const rules = configFlow(
    flowView('p', [
      { key: 'rules', value: [{ a: 1 }], pipeline: undefined, source: 'profile:base', line: 3 },
      { key: 'rules', value: [{ b: 1 }], pipeline: undefined, source: 'repo:.percolator/percolator.yaml', line: 4 },
    ]),
    'p',
    SHOW_ALL,
  ).folds.find((f) => f.title === 'Rules')!;
  assert.equal(rules.rows.length, 2);
  assert.deepEqual(rules.rows.map((r) => r.key), ['rules', 'rules']);
  assert.equal(new Set(rules.rows.map((r) => r.id)).size, 2);
  const router = configFlow(
    flowView('triage', [
      { key: 'pipelines.triage.router', value: true },
      { key: 'pipelines.triage.stages', value: ['intake'] },
      { key: 'pipelines.triage.bindings.intake', value: { builtin: 'github.intake' } },
    ]),
    'triage',
    SHOW_ALL,
  );
  const settingsRouter = router.folds.find((f) => f.title === 'Settings')!.rows.find((r) => r.key === 'pipelines.triage.router')!;
  assert.notEqual(router.stages[1].id, settingsRouter.id);
});

test('configFlow lists the pipeline description in Settings too, so its layer and file are reachable', () => {
  const settings = configFlow(CONFIG_FIXTURE, 'bugfix', SHOW_ALL).folds.find((f) => f.title === 'Settings')!;
  const d = settings.rows.find((r) => r.name === 'description')!;
  assert.equal(d.who, '"Fix a bug without grooming"');
  assert.ok(d.place !== null);
});

test('subagentBox draws an unfinished sub-agent with a muted ○ and does not count it as done', () => {
  const sub = (id: string, status: string, endedAt?: string) => ({
    id,
    name: `Sub ${id}`,
    type: '',
    depth: 1,
    status,
    startedAt: '2026-11-21T04:20:00.000Z',
    ...(endedAt !== undefined ? { endedAt } : {}),
    log: `${T16_SUBS}agent-${id}.jsonl`,
  });
  const run = withLive({ id: 's', log: T16_LOG, earlier: [], subagents: [sub('a1', 'done', '2026-11-21T04:21:00.000Z'), sub('a2', 'unfinished')] });
  assert.deepEqual(subagentBox(run, Date.parse('2026-11-21T04:30:00.000Z'), false), {
    label: 'Sub-agents · 1 of 2 done',
    log: T16_LOG,
    rows: [
      { id: 'a1', mark: '✓', tone: 'done', name: 'Sub a1', depth: 1, time: '1m' },
      { id: 'a2', mark: '○', tone: 'dim', name: 'Sub a2', depth: 1, time: 'unfinished' },
    ],
    earlier: 0,
    fold: null,
  });
  assert.equal(subagentBox(run, 0, true)?.fold, null, 'open, but nothing to fold back');
});

// ── the card: gate findings, findings at the cap, questions (#96) ──

const F2_TEXT = [
  '## F2 Rename the flag',
  '',
  'Author: @alice',
  'Comment: https://github.com/o/r/pull/9#discussion_r11',
  'Location: src/a.ts:3',
  '',
  '### Reply if fixed',
  'Renamed in {commit}.',
  '### Reply if declined',
  'Keeping it: the flag is public.',
].join('\n');
const GATE_ITEMS = [
  { text: '## F1 Plan skips the migration [agree]\n\nwhy', label: 'F1 Plan skips the migration', tag: 'agree' as const, ticked: true },
  {
    text: F2_TEXT,
    label: 'F2 Rename the flag',
    ticked: false,
    author: 'alice',
    link: 'https://github.com/o/r/pull/9#discussion_r11',
    location: 'src/a.ts:3',
    reply: { fixed: 'Renamed in {commit}.', declined: 'Keeping it: the flag is public.', text: 'Keeping it: the flag is public.', post: true },
  },
  { text: '## F3 Typo in the plan [disagree]', label: 'F3 Typo in the plan', tag: 'disagree' as const, ticked: false },
  {
    text: '## F4 Split the module\n\nAuthor: @bob\nComment: https://github.com/o/r/pull/9#discussion_r12\n\n### Reply if fixed\nSplit.\n### Reply if declined\nLater.',
    label: 'F4 Split the module',
    ticked: false,
    author: 'bob',
    link: 'https://github.com/o/r/pull/9#discussion_r12',
    reply: { fixed: 'Split.', declined: 'Later.', text: 'Later.', post: true },
  },
];
const TABS = [
  { label: 'plan.md', path: 'steps/plan/1/outputs/plan.md', file: '/runs/x/steps/plan/1/outputs/plan.md' },
  { label: 'pr_diff.md', path: 'pr_diff.md', missing: true as const },
];

/** t24 waiting at a findings gate `approve-plan` instead of its cap. */
function gateRun(asked: Partial<NonNullable<NonNullable<Readable['attention']>['asked']>> = {}): Readable {
  const run = JSON.parse(JSON.stringify(readable('t24'))) as Readable;
  run.attention = {
    kind: 'gate-findings',
    since: '2026-11-21T00:00:00.000Z',
    message: 'tick the findings of plan-advice to send back to plan',
    actions: ['answer', 'reject'],
    asked: { step: 'approve-plan', attempt: 2, items: GATE_ITEMS, tabs: TABS, ticked: 'back', backTo: 'plan', ...asked },
  };
  return run;
}

/** t25 with a recommendation on its first question. */
function questionsRun(): Readable {
  const run = JSON.parse(JSON.stringify(readable('t25'))) as Readable;
  run.attention!.asked!.items[0]!.recommendation = 'Refuse it';
  run.attention!.asked!.tabs = TABS;
  return run;
}

test('a findings gate reads "Your turn · <gate> findings at gate" and is tagged FINDINGS', () => {
  assert.deepEqual(rowState(gateRun()), { tone: 'blocked', text: 'Your turn · approve-plan findings at gate' });
  assert.equal(attentionTag('gate-findings'), 'FINDINGS');
});

test("every action a findings gate offers has an ACTIONS entry", () => {
  for (const a of gateRun().attention!.actions) assert.ok(Object.hasOwn(ACTIONS, a), a);
});

test('askOf gives a findings gate its items with tag, tick, PR fields and reply, and where ticked items go', () => {
  const ask = askOf(gateRun())!;
  assert.equal(ask.kind, 'gate-findings');
  assert.equal(ask.key, `${gateRun().id}/approve-plan/2`);
  assert.equal(ask.ticked, 'back');
  assert.equal(ask.backTo, 'plan');
  assert.deepEqual(
    ask.items.map((i) => [i.n, i.label, i.tag ?? null, i.ticked ?? null]),
    [
      [1, 'F1 Plan skips the migration', 'agree', true],
      [2, 'F2 Rename the flag', null, false],
      [3, 'F3 Typo in the plan', 'disagree', false],
      [4, 'F4 Split the module', null, false],
    ],
  );
  const f2 = ask.items[1]!;
  assert.deepEqual([f2.author, f2.link, f2.location], ['alice', 'https://github.com/o/r/pull/9#discussion_r11', 'src/a.ts:3']);
  assert.deepEqual(f2.reply, GATE_ITEMS[1]!.reply);
  assert.equal(askOf(questionsRun())!.items[0]!.recommendation, 'Refuse it');
});

test('a plain gate asks nothing in a form, even with tabs to read', () => {
  const run = JSON.parse(JSON.stringify(readable('t2'))) as Readable;
  run.attention!.asked = { step: 'approve-groom', attempt: 1, items: [], tabs: TABS };
  assert.equal(askOf(run), null);
});

test('initialForm starts [agree] and pre-set items ticked, with pre-set notes and each reply as its draft', () => {
  const form = initialForm(askOf(gateRun())!);
  assert.deepEqual(form.ticks, [true, false, false, false]);
  assert.deepEqual(form.notes, ['', '', '', '']);
  assert.deepEqual(form.expanded, [false, false, false, false]);
  assert.deepEqual(form.replies, [
    null,
    { text: 'Keeping it: the flag is public.', post: true, edited: false },
    null,
    { text: 'Later.', post: true, edited: false },
  ]);
  assert.equal(form.inputs, undefined);
  assert.equal(form.na, undefined);
});

test('initialForm takes the pre-set over the tag: an [agree] item pre-set unticked, a pre-set tick, an edited reply', () => {
  const items = structuredClone(GATE_ITEMS);
  items[0]!.ticked = false;
  items[2]!.ticked = true;
  items[3]!.reply = { ...items[3]!.reply!, text: 'Next release.', post: false };
  const form = initialForm(askOf(gateRun({ items }))!);
  assert.deepEqual(form.ticks, [false, false, true, false]);
  assert.deepEqual(form.notes, ['', '', '', '']);
  assert.deepEqual(form.replies[3], { text: 'Next release.', post: false, edited: true });
});

test('initialForm at the cap starts an [agree] finding ticked even when perc sends no tick', () => {
  const run = JSON.parse(JSON.stringify(readable('t24'))) as Readable;
  run.attention!.asked!.items = [{ text: '## A [agree]', label: 'A', tag: 'agree' }, { text: '## B', label: 'B' }];
  assert.deepEqual(initialForm(askOf(run)!).ticks, [true, false]);
});

test('initialForm for questions: every answer empty, none N/A', () => {
  const form = initialForm(askOf(questionsRun())!);
  assert.deepEqual(form.inputs, ['', '']);
  assert.deepEqual(form.na, [false, false]);
  assert.deepEqual(form.ticks, [false, false]);
});

test('replyFor switches an unedited reply to the draft of its tick state, keeps an edited one, and its post tick', () => {
  const ask = askOf(gateRun())!;
  const form = initialForm(ask);
  const f2 = ask.items[1]!;
  assert.deepEqual(replyFor(f2, true, form), { text: 'Renamed in {commit}.', post: true, edited: false });
  assert.deepEqual(replyFor(f2, false, form), { text: 'Keeping it: the flag is public.', post: true, edited: false });
  const edited = { ...form, replies: form.replies.map((r, i) => (i === 1 ? { text: 'My words', post: false, edited: true } : r)) };
  assert.deepEqual(replyFor(f2, true, edited), { text: 'My words', post: false, edited: true });
  assert.equal(replyFor(ask.items[0]!, true, form), null, 'no drafted reply');
});

test('tickItem toggles a tick and switches its unedited reply', () => {
  const ask = askOf(gateRun())!;
  const form = initialForm(ask);
  const next = tickItem(ask, form, 1);
  assert.deepEqual(next.ticks, [true, true, false, false]);
  assert.deepEqual(next.replies[1], { text: 'Renamed in {commit}.', post: true, edited: false });
  assert.deepEqual(form.ticks, [true, false, false, false], 'the form it was given is unchanged');
  assert.deepEqual(tickItem(ask, next, 1).replies[1], { text: 'Keeping it: the flag is public.', post: true, edited: false });
});

test('answerArgv at a findings gate: ticks and noted items, notes, edited replies, replies not to post', () => {
  const run = gateRun();
  const form = initialForm(askOf(run)!);
  form.notes[2] = 'note';
  form.replies[1] = { text: 'text', post: true, edited: true };
  form.replies[3] = { ...form.replies[3]!, post: false };
  assert.deepEqual(answerArgv(run, form), ['answer', run.id, '--agree', '1,3', '--answer', '3=note', '--reply', '2=text', '--no-reply', '4']);
});

test('answerArgv at a findings gate always answers, even with nothing ticked; an unedited reply is left to perc', () => {
  const run = gateRun();
  const form = initialForm(askOf(run)!);
  form.ticks[0] = false;
  assert.deepEqual(answerArgv(run, form), ['answer', run.id]);
  form.replies[1] = { text: 'Keeping it: the flag is public.', post: true, edited: true };
  assert.deepEqual(answerArgv(run, form), ['answer', run.id], 'edited back to the draft: nothing to send');
});

test('answerArgv at a gate asked again sends what differs from the earlier answer perc fills in: post turned back on, a reply set back to its draft', () => {
  // the earlier answer turned F4's reply off: perc fills it in off, so turning it on must be sent
  const off = structuredClone(GATE_ITEMS);
  off[3]!.reply = { ...off[3]!.reply!, post: false };
  const run = gateRun({ items: off });
  const form = initialForm(askOf(run)!);
  form.replies[3] = { ...form.replies[3]!, post: true };
  assert.deepEqual(answerArgv(run, form), ['answer', run.id, '--agree', '1', '--reply', '4=Later.']);
  // the earlier answer edited F4's reply: perc fills the edit in, so setting it back to the draft must be sent
  const edited = structuredClone(GATE_ITEMS);
  edited[3]!.reply = { ...edited[3]!.reply!, text: 'Next release.' };
  const run2 = gateRun({ items: edited });
  const form2 = initialForm(askOf(run2)!);
  form2.replies[3] = { text: 'Later.', post: true, edited: true };
  assert.deepEqual(answerArgv(run2, form2), ['answer', run2.id, '--agree', '1', '--reply', '4=Later.']);
  form2.replies[3] = { text: 'Next release.', post: false, edited: true };
  assert.deepEqual(answerArgv(run2, form2), ['answer', run2.id, '--agree', '1', '--no-reply', '4']);
});

test('answerArgv refuses an empty reply that is to be posted', () => {
  const run = gateRun();
  const form = initialForm(askOf(run)!);
  form.replies[1] = { text: '  ', post: true, edited: true };
  assert.throws(() => answerArgv(run, form), { message: 'Write the reply to item 2 or untick Post reply' });
  form.replies[1] = { text: '  ', post: false, edited: true };
  assert.deepEqual(answerArgv(run, form), ['answer', run.id, '--agree', '1', '--no-reply', '2']);
});

test('answerArgv at the cap sends notes too, never replies', () => {
  const f = byId('t24');
  const form = initialForm(askOf(f)!);
  form.notes[1] = 'and the 4th';
  assert.deepEqual(answerArgv(f, form), ['answer', f.id, '--agree', '2', '--answer', '2=and the 4th']);
});

test('cardTabs: the interactive tab named for what is asked, then the outputs to read', () => {
  const raw = [
    { key: 'steps/plan/1/outputs/plan.md', label: 'plan.md', file: '/runs/x/steps/plan/1/outputs/plan.md' },
    { key: 'pr_diff.md', label: 'pr_diff.md', missing: true },
  ];
  assert.deepEqual(cardTabs(gateRun()), [{ key: 'ask', label: 'Concerns · 4' }, ...raw]);
  assert.deepEqual(cardTabs(gateRun({ ticked: 'forward', backTo: undefined }))[0], { key: 'ask', label: 'Feedback · 4' });
  assert.deepEqual(cardTabs(questionsRun()), [{ key: 'ask', label: 'Questions · 2' }, ...raw]);
  assert.deepEqual(cardTabs(byId('t24')), [
    { key: 'ask', label: 'Findings · 2' },
    { key: 'samples/findings-sections.md', label: 'findings-sections.md', file: 'samples/findings-sections.md' },
  ]);
  const plain = JSON.parse(JSON.stringify(readable('t2'))) as Readable;
  plain.attention!.asked = { step: 'approve-groom', attempt: 1, items: [], tabs: TABS };
  assert.deepEqual(cardTabs(plain), raw, 'a plain gate: only the outputs');
  assert.deepEqual(cardTabs(byId('t2')), [], 'a gate without show has no card');
  assert.deepEqual(cardTabs(byId('t12')), []);
});

test('cardButtons at a findings gate (ticked back): send the ticked (and noted) back, approve as is, reject', () => {
  const run = gateRun();
  const form = initialForm(askOf(run)!);
  form.notes[2] = 'n';
  assert.deepEqual(cardButtons(run, form), [
    { action: 'answer', label: 'Send 2 back to plan' },
    { action: 'answer', label: 'Approve as is', none: true },
    { action: 'reject', label: 'Reject…' },
  ]);
  form.ticks[0] = false;
  form.notes[2] = '';
  assert.deepEqual(cardButtons(run, form)[0], { action: 'answer', label: 'Send 0 back to plan', disabled: true });
  assert.equal(cardButtons(gateRun({ backTo: undefined }), initialForm(askOf(run)!))[0]!.label, 'Send 1 back');
});

test('a noted-back forward gate: the button says a note sends the answer back to its stage; the form starts without notes', () => {
  // an earlier perc wrote a pre-set note; the redo since then answered it
  const items = [{ ...GATE_ITEMS[0]!, note: 'old note' }, ...GATE_ITEMS.slice(1)];
  const run = gateRun({ ticked: 'forward', noted: 'back', backTo: 'plan', items });
  const ask = askOf(run)!;
  assert.deepEqual([ask.ticked, ask.noted, ask.backTo], ['forward', 'back', 'plan']);
  const form = initialForm(ask);
  assert.deepEqual(form.notes, ['', '', '', '']);
  assert.equal(cardButtons(run, form)[0]!.label, 'Apply 1', 'no note: the ticked items go on');
  const noted = setNote(ask, form, 2, 'redo this one');
  assert.deepEqual(cardButtons(run, noted).slice(0, 2), [
    { action: 'answer', label: 'Send 2 back to plan' },
    { action: 'answer', label: 'Apply none', none: true },
  ]);
  const fwd = gateRun({ ticked: 'forward', noted: 'forward', backTo: undefined });
  assert.equal(cardButtons(fwd, setNote(askOf(fwd)!, initialForm(askOf(fwd)!), 2, 'n'))[0]!.label, 'Apply 2', 'noted: forward: a note goes on');
});

test('cardButtons at a forward gate, at the cap, on questions and at a plain gate', () => {
  const fwd = gateRun({ ticked: 'forward', backTo: undefined });
  assert.deepEqual(cardButtons(fwd, initialForm(askOf(fwd)!)), [
    { action: 'answer', label: 'Apply 1' },
    { action: 'answer', label: 'Apply none', none: true },
    { action: 'reject', label: 'Reject…' },
  ]);
  const cap = byId('t24');
  const capForm = initialForm(askOf(cap)!);
  capForm.ticks[0] = true;
  assert.deepEqual(cardButtons(cap, capForm), [
    { action: 'answer', label: 'One more round for 1' },
    { action: 'answer', label: 'Deliver as is', none: true },
  ]);
  const q = questionsRun();
  assert.deepEqual(cardButtons(q, initialForm(askOf(q)!)), [
    { action: 'agree-all', label: 'Agree to all recommended' },
    { action: 'answer', label: 'Submit' },
  ]);
  const t25 = byId('t25');
  assert.deepEqual(cardButtons(t25, initialForm(askOf(t25)!))[0], { action: 'agree-all', label: 'Agree to all recommended', disabled: true });
  const plain = JSON.parse(JSON.stringify(readable('t2'))) as Readable;
  plain.attention!.asked = { step: 'approve-groom', attempt: 1, items: [], tabs: TABS };
  assert.deepEqual(cardButtons(plain, null), [
    { action: 'approve', label: 'Approve' },
    { action: 'reject', label: 'Reject…' },
  ]);
});

test('cardItems draws each finding: tick, tag and its tone, note, expanded, who and where, and its reply', () => {
  const ask = askOf(gateRun())!;
  const form = initialForm(ask);
  form.notes[2] = 'not a typo';
  form.expanded[0] = true;
  const rows = cardItems(ask, form) as CardFinding[];
  assert.deepEqual(rows[0], {
    n: 1,
    label: 'F1 Plan skips the migration',
    text: GATE_ITEMS[0]!.text,
    tag: { label: 'agree', tone: 'done' },
    ticked: true,
    note: '',
    expanded: true,
    meta: '',
    reply: null,
  });
  assert.deepEqual(rows[1], {
    n: 2,
    label: 'F2 Rename the flag',
    text: F2_TEXT,
    tag: null,
    ticked: false,
    note: '',
    expanded: false,
    meta: '@alice · src/a.ts:3',
    link: 'https://github.com/o/r/pull/9#discussion_r11',
    reply: { text: 'Keeping it: the flag is public.', post: true, switchable: true },
  });
  assert.deepEqual([rows[2]!.tag, rows[2]!.note], [{ label: 'disagree', tone: 'blocked' }, 'not a typo']);
  assert.equal(rows[3]!.meta, '@bob');
  const owner = structuredClone(GATE_ITEMS);
  owner[2]!.tag = 'owner' as never;
  assert.deepEqual((cardItems(askOf(gateRun({ items: owner }))!, form) as CardFinding[])[2]!.tag, { label: 'owner', tone: 'accent' });
});

test("cardItems shows a bot's or a CI item's Post reply off and not switchable (R19)", () => {
  const items = structuredClone(GATE_ITEMS);
  items[1]!.author = 'github-actions[bot]';
  delete (items[3] as { link?: string }).link;
  const ask = askOf(gateRun({ items }))!;
  const rows = cardItems(ask, initialForm(ask)) as CardFinding[];
  assert.deepEqual(rows[1]!.reply, { text: 'Keeping it: the flag is public.', post: false, switchable: false });
  assert.deepEqual(rows[3]!.reply, { text: 'Later.', post: false, switchable: false });
  items[1]!.author = 'Renovate[BOT]';
  const upper = askOf(gateRun({ items }))!;
  assert.equal((cardItems(upper, initialForm(upper)) as CardFinding[])[1]!.reply!.switchable, false, 'whatever the case, as perc reads it');
});

test('cardItems draws each question: its text, its recommendation, N/A and expanded', () => {
  const ask = askOf(questionsRun())!;
  const form = { ...initialForm(ask), na: [false, true] };
  const rows = cardItems(ask, form);
  assert.deepEqual(rows[0], { n: 1, label: ask.items[0]!.label, text: ask.items[0]!.text, recommendation: 'Refuse it', na: false, expanded: false });
  assert.deepEqual(rows[1], { n: 2, label: ask.items[1]!.label, text: ask.items[1]!.text, na: true, expanded: false });
});

test('noneForm: nothing ticked, no notes, unedited replies switched to their declined draft', () => {
  const run = gateRun();
  const ask = askOf(run)!;
  const form = initialForm(ask);
  form.ticks[1] = true;
  form.replies[1] = replyFor(ask.items[1]!, true, form);
  form.notes[2] = 'n';
  form.replies[3] = { text: 'Mine', post: true, edited: true };
  const none = noneForm(ask, form);
  assert.deepEqual(none.ticks, [false, false, false, false]);
  assert.deepEqual(none.notes, ['', '', '', '']);
  assert.deepEqual(none.replies[1], { text: 'Keeping it: the flag is public.', post: true, edited: false });
  assert.deepEqual(answerArgv(run, none), ['answer', run.id, '--reply', '4=Mine']);
});

test('agreeAll fills each answer that has a recommendation with exactly it, and clears its N/A', () => {
  const ask = askOf(questionsRun())!;
  const form = { ...initialForm(ask), inputs: ['', 'Mine'], na: [true, false] };
  const next = agreeAll(ask, form);
  assert.deepEqual(next.inputs, ['Refuse it', 'Mine']);
  assert.deepEqual(next.na, [false, false]);
  assert.deepEqual(form.inputs, ['', 'Mine'], 'the form it was given is unchanged');
});

test('the history notes a fix with how many items were ticked', () => {
  const run = JSON.parse(JSON.stringify(readable('t8'))) as Readable;
  const at = run.timeline.find((e) => e.kind === 'attempt' && e.step === 'approve-groom')!;
  if (at.kind !== 'attempt') throw new Error('unreachable');
  at.decision = { decision: 'fix', ticked: 2, by: 'zidious' };
  assert.equal(timelineRows(run, 0).find((r) => r.key === 'approve-groom#1')!.note, '2 ticked by @zidious');
  at.decision = { decision: 'fix', ticked: 0 };
  assert.equal(timelineRows(run, 0).find((r) => r.key === 'approve-groom#1')!.note, 'None ticked');
});

test('setNote ticks the item and its unedited reply follows; clearing the note leaves the tick', () => {
  const ask = askOf(gateRun())!;
  const form = initialForm(ask);
  const noted = setNote(ask, form, 1, 'later');
  assert.deepEqual(noted.ticks, [true, true, false, false]);
  assert.deepEqual(noted.notes, ['', 'later', '', '']);
  assert.deepEqual(noted.replies[1], { text: 'Renamed in {commit}.', post: true, edited: false });
  assert.deepEqual(form.notes, ['', '', '', ''], 'the form it was given is unchanged');
  const cleared = setNote(ask, noted, 1, '');
  assert.deepEqual([cleared.ticks[1], cleared.notes[1], cleared.replies[1]!.text], [true, '', 'Renamed in {commit}.']);
});

test('a noted item stays sent when unticked: its reply stays the fixed draft, as perc posts it', () => {
  const ask = askOf(gateRun())!;
  const noted = setNote(ask, initialForm(ask), 1, 'later');
  const unticked = tickItem(ask, noted, 1);
  assert.equal(unticked.ticks[1], false);
  assert.deepEqual(unticked.replies[1], { text: 'Renamed in {commit}.', post: true, edited: false });
});

test('cardItems shows a noted, unticked item the reply perc posts for it (the fixed draft)', () => {
  const ask = askOf(gateRun())!;
  const form = initialForm(ask);
  form.notes[1] = 'later';
  assert.equal((cardItems(ask, form) as CardFinding[])[1]!.reply!.text, 'Renamed in {commit}.');
  const run = gateRun();
  assert.deepEqual(answerArgv(run, form), ['answer', run.id, '--agree', '1,2', '--answer', '2=later']);
});

test('cardButtons without a form counts what perc pre-sets', () => {
  assert.deepEqual(cardButtons(gateRun(), null)[0], { action: 'answer', label: 'Send 1 back to plan' });
  assert.deepEqual(cardButtons(byId('t24'), null)[0], { action: 'answer', label: 'One more round for 0', disabled: true });
});

test('answerArgv refuses a run that asks nothing', () => {
  const run = byId('t2');
  assert.throws(() => answerArgv(run, initialForm(askOf(gateRun())!)), { message: `run ${run.id} asks nothing to answer; refresh the panel` });
});

test("answerArgv never asks perc to post a bot's reply, whatever the form says (R19)", () => {
  const items = structuredClone(GATE_ITEMS);
  items[1]!.author = 'github-actions[bot]';
  items[1]!.reply = { ...items[1]!.reply!, post: false };
  const run = gateRun({ items });
  const form = initialForm(askOf(run)!);
  form.replies[1] = { ...form.replies[1]!, post: true };
  assert.deepEqual(answerArgv(run, form), ['answer', run.id, '--agree', '1']);
  form.replies[1] = { ...form.replies[1]!, post: false };
  assert.deepEqual(answerArgv(run, form), ['answer', run.id, '--agree', '1'], 'off by default: nothing to turn off');
});

test('answerArgv leaves out --no-reply for an item with no draft for its tick state', () => {
  const items = structuredClone(GATE_ITEMS);
  items[3]!.reply = { fixed: 'Split.', post: true } as never;
  const run = gateRun({ items });
  const form = initialForm(askOf(run)!);
  assert.deepEqual(form.replies[3], { text: '', post: true, edited: false });
  form.replies[3] = { ...form.replies[3]!, post: false };
  assert.deepEqual(answerArgv(run, form), ['answer', run.id, '--agree', '1']);
});

test('a findings gate with no items: an empty tab, nothing to send, approve as is answers', () => {
  const run = gateRun({ items: [] });
  const ask = askOf(run)!;
  const form = initialForm(ask);
  assert.deepEqual(cardTabs(run)[0], { key: 'ask', label: 'Concerns · 0' });
  assert.deepEqual(cardButtons(run, form).slice(0, 2), [
    { action: 'answer', label: 'Send 0 back to plan', disabled: true },
    { action: 'answer', label: 'Approve as is', none: true },
  ]);
  assert.deepEqual(answerArgv(run, noneForm(ask, form)), ['answer', run.id]);
});

// ── the card's keys and focus (#96, decision 15) ──

test('cardKeyOf keys a card by run, step and attempt, as askOf does; null without one', () => {
  assert.equal(cardKeyOf(gateRun()), `${gateRun().id}/approve-plan/2`);
  assert.equal(cardKeyOf(gateRun()), askOf(gateRun())!.key);
  const plain = JSON.parse(JSON.stringify(readable('t2'))) as Readable;
  plain.attention!.asked = { step: 'approve-groom', attempt: 1, items: [], tabs: TABS };
  assert.equal(cardKeyOf(plain), `${plain.id}/approve-groom/1`, 'a plain gate with show has a card');
  assert.equal(cardKeyOf(byId('t2')), null);
  assert.equal(cardKeyOf(null), null);
});

test('cardFile is the file of the shown raw tab; null on the asking tab or a tab not written', () => {
  const run = gateRun();
  assert.equal(cardFile(run, 'steps/plan/1/outputs/plan.md'), '/runs/x/steps/plan/1/outputs/plan.md');
  assert.equal(cardFile(run, 'ask'), null);
  assert.equal(cardFile(run, 'pr_diff.md'), null);
  assert.equal(cardFile(byId('t2'), 'ask'), null);
  const plain = JSON.parse(JSON.stringify(readable('t2'))) as Readable;
  plain.attention!.asked = { step: 'approve-groom', attempt: 1, items: [], tabs: TABS };
  assert.equal(cardFile(plain, 'ask'), '/runs/x/steps/plan/1/outputs/plan.md', 'a tab that is gone shows the first');
});

test('cardKeyOp: up and down move the cursor within the items, space ticks, n notes, enter expands, escape leaves', () => {
  const run = gateRun();
  const at = (cursor: number, tab = 'ask') => ({ tab, cursor });
  assert.deepEqual(cardKeyOp('down', false, at(0), run), { op: 'cursor', i: 1 });
  assert.deepEqual(cardKeyOp('down', false, at(3), run), { op: 'cursor', i: 3 });
  assert.deepEqual(cardKeyOp('up', false, at(0), run), { op: 'cursor', i: 0 });
  assert.deepEqual(cardKeyOp('up', false, at(2), run), { op: 'cursor', i: 1 });
  assert.deepEqual(cardKeyOp('space', false, at(2), run), { op: 'tick', i: 2 });
  assert.deepEqual(cardKeyOp('n', false, at(1), run), { op: 'note', i: 1 });
  assert.deepEqual(cardKeyOp('enter', false, at(1), run), { op: 'expand', i: 1 });
  assert.deepEqual(cardKeyOp('escape', false, at(1), run), { op: 'leave' });
  assert.equal(cardKeyOp('a', false, at(1), run), null, "other keys are not the card's");
});

test('cardKeyOp: tab and right go to the next tab, shift-tab and left to the one before, round the strip', () => {
  const run = gateRun();
  const tabs = ['ask', 'steps/plan/1/outputs/plan.md', 'pr_diff.md'];
  assert.deepEqual(cardKeyOp('tab', false, { tab: 'ask', cursor: 0 }, run), { op: 'tab', key: tabs[1] });
  assert.deepEqual(cardKeyOp('right', false, { tab: tabs[1], cursor: 0 }, run), { op: 'tab', key: tabs[2] });
  assert.deepEqual(cardKeyOp('tab', false, { tab: tabs[2], cursor: 0 }, run), { op: 'tab', key: 'ask' });
  assert.deepEqual(cardKeyOp('tab', true, { tab: 'ask', cursor: 0 }, run), { op: 'tab', key: tabs[2] });
  assert.deepEqual(cardKeyOp('left', false, { tab: tabs[1], cursor: 0 }, run), { op: 'tab', key: 'ask' });
});

test('cardKeyOp: on a question space toggles N/A and n goes to its answer; on a raw tab the item keys do nothing', () => {
  const q = questionsRun();
  assert.deepEqual(cardKeyOp('space', false, { tab: 'ask', cursor: 1 }, q), { op: 'na', i: 1 });
  assert.deepEqual(cardKeyOp('n', false, { tab: 'ask', cursor: 0 }, q), { op: 'input', i: 0 });
  for (const key of ['up', 'down', 'space', 'n', 'enter']) {
    assert.deepEqual(cardKeyOp(key, false, { tab: 'steps/plan/1/outputs/plan.md', cursor: 0 }, gateRun()), { op: 'none' }, key);
  }
  const plain = JSON.parse(JSON.stringify(readable('t2'))) as Readable;
  plain.attention!.asked = { step: 'approve-groom', attempt: 1, items: [], tabs: TABS };
  assert.deepEqual(cardKeyOp('space', false, { tab: 'steps/plan/1/outputs/plan.md', cursor: 0 }, plain), { op: 'none' });
  assert.deepEqual(cardKeyOp('right', false, { tab: 'gone', cursor: 0 }, plain), { op: 'tab', key: 'pr_diff.md' }, 'a tab that is gone counts as the first');
  assert.equal(cardKeyOp('down', false, { tab: 'ask', cursor: 0 }, byId('t2')), null, 'no card: no card keys');
});

test('restoreItem puts item i back as it was in the saved form: tick, note and reply; the rest stays', () => {
  const ask = askOf(gateRun())!;
  const saved = initialForm(ask);
  let form = tickItem(ask, saved, 3);
  form = setNote(ask, form, 1, 'rename it');
  const back = restoreItem(form, saved, 1);
  assert.equal(back.ticks[1], saved.ticks[1]);
  assert.equal(back.notes[1], '');
  assert.deepEqual(back.replies[1], saved.replies[1]);
  assert.equal(back.ticks[3], true, 'another item keeps its change');
});

test("the key hints say the card's keys while it has focus, and tab card while the run has one", () => {
  const rs = runs();
  const base = '↑↓ runs · ←→ stops · ⏎ open agent · a approve · r reject · g grant / resume';
  assert.equal(keyHints(gateRun(), rs, { focused: false }), `${base} · tab card · esc close`);
  assert.equal(keyHints(gateRun(), rs, { focused: true }), '↑↓ items · space tick · n note · ⏎ expand · tab/←→ tabs · esc board');
  assert.equal(keyHints(questionsRun(), rs, { focused: true }), '↑↓ items · space N/A · n answer · ⏎ expand · tab/←→ tabs · esc board');
  const plain = JSON.parse(JSON.stringify(readable('t2'))) as Readable;
  plain.attention!.asked = { step: 'approve-groom', attempt: 1, items: [], tabs: TABS };
  assert.equal(keyHints(plain, rs, { focused: true }), 'tab/←→ tabs · esc board');
});

const STACK = 't95-20261204-042211-d6f4';
const stackParent = (over: Record<string, unknown> = {}) =>
  ({
    ...readable('t3'),
    id: STACK,
    ticket: { ref: 'o/r#95', number: 95, title: 'Stacked PRs' },
    status: 'running',
    children: [],
    stack: {
      base: 'main',
      followed: true,
      reason: null,
      anchorStage: 'deliver',
      prs: [
        { k: 1, title: 'Add the config key', branch: `percolator/${STACK}-l1`, number: 11, url: 'https://github.com/o/r/pull/11', state: 'ready', checks: 'pass', ready: true, restackDue: false, run: null },
        { k: 2, title: 'Cut the stack', branch: `percolator/${STACK}-l2`, number: 12, url: 'https://github.com/o/r/pull/12', state: 'draft', checks: 'pass', ready: false, restackDue: true, run: RESTACK },
        { k: 3, title: 'Watch the stack', branch: `percolator/${STACK}-l3`, number: 13, url: 'https://github.com/o/r/pull/13', state: 'draft', checks: null, ready: false, restackDue: false, run: null },
      ],
      pending: [{ event: 'updated', number: 12, command: 'perc run 95 --pipeline stack-restack --input pr=12' }],
      seenAt: null,
      asking: null,
    },
    ...over,
  }) as Readable;
test('visibleRuns "active" keeps a completed run while its followed stack has a PR neither merged nor closed', () => {
  const done = (prs: string[], followed = true) =>
    stackParent({
      status: 'completed',
      stack: { ...stackParent().stack, followed, prs: stackParent().stack!.prs.map((p, i) => ({ ...p, state: prs[i]! })) },
    });
  const open = done(['merged', 'draft', 'draft']);
  assert.deepEqual(visibleRuns([open], 'active'), [open]);
  assert.deepEqual(visibleRuns([done(['merged', 'merged', 'closed'])], 'active'), []);
  assert.deepEqual(visibleRuns([done(['ready', 'draft', 'draft'], false)], 'active'), []);
  assert.deepEqual(rowState(open), { tone: 'muted', text: 'Stack open' });
});

const RESTACK = 't95-20261204-050000-aa11';
const restackRun = () => ({ ...readable('t8'), id: RESTACK, ticket: { ref: 'o/r#95', number: 95 } }) as Readable;
/** The stacking parent before its stack is opened: every layer local, with its checks. */
const buildingParent = () => {
  const p = stackParent();
  const s = (p as any).stack;
  s.anchorStage = 'plan';
  s.pending = [];
  s.prs = s.prs.map((x: any, i: number) => ({ ...x, number: null, url: null, state: 'local', checks: ['pass', 'fail', null][i], ready: false, restackDue: false, run: null }));
  return p;
};

test('stackRows of an opened stack: one row per PR with its state, the ready mark and a due restack, then one per pending event', () => {
  assert.deepEqual(stackRows(stackParent()), [
    { text: 'PR 1/3 #11 Add the config key · ready · merges next', url: 'https://github.com/o/r/pull/11', run: null },
    { text: 'PR 2/3 #12 Cut the stack · draft · restack due', url: 'https://github.com/o/r/pull/12', run: RESTACK },
    { text: 'PR 3/3 #13 Watch the stack · draft', url: 'https://github.com/o/r/pull/13', run: null },
    { text: 'pending: updated #12', url: null, run: null },
  ]);
});

test('stackRows before the stack is opened: one row per layer with its checks', () => {
  assert.deepEqual(stackRows(buildingParent()), [
    { text: 'layer 1/3 Add the config key · checks ✓', url: null, run: null },
    { text: 'layer 2/3 Cut the stack · checks ✗', url: null, run: null },
    { text: 'layer 3/3 Watch the stack · checks not checked', url: null, run: null },
  ]);
});

test('stackRows is empty for a run without a stack, a null stack and an unreadable run', () => {
  assert.deepEqual(stackRows(readable('t8')), []);
  assert.deepEqual(stackRows(stackParent({ stack: null })), []);
  assert.deepEqual(stackRows({ id: 'x', status: 'unreadable', error: 'e' } as any), []);
});

test('stackAnchor is the last row of the anchor stage, the first row when there is none, and -1 without a stack', () => {
  const row = (stage: string, type = 'stage') => ({ type, step: { id: stage, stage } }) as any;
  const rows = [row('intake'), row('plan'), row('plan', 'hook'), row('implement'), row('review'), row('deliver'), row('deliver')];
  assert.equal(stackAnchor(rows, stackParent()), 6);
  assert.equal(stackAnchor(rows, buildingParent()), 1);
  assert.equal(stackAnchor(rows.slice(0, 5), stackParent()), 0);
  assert.equal(stackAnchor(rows, stackParent({ stack: null })), -1);
  assert.equal(stackAnchor(rows, readable('t8')), -1);
});

test('linkedLine counts a stacking parent from its stack: the ready PR and a due restack, or its layers before opening', () => {
  const parent = stackParent();
  assert.deepEqual(linkedLine(parent, [parent, restackRun()]), { text: '→ 3 PRs · #11 merges next · restack due', run: RESTACK });
  assert.deepEqual(linkedLine(parent, [parent]), { text: '→ 3 PRs · #11 merges next · restack due', run: null });
  const calm = stackParent();
  for (const p of (calm as any).stack.prs) p.restackDue = false;
  (calm as any).stack.prs[0].ready = false;
  assert.deepEqual(linkedLine(calm, [calm]), { text: '→ 3 PRs', run: null });
  const building = buildingParent();
  assert.deepEqual(linkedLine(building, [building]), { text: '→ 3 layers · none open', run: null });
});
