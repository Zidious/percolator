import fs from 'node:fs/promises';
import * as path from 'node:path';
import { BOARD_EVENTS, findColumn, planMove, sameColumn } from '../tracker/board.ts';
import type { BoardConfig, BoardEvent } from '../tracker/board.ts';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import type { BoardCard, BoardRead, Gh } from '../tracker/gh.ts';
import type { OtherRuns, RunMeta } from './meta.ts';
import type { BoardJson } from './status-json.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { withFileLock } from '../util/lock-file.ts';

export const BOARD_FILE = 'board.json';

export type BoardRecord = { title: string; url: string; column: string | null; at: string; waitingOption?: string };
export type BoardFile = { version: 1; boards: Record<string, BoardRecord>; warnings: Partial<Record<BoardEvent, string[]>> };

const REWRITE = "; delete it, and it is rewritten at the run's next board move, if any";
const SCOPE =/required scopes|INSUFFICIENT_SCOPES|read:project/i;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * board.json holds bad JSON or the wrong shape, so replacing it is the fix: the message names the file and says so,
 * `reason` is why, without the path.
 */
export class BoardFileError extends Error {
  reason: string;
  constructor(file: string, reason: string) {
    super(`${file} is unreadable: ${reason}${REWRITE}`);
    this.reason = reason;
  }
}
/** board.json.lock is held: its message already says what to do. */
class BoardLockHeld extends Error {}

/**
 * undefined when there is no board.json; throws (with the file named) a `BoardFileError` when it holds bad JSON or the
 * wrong shape, and a plain error when reading it fails.
 */
export async function readBoardFile(runDir: string): Promise<BoardFile | undefined> {
  const file = path.join(runDir, BOARD_FILE);
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`${file} could not be read: ${(err as Error).message}`, { cause: err });
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new BoardFileError(file, (err as Error).message);
  }
  if (!isObj(data) || data['version'] !== 1 || !isObj(data['boards']) || !isObj(data['warnings'])
    || !Object.values(data['boards']).every(isRecord) || !Object.entries(data['warnings']).every(isWarnings)) {
    throw new BoardFileError(file, 'not a version 1 board file');
  }
  return data as BoardFile;
}

/** What `perc status` shows of the run's board.json (no network): null when there is none; an unreadable one becomes a warning. */
export async function boardJson(runDir: string): Promise<BoardJson | null> {
  let file: BoardFile | undefined;
  try {
    file = await readBoardFile(runDir);
  } catch (err) {
    // the error's message names the run's file; status names it itself. Only bad content is rewritten by the next move,
    // and a run that has finished makes none.
    if (err instanceof BoardFileError) {
      return { boards: [], warnings: [`${BOARD_FILE} is unreadable (${err.reason}); it is rewritten at the run's next board move, if any`] };
    }
    // an errno message ends in `, <syscall> '<path>'` when it names the file (EACCES, EPERM, EBUSY on open)
    const why = (((err as Error).cause as Error | undefined)?.message ?? (err as Error).message).replace(/, \w+ '.*'$/s, '');
    return { boards: [], warnings: [`${BOARD_FILE} could not be read (${why}); check that it is a file perc can read`] };
  }
  if (file === undefined) return null;
  return {
    boards: Object.values(file.boards).map((b) => ({ title: b.title, url: b.url, column: b.column })),
    warnings: BOARD_EVENTS.flatMap((e) => (file.warnings[e] ?? []).map((w) => `${e}: ${w}`)),
  };
}

const isString = (v: unknown): v is string => typeof v === 'string';

function isRecord(r: unknown): boolean {
  return isObj(r) && isString(r['title']) && isString(r['url']) && (r['column'] === null || isString(r['column'])) && isString(r['at'])
    && (r['waitingOption'] === undefined || isString(r['waitingOption']));
}

function isWarnings([event, list]: [string, unknown]): boolean {
  return (BOARD_EVENTS as readonly string[]).includes(event) && Array.isArray(list) && list.every(isString);
}

