// Types for model.js, so `pnpm typecheck` covers tests/herdr/model.test.ts. The run shape is the
// `perc status --json` contract (src/run/status-json.ts).
import type { Action, RunStatusJson, StatusJson } from '../../../src/run/status-json.ts';
import type { ConfigShowJson } from '../../../src/config/show.ts';
export type { CupMove } from './status.js';
export {
  parseStatus,
  needsYou,
  newlyNeeding,
  needsCount,
  runningCount,
  readStatus,
  resolvePath,
  runLabel,
  cupLabel,
  notice,
  findNode,
  cupMoves,
  readPipelines,
  pipelinesFixture,
} from './status.js';

type Readable = Exclude<RunStatusJson, { status: 'unreadable' }>;
export type Step = Readable['steps'][number];
export type Stage = 'intake' | 'groom' | 'plan' | 'implement' | 'review' | 'deliver';
export type TimelineEntry = Readable['timeline'][number];
export type Attempt = Extract<TimelineEntry, { kind: 'attempt' }>;
export type Session = NonNullable<Attempt['session']>;
export type Subagent = Session['subagents'][number];
export type Tone = 'blocked' | 'working' | 'muted';

export declare const STAGES: readonly Stage[];
export declare function sortRuns(runs: RunStatusJson[]): RunStatusJson[];
export declare function visibleRuns(runs: RunStatusJson[], filter: 'active' | 'all'): RunStatusJson[];
export declare function rowState(run: RunStatusJson): { tone: Tone; text: string; round?: string };
export declare function outcomeOf(run: RunStatusJson): { tag: 'DELIVERED' | 'ROUTED' | 'DONE' | 'COMMENTED'; text: string; url?: string };
/** `feedback` is the reject feedback, or the picked pipeline for `pick`. */
/** `run-again` on an unreadable run: null (it has no pipeline or repo to start again). */
export declare const ACTIONS: Record<string, { label: string; style: string; key?: string }>;
export declare function actionForKey(key: string, offered: string[]): string | undefined;
export declare const ATTENTION: Record<string, { tag: string; row: (step: string | undefined, a: NonNullable<RunStatusJson['attention']>) => string; asks?: true; driver?: true }>;
export declare function actionArgv(action: Action, run: RunStatusJson, feedback?: string): string[] | null;
export declare function runAgainArgv(run: Readable): string[];
type AskedJson = NonNullable<NonNullable<Readable['attention']>['asked']>;
export type AskItem = Omit<AskedJson['items'][number], 'label'> & { n: number; label: string };
export type Ask = {
  kind: 'questions' | 'findings' | 'gate-findings';
  step: string;
  attempt: number;
  key: string;
  ticked?: 'back' | 'forward';
  noted?: 'back' | 'forward';
  backTo?: string;
  items: AskItem[];
};
export declare function itemLabel(text: string, n: number, kind: 'questions' | 'findings'): string;
export declare function askOf(run: RunStatusJson | null | undefined): Ask | null;
/** A reply's state in the form: `edited` once it differs from the draft for its tick, so a tick no longer switches it. */
export type FormReply = { text: string; post: boolean; edited: boolean };
/** A card's form, one entry per item; `inputs` and `na` for questions only. */
export type AskForm = { ticks: boolean[]; notes: string[]; replies: (FormReply | null)[]; expanded: boolean[]; inputs?: string[]; na?: boolean[] };
export declare function initialForm(ask: Ask): AskForm;
export declare function replyFor(item: AskItem, ticked: boolean, form: AskForm): FormReply | null;
export declare function tickItem(ask: Ask, form: AskForm, i: number): AskForm;
export declare function setNote(ask: Ask, form: AskForm, i: number, text: string): AskForm;
export declare function noneForm(ask: Ask, form: AskForm): AskForm;
export declare function agreeAll(ask: Ask, form: AskForm): AskForm;
/** perc answer's argv for a form; throws the reason it cannot go yet */
export declare function answerArgv(run: RunStatusJson, form: AskForm): string[];
/** An item as the card draws it (cardItems): a question's, or a finding's. */
export type CardQuestion = { n: number; label: string; text: string; recommendation?: string; na: boolean; expanded: boolean };
export type CardFinding = {
  n: number;
  label: string;
  text: string;
  tag: { label: 'agree' | 'disagree' | 'owner'; tone: 'done' | 'blocked' | 'accent' } | null;
  ticked: boolean;
  note: string;
  expanded: boolean;
  meta: string;
  link?: string;
  reply: { text: string; post: boolean; switchable: boolean } | null;
};
export type CardItem = CardQuestion | CardFinding;
export declare function cardItems(ask: Ask, form: AskForm): CardItem[];
export type CardTab = { key: string; label: string; file?: string; missing?: true };
export declare function cardTabs(run: RunStatusJson | null | undefined): CardTab[];
export type CardButton = { action: 'answer' | 'agree-all' | 'approve' | 'reject'; label: string; none?: true; disabled?: true };
export declare function cardButtons(run: RunStatusJson, form: AskForm | null): CardButton[];
export declare function cardKeyOf(run: RunStatusJson | null | undefined): string | null;
export declare function cardFile(run: RunStatusJson, tab: string): string | null;
export type CardKeyOp =
  | { op: 'cursor' | 'tick' | 'na' | 'note' | 'input' | 'expand'; i: number }
  | { op: 'tab'; key: string }
  | { op: 'leave' }
  | { op: 'none' };
