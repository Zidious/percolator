import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { BOARD_FILE, BoardFileError, boardJson, boardMover, moveCard, readBoardFile } from '../../src/run/board.ts';
import type { BoardFile, BoardMover } from '../../src/run/board.ts';
import type { BoardConfig, BoardEvent } from '../../src/tracker/board.ts';
import type { BoardCard } from '../../src/tracker/gh.ts';
import type { OtherRuns } from '../../src/run/meta.ts';
import { boardCard, FakeGh } from '../helpers/fake-gh.ts';

const REPO = 'github.com/o/r';
const KEY = `${REPO}#7`;
const TICKET = 'github.com/o/r#7';
const AT = '2026-12-08T10:00:00.000Z';
const URL1 = 'https://github.com/users/o/projects/1';
const URL2 = 'https://github.com/users/o/projects/2';
const COLUMNS = ['Todo', 'Needs input', 'In Progress', 'Has PR', 'Done'];
const SCOPE_FIX = 'the gh token lacks the project scope; run gh auth refresh -s project';

async function runDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'perc-board-'));
}

function card(at: string | undefined, o: { id?: string; title?: string; url?: string; columns?: string[] } = {}): BoardCard {
  return boardCard({ id: o.id ?? 'P1', title: o.title ?? 'Roadmap', url: o.url ?? URL1, columns: o.columns ?? COLUMNS, ...(at === undefined ? {} : { at }) });
}

/** `waiting` as the other runs on the ticket: every one of them waits. */
function waitingOnly(waiting: () => Promise<string[]>): () => Promise<OtherRuns> {
  return async () => {
    const w = await waiting();
    return { waiting: w, all: w };
  };
}

/** `others`: the other runs on the ticket that wait (see `waitingOnly`). */
async function move(gh: FakeGh, dir: string, event: BoardEvent, board: BoardConfig = {}, others?: () => Promise<string[]>): Promise<string[]> {
  return (await moveCard({
    gh, runDir: dir, repo: REPO, issue: 7, ticket: TICKET, pipeline: 'feature', board, event, now: () => new Date(AT),
    ...(others === undefined ? {} : { others: waitingOnly(others) }),
  })).warnings;
}

function moves(gh: FakeGh): unknown[] {
  return gh.calls.filter((c) => c.method === 'setBoardColumn').map((c) => c.args[1]);
}

async function saved(dir: string): Promise<BoardFile> {
  return JSON.parse(await fs.readFile(path.join(dir, BOARD_FILE), 'utf8')) as BoardFile;
}

function columnOf(gh: FakeGh, id = 'P1'): string | undefined {
  const c = gh.boards.get(KEY)!.find((x) => x.project.id === id)!;
  const v = c.values[`${id}:field`];
  return v?.slice(id.length + 1);
}

test('readBoardFile throws a BoardFileError whose reason has no path', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perc-board-'));
  try {
    const file = path.join(dir, BOARD_FILE);
    for (const text of ['{not json', '{"version": 2}']) {
      await fs.writeFile(file, text);
      await assert.rejects(readBoardFile(dir), (err: unknown) => {
        assert.ok(err instanceof BoardFileError);
        assert.equal(err.message, `${file} is unreadable: ${err.reason}; delete it, and it is rewritten at the run's next board move, if any`);
        assert.ok(!err.reason.includes(file) && err.reason.length > 0, err.reason);
        return true;
      });
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('moveCard moves the card to In Progress and saves its column', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo')]);
  assert.deepEqual(await move(gh, dir, 'started'), []);
  assert.deepEqual(moves(gh), [{ projectId: 'P1', itemId: 'P1:item', fieldId: 'P1:field', optionId: 'P1:In Progress' }]);
  assert.deepEqual(await saved(dir), {
    version: 1,
    boards: { P1: { title: 'Roadmap', url: URL1, column: 'In Progress', at: AT } },
    warnings: { started: [] },
  });
});

test('moveCard moves nothing already in place and records the column read', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Has PR')]);
  assert.deepEqual(await move(gh, dir, 'started'), []);
  assert.deepEqual(moves(gh), []);
  assert.equal((await saved(dir)).boards['P1']!.column, 'Has PR');
});

test('moveCard warns when the issue is on no board', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  const want = ['github.com/o/r#7 is on no open project board; add it to one, or remove board from pipeline feature'];
  assert.deepEqual(await move(gh, dir, 'started'), want);
  assert.deepEqual((await saved(dir)).warnings, { started: want });
});

test('moveCard leaves a board with no matching column and names it', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo', { columns: ['Todo', 'In Progress', 'Done'] })]);
  assert.deepEqual(await move(gh, dir, 'pr_opened'), [
    `board "Roadmap" (${URL1}) has no column for pr_opened (looked for Has PR, In review or Code review); add one to its Status field, or set board.pr_opened in pipeline feature`,
  ]);
  assert.deepEqual(moves(gh), []);
  assert.equal((await saved(dir)).boards['P1']!.column, 'Todo');
});

test('moveCard missing explicit column names it', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo')]);
  assert.deepEqual(await move(gh, dir, 'pr_opened', { pr_opened: 'Ready' }), [
    `board "Roadmap" (${URL1}) has no column for pr_opened (looked for Ready); add one to its Status field, or set board.pr_opened in pipeline feature`,
  ]);
});

test('moveCard skips waiting when it is not set', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  assert.deepEqual(await move(gh, dir, 'waiting'), []);
  assert.deepEqual(gh.calls, []);
});

test('moveCard turns a read failure into a warning', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.fail('issueBoards', 'connect:\n  network   unreachable');
  const want = ['could not read the project boards of github.com/o/r#7: gh issueBoards failed: connect: network unreachable; check gh auth status and that the issue exists'];
  assert.deepEqual(await move(gh, dir, 'started'), want);
  assert.deepEqual((await saved(dir)).warnings, { started: want });
});

test('moveCard cuts a long gh message to 200 characters', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.fail('issueBoards', 'x'.repeat(300));
  const [w] = await move(gh, dir, 'started');
  const msg = `gh issueBoards failed: ${'x'.repeat(300)}`.slice(0, 200);
  assert.equal(w, `could not read the project boards of github.com/o/r#7: ${msg}; check gh auth status and that the issue exists`);
});