/** The saved file, or an empty one when it is missing or holds bad JSON or the wrong shape (`unreadable` then true); throws on a read error. */
async function readOrEmpty(runDir: string): Promise<{ file: BoardFile; unreadable: boolean }> {
  try {
    return { file: (await readBoardFile(runDir)) ?? { version: 1, boards: {}, warnings: {} }, unreadable: false };
  } catch (err) {
    if (!(err instanceof BoardFileError)) throw err;
    return { file: { version: 1, boards: {}, warnings: {} }, unreadable: true };
  }
}

/**
 * Under `board.json.lock` (the run's driver and perc watch both write the file): re-read the file, change it, write it back
 * atomically, so what another writer saved survives. Returns whether the file read was unreadable and so was replaced.
 * A held lock throws `BoardLockHeld`.
 */
async function update(runDir: string, change: (f: BoardFile, unreadable: boolean) => void, waitMs?: number): Promise<boolean> {
  const file = path.join(runDir, BOARD_FILE);
  return withFileLock(file, async () => {
    const { file: f, unreadable } = await readOrEmpty(runDir);
    change(f, unreadable);
    await writeFileAtomic(file, `${JSON.stringify(f, null, 2)}\n`);
    return unreadable;
  }, { user: `run ${path.basename(runDir)}`, held: (text) => new BoardLockHeld(text), ...(waitMs === undefined ? {} : { waitMs }) });
}

/** A failed save's message, with the writability fix unless the lock was held (its message says what to do). */
function saveError(err: unknown, runDir: string): string {
  const msg = (err as Error).message;
  return err instanceof BoardLockHeld ? msg : `${msg}; check that ${runDir} is writable`;
}

/** A gh error as one line of at most 200 characters, with `fix` after it, or the scope fix when the token lacks the project scope. */
function ghText(err: unknown, fix: string): string {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return SCOPE.test(msg) ? 'the gh token lacks the project scope; run gh auth refresh -s project' : `${msg.slice(0, 200)}; ${fix}`;
}

function names(list: readonly string[]): string {
  return list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} or ${list[list.length - 1]}`;
}

/** The card's column in the field that holds `marked` (the run's waiting mark), else in its Status field; null otherwise. */
function currentColumn(card: BoardCard, marked: string | undefined): string | null {
  const fields = [
    ...card.fields.filter((f) => marked !== undefined && card.values[f.id] === marked),
    ...card.fields.filter((f) => sameColumn(f.name, 'Status')),
  ];
  for (const f of fields) {
    const v = card.values[f.id];
    const o = v === undefined ? undefined : f.options.find((x) => x.id === v);
    if (o !== undefined) return o.name;
  }
  return null;
}

/** The waiting column's option id when the card is in it (in field `fieldId`, else wherever the waiting name matches first). */
function inWaiting(card: BoardCard, board: BoardConfig, fieldId?: string): string | undefined {
  if (board.waiting === undefined) return undefined;
  const w = findColumn(card, [board.waiting], fieldId);
  return w !== undefined && card.values[w.fieldId] === w.optionId ? w.optionId : undefined;
}

/**
 * Move run `runDir`'s ticket `ticket` (formatTicket form `<host>/<owner>/<repo>#<n>` for messages; `repo` and `issue` for gh) for event `e`
 * on every board; save each board's column and the event's warnings. Never throws; returns the warnings, and `parked`: whether
 * this move left the card holding the run's waiting mark (set by this move, or kept on a card that still holds it) on a board
 * the issue is on now. `lockWaitMs` (tests) is how long a held `board.json.lock` is waited for.
 * The card is shared by every run on the ticket. `others`: the other runs on it, and those of them that wait for the
 * owner, asked at most once, and only for a card in the waiting column. While a waiting one holds a waiting mark the card
 * shows, its own started brings the card back: a started move leaves the card in waiting (no warning, this run's mark kept).
 * A waiting move that finds the card in waiting with any other run's mark (waiting or not: its driver may have died, or it
 * finished) marks it for this run too, so this run's own started brings it back. A card in waiting that no run marks was
 * put there by hand: a waiting move leaves it unclaimed. `holdOwn` (the drive resumes at an undecided gate): a started
 * move also leaves in waiting a card that shows this run's own mark.
 */