export declare function cardKeyOp(key: string, shift: boolean, card: { tab: string; cursor: number }, run: RunStatusJson): CardKeyOp | null;
export declare function restoreItem(form: AskForm, saved: AskForm, i: number): AskForm;
export declare function linkedLine(run: RunStatusJson, runs: RunStatusJson[]): { text: string; run: string | null } | null;
export declare function parentLink(run: RunStatusJson, runs: RunStatusJson[]): { text: string; run: string } | null;
export declare function keyHints(run: RunStatusJson | null, runs: RunStatusJson[], card?: { focused: boolean } | null): string;
export type SliceRow = { index: number; title: string; id: string; status: RunStatusJson['status'] | 'pending'; stepLabel: string; prUrl?: string };
export declare function sliceRows(run: RunStatusJson, runs: RunStatusJson[]): SliceRow[];
export declare function fanOutRow(rows: PipeRow[]): number;
export type StackRow = { text: string; url: string | null; run: string | null };
export declare function stackRows(run: RunStatusJson): StackRow[];
export type WatcherState = { state: 'watching' | 'starting' | 'stale' | 'off'; label: string; line: string; button: 'start' | 'stop' | null };
export declare function watcherState(
  status: StatusJson,
  o?: { startedAt: number | null; now: number; live: { address: string; name?: string }[] },
): WatcherState;
/** ticked: per repoKey the ticked pipeline names, or `['*']` for a repo ticked whole while it was not listed. */
export type WatchMemory = { added: string[]; ticked: Record<string, string[]> | null; baseline: string[] | null };
export type Listing = { ok: true; data: PipelinesJson } | { ok: false; error: string } | 'loading';
export type WatchPipeline = {
  name: string;
  ticked: boolean;
  watched: boolean;
  note: '' | 'not watched' | 'after restart' | 'stops after restart';
  error: string | null;
  triggers: string[];
  runs: { id: string; text: string; needs: boolean }[] | null;
};
export type WatchRow = {
  repo: string;
  name: string;
  under: string;
  tick: 'on' | 'part' | 'off';
  watched: boolean;
  poll: string | null;
  pollError: string | null;
  error: string | null;
  /** While not listed (loading or failed): its ticks, kept as they are; null once listed. */
  held: string[] | null;
  /** Watched by name, but no longer listed with triggers: Restart drops them. */
  gone: string[];
  pipelines: WatchPipeline[];
};
export declare function readWatchMemory(stored: unknown): WatchMemory;
export declare function watchOffered(
  watcher: StatusJson['watcher'] | undefined,
  spaces: SpaceInfo[],
  tops: Record<string, string>,
  runs: RunStatusJson[],
  added: string[],
): string[];
export declare function effectiveTicks(memory: WatchMemory, watcher: StatusJson['watcher'] | undefined, lists: Record<string, Listing>): Record<string, string[]>;
export declare function toggleTick(ticks: Record<string, string[]>, repo: string, pipeline: string | null, lists: Record<string, Listing>): Record<string, string[]>;
export declare function watchRows(o: {
  offered: string[];
  lists: Record<string, Listing>;
  watcher: StatusJson['watcher'] | undefined;
  ticks: Record<string, string[]>;
  runs: RunStatusJson[];
  now?: number;
}): WatchRow[];
export declare function watchArgv(rows: WatchRow[], ticks: Record<string, string[]>): string[] | null;
export declare function tickCount(rows: WatchRow[], ticks: Record<string, string[]>): number;
export declare function startLabel(n: number): string;
export declare function watchBanner(rows: WatchRow[], watcher: StatusJson['watcher'] | undefined, baseline: string[] | null): { changes: string | null; fresh: string[] };
export declare function nextDue(lists: Record<string, Listing>, now: number): boolean;
export declare function nowTone(run: RunStatusJson): 'blocked' | 'working';
export type Loop = Readable['loops'][number];
export declare function duration(seconds: number): string;
export declare function ago(iso: string | undefined, now: number): string;
export declare function took(step: { startedAt?: string; endedAt?: string; status: string }, now: number): string;
export declare function stepTone(status: string): 'done' | 'working' | 'blocked' | 'dim' | null;
export declare function attentionTag(kind: string): string;
export declare function roundOf(loop: Loop): { n: number; max: number; taken: boolean; atCap: boolean };
export declare function stageName(step: { id: string; stage: string; exits?: string[] }): string;
export declare function roundPill(run: RunStatusJson, stepId: string): { text: string; tone: 'dim' | 'working' | 'blocked' } | null;
export declare function loopSpans(run: RunStatusJson): { id: string; from: string; to: string; tone: 'dim' | 'working' | 'blocked' }[];
export declare function canPick(step: { status: string }): boolean;
export type RowState = 'past' | 'active' | 'future' | 'failed' | 'skipped';
export type PipeRow =
  | { type: 'stage'; step: Step; gate: boolean; state: RowState; when?: string; round: { text: string; tone: string } | null; folded: Step[] }
  | { type: 'hook'; step: Step; where: 'before-all' | 'before' | 'after' | 'after-all'; gate: boolean; state: RowState; when?: string };