test('moveCard names the project scope fix', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.fail('issueBoards', "Your token has not been granted the required scopes to execute this query. ['read:project']");
  assert.deepEqual(await move(gh, dir, 'started'), [`could not read the project boards of github.com/o/r#7: ${SCOPE_FIX}`]);

  const gh2 = new FakeGh();
  gh2.boards.set(KEY, [card('Todo')]);
  gh2.fail('setBoardColumn', 'INSUFFICIENT_SCOPES: missing project');
  assert.deepEqual(await move(gh2, await runDir(), 'started'), [`could not move the card on board "Roadmap" (${URL1}) to "In Progress": ${SCOPE_FIX}`]);
});

test('moveCard turns a move failure into a warning', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo')]);
  gh.fail('setBoardColumn', 'something broke');
  assert.deepEqual(await move(gh, dir, 'started'), [
    `could not move the card on board "Roadmap" (${URL1}) to "In Progress": gh setBoardColumn failed: something broke; move it by hand`,
  ]);
  assert.equal((await saved(dir)).boards['P1']!.column, 'Todo');
});

test('moveCard moves every board and warns only for the failing one', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo'), card('Todo', { id: 'P2', title: 'Ops', url: URL2, columns: ['Todo', 'Done'] })]);
  const warnings = await move(gh, dir, 'started');
  assert.deepEqual(warnings, [
    `board "Ops" (${URL2}) has no column for started (looked for In Progress, Doing or WIP); add one to its Status field, or set board.started in pipeline feature`,
  ]);
  assert.equal(moves(gh).length, 1);
  assert.equal(columnOf(gh), 'In Progress');
  const file = await saved(dir);
  assert.equal(file.boards['P1']!.column, 'In Progress');
  assert.equal(file.boards['P2']!.column, 'Todo');
});

test('moveCard warns waiting has no started column', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo', { columns: ['Todo', 'Needs input', 'Done'] })]);
  assert.deepEqual(await move(gh, dir, 'waiting', { waiting: 'Needs input' }), [
    `board "Roadmap" (${URL1}) has no column for started, so waiting does not move the card; add one, or set board.started in pipeline feature`,
  ]);
  assert.deepEqual(moves(gh), []);
});

const WAIT: BoardConfig = { waiting: 'Needs input' };

test('moveCard saves the waiting mark before it moves', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  const set = gh.setBoardColumn.bind(gh);
  let seen: BoardFile | undefined;
  gh.setBoardColumn = async (repo, o) => {
    seen = await readBoardFile(dir);
    return set(repo, o);
  };
  assert.deepEqual(await move(gh, dir, 'waiting', WAIT), []);
  assert.equal(seen?.boards['P1']?.waitingOption, 'P1:Needs input');
  assert.equal(columnOf(gh), 'Needs input');
  const file = await saved(dir);
  assert.equal(file.boards['P1']!.column, 'Needs input');
  assert.equal(file.boards['P1']!.waitingOption, 'P1:Needs input');
});

test('moveCard brings the card back on started and drops the mark', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  await move(gh, dir, 'waiting', WAIT);
  assert.deepEqual(await move(gh, dir, 'started', WAIT), []);
  assert.equal(columnOf(gh), 'In Progress');
  const file = await saved(dir);
  assert.deepEqual(file.boards['P1'], { title: 'Roadmap', url: URL1, column: 'In Progress', at: AT });
});

test('moveCard keeps the waiting mark when waiting fires again on a card it already moved', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  await move(gh, dir, 'waiting', WAIT);
  assert.deepEqual(await move(gh, dir, 'waiting', WAIT), []);
  assert.equal((await saved(dir)).boards['P1']!.waitingOption, 'P1:Needs input');
  await move(gh, dir, 'started', WAIT);
  assert.equal(columnOf(gh), 'In Progress');
  assert.equal((await saved(dir)).boards['P1']!.waitingOption, undefined);
});

test('moveCard drops the waiting mark when the owner moved the card', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  await move(gh, dir, 'waiting', WAIT);
  gh.boards.get(KEY)![0]!.values['P1:field'] = 'P1:Has PR';
  gh.calls = [];
  assert.deepEqual(await move(gh, dir, 'started', WAIT), []);
  assert.deepEqual(moves(gh), []);
  const rec = (await saved(dir)).boards['P1']!;
  assert.equal(rec.column, 'Has PR');
  assert.equal(rec.waitingOption, undefined);
});

test('moveCard after a crash before the waiting move leaves the card and drops the mark', async () => {
  const dir = await runDir();
  await fs.writeFile(path.join(dir, BOARD_FILE), JSON.stringify({
    version: 1,
    boards: { P1: { title: 'Roadmap', url: URL1, column: 'In Progress', at: AT, waitingOption: 'P1:Needs input' } },
    warnings: {},
  }));
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  assert.deepEqual(await move(gh, dir, 'started', WAIT), []);
  assert.deepEqual(moves(gh), []);
  assert.equal((await saved(dir)).boards['P1']!.waitingOption, undefined);
});

test('moveCard back move is safe to repeat', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  await move(gh, dir, 'waiting', WAIT);
  await move(gh, dir, 'started', WAIT);
  gh.calls = [];
  assert.deepEqual(await move(gh, dir, 'started', WAIT), []);
  assert.deepEqual(moves(gh), []);
  assert.equal(columnOf(gh), 'In Progress');
});

test('moveCard keeps what another writer saved', async () => {
  const dir = await runDir();
  const other = { title: 'Ops', url: URL2, column: 'Done', at: AT };
  await fs.writeFile(path.join(dir, BOARD_FILE), JSON.stringify({ version: 1, boards: { P2: other }, warnings: { merged: ['m'] } }));
  const gh = new FakeGh();
  // the issue is still on Ops, which has no started column: its record stays as the other writer saved it
  gh.boards.set(KEY, [card('Todo'), card('Done', { id: 'P2', title: 'Ops', url: URL2, columns: ['Todo', 'Done'] })]);
  await move(gh, dir, 'started');
  const file = await saved(dir);
  assert.deepEqual(file.boards['P2'], other);
  assert.equal(file.boards['P1']!.column, 'In Progress');
  assert.equal(file.warnings.merged?.[0], 'm');
});