export async function moveCard(o: {
  gh: Gh; runDir: string; repo: string; issue: number; ticket: string; pipeline: string;
  board: BoardConfig; event: BoardEvent; now: () => Date; lockWaitMs?: number; others?: () => Promise<OtherRuns>; holdOwn?: boolean;
}): Promise<{ warnings: string[]; parked: boolean }> {
  const { gh, runDir, board, event: e, pipeline } = o;
  if (e === 'waiting' && board.waiting === undefined) return { warnings: [], parked: false };
  let othersDirs: Promise<OtherRuns> | undefined;
  /**
   * Whether another run (of `which`: the waiting ones, or all) holds a mark `card` shows; false when they cannot be
   * listed, so the card moves (started) or stays unclaimed (waiting).
   */
  const othersHold = async (card: BoardCard, which: keyof OtherRuns): Promise<boolean> => {
    othersDirs ??= (o.others?.() ?? Promise.resolve({ waiting: [], all: [] })).catch(() => ({ waiting: [], all: [] }));
    for (const dir of (await othersDirs)[which]) {
      const mark = (await readBoardFile(dir).catch(() => undefined))?.boards[card.project.id]?.waitingOption;
      if (mark !== undefined && Object.values(card.values).includes(mark)) return true;
    }
    return false;
  };
  const warnings: string[] = [];
  let read: BoardRead | undefined;
  let replaced = false;
  let parked = false;
  // a started move left the card in waiting on some board
  let held = false;
  /**
   * Saves `card`'s record with `column`. The waiting mark is built from the file as read under the lock: `set` saves this
   * option; `drop` removes `marked` (the mark this move read) and `keep` keeps it while the card holds it. A mark another writer
   * saved since this move read `marked` is left as it is.
   */
  const save = async (card: BoardCard, column: string | null, marked: string | undefined, mark: { set: string } | 'drop' | 'keep'): Promise<void> => {
    if (await update(runDir, (f) => {
      const prev = f.boards[card.project.id]?.waitingOption;
      const held = prev !== undefined && Object.values(card.values).includes(prev) ? prev : undefined;
      const w = typeof mark === 'object' ? mark.set : prev !== marked ? prev : mark === 'drop' ? undefined : held;
      f.boards[card.project.id] = { ...record(card, column), ...(w === undefined ? {} : { waitingOption: w }) };
    }, o.lockWaitMs)) replaced = true;
  };
  try {
    try {
      read = await gh.issueBoards(o.repo, o.issue);
    } catch (err) {
      warnings.push(`could not read the project boards of ${o.ticket}: ${ghText(err, 'check gh auth status and that the issue exists')}`);
    }
    const cards = read?.cards;
    if (cards !== undefined && cards.length === 0) {
      warnings.push(`${o.ticket} is on no open project board; add it to one, or remove board from pipeline ${pipeline}`);
    }
    for (const card of cards ?? []) {
      const where = `board "${card.project.title}" (${card.project.url})`;
      try {
        // a read error counts as no mark here; the locked save below reports it
        const marked = (await readOrEmpty(runDir).catch(() => undefined))?.file.boards[card.project.id]?.waitingOption;
        const plan = planMove(card, board, e, marked === undefined ? {} : { waitingOption: marked });
        let column = currentColumn(card, marked);
        const shown = marked !== undefined && Object.values(card.values).includes(marked);
        // a card that does not move keeps a mark it still holds, so a later started can bring it back from waiting
        let mark: { set: string } | 'drop' | 'keep' = 'keep';
        if (plan.kind === 'missing') {
          warnings.push(`${where} has no column for ${e} (looked for ${names(plan.wanted)}); add one to its Status field, or set board.${e} in pipeline ${pipeline}`);
        } else if (plan.kind === 'no-started') {
          warnings.push(`${where} has no column for started, so waiting does not move the card; add one, or set board.started in pipeline ${pipeline}`);
        } else if (plan.kind === 'stay') {
          column = plan.current;
          // a card another run parked (waiting or not) is marked for this run too, so whichever waiting run carries on last
          // brings it back; one this run parked keeps its mark (below), and one no run marks stays the owner's
          const w = e === 'waiting' && !shown ? inWaiting(card, board) : undefined;
          if (w !== undefined && await othersHold(card, 'all')) {
            mark = { set: w };
            parked = true;
          }
        } else if (e === 'started' && inWaiting(card, board, plan.to.fieldId) !== undefined && ((o.holdOwn === true && shown) || await othersHold(card, 'waiting'))) {
          // the gate this drive resumed at is still to decide, or another waiting run holds the shared card: it stays,
          // and this run keeps its mark
          column = plan.current;
          held = true;
        } else {
          column = plan.current;
          if (e === 'waiting') {
            // saved before the move, so a crash after it still lets started bring the card back
            mark = { set: plan.to.optionId };
            try {
              await save(card, column, marked, mark);
            } catch (err) {
              warnings.push(`could not save the waiting mark for ${where}, so the card was not moved: ${saveError(err, runDir)}`);
              continue;
            }
          }
          try {
            await gh.setBoardColumn(o.repo, { projectId: card.project.id, itemId: card.itemId, fieldId: plan.to.fieldId, optionId: plan.to.optionId });
            column = plan.to.name;
            if (e === 'waiting') parked = true;
            else mark = 'drop';
          } catch (err) {
            warnings.push(`could not move the card on ${where} to "${plan.to.name}": ${ghText(err, 'move it by hand')}`);
            // gh may have applied the move anyway, and a failed back move leaves the card waiting: the mark stays (set or kept)
          }
        }
        // a card this move did not take out of waiting still holds the mark an earlier waiting move set
        if (mark === 'keep' && shown) parked = true;
        await save(card, column, marked, mark);
      } catch (err) {
        warnings.push(`could not save the column of ${where} for ${o.ticket}: ${saveError(err, runDir)}`);
      }
    }
  } catch (err) {
    warnings.push(`board move ${e} of ${o.ticket} failed: ${(err as Error).message}; check the card's column by hand`);
  }
  const lost = lostWarning(runDir);
  // pushed now, so it is not lost when the last write cannot run its callback
  if (replaced) warnings.push(lost);
  try {
    await update(runDir, (f, unreadable) => {
      if (unreadable && !replaced) warnings.push(lost);
      f.warnings[e] = [...warnings];
      // a clean started takes the card out of waiting, so what the waiting move reported is over; one that left the card
      // in waiting on a board has not
      if (e === 'started' && warnings.length === 0 && !held) endWaiting(f, lost);
      // a complete read lists every board the issue is on, open or hidden (archived item, closed board): it has left the
      // others. A partial one may have left out a board the issue is on, and its waiting mark with it.
      if (read?.complete === true) {
        const on = new Set([...read.cards.map((c) => c.project.id), ...read.hidden]);
        for (const id of Object.keys(f.boards)) if (!on.has(id)) delete f.boards[id];
      }
    }, o.lockWaitMs);
  } catch (err) {
    warnings.push(`could not save ${path.join(runDir, BOARD_FILE)}: ${saveError(err, runDir)}`);
  }
  return { warnings, parked };

  function record(card: BoardCard, column: string | null): BoardRecord {
    return { title: card.project.title, url: card.project.url, column, at: o.now().toISOString() };
  }
}