export declare function pipelineRows(run: RunStatusJson, o: { narrow: boolean; unfolded: string[] }): PipeRow[];
export declare function pipelineSpans(rows: PipeRow[], run: RunStatusJson): { from: number; to: number; tone: string }[];
export declare function pipelineMarks(rows: PipeRow[], stopSel: string | null): { active: number; reached: number; stripAt: number };
export declare function roundNote(run: RunStatusJson, stepId: string, now: number): string;
export declare function hookNote(run: RunStatusJson, row: { step: Step; where?: string; state?: RowState; when?: string }, now: number): string;
export declare function stageNote(run: RunStatusJson, row: { step: Step; state: RowState; when?: string }, now: number): string;
export declare function unfoldAfterPick(run: RunStatusJson, o: { narrow: boolean; unfolded: string[] }, from: string | null, to: string | null): string[];
export declare function moveStop(run: RunStatusJson, selected: string | null, dir: number, unfolded?: string[], narrow?: boolean): string | null;
export declare function moveRow(rows: RunStatusJson[], selId: string | null, dir: number): string | null;
export type RoundView = {
  attempt: Attempt;
  n: number;
  of: number;
  mark: 'running' | 'waiting' | 'latest' | null;
  prev: number | null;
  next: number | null;
};
export declare function timelineOf(run: RunStatusJson): TimelineEntry[];
export declare function stepAttempts(run: RunStatusJson, stepId: string): Attempt[];
export declare function roundView(run: RunStatusJson, stepId: string, roundSel: number | null): RoundView | null;
export type TimelineRow = {
  key: string;
  mark: string;
  tone: 'done' | 'working' | 'blocked' | 'dim' | null;
  step: string;
  round: string;
  status: string;
  started: string;
  took: string;
  note: string;
  /** the attempt's Claude session: `<n> sub-agents · log ↗`, `log ↗` with none, "" without a session log */
  subagents: string;
  /** the session log to open, null without one */
  log: string | null;
};
export declare function clock(iso?: string): string;
export declare function timelineRows(run: RunStatusJson, now: number): TimelineRow[];
export declare const SUBAGENTS_SHOWN: number;
export type SubagentRow = { id: string; mark: '✓' | '●' | '○'; tone: 'done' | 'working' | 'dim'; name: string; depth: number; time: string };
export type SubagentBox = { label: string; log: string | null; rows: SubagentRow[]; earlier: number; fold: string | null };
export declare function subagentBox(run: RunStatusJson, now: number, open: boolean): SubagentBox | null;
export declare function inputRows(run: RunStatusJson): (TimelineRow & { title: string })[];
export declare function triggerLine(run: RunStatusJson): string | null;
/** "Board: In Progress · Roadmap" (boards joined by "; "; a null column reads "no column"), or null with no board. */
export declare function boardLine(run: RunStatusJson): string | null;
/** The run's board warnings, [] when none. */
export declare function boardWarnings(run: RunStatusJson): string[];
export declare function ownsCommands(place: unknown, inWindow: boolean): boolean;
export declare const BOARD_RATIO: number;
export declare function boardHeight(ratio: number, area: number, min: number): number;
export declare function dragBoard(startPx: number, dy: number, area: number, min: number): number;
export declare function readRatio(stored: unknown): number;
export declare function titleLayout(width: number): { chip: 'long' | 'short'; newRun: 'icon' | 'text' };
export declare function showsHere(place: unknown, inWindow: boolean, blockShown: boolean): boolean;
export declare function readerText(path: string, text: string): string;
export declare function reasonParts(detail: string | undefined, transcript: string | undefined): { before: string; after: string } | null;
export declare function fileUrl(path: string): string;
export declare function catchUpStep(wasShown: boolean | undefined, now: boolean): { refresh: boolean; wasShown: boolean };
export declare function terminalAddress(live: { address: string; name?: string | null }[], term: string | null | undefined): string | null;
export declare function activeBox(run: RunStatusJson): 'agent' | 'gate' | 'cap' | 'paused' | 'questions' | 'findings' | 'failed' | 'stalled' | null;
export declare function agentCard(
  run: RunStatusJson,
  live: { address: string; name?: string | null }[],
  agents: { address: string; status: string; program?: { name: string } }[],
  now: number,
): { address: string | null; name: string; status: string; program: string; since: string } | null;
export declare function driverPeek(run: RunStatusJson | null | undefined): { terminal: string; label: 'Driver pane ↗' } | null;
export declare function ticketTitle(run: Readable): string;
export declare function pipelineChip(run: { pipeline?: string }): string | null;
export declare function deleteArgv(ids: string[]): string[];
export declare function deleteCommand(ids: string[]): string;
export declare function deleteCommandIds(command: string): string[] | null;
export declare function isFinished(run: RunStatusJson): boolean;
export declare function deleteConfirm(run: RunStatusJson): { title: string; detail: string };
export declare function deleteFinishedConfirm(runs: RunStatusJson[]): { title: string; detail: string; ids: string[] } | null;
export declare function finishedNotice(notice: string | null, runs: RunStatusJson[], asked: boolean): string | null;
export declare function deleteBusyError(busy: string | null): string | null;
export declare function selectAfterDelete(rows: { id: string }[], deletedIds: string[], selId: string | null): string | null;
export declare function selectAfterRefresh(
  rows: { id: string }[],
  selId: string | null,
  pending: { ids: string[]; next: string | null } | null,
): string | null;
export declare function agentTone(status: string): 'blocked' | 'working' | 'muted';
/** The theme colour for text in a model tone: dim (and no tone) read as muted; any other tone stays. */
export declare function textTone<T extends string>(tone: T | null | undefined): Exclude<T, 'dim'> | 'muted';
export declare function agentAddress(run: RunStatusJson, live: { address: string; name?: string | null }[]): string | null;
export declare function openAgentAt(
  run: RunStatusJson | null | undefined,
  live: { address: string; name?: string | null }[],
  fixtures: boolean,
): { address: string } | { said: string } | { error: string } | null;
export declare function boxActions(run: RunStatusJson): Action[];
export declare function readerFiles(
  run: RunStatusJson,
  stopSel: string | null,
  roundSel: number | null,
  outPick: string | null,
  boxPick?: string | null,
): { box: string | null; strip: string | null };
export declare function boxFiles(run: RunStatusJson): { path: string; label: string }[];
export declare function readerMax(area: number): number;
export declare function readFullShown(inWindow: boolean): boolean;
export declare function boxOutside(run: RunStatusJson, o: { narrow: boolean; unfolded: string[] }): boolean;
export declare function slotOpensAgent(run: RunStatusJson, live: { address: string; name?: string | null }[]): boolean;
export declare function boxAsks(run: RunStatusJson): boolean;
export declare function showsOutcome(run: RunStatusJson): boolean;
export declare function programInitial(program: string): string;
export declare function agentNote(card: ReturnType<typeof agentCard>): string | null;
export declare function boxDriver(run: RunStatusJson): { terminal: string; label: 'Driver pane ↗' } | null;
export declare function historyLabel(run: RunStatusJson, open: boolean): string;
export type Columns = 'one' | 'two';
export declare function columns(width: number): Columns;
export declare function panelShape(width: number, zoom: number): { narrow: boolean; cols: Columns; fold: boolean };
export declare function detailParts(
  run: RunStatusJson,
  o: { cols: Columns; narrow: boolean; unfolded: string[]; stopSel: string | null },
): { under: boolean; side: ('box' | 'outcome' | 'strip')[] };