test('moveCard drops the boards the issue has left, and keeps them when the read fails', async () => {
  const dir = await runDir();
  const left = { title: 'Ops', url: URL2, column: 'Todo', at: AT };
  await fs.writeFile(path.join(dir, BOARD_FILE), JSON.stringify({ version: 1, boards: { P2: left }, warnings: {} }));
  const gh = new FakeGh();
  gh.fail('issueBoards', 'HTTP 502');
  await move(gh, dir, 'started');
  assert.deepEqual((await saved(dir)).boards, { P2: left });
  gh.heal('issueBoards');
  gh.boards.set(KEY, [card('Todo')]);
  await move(gh, dir, 'started');
  assert.deepEqual(Object.keys((await saved(dir)).boards), ['P1']);
  // off every board: nothing left to show
  gh.boards.set(KEY, []);
  await move(gh, dir, 'started');
  assert.deepEqual((await saved(dir)).boards, {});
});

test('moveCard keeps the records of boards a partial read left out, waiting marks included', async () => {
  const dir = await runDir();
  const parked = { title: 'Ops', url: URL2, column: 'Needs input', at: AT, waitingOption: 'P2:Needs input' };
  await fs.writeFile(path.join(dir, BOARD_FILE), JSON.stringify({ version: 1, boards: { P2: parked }, warnings: {} }));
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo')]);
  // an item gh could not read this time (SSO), or one past the page limit
  gh.partialBoards = true;
  await move(gh, dir, 'started', WAIT);
  assert.deepEqual((await saved(dir)).boards['P2'], parked);
  // archived on that board, or the board closed: it may come back, and its mark with it
  gh.partialBoards = false;
  gh.hiddenBoards = ['P2'];
  await move(gh, dir, 'started', WAIT);
  assert.deepEqual((await saved(dir)).boards['P2'], parked);
  // a complete read without it: the issue has left that board
  gh.hiddenBoards = [];
  await move(gh, dir, 'started', WAIT);
  assert.deepEqual(Object.keys((await saved(dir)).boards), ['P1']);
});

test('moveCard treats an unreadable board.json as empty, still moves, and warns once that it was replaced', async () => {
  const dir = await runDir();
  const file = path.join(dir, BOARD_FILE);
  await fs.writeFile(file, '{ not json');
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo'), card('Todo', { id: 'P2', title: 'Ops', url: URL2 })]);
  const want = [`${file} was unreadable and was replaced, so its waiting marks are lost; check the card's column by hand on each board where the run was waiting`];
  assert.deepEqual(await move(gh, dir, 'started'), want);
  assert.equal(columnOf(gh), 'In Progress');
  assert.deepEqual(await saved(dir), {
    version: 1,
    boards: { P1: { title: 'Roadmap', url: URL1, column: 'In Progress', at: AT }, P2: { title: 'Ops', url: URL2, column: 'In Progress', at: AT } },
    warnings: { started: want },
  });
  assert.deepEqual(await move(gh, dir, 'started'), []);
});

test('moveCard keeps the waiting mark through an event that finds no column, so started brings the card back', async () => {
  for (const [event, board] of [['pr_opened', { pr_opened: 'Ready' }], ['merged', { merged: 'Shipped' }]] as const) {
    const dir = await runDir();
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
    await move(gh, dir, 'waiting', WAIT);
    assert.equal((await move(gh, dir, event, { ...WAIT, ...board })).length, 1, event);
    assert.equal((await saved(dir)).boards['P1']!.waitingOption, 'P1:Needs input', event);
    assert.deepEqual(await move(gh, dir, 'started', WAIT), [], event);
    assert.equal(columnOf(gh), 'In Progress', event);
  }
});

test('moveCard keeps a waiting mark another writer saved while it moved', async () => {
  const dir = await runDir();
  const file = path.join(dir, BOARD_FILE);
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Needs input', { columns: LATE_WAIT })]);
  gh.setBoardColumn = async () => {
    await fs.writeFile(file, JSON.stringify({
      version: 1, boards: { P1: { title: 'Roadmap', url: URL1, column: 'In Progress', at: AT, waitingOption: 'P1:Needs input' } }, warnings: {},
    }));
    throw new Error('HTTP 502');
  };
  assert.equal((await move(gh, dir, 'pr_opened', WAIT)).length, 1);
  assert.equal((await saved(dir)).boards['P1']!.waitingOption, 'P1:Needs input');
});

test('moveCard keeps a waiting mark another writer saved after the card was read, whether its own move fails or succeeds', async () => {
  for (const fails of [true, false]) {
    const dir = await runDir();
    const file = path.join(dir, BOARD_FILE);
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
    gh.setBoardColumn = async () => {
      await fs.writeFile(file, JSON.stringify({
        version: 1, boards: { P1: { title: 'Roadmap', url: URL1, column: 'Needs input', at: AT, waitingOption: 'P1:Needs input' } }, warnings: {},
      }));
      if (fails) throw new Error('HTTP 502');
    };
    assert.equal((await move(gh, dir, 'pr_opened', WAIT)).length, fails ? 1 : 0, String(fails));
    assert.equal((await saved(dir)).boards['P1']!.waitingOption, 'P1:Needs input', String(fails));
  }
});

test('moveCard warns that board.json was replaced even when its last write fails', async () => {
  const dir = await runDir();
  const file = path.join(dir, BOARD_FILE);
  await fs.writeFile(file, '{ not json');
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo'), card('Todo', { id: 'P2', title: 'Ops', url: URL2 })]);
  const set = gh.setBoardColumn.bind(gh);
  gh.setBoardColumn = async (repo, o) => {
    // the last writes then cannot take the lock
    if (o.projectId === 'P2') await fs.writeFile(`${file}.lock`, JSON.stringify({ pid: 4242, at: new Date().toISOString() }));
    return set(repo, o);
  };
  const { warnings } = await moveCard({ gh, runDir: dir, repo: REPO, issue: 7, ticket: TICKET, pipeline: 'feature', board: {}, event: 'started', now: () => new Date(AT), lockWaitMs: 100 });
  assert.equal(warnings.filter((w) => w === `${file} was unreadable and was replaced, so its waiting marks are lost; check the card's column by hand on each board where the run was waiting`).length, 1);
  assert.ok(warnings.some((w) => w.startsWith(`could not save ${file}: `)), warnings.join('\n'));
});

test('moveCard does not replace a board.json it cannot read and warns that the save failed', async () => {
  const dir = await runDir();
  const file = path.join(dir, BOARD_FILE);
  await fs.mkdir(file);
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo')]);
  const warnings = await move(gh, dir, 'started');
  assert.equal(columnOf(gh), 'In Progress');
  assert.ok((await fs.stat(file)).isDirectory());
  assert.equal(warnings.length, 2, warnings.join('\n'));
  assert.ok(warnings[0]!.startsWith(`could not save the column of board "Roadmap" (${URL1}) for ${TICKET}: ${file} could not be read: `), warnings[0]);
  assert.ok(warnings[0]!.endsWith(`; check that ${dir} is writable`), warnings[0]);
  assert.ok(warnings[1]!.startsWith(`could not save ${file}: ${file} could not be read: `), warnings[1]);
});