function lostWarning(runDir: string): string {
  return `${path.join(runDir, BOARD_FILE)} was unreadable and was replaced, so its waiting marks are lost; check the card's column by hand on each board where the run was waiting`;
}

/** Drops waiting's warnings, except `lost`: with the marks gone, nothing shows the card has left its waiting column. */
function endWaiting(f: BoardFile, lost: string): void {
  const keep = (f.warnings.waiting ?? []).filter((w) => w === lost);
  if (keep.length === 0) delete f.warnings.waiting;
  else f.warnings.waiting = keep;
}

/**
 * The gate decided a wait whose waiting move did not park the card: drop what that move reported (see `endWaiting`). Never
 * throws; returns the warnings.
 */
export async function waitingOver(o: { runDir: string; lockWaitMs?: number }): Promise<string[]> {
  const lost = lostWarning(o.runDir);
  const warnings: string[] = [];
  try {
    await update(o.runDir, (f, unreadable) => {
      if (!unreadable) return endWaiting(f, lost);
      warnings.push(lost);
      f.warnings.waiting = [lost];
    }, o.lockWaitMs);
  } catch (err) {
    warnings.push(`could not save ${path.join(o.runDir, BOARD_FILE)}: ${saveError(err, o.runDir)}`);
  }
  return warnings;
}