// `perc pipelines --json` (schema 2): steps and loops as a run's, minus the per-run fields.
export type PipelineInput = { name: string; required: boolean; description?: string };
export type Pipeline = {
  name: string;
  default: boolean;
  router: boolean;
  ticket: 'required' | 'optional' | 'none';
  inputs: PipelineInput[];
  exit: string;
  /** every exit in order, the first match wins; `exit` is the first */
  exits: string[];
  description?: string;
  steps: { id: string; stage: string; role: 'core' | 'node'; kind: 'agent' | 'builtin' | 'script' | 'gate'; when?: string; exit?: true }[];
  loops: Omit<Loop, 'round'>[];
  triggers: TriggerEntry[];
};
/** A trigger in plain words; a schedule carries its next time (ISO) and that time on its zone's wall clock. */
export type TriggerEntry = {
  id: string;
  kind: 'schedule' | 'label' | 'pr_opened' | 'dependabot' | 'check_failed' | 'stack';
  text: string;
  next?: string;
  nextText?: string;
};
export type BrokenPipeline = { name: string; error: string; triggers: TriggerEntry[] };
export type PipelinesJson = { schema: 2; repo: string; profile: string; pipelines: (Pipeline | BrokenPipeline)[] };
export type StartChoice = { pipeline: Pipeline; ticket?: string; inputs: Record<string, string>; repo: string | null };
export declare function startFields(pipeline: Pipeline): {
  ticket: 'required' | 'optional' | 'hidden';
  inputs: { name: string; required: boolean; description: string }[];
};
export declare function knownRepos(runs: RunStatusJson[]): string[];
export type SpaceInfo = {
  id: string;
  index: number;
  name: string;
  named: boolean;
  folder: string;
  machine: string | null;
  branch: string | null;
  active: boolean;
  status: unknown;
  tabs: { id: string }[];
};
export declare function spacesWhere(
  spaces: SpaceInfo[],
  panes: { tab: string; terminal: string | null; cwd?: string | null }[],
): SpaceInfo[];
/** Per space folder: its git toplevel, null when not a repo, 'loading' while asked. */
export type Tops = Record<string, string | null>;
export declare function repoKey(path: string): string;
export declare function sameRepo(a: string | null, b: string | null): boolean;
export declare function mainRepo(top: string): string;
export declare function startRepos(spaces: SpaceInfo[], tops: Tops, runs: RunStatusJson[]): { repo: string; open: boolean }[];
export declare function repoName(path: string): string;
export declare function repoChoices(repos: { repo: string; open: boolean }[]): { repo: string; open: boolean; name: string; under: string }[];
export declare function startRepo(spaces: SpaceInfo[], tops: Tops, runs: RunStatusJson[]): string | null;
export declare function ticketRepo(text: string): string | null;
export declare function guessRepo(ticketText: string, runs: RunStatusJson[]): string | null;
export declare function startArgv(o: StartChoice & { repo: string }): string[];
export declare function commandLine(argv: string[]): string;
export declare function canStart(o: StartChoice): { ok: true } | { ok: false; why: string };
export declare function startPick(pipelines: (Pipeline | BrokenPipeline)[], want: string | null, names?: string[] | null): string | null;
export declare function pipelineOption(p: Pipeline | BrokenPipeline): { name: string; tags: string[]; note: string; error: boolean };
export declare function startedRun(stdout: string): string | null;
export declare function wouldStart(argv: string[]): string;
export declare function runNextChoices(
  run: RunStatusJson,
  pipelines: (Pipeline | BrokenPipeline)[],
  runs: RunStatusJson[],
): { tickets: string[]; pipelines: string[] } | null;
/** Run-shaped (status 'pending', ticket null, plus `pipeline`) so the pipeline functions draw it. */
export declare function previewRun(pipeline: Pipeline): Readable;
export declare function previewSide(width: number): 'below' | 'right';
export declare function deleteView(
  runId: string,
  s: { busy: string | null; deleting: { ids: string[]; doneAt?: number } | null; deleteFailed: Record<string, string> | null },
): { kind: 'deleting' } | { kind: 'failed'; error: string } | null;
export declare function deleteFailures(ids: string[], stderr: string, fallback: string): Record<string, string>;
export declare function trackBackSpace(prev: string | null, spaces: SpaceInfo[], runs: RunStatusJson[]): string | null;
export declare function spaceAfterDelete(
  o: { shown: string | null; back: string | null },
  spaces: SpaceInfo[],
  runs: RunStatusJson[],
  ids: string[],
): string | null;