test('moveCard gives only the lock fix when board.json.lock is held', async () => {
  const dir = await runDir();
  const lock = path.join(dir, `${BOARD_FILE}.lock`);
  const since = new Date().toISOString();
  await fs.writeFile(lock, JSON.stringify({ pid: 4242, at: since }));
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo')]);
  const held = `${lock} is held by process 4242 since ${since}; if no perc process is using run ${path.basename(dir)}, delete the file and try again`;
  const { warnings } = await moveCard({ gh, runDir: dir, repo: REPO, issue: 7, ticket: TICKET, pipeline: 'feature', board: {}, event: 'started', now: () => new Date(AT), lockWaitMs: 100 });
  assert.deepEqual(warnings, [
    `could not save the column of board "Roadmap" (${URL1}) for ${TICKET}: ${held}`,
    `could not save ${path.join(dir, BOARD_FILE)}: ${held}`,
  ]);
});

test('moveCard waits for the board.json lock before it writes', async () => {
  const dir = await runDir();
  const lock = path.join(dir, `${BOARD_FILE}.lock`);
  await fs.writeFile(lock, JSON.stringify({ pid: 4242, at: new Date().toISOString() }));
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo')]);
  const done = move(gh, dir, 'started');
  await new Promise((r) => setTimeout(r, 200));
  await assert.rejects(fs.stat(path.join(dir, BOARD_FILE)), { code: 'ENOENT' });
  await fs.rm(lock);
  assert.deepEqual(await done, []);
  assert.equal((await saved(dir)).boards['P1']!.column, 'In Progress');
});

test('moveCard saves no column from a field that is not Status or the target', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  const c = card(undefined);
  c.fields.push({ id: 'P1:prio', name: 'Priority', options: [{ id: 'P1:p1', name: 'P1' }] });
  c.values['P1:prio'] = 'P1:p1';
  gh.boards.set(KEY, [c]);
  assert.equal((await move(gh, dir, 'pr_opened', { pr_opened: 'Ready' })).length, 1);
  assert.equal((await saved(dir)).boards['P1']!.column, null);
});

const LATE_WAIT = ['Todo', 'In Progress', 'Needs input', 'Has PR', 'Done'];

test('moveCard keeps the waiting mark when the back move fails, so the next started brings the card back', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
  await move(gh, dir, 'waiting', WAIT);
  assert.equal(columnOf(gh), 'Needs input');
  gh.fail('setBoardColumn', 'HTTP 502');
  assert.equal((await move(gh, dir, 'started', WAIT)).length, 1);
  assert.equal((await saved(dir)).boards['P1']!.waitingOption, 'P1:Needs input');
  gh.heal('setBoardColumn');
  assert.deepEqual(await move(gh, dir, 'started', WAIT), []);
  assert.equal(columnOf(gh), 'In Progress');
});

test('moveCard keeps the waiting mark when the waiting move fails', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
  gh.fail('setBoardColumn', 'timeout');
  assert.equal((await move(gh, dir, 'waiting', WAIT)).length, 1);
  const rec = (await saved(dir)).boards['P1']!;
  assert.equal(rec.waitingOption, 'P1:Needs input');
  assert.equal(rec.column, 'In Progress');
});

/** A run dir whose board.json holds a waiting mark `option` on board `board`. */
async function markedRun(option = 'P1:Needs input', board = 'P1'): Promise<string> {
  const dir = await runDir();
  const rec = { title: 'Roadmap', url: URL1, column: 'Needs input', at: AT, waitingOption: option };
  await fs.writeFile(path.join(dir, BOARD_FILE), JSON.stringify({ version: 1, boards: { [board]: rec }, warnings: {} }));
  return dir;
}

test('moveCard started leaves the card in waiting, with no warning, while another waiting run holds a mark the card shows', async () => {
  // a forward move out of waiting (waiting before started), and this run's own back move (waiting after started)
  for (const columns of [COLUMNS, LATE_WAIT]) {
    const dir = await runDir();
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('In Progress', { columns })]);
    if (columns === LATE_WAIT) await move(gh, dir, 'waiting', WAIT);
    else gh.boards.get(KEY)![0]!.values['P1:field'] = 'P1:Needs input';
    gh.calls = [];
    const other = await markedRun();
    let asked = 0;
    assert.deepEqual(await move(gh, dir, 'started', WAIT, async () => (asked++, [other])), [], columns.join());
    assert.equal(asked, 1);
    assert.deepEqual(moves(gh), []);
    assert.equal(columnOf(gh), 'Needs input');
    const rec = (await saved(dir)).boards['P1']!;
    assert.equal(rec.column, 'Needs input');
    assert.equal(rec.waitingOption, columns === LATE_WAIT ? 'P1:Needs input' : undefined);
    // once no other run waits, the card moves on
    assert.deepEqual(await move(gh, dir, 'started', WAIT, async () => []), []);
    assert.equal(columnOf(gh), 'In Progress', columns.join());
  }
});

test('moveCard started that leaves the card in waiting keeps what the waiting move reported', async () => {
  for (const by of ['another waiting run', 'the gate the drive resumes at'] as const) {
    const dir = await runDir();
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
    await move(gh, dir, 'waiting', WAIT);
    await fs.writeFile(path.join(dir, BOARD_FILE), JSON.stringify({ ...(await saved(dir)), warnings: { waiting: ['w1'] } }));
    const other = await markedRun();
    const r = await moveCard({
      gh, runDir: dir, repo: REPO, issue: 7, ticket: TICKET, pipeline: 'feature', board: WAIT, event: 'started', now: () => new Date(AT),
      ...(by === 'another waiting run' ? { others: waitingOnly(async () => [other]) } : { holdOwn: true }),
    });
    assert.deepEqual(r.warnings, [], by);
    assert.equal(columnOf(gh), 'Needs input', by);
    assert.deepEqual((await boardJson(dir))?.warnings, ['waiting: w1'], by);
    // the card really leaves waiting: what the waiting move reported is over
    await move(gh, dir, 'started', WAIT);
    assert.equal(columnOf(gh), 'In Progress', by);
    assert.deepEqual((await boardJson(dir))?.warnings, [], by);
  }
});

