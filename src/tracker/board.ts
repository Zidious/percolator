import type { BoardCard } from './gh.ts';

export const BOARD_EVENTS = ['started', 'waiting', 'pr_opened', 'merged'] as const;
export type BoardEvent = (typeof BOARD_EVENTS)[number];
export type BoardConfig = Partial<Record<BoardEvent, string>>;

export const COMMON_COLUMNS: Readonly<Record<BoardEvent, readonly string[]>> = {
  started: ['In Progress', 'Doing', 'WIP'],
  waiting: [],
  pr_opened: ['Has PR', 'In review', 'Code review'],
  merged: ['Done', 'Closed', 'Released'],
};

/** A card in one of these never moves. */
export const FINAL_COLUMNS: readonly string[] = ['Done', 'Closed', 'Released'];

/** Lower case, letters and digits only. */
export function columnKey(name: string): string {
  return name.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** Trimmed, lower-cased, NFC, without variation selectors (such as U+FE0E and U+FE0F after an emoji). */
const plainName = (name: string): string => name.normalize('NFC').replace(/\p{Variation_Selector}/gu, '').trim().toLowerCase();

/** Same `columnKey`; names with no letters or digits (emoji only) compare by `plainName` instead. */
export function sameColumn(a: string, b: string): boolean {
  const ka = columnKey(a);
  const kb = columnKey(b);
  return ka === '' || kb === '' ? plainName(a) === plainName(b) : ka === kb;
}

/** The explicit column as a one-item list, else the common names. */
export function wantedColumns(board: BoardConfig, e: BoardEvent): readonly string[] {
  const explicit = board[e];
  return explicit === undefined ? COMMON_COLUMNS[e] : [explicit];
}

export type Column = { fieldId: string; fieldName: string; optionId: string; name: string; index: number };

/** The field named Status first, then the other single-select fields in board order; the first with a wanted name (tried in order) wins. When a field has two options with the same normalised name, the first in board order wins. */
export function findColumn(card: BoardCard, wanted: readonly string[], fieldId?: string): Column | undefined {
  const fields = fieldId === undefined
    ? [...card.fields.filter((f) => sameColumn(f.name, 'Status')), ...card.fields.filter((f) => !sameColumn(f.name, 'Status'))]
    : card.fields.filter((f) => f.id === fieldId);
  for (const f of fields) {
    for (const w of wanted) {
      const index = f.options.findIndex((o) => sameColumn(o.name, w));
      if (index >= 0) {
        const o = f.options[index]!;
        return { fieldId: f.id, fieldName: f.name, optionId: o.id, name: o.name, index };
      }
    }
  }
  return undefined;
}

export type MovePlan =
  | { kind: 'move'; to: Column; current: string | null }
  | { kind: 'stay'; current: string | null }
  | { kind: 'missing'; wanted: readonly string[] }
  | { kind: 'no-started' };

/** The name of the final option held in Status, the target field, or the explicitly configured merged field; unrelated side fields are ignored. */
function finalOption(card: BoardCard, board: BoardConfig, targetField: string | undefined): string | undefined {
  const merged = board.merged === undefined ? undefined : findColumn(card, [board.merged]);
  for (const f of card.fields.filter((x) => sameColumn(x.name, 'Status') || x.id === targetField || x.id === merged?.fieldId)) {
    const option = f.options.find((x) => x.id === card.values[f.id]);
    if (option === undefined) continue;
    if (FINAL_COLUMNS.some((n) => sameColumn(n, option.name))) return option.name;
    if (findColumn(card, wantedColumns(board, 'merged'), f.id)?.optionId === option.id) return option.name;
  }
  return undefined;
}

/** `waitingOption`: the option this run moved the card to on `waiting`, when it is marked. */
export function planMove(card: BoardCard, board: BoardConfig, e: BoardEvent, o: { waitingOption?: string } = {}): MovePlan {
  const wanted = wantedColumns(board, e);
  // The back move is checked in the field the card waited in, which may not be the field the wanted names first match.
  const markedField = e === 'started' && o.waitingOption !== undefined
    ? card.fields.find((f) => card.values[f.id] === o.waitingOption)
    : undefined;
  const back = markedField === undefined ? undefined : findColumn(card, wanted, markedField.id);
  const to = back ?? findColumn(card, wanted);
  const final = finalOption(card, board, to?.fieldId ?? markedField?.id);
  if (final !== undefined) return { kind: 'stay', current: final };
  if (to === undefined) return { kind: 'missing', wanted };
  let started: Column | undefined;
  if (e === 'waiting') {
    started = findColumn(card, wantedColumns(board, 'started'), to.fieldId);
    if (started === undefined) return { kind: 'no-started' };
  }
  const options = card.fields.find((f) => f.id === to.fieldId)?.options ?? [];
  const currentId = card.values[to.fieldId];
  const currentIndex = currentId === undefined ? -1 : options.findIndex((x) => x.id === currentId);
  const current = currentIndex >= 0 ? options[currentIndex]!.name : null;
  if (back !== undefined && currentId === o.waitingOption) return { kind: 'move', to, current };
  if (e === 'waiting') {
    if (current !== null && currentId === to.optionId) return { kind: 'stay', current };
    return current === null || currentIndex <= started!.index ? { kind: 'move', to, current } : { kind: 'stay', current };
  }
  return current === null || currentIndex < to.index ? { kind: 'move', to, current } : { kind: 'stay', current };
}

/** config show: each event's explicit column, or its common names; waiting only when set. */
export function boardColumns(board: BoardConfig): Partial<Record<BoardEvent, string | string[]>> {
  const out: Partial<Record<BoardEvent, string | string[]>> = {};
  for (const e of BOARD_EVENTS) {
    const explicit = board[e];
    if (explicit !== undefined) out[e] = explicit;
    else if (COMMON_COLUMNS[e].length > 0) out[e] = [...COMMON_COLUMNS[e]];
  }
  return out;
}