// the Config tab: `perc config show --json` (src/config/show.ts)
export declare function configArgv(o: { repo: string; profile: string | null; pipeline: string | null }): string[];
export declare function readConfig(stdout: string): { ok: true; data: ConfigShowJson } | { ok: false; error: string };
export declare function configFixture(statusFixture: string): string;
export declare function sourceChip(source: string): string;

// the Config tab as a flow (configFlow and the plain words it uses)
export type FlowRow = {
  id: string;
  key: string;
  name: string;
  who: string;
  detail: string | null;
  when: string | null;
  source: string;
  chip: string;
  color: string;
  locked: boolean;
  lockTip: string | null;
  file: string | null;
  place: string | null;
  yaml: string;
  hollow: boolean;
};
export type FlowStage = FlowRow & { before: FlowRow[]; after: FlowRow[]; note: string | null };
export type ConfigFlow = {
  pipeline: string;
  description: string | null;
  pills: { text: string; key: string; source: string; color: string }[];
  start: FlowRow[];
  stages: FlowStage[];
  exits: FlowStage[];
  end: FlowRow[];
  folds: { title: string; rows: FlowRow[] }[];
  legend: { source: string; chip: string; color: string; file: string | null }[];
};
export declare function layerColor(layers: { source: string }[], source: string): string;
export declare function builtinWords(name: string): string;
export declare function nodeWho(node: unknown): { who: string; detail: string | null };
export declare function guardWords(when: object): string;
export declare function settingWords(key: 'exit' | 'ticket' | 'inputs', value: unknown): string;
export declare function yamlish(value: unknown): string;
export declare function configFlow(view: ConfigShowJson, pipeline: string, opts: { changedOnly: boolean }): ConfigFlow;