test('moveCard started moves the card on when the other waiting runs hold no mark it shows', async () => {
  const cases: { name: string; other: () => Promise<string> }[] = [
    // its pipeline has no board, or it never parked the card
    { name: 'no board.json', other: runDir },
    { name: 'a mark on another board', other: () => markedRun('P2:Needs input', 'P2') },
    { name: 'a mark the card no longer shows', other: () => markedRun('P1:Todo') },
    { name: 'an unreadable board.json', other: async () => {
      const d = await runDir();
      await fs.writeFile(path.join(d, BOARD_FILE), '{ not json');
      return d;
    } },
  ];
  for (const c of cases) {
    const dir = await runDir();
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('Needs input')]);
    const other = await c.other();
    assert.deepEqual(await move(gh, dir, 'started', WAIT, async () => [other]), [], c.name);
    assert.equal(columnOf(gh), 'In Progress', c.name);
  }
});

test('moveCard started moves the card on when asking for the other waiting runs fails', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Needs input')]);
  assert.deepEqual(await move(gh, dir, 'started', WAIT, async () => { throw new Error('EACCES'); }), []);
  assert.equal(columnOf(gh), 'In Progress');
});

test('moveCard started asks whether other runs wait only for a move out of waiting', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo')]);
  let asked = 0;
  assert.deepEqual(await move(gh, dir, 'started', WAIT, async () => (asked++, [])), []);
  assert.equal(asked, 0);
  assert.equal(columnOf(gh), 'In Progress');
});

test('moveCard waiting on a card another waiting run parked gives this run its own mark', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Needs input', { columns: LATE_WAIT })]);
  const other = await markedRun();
  const r = await moveCard({
    gh, runDir: dir, repo: REPO, issue: 7, ticket: TICKET, pipeline: 'feature', board: WAIT, event: 'waiting', now: () => new Date(AT),
    others: waitingOnly(async () => [other]),
  });
  assert.deepEqual(r, { warnings: [], parked: true });
  assert.deepEqual(moves(gh), []);
  assert.equal((await saved(dir)).boards['P1']!.waitingOption, 'P1:Needs input');
});

test('moveCard waiting on a card a run that no longer waits parked gives this run its own mark', async () => {
  // its driver died mid-gate, or it finished: it is on the ticket, but does not wait
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Needs input', { columns: LATE_WAIT })]);
  const other = await markedRun();
  const r = await moveCard({
    gh, runDir: dir, repo: REPO, issue: 7, ticket: TICKET, pipeline: 'feature', board: WAIT, event: 'waiting', now: () => new Date(AT),
    others: async () => ({ waiting: [], all: [other] }),
  });
  assert.deepEqual(r, { warnings: [], parked: true });
  assert.deepEqual(moves(gh), []);
  assert.equal((await saved(dir)).boards['P1']!.waitingOption, 'P1:Needs input');
});

test('moveCard started moves a card on that only a run that no longer waits marks', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Needs input')]);
  const other = await markedRun();
  const r = await moveCard({
    gh, runDir: dir, repo: REPO, issue: 7, ticket: TICKET, pipeline: 'feature', board: WAIT, event: 'started', now: () => new Date(AT),
    others: async () => ({ waiting: [], all: [other] }),
  });
  assert.deepEqual(r.warnings, []);
  assert.equal(columnOf(gh), 'In Progress');
});

test('boardMover.gate brings back a card a run that no longer waits parked', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Needs input', { columns: LATE_WAIT })]);
  const other = await markedRun();
  const m = mover(gh, dir, [], { board: WAIT, otherRuns: async () => ({ waiting: [], all: [other] }) });
  await m.gate(async () => {
    await m.waiting();
    return { status: 'pass', outputs: {} };
  })(APPROVE, STEP, IO);
  assert.equal(columnOf(gh), 'In Progress');
});

test('moveCard waiting on a card the owner put in waiting by hand leaves it unclaimed', async () => {
  for (const others of [undefined, async () => [], async () => [await runDir()]]) {
    const dir = await runDir();
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('Needs input', { columns: LATE_WAIT })]);
    const r = await moveCard({
      gh, runDir: dir, repo: REPO, issue: 7, ticket: TICKET, pipeline: 'feature', board: WAIT, event: 'waiting', now: () => new Date(AT),
      ...(others === undefined ? {} : { others: waitingOnly(others) }),
    });
    assert.deepEqual(r, { warnings: [], parked: false });
    assert.equal((await saved(dir)).boards['P1']!.waitingOption, undefined);
  }
});

test('boardMover.gate leaves a card the owner put in waiting by hand where it is', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Needs input', { columns: LATE_WAIT })]);
  const m = mover(gh, dir, [], { board: WAIT, othersWaiting: async () => [] });
  await m.gate(async () => {
    await m.waiting();
    return { status: 'pass', outputs: {} };
  })(APPROVE, STEP, IO);
  assert.deepEqual(moves(gh), []);
  assert.equal(columnOf(gh), 'Needs input');
});

test('two runs on one ticket: the card stays in waiting until the last waiting run carries on', async () => {
  for (const columns of [COLUMNS, LATE_WAIT]) {
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('In Progress', { columns })]);
    const dirs = { s1: await runDir(), s2: await runDir() };
    const waiting = new Set<keyof typeof dirs>();
    const others = (self: keyof typeof dirs) => async () => [...waiting].filter((r) => r !== self).map((r) => dirs[r]);
    // both slices pause: s1 moves the card, s2 finds it there
    for (const r of ['s1', 's2'] as const) {
      waiting.add(r);
      await move(gh, dirs[r], 'waiting', WAIT, others(r));
      assert.equal(columnOf(gh), 'Needs input', `${columns.join()} ${r}`);
    }
    // s1 is answered first: s2 still waits
    waiting.delete('s1');
    assert.deepEqual(await move(gh, dirs.s1, 'started', WAIT, others('s1')), []);
    assert.equal(columnOf(gh), 'Needs input', columns.join());
    // s2 is answered last: the card comes back
    waiting.delete('s2');
    assert.deepEqual(await move(gh, dirs.s2, 'started', WAIT, others('s2')), []);
    assert.equal(columnOf(gh), 'In Progress', columns.join());
  }
});