export type BoardMover = {
  /** run one event (queued behind any earlier one); never throws; prints each warning as `board: <warning>` */
  event(e: BoardEvent): Promise<void>;
  /**
   * the drive starts: the started move. `gate`: the id of the gate step the run resumes at, which is still to decide, so
   * a card in waiting stays there and comes back once that gate decides (or the run goes on without it).
   */
  start(o: { gate?: string }): Promise<void>;
  /** step `stepId` is about to run: a card held for another gate (a skipped one) comes back to started */
  stepStarts(stepId: string): Promise<void>;
  /** the run goes on without the held gate (it ended): the card comes back to started; nothing when none is held */
  release(): Promise<void>;
  /** the gate is waiting: queue a waiting move; resolves once it has run (never rejects) */
  waiting(): Promise<void>;
  /** `gate` with the card moved back to started after it decides (pass or fail) a wait that left the card waiting */
  gate(gate: StepHandler): StepHandler;
};

/**
 * a mover that does nothing when the pipeline has no board or the run no ticket. `otherRuns`: the other runs on the
 * ticket (moveCard's `others`).
 */
export function boardMover(o: {
  gh: Gh; out: (s: string) => void; meta: Pick<RunMeta, 'repo' | 'issue' | 'ticket' | 'pipeline'>;
  board: BoardConfig | undefined; runDir: string; now: () => Date; otherRuns?: () => Promise<OtherRuns>;
}): BoardMover {
  const { board, meta } = o;
  if (board === undefined || meta.issue === undefined || meta.ticket === undefined) {
    const none = async (): Promise<void> => {};
    return { event: none, start: none, stepStarts: none, release: none, waiting: none, gate: (gate) => gate };
  }
  const { issue, ticket } = meta;
  let chain: Promise<void> = Promise.resolve();
  // counted, not a flag: a gate call compares the count before and after, so no other call can reset what it saw
  let waits = 0;
  // waiting moves that ran, parked or not: a decided gate clears what they reported
  let tried = 0;
  // the gate step the drive started at, undecided, with the started move held: that gate deciding brings the card
  // back, and so does any other step running first (the gate was skipped) or the run ending without it
  let held: string | undefined;
  /** queues `job`, prints its warnings; resolves with whether it left the card parked in waiting (false if it threw) */
  const queue = (job: () => Promise<{ warnings: string[]; parked: boolean }>): Promise<boolean> => {
    const link = chain.then(async () => {
      const { warnings, parked } = await job();
      for (const w of warnings) o.out(`board: ${w}`);
      return parked;
    }).catch(() => false);
    chain = link.then(() => {});
    return link;
  };
  const run = (e: BoardEvent, holdOwn = false): Promise<boolean> =>
    queue(() => moveCard({
      gh: o.gh, runDir: o.runDir, repo: meta.repo, issue, ticket, pipeline: meta.pipeline, board, event: e, now: o.now,
      ...(o.otherRuns === undefined ? {} : { others: o.otherRuns }), ...(holdOwn ? { holdOwn } : {}),
    }));
  const release = async (): Promise<void> => {
    if (held === undefined) return chain;
    held = undefined;
    await run('started');
  };
  return {
    event: async (e) => {
      await run(e);
    },
    start: async ({ gate }) => {
      held = board.waiting === undefined ? undefined : gate;
      await run('started', held !== undefined);
    },
    stepStarts: (stepId) => (stepId === held ? chain : release()),
    release,
    // counted only when this move left the card parked: no waiting column, or a card left where it was, has nothing to come
    // back from, so the gate does not move it to started
    waiting: async () => {
      // no waiting column: the move does nothing and reports nothing
      if (board.waiting === undefined) return;
      const parked = await run('waiting');
      tried++;
      if (parked) waits++;
    },
    gate: (gate) => async (step, ctx, io) => {
      const before = { waits, tried };
      const wasHeld = held !== undefined && held === step.id;
      if (wasHeld) held = undefined;
      const outcome = await gate(step, ctx, io);
      if (outcome.status !== 'pass' && outcome.status !== 'fail') return outcome;
      if (waits !== before.waits || wasHeld) await run('started');
      else if (tried !== before.tried) await queue(async () => ({ warnings: await waitingOver({ runDir: o.runDir }), parked: false }));
      return outcome;
    },
  };
}