test('moveCard does not move the card when it cannot save the waiting mark', async () => {
  const dir = await runDir();
  await fs.mkdir(path.join(dir, BOARD_FILE));
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  const [w] = await move(gh, dir, 'waiting', WAIT);
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(w!, new RegExp(`^${esc(`could not save the waiting mark for board "Roadmap" (${URL1}), so the card was not moved: `)}.+${esc(`; check that ${dir} is writable`)}$`));
  assert.deepEqual(moves(gh), []);
  assert.equal(columnOf(gh), 'In Progress');
});

test('moveCard finds the scope fix past the 200 characters it shows', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.fail('issueBoards', `${'x'.repeat(250)} Your token has not been granted the required scopes`);
  assert.deepEqual(await move(gh, dir, 'started'), [`could not read the project boards of github.com/o/r#7: ${SCOPE_FIX}`]);
});

test('readBoardFile throws naming the file when a record or warning list has the wrong shape', async () => {
  const dir = await runDir();
  const file = path.join(dir, BOARD_FILE);
  const rec = { title: 'Roadmap', url: URL1, column: 'Todo', at: AT };
  const bad: unknown[] = [
    { boards: { P1: { ...rec, title: 1 } }, warnings: {} },
    { boards: { P1: { ...rec, url: null } }, warnings: {} },
    { boards: { P1: { ...rec, column: 5 } }, warnings: {} },
    { boards: { P1: { ...rec, at: undefined } }, warnings: {} },
    { boards: { P1: { ...rec, waitingOption: 3 } }, warnings: {} },
    { boards: { P1: 'x' }, warnings: {} },
    { boards: {}, warnings: { started: 'x' } },
    { boards: {}, warnings: { started: [1] } },
    { boards: {}, warnings: { later: [] } },
  ];
  for (const b of bad) {
    await fs.writeFile(file, JSON.stringify({ version: 1, ...(b as object) }));
    await assert.rejects(readBoardFile(dir), (err: Error) => err.message === `${file} is unreadable: not a version 1 board file; delete it, and it is rewritten at the run's next board move, if any`, JSON.stringify(b));
  }
  await fs.writeFile(file, JSON.stringify({ version: 1, boards: { P1: { ...rec, column: null, waitingOption: 'w' } }, warnings: { merged: ['m'] } }));
  assert.ok(await readBoardFile(dir));
});

test('readBoardFile names a read error without calling the file unreadable', async () => {
  const dir = await runDir();
  const file = path.join(dir, BOARD_FILE);
  await fs.mkdir(file);
  await assert.rejects(readBoardFile(dir), (err: Error) => err.message.startsWith(`${file} could not be read: `)
    && !err.message.includes('delete it'));
});

test('readBoardFile is undefined without board.json', async () => {
  assert.equal(await readBoardFile(await runDir()), undefined);
});

test('readBoardFile throws naming the file when it is unreadable', async () => {
  const dir = await runDir();
  const file = path.join(dir, BOARD_FILE);
  await fs.writeFile(file, '{ not json');
  await assert.rejects(readBoardFile(dir), (err: Error) => err.message.startsWith(`${file} is unreadable: `)
    && err.message.endsWith("; delete it, and it is rewritten at the run's next board move, if any"));
  await fs.writeFile(file, JSON.stringify({ version: 2, boards: {}, warnings: {} }));
  await assert.rejects(readBoardFile(dir), (err: Error) => err.message === `${file} is unreadable: not a version 1 board file; delete it, and it is rewritten at the run's next board move, if any`);
});

const META = { repo: REPO, issue: 7, ticket: TICKET, pipeline: 'feature' };

function mover(
  gh: FakeGh, dir: string, out: string[],
  o: { board?: BoardConfig; meta?: Partial<typeof META>; othersWaiting?: () => Promise<string[]>; otherRuns?: () => Promise<OtherRuns> } = {},
): BoardMover {
  const otherRuns = o.otherRuns ?? (o.othersWaiting === undefined ? undefined : waitingOnly(o.othersWaiting));
  return boardMover({
    gh, out: (s) => out.push(s), meta: { ...META, ...o.meta }, board: o.board, runDir: dir, now: () => new Date(AT),
    ...(otherRuns === undefined ? {} : { otherRuns }),
  });
}

const STEP = {} as never;
const APPROVE = { id: 'approve' } as never;
const IO = { stepDir: 'sd', outputsDir: 'od' };

test('boardMover without board or ticket makes no gh call', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Todo')]);
  const out: string[] = [];
  const noTicket = { meta: { issue: undefined, ticket: undefined }, board: { waiting: 'Needs input' } };
  for (const m of [mover(gh, dir, out), mover(gh, dir, out, noTicket)]) {
    await m.event('started');
    const gate = m.gate(async () => {
      m.waiting();
      return { status: 'pass', outputs: {} };
    });
    assert.equal((await gate(STEP, STEP, IO)).status, 'pass');
  }
  assert.deepEqual(gh.calls, []);
  assert.deepEqual(out, []);
  assert.equal(await readBoardFile(dir), undefined);
});

test('boardMover prints each warning as board: <warning>', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  const out: string[] = [];
  await mover(gh, dir, out, { board: {} }).event('started');
  assert.deepEqual(out, [`board: ${TICKET} is on no open project board; add it to one, or remove board from pipeline feature`]);
});

test('boardMover.gate moves back after a decided wait, not after an escalation', async () => {
  const board = { waiting: 'Needs input' };
  for (const [status, after] of [['pass', 'In Progress'], ['fail', 'In Progress'], ['escalate', 'Needs input']] as const) {
    const dir = await runDir();
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('In Progress')]);
    const out: string[] = [];
    const m = mover(gh, dir, out, { board });
    let during: string | undefined;
    const gate = m.gate(async () => {
      // resolves once the waiting move has run
      await m.waiting();
      during = columnOf(gh);
      return { status, outputs: {} };
    });
    assert.equal((await gate(STEP, STEP, IO)).status, status);
    assert.equal(during, 'Needs input', status);
    assert.equal(columnOf(gh), after, status);
    assert.deepEqual(out, []);
  }
});

test('boardMover.gate moves nothing when the gate did not wait', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Needs input')]);
  const m = mover(gh, dir, [], { board: { waiting: 'Needs input' } });
  await m.gate(async () => ({ status: 'pass', outputs: {} }))(STEP, STEP, IO);
  assert.deepEqual(gh.calls, []);
});

test('boardMover.gate moves nothing after a decided wait when no waiting column is set', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  // the owner moved the card back to Todo during review
  gh.boards.set(KEY, [card('Todo')]);
  const m = mover(gh, dir, [], { board: {} });
  await m.gate(async () => {
    await m.waiting();
    return { status: 'pass', outputs: {} };
  })(STEP, STEP, IO);
  assert.deepEqual(gh.calls, []);
  assert.equal(columnOf(gh), 'Todo');
});

test('boardMover.gate moves nothing back after a wait that left the card where it was', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  // past started: waiting never moves it back
  gh.boards.set(KEY, [card('Has PR')]);
  const m = mover(gh, dir, [], { board: { waiting: 'Needs input' } });
  await m.gate(async () => {
    await m.waiting();
    return { status: 'pass', outputs: {} };
  })(STEP, STEP, IO);
  assert.deepEqual(moves(gh), []);
  assert.equal(gh.calls.filter((c) => c.method === 'issueBoards').length, 1);
  assert.equal(columnOf(gh), 'Has PR');
});

test('boardMover.gate ignores a waiting mark left on a board the issue is no longer on', async () => {
  const cases: { name: string; board: BoardConfig; columns?: string[]; issueBoards: number }[] = [
    { name: 'no waiting column', board: {}, issueBoards: 0 },
    { name: 'no started column', board: { waiting: 'Needs input' }, columns: ['Todo', 'Needs input', 'Done'], issueBoards: 1 },
  ];
  for (const c of cases) {
    const dir = await runDir();
    // the card was parked on board P9, then taken off it: its record and mark stay
    const old: BoardFile = {
      version: 1, warnings: {},
      boards: { P9: { title: 'Old', url: URL2, column: 'Needs input', at: AT, waitingOption: 'P9:Needs input' } },
    };
    await fs.writeFile(path.join(dir, BOARD_FILE), `${JSON.stringify(old)}\n`);
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('Todo', c.columns === undefined ? {} : { columns: c.columns })]);
    const m = mover(gh, dir, [], { board: c.board });
    await m.gate(async () => {
      await m.waiting();
      return { status: 'pass', outputs: {} };
    })(STEP, STEP, IO);
    assert.deepEqual(moves(gh), [], c.name);
    assert.equal(gh.calls.filter((x) => x.method === 'issueBoards').length, c.issueBoards, c.name);
    assert.equal(columnOf(gh), 'Todo', c.name);
  }
});

test('boardMover.gate moves back a card an earlier wait parked and this wait found still waiting', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  const board = { waiting: 'Needs input' };
  // a crash after the waiting move: the card and its mark are left in Needs input
  await move(gh, dir, 'waiting', board);
  assert.equal(columnOf(gh), 'Needs input');
  const m = mover(gh, dir, [], { board });
  await m.gate(async () => {
    await m.waiting();
    return { status: 'pass', outputs: {} };
  })(STEP, STEP, IO);
  assert.equal(columnOf(gh), 'In Progress');
});

test('boardMover.start at an undecided gate leaves the card in waiting until the gate decides', async () => {
  const board = { waiting: 'Needs input' };
  for (const decides of ['at once', 'after waiting'] as const) {
    const dir = await runDir();
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('In Progress')]);
    // the drive before paused at the gate with the card in waiting
    await mover(gh, dir, [], { board }).event('waiting');
    gh.calls = [];
    const m = mover(gh, dir, [], { board });
    await m.start({ gate: 'approve' });
    assert.deepEqual(moves(gh), [], decides);
    assert.equal(columnOf(gh), 'Needs input');
    await m.stepStarts('approve');
    const gate = m.gate(async () => {
      if (decides === 'after waiting') await m.waiting();
      assert.equal(columnOf(gh), 'Needs input', decides);
      return { status: 'pass', outputs: {} };
    });
    await gate(APPROVE, STEP, IO);
    assert.equal(columnOf(gh), 'In Progress', decides);
    assert.deepEqual(moves(gh).map((x) => (x as { optionId: string }).optionId), ['P1:In Progress'], decides);
    // the hold ends with that gate: a later gate that did not wait moves nothing
    gh.calls = [];
    await m.gate(async () => ({ status: 'pass', outputs: {} }))(APPROVE, STEP, IO);
    assert.deepEqual(gh.calls, []);
  }
});

test('boardMover.start at a gate that is then skipped brings the card back when the next step starts', async () => {
  const board = { waiting: 'Needs input' };
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  await mover(gh, dir, [], { board }).event('waiting');
  const m = mover(gh, dir, [], { board });
  await m.start({ gate: 'approve' });
  assert.equal(columnOf(gh), 'Needs input');
  // the gate's guard skipped it: plan is the next step to run
  await m.stepStarts('plan');
  assert.equal(columnOf(gh), 'In Progress');
  // the hold is gone: a later gate that did not wait, and pr_opened, move only forward
  gh.calls = [];
  await m.gate(async () => ({ status: 'pass', outputs: {} }))({ id: 'sign-off' } as never, STEP, IO);
  assert.deepEqual(gh.calls, []);
});

test('boardMover.release brings back a card held for a gate no step reached', async () => {
  const board = { waiting: 'Needs input' };
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  await mover(gh, dir, [], { board }).event('waiting');
  const m = mover(gh, dir, [], { board });
  await m.start({ gate: 'approve' });
  await m.release();
  assert.equal(columnOf(gh), 'In Progress');
  gh.calls = [];
  await m.release();
  assert.deepEqual(gh.calls, []);
});

test('boardMover.start not at a gate brings the card back from waiting', async () => {
  const board = { waiting: 'Needs input' };
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  await mover(gh, dir, [], { board }).event('waiting');
  await mover(gh, dir, [], { board }).start({});
  assert.equal(columnOf(gh), 'In Progress');
});

test('boardMover leaves the card in waiting while another waiting run holds a mark the card shows', async () => {
  const board = { waiting: 'Needs input' };
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('Needs input')]);
  let others = [await markedRun()];
  const m = mover(gh, dir, [], { board, othersWaiting: async () => others });
  await m.start({});
  assert.equal(columnOf(gh), 'Needs input');
  others = [];
  await m.event('started');
  assert.equal(columnOf(gh), 'In Progress');
});

test('boardMover.start at an undecided gate moves a card this run never parked', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  // the owner put it in waiting by hand: this run holds no mark
  gh.boards.set(KEY, [card('Needs input')]);
  await mover(gh, dir, [], { board: { waiting: 'Needs input' } }).start({ gate: 'approve' });
  assert.equal(columnOf(gh), 'In Progress');
});

test('boardMover.gate passes a throw through without the back move', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress')]);
  const m = mover(gh, dir, [], { board: { waiting: 'Needs input' } });
  const gate = m.gate(async () => {
    m.waiting();
    throw new Error('aborted');
  });
  await assert.rejects(gate(STEP, STEP, IO), { message: 'aborted' });
  // queued behind the waiting move: once it ran, every earlier move has
  await m.event('pr_opened');
  assert.deepEqual(moves(gh).map((x) => (x as { optionId: string }).optionId), ['P1:Needs input', 'P1:Has PR']);
});

test('boardJson names the event of each warning, in event order', async () => {
  const dir = await runDir();
  await fs.writeFile(path.join(dir, BOARD_FILE), JSON.stringify({ version: 1, boards: {}, warnings: { merged: ['m1'], pr_opened: ['p1'], started: ['s1'] } }));
  assert.deepEqual((await boardJson(dir))?.warnings, ['started: s1', 'pr_opened: p1', 'merged: m1']);
});

test('boardJson drops a failed waiting move once the back move to started works', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
  gh.fail('setBoardColumn', 'HTTP 502');
  assert.equal((await move(gh, dir, 'waiting', WAIT)).length, 1);
  assert.equal((await boardJson(dir))?.warnings.length, 1);
  gh.heal('setBoardColumn');
  assert.deepEqual(await move(gh, dir, 'started', WAIT), []);
  assert.deepEqual((await boardJson(dir))?.warnings, []);
});

test('boardJson keeps a failed waiting move when the back move fails too', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
  await move(gh, dir, 'waiting', WAIT);
  await fs.writeFile(path.join(dir, BOARD_FILE), JSON.stringify({ ...(await saved(dir)), warnings: { waiting: ['w1'] } }));
  gh.fail('setBoardColumn', 'HTTP 502');
  assert.equal((await move(gh, dir, 'started', WAIT)).length, 1);
  const w = (await boardJson(dir))?.warnings ?? [];
  assert.equal(w.length, 2, w.join('\n'));
  assert.ok(w[0]!.startsWith('started: could not move the card'), w[0]);
  assert.equal(w[1], 'waiting: w1');
});

test('boardJson leaves the path out of a read error that names it', async (t) => {
  const dir = await runDir();
  const file = path.join(dir, BOARD_FILE);
  t.mock.method(fs, 'readFile', async () => {
    throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES', errno: -13, syscall: 'open', path: file });
  });
  assert.deepEqual((await boardJson(dir))?.warnings, ['board.json could not be read (EACCES: permission denied); check that it is a file perc can read']);
});

function lostText(dir: string): string {
  return `${path.join(dir, BOARD_FILE)} was unreadable and was replaced, so its waiting marks are lost; check the card's column by hand on each board where the run was waiting`;
}

test('boardMover.gate drops a failed waiting move once the gate decides, with no back move', async () => {
  for (const status of ['pass', 'fail'] as const) {
    const dir = await runDir();
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
    gh.fail('setBoardColumn', 'HTTP 502');
    const m = mover(gh, dir, [], { board: WAIT });
    let during: string[] | undefined;
    await m.gate(async () => {
      await m.waiting();
      during = (await boardJson(dir))?.warnings;
      return { status, outputs: {} };
    })(STEP, STEP, IO);
    assert.equal(during?.length, 1, status);
    assert.ok(during[0]!.startsWith('waiting: could not move the card'), during[0]);
    assert.deepEqual((await boardJson(dir))?.warnings, [], status);
    assert.equal(moves(gh).length, 1, status);
    assert.equal(gh.calls.filter((c) => c.method === 'issueBoards').length, 1, status);
  }
});

test('boardMover.gate keeps a failed waiting move when the gate does not decide', async () => {
  for (const how of ['escalate', 'throw'] as const) {
    const dir = await runDir();
    const gh = new FakeGh();
    gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
    gh.fail('setBoardColumn', 'HTTP 502');
    const m = mover(gh, dir, [], { board: WAIT });
    const gate = m.gate(async () => {
      await m.waiting();
      if (how === 'throw') throw new Error('aborted');
      return { status: 'escalate', reason: 'r', outputs: {} };
    });
    await (how === 'throw' ? assert.rejects(gate(STEP, STEP, IO), { message: 'aborted' }) : gate(STEP, STEP, IO));
    await m.event('merged');
    const w = (await boardJson(dir))?.warnings ?? [];
    assert.ok(w.some((x) => x.startsWith('waiting: could not move the card')), `${how}: ${w.join('\n')}`);
  }
});

test('boardMover.gate keeps the lost marks warning when it drops a failed waiting move', async () => {
  const dir = await runDir();
  await fs.writeFile(path.join(dir, BOARD_FILE), 'not json');
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
  gh.fail('setBoardColumn', 'HTTP 502');
  const m = mover(gh, dir, [], { board: WAIT });
  await m.gate(async () => {
    await m.waiting();
    return { status: 'pass', outputs: {} };
  })(STEP, STEP, IO);
  assert.deepEqual((await boardJson(dir))?.warnings, [`waiting: ${lostText(dir)}`]);
});

test('boardJson keeps the lost marks warning after a clean started', async () => {
  const dir = await runDir();
  const lost = lostText(dir);
  await fs.writeFile(path.join(dir, BOARD_FILE), JSON.stringify({ version: 1, boards: {}, warnings: { waiting: [lost, 'gh blip'] } }));
  const gh = new FakeGh();
  // left in Needs input with its mark lost: started has nothing to move it back from
  gh.boards.set(KEY, [card('Needs input', { columns: LATE_WAIT })]);
  assert.deepEqual(await move(gh, dir, 'started', WAIT), []);
  assert.deepEqual((await boardJson(dir))?.warnings, [`waiting: ${lost}`]);
});

test('boardMover.gate reports lost marks when board.json is unreadable as it drops a failed waiting move', async () => {
  const dir = await runDir();
  const gh = new FakeGh();
  gh.boards.set(KEY, [card('In Progress', { columns: LATE_WAIT })]);
  gh.fail('setBoardColumn', 'HTTP 502');
  const out: string[] = [];
  const m = mover(gh, dir, out, { board: WAIT });
  await m.gate(async () => {
    await m.waiting();
    await fs.writeFile(path.join(dir, BOARD_FILE), 'not json');
    return { status: 'pass', outputs: {} };
  })(STEP, STEP, IO);
  assert.deepEqual((await boardJson(dir))?.warnings, [`waiting: ${lostText(dir)}`]);
  assert.equal(out.at(-1), `board: ${lostText(dir)}`);
});
