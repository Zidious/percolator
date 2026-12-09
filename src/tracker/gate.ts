import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { NodeOutcome, RunContext } from '../engine/runtime.ts';
import type { Step } from '../graph/build.ts';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { collectOutputs } from '../runtime/outcome.ts';
import { exists, writeFileAtomic } from '../util/fs.ts';
import { toPosix } from '../util/paths.ts';
import { commentIdOf } from './gh.ts';
import type { Gh, IssueComment } from './gh.ts';
import { cutLabel, fixFeedback, LABEL_MAX, parseGateComment, renderGateComment, withRejection } from './gate-comment.ts';
import type { GateComment } from './gate-comment.ts';
import { parseGateCommand } from './gate-command.ts';
import { followStage, gateItems, outputBefore, presetFrom, presetReply, readItems, withNote, writeItems } from './gate-items.ts';
import type { ItemsFile } from './gate-items.ts';
import { DecisionSchema, earlierDecision, earlierGate, gateJson, readGate, readJson, waitingFile } from './gate-store.ts';
import type { Decision, SavedGate, Waiting } from './gate-store.ts';
import { issueMetaIfAny } from './intake.ts';
import type { IssueMeta } from './intake.ts';
import { refusedMarker } from './markers.ts';

const OUTPUT_CAP = 60000;
const BODY_CAP = 65000;

/** The gh login of whoever decides locally; the OS user (as one handle) when gh cannot say. */
export async function deciderLogin(gh: Gh, username: () => string = () => os.userInfo().username): Promise<string> {
  try {
    const login = await gh.user();
    if (login !== '') return login;
  } catch {
    // gh not logged in or unreachable: fall back to the OS user
  }
  return username().replace(/\s+/g, '-');
}

export { parseCommand } from './prior-groom.ts';

/**
 * The outputs, sorted by key, within `cap` characters of output text. `exact` counts every character (headings,
 * blank lines, the truncation line) against the cap; without it only the output text counts, as gates always did.
 */
async function renderOutputs(runDir: string, runId: string, outputs: Record<string, string>, cap: number, exact = false): Promise<string> {
  const parts: string[] = [];
  let budget = cap;
  for (const key of Object.keys(outputs).sort()) {
    const rel = outputs[key]!;
    if (!rel.toLowerCase().endsWith('.md')) continue;
    const abs = path.resolve(runDir, rel);
    const text = (await fs.readFile(abs, 'utf8')).trim();
    const head = `${parts.length > 0 ? '\n\n' : ''}### ${key}\n\n`;
    // run-relative: a local absolute path would leak into a public comment
    const tail = `\n… (truncated; full text in ${toPosix(rel)} of run ${runId})`;
    if (exact) {
      // no room for even a heading and the truncation line: leave the rest out
      if (budget < head.length + tail.length) break;
      budget -= head.length;
    }
    if (text.length > budget) {
      parts.push(`### ${key}\n\n${text.slice(0, Math.max(0, budget - (exact ? tail.length : 0)))}${tail}`);
      break;
    }
    budget -= text.length;
    parts.push(`### ${key}\n\n${text}`);
  }
  return parts.join('\n\n');
}

function previousStepOutputs(step: Step, ctx: RunContext): Record<string, string> {
  const steps = ctx.graph.steps;
  const at = steps.findIndex((s) => s.id === step.id);
  for (let i = (at < 0 ? steps.length : at) - 1; i >= 0; i--) {
    const out = ctx.previousOutputs[steps[i]!.id];
    if (out && Object.keys(out).length > 0) return out;
  }
  return {};
}

/** The latest output `key` of the steps before the gate (nearest first): never the gate's own or a later step's. */
const relBefore = (step: Step, ctx: RunContext, key: string): string | undefined =>
  outputBefore(ctx.graph.steps, step.id, ctx.previousOutputs, key)?.rel;

/** Each `show` key of the gate with its latest output before the gate (`rel` absent when none wrote it). */
export function showOutputs(step: Step, ctx: RunContext): { key: string; rel?: string }[] {
  return (step.def?.show ?? []).map((key) => {
    const rel = relBefore(step, ctx, key);
    return rel === undefined ? { key } : { key, rel };
  });
}

/**
 * The gate's shown outputs within `cap` characters: the first in full, later ones folded; one that does not fit
 * becomes a line naming its file (later ones are still tried), a key never written says so.
 */
export async function renderShown(runDir: string, runId: string, shown: { key: string; rel?: string }[], cap: number): Promise<string> {
  const parts: string[] = [];
  let budget = cap;
  const add = (part: string): boolean => {
    const cost = part.length + (parts.length > 0 ? 2 : 0);
    if (cost > budget) return false;
    budget -= cost;
    parts.push(part);
    return true;
  };
  for (const { key, rel } of shown) {
    // a file gone or unreadable is as good as never written
    const read = rel === undefined ? undefined : await fs.readFile(path.resolve(runDir, rel), 'utf8').catch(() => undefined);
    if (rel === undefined || read === undefined) {
      add(`### ${key}\n\n_Not written._`);
      continue;
    }
    const text = read.trim();
    const part = parts.length === 0 ? `### ${key}\n\n${text}` : `<details><summary>${key}</summary>\n\n${text}\n\n</details>`;
    // run-relative: a local absolute path would leak into a public comment
    if (!add(part)) add(`### ${key}\n\n_Too long for this comment (${text.length} characters): ${toPosix(rel)} in run ${runId}._`);
  }
  return parts.join('\n\n');
}

/** The items of the gate's findings output, with the preset an earlier fix answer gives them. */
async function findingsItems(step: Step, ctx: RunContext, runDir: string, stepDir: string): Promise<ItemsFile> {
  const rel = relBefore(step, ctx, step.def!.findings!);
  const text = rel === undefined ? '' : (await fs.readFile(path.resolve(runDir, rel), 'utf8').catch(() => '')).trim();
  const items = gateItems(text);
  const f: ItemsFile = { ...(rel === undefined ? {} : { source: toPosix(rel) }), items };
  if (step.def?.ticked === 'forward' && (step.def.noted ?? 'back') === 'back') {
    const earlier = await earlierDecision(stepDir);
    if (earlier?.items) {
      const preset = presetFrom(items, { items: earlier.items.items, decision: earlier.decision });
      if (Object.keys(preset).length > 0) f.preset = preset;
    }
  }
  return f;
}

/** The stage a gate's fail goes back to: its back-edge's target, else the stage of the last stage step before it. */
function backStage(step: Step, ctx: RunContext): string {
  const steps = ctx.graph.steps;
  const route = ctx.graph.failRoutes?.[step.id];
  const edge = route === undefined ? undefined : ctx.graph.backEdges?.[route];
  const target = edge === undefined ? undefined : steps[edge.toStepIndex]?.stage;
  if (target !== undefined) return target;
  return followStage(steps, step.id) ?? step.stage;
}

/** The checklist fields of the gate comment: whole, else labels cut to 80, else a line naming the findings file. */
function checklistFields(step: Step, ctx: RunContext, f: ItemsFile | undefined, fits: (g: Partial<GateComment>) => boolean): Partial<GateComment> {
  if (f === undefined) return {};
  if (f.items.length === 0) return { items: 'none', key: step.def!.findings! };
  const ticked = step.def?.ticked ?? 'back';
  const base: Partial<GateComment> = ticked === 'back' ? { ticked, backTo: backStage(step, ctx) } : { ticked };
  for (const max of [LABEL_MAX, 80]) {
    const g = { ...base, items: f.items.map((it, i) => ({ n: i + 1, label: cutLabel(it.label, max), ...(it.tag ? { tag: it.tag } : {}) })) };
    if (fits(g)) return g;
  }
  return { ...base, items: { count: f.items.length, see: f.source ?? step.def!.findings! } };
}

/** What a fix writes; `approve` marks one that ticked nothing on a ticked: back gate, which is a plain approve. */
export type FixResult = { status: 'pass' | 'fail'; files: Record<string, string>; ticked: number; of: number; approve?: true };

/** What a fix decision writes: its status and output files, or why the decision cannot apply to the gate's items. */
export function fixResult(step: Step, f: ItemsFile | undefined, d: Decision): FixResult | { invalid: string } {
  if (f === undefined || f.items.length === 0) return { invalid: 'decision: this gate has no items to tick; write approve or reject' };
  const all = f.items;
  const notes = d.notes ?? {};
  const lists = all.length === 1 ? '1' : `1–${all.length}`;
  const invalid = (why: string) => ({ invalid: `${why}; write numbers from ${lists} and resume the run` });
  const outside = (n: number) => n < 1 || n > all.length;
  const badAgree = (d.agree ?? []).find(outside);
  if (badAgree !== undefined) return invalid(`agree: there is no item ${badAgree} (the gate lists ${lists})`);
  for (const key of Object.keys(notes)) {
    if (!/^[1-9]\d*$/.test(key)) return invalid(`notes: "${key}" is not an item number`);
    if (outside(Number(key))) return invalid(`notes: there is no item ${key} (the gate lists ${lists})`);
  }
  // a note ticks its item
  const nums = [...new Set([...(d.agree ?? []), ...Object.keys(notes).map(Number)])].sort((a, b) => a - b);
  const via = d.via === 'comment' ? `comment ${d.url}` : d.decision === 'approve' ? 'perc approve' : 'perc answer';
  const text = (n: number) => all[n - 1]!.text.trim();
  const noted = (n: number) => withNote(text(n), notes[String(n)]);
  const block = (parts: string[]) => `${parts.join('\n\n')}\n`;
  const unticked = all.map((_, i) => i + 1).filter((n) => !nums.includes(n));
  const by = d.by;
  if ((step.def?.ticked ?? 'back') === 'back') {
    // nothing ticked: the owner lets the work go on as it is
    if (nums.length === 0) {
      return { status: 'pass', files: { 'approval.md': `Approved by @${by} via ${via}.\n` }, ticked: 0, of: all.length, approve: true };
    }
    const head = `Fix requested by @${by}: address exactly these ${nums.length} ${nums.length === 1 ? 'item' : 'items'} the owner ticked at ${step.id}, nothing else.`;
    const general = d.feedback ? [`## General feedback\n\n${d.feedback}`] : [];
    return {
      status: 'fail',
      files: { 'findings.md': block([head, ...nums.map(noted), ...general]), 'ticked.md': block(nums.map(text)) },
      ticked: nums.length,
      of: all.length,
    };
  }
  const files: Record<string, string> = {};
  if (nums.length > 0) files['ticked.md'] = block(nums.map(noted));
  const redo = nums.filter((n) => notes[String(n)] !== undefined);
  if ((step.def?.noted ?? 'back') === 'back' && redo.length > 0) {
    // h1 groups above the items' own `## ` headings, so the stage tells them apart and keeps the others as they are
    const section = (title: string, ns: number[], fmt: (n: number) => string) =>
      `# ${title}\n\n${ns.length === 0 ? 'None.' : ns.map(fmt).join('\n\n')}`;
    files['findings.md'] = block([
      `@${by} sent ${step.id}'s answer back: redo the items under # Redo as the owner's notes ask, then write ${step.def.findings}.md again in full, keeping the items under # Approved and # Declined unchanged, with the same headings.`,
      section('Redo', redo, noted),
      section('Approved', nums.filter((n) => !redo.includes(n)), text),
      section('Declined', unticked, text),
    ]);
    return { status: 'fail', files, ticked: nums.length, of: all.length };
  }
  files['approval.md'] = `Approved by @${by} via ${via}: ${nums.length} of ${all.length} items go on.\n`;
  if (unticked.length > 0) files['declined.md'] = block([`Declined by @${by} at ${step.id}:`, ...unticked.map(text)]);
  const replies = all.flatMap((it, i) => {
    const n = i + 1;
    const applied = nums.includes(n);
    const reply = d.replies?.[String(n)] ?? presetReply(it, f.preset?.[String(n)], applied);
    if (it.reply === undefined || reply === undefined) return [];
    return [{ n, id: it.id, ...(it.link === undefined ? {} : { comment: it.link }), body: reply.text, post: reply.post, applied }];
  });
  if (replies.length > 0) files['replies.json'] = `${JSON.stringify(replies, null, 2)}\n`;
  return { status: 'pass', files, ticked: nums.length, of: all.length };
}

/**
 * What a decision writes as a fix: a fix's result, or, on a ticked: forward gate with items, an approve's as a fix that
 * ticks none (every item declined, the declined replies drafted); undefined for any other decision.
 */
export function asFix(step: Step, f: ItemsFile | undefined, d: Decision): FixResult | { invalid: string } | undefined {
  if (d.decision === 'fix') return fixResult(step, f, d);
  if (d.decision === 'approve' && step.def?.ticked === 'forward' && f !== undefined && f.items.length > 0) {
    return fixResult(step, f, { ...d, agree: [] });
  }
  return undefined;
}

const escalate = (reason: string): NodeOutcome => ({ status: 'escalate', outputs: {}, reason });
const invalidFix = (io: { stepDir: string }, why: string) => escalate(`${path.join(io.stepDir, 'decision.json')} is invalid: ${why}`);

/** A rejected `sleep` means the driver is being stopped: it propagates instead of escalating. */
class Aborted {
  readonly cause: unknown;
  constructor(cause: unknown) {
    this.cause = cause;
  }
}

/** `<run dir>/gate-skipped.json`: ids of bare gate commands skipped as ambiguous; kept across attempts and steps. */
const skippedFile = (runDir: string) => path.join(runDir, 'gate-skipped.json');

async function readSkipped(runDir: string): Promise<Set<number>> {
  try {
    const ids: unknown = JSON.parse(await fs.readFile(skippedFile(runDir), 'utf8'));
    return new Set(Array.isArray(ids) ? ids.filter((x): x is number => typeof x === 'number') : []);
  } catch {
    return new Set();
  }
}

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function githubGate(o: {
  gh: Gh;
  runDir: string;
  runId: string;
  approvers?: string[];
  pollMs?: number;
  trackerPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** whether another run's gate waits on this run's ticket: a command naming no run then answers neither (default: none) */
  otherGatesWaiting?: () => Promise<boolean>;
  /** called once the gate is waiting, with its comment url (undefined when it waits only locally) */
  onWaiting?: (stepId: string, commentUrl: string | undefined) => void;
}): StepHandler {
  const pollMs = o.pollMs ?? 2000;
  const trackerPollMs = o.trackerPollMs ?? 30000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;

  /** A gate on a run without an issue: nothing is posted, only a local decision.json ends the wait. */
  const waitLocally = async (step: Step, io: { stepDir: string; outputsDir: string }): Promise<NodeOutcome> => {
    const waitingPath = waitingFile(o.runDir);
    const waiting: Waiting = { stepId: step.id, stepDir: io.stepDir, since: new Date(now()).toISOString() };
    await writeFileAtomic(waitingPath, `${JSON.stringify(waiting, null, 2)}\n`);
    try {
      o.onWaiting?.(step.id, undefined);
      const decisionFile = path.join(io.stepDir, 'decision.json');
      while (!(await exists(decisionFile))) {
        await sleep(pollMs).catch((err: unknown) => {
          throw new Aborted(err);
        });
      }
      const parsed = DecisionSchema.safeParse(await readJson(decisionFile).catch((e) => `unreadable: ${msg(e)}`));
      if (!parsed.success) {
        return escalate(`${decisionFile} is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; ')}`);
      }
      await fs.rm(waitingPath, { force: true });
      return await decided(step, io, parsed.data as Decision);
    } finally {
      await fs.rm(waitingPath, { force: true }).catch(() => {});
    }
  };

  /** approval.md on approve (pass), findings.md with the feedback on reject (fail); a fix writes what fixResult says. */
  const decided = async (
    step: Step,
    io: { stepDir: string; outputsDir: string },
    decision: Decision,
    fix?: FixResult,
  ): Promise<NodeOutcome> => {
    await fs.mkdir(io.outputsDir, { recursive: true });
    let status: 'pass' | 'fail';
    // only a fix, or an approve on a ticked: forward gate, reads the items
    const readsItems = decision.decision === 'fix' || (decision.decision === 'approve' && step.def?.ticked === 'forward');
    const r = fix ?? (readsItems ? asFix(step, await readItems(io.stepDir), decision) : undefined);
    if (r !== undefined) {
      if ('invalid' in r) return invalidFix(io, r.invalid);
      for (const [name, text] of Object.entries(r.files)) await writeFileAtomic(path.join(io.outputsDir, name), text);
      status = r.status;
    } else if (decision.decision === 'approve') {
      const via = decision.via === 'comment' ? `comment ${decision.url}` : 'perc approve';
      await writeFileAtomic(path.join(io.outputsDir, 'approval.md'), `Approved by @${decision.by} via ${via}.\n`);
      status = 'pass';
    } else {
      const why = decision.feedback && decision.feedback !== '' ? decision.feedback : '(no feedback given)';
      await writeFileAtomic(path.join(io.outputsDir, 'findings.md'), `Rejected by @${decision.by}: ${why}\n`);
      status = 'fail';
    }
    const collected = await collectOutputs(io.outputsDir, o.runDir);
    if ('error' in collected) return escalate(`gate ${step.id}: ${collected.error}`);
    return { status, outputs: collected.outputs };
  };

  /** This round's marked gate comment: from gate.json (this attempt's or an earlier one's), else found on the issue and edited, else posted. */
  const ensureGateComment = async (
    step: Step,
    ctx: RunContext,
    io: { stepDir: string; ask?: string },
    meta: IssueMeta,
    round: number,
    items: ItemsFile | undefined,
  ): Promise<SavedGate> => {
    const gateFile = path.join(io.stepDir, 'gate.json');
    let saved = await readGate(gateFile);
    if (!saved) {
      // an earlier attempt of this round (an escalation, then a resume) already put the text up:
      // no gh write, and replies since then still count
      saved = await earlierGate(io.stepDir, round);
      if (saved) await writeFileAtomic(gateFile, gateJson(saved));
    }
    if (saved) return saved;
    const self = (await o.gh.user()).toLowerCase();
    let found: { c: IssueComment; g: GateComment } | undefined;
    for (const c of (await o.gh.issue(meta.repo, meta.number)).comments) {
      if (c.author.toLowerCase() !== self) continue;
      const g = parseGateComment(c.body);
      if (g?.runId === o.runId && g.stepId === step.id) {
        found = { c, g };
        break;
      }
    }
    const plain = { runId: o.runId, stepId: step.id, round, rejected: found?.g.rejected ?? [] };
    // GitHub refuses a body over 65536 chars: the header, every round's feedback and the checklist come first
    const frameLength = (g: Partial<GateComment>) => renderGateComment({ ...plain, ...g, outputs: '' }).length;
    const frame = { ...plain, ...checklistFields(step, ctx, items, (g) => frameLength(g) <= BODY_CAP) };
    // the outputs add themselves and a blank line; a plain gate keeps its old count, which left that line out
    const asked = io.ask === undefined ? 0 : io.ask.length + 2;
    const cap = Math.min(OUTPUT_CAP, BODY_CAP - frameLength(frame) - asked - (frame.items === undefined && step.def?.show === undefined ? 0 : 2));
    const shown =
      step.def?.show === undefined
        ? await renderOutputs(o.runDir, o.runId, previousStepOutputs(step, ctx), cap, frame.items !== undefined)
        : await renderShown(o.runDir, o.runId, showOutputs(step, ctx), cap);
    const outputs = [io.ask, shown].filter((s) => s !== undefined && s !== '').join('\n\n');
    const body = renderGateComment({ ...frame, outputs });
    const bodyFile = path.join(io.stepDir, 'gate-comment.md');
    await writeFileAtomic(bodyFile, body);
    if (found) {
      // replies to earlier rounds came before this edit, so the poll below never counts them
      const editedAt = await o.gh.editComment(meta.repo, found.c.id, bodyFile);
      saved = { commentUrl: found.c.url, commentId: found.c.id, round, postedAt: editedAt };
    } else {
      const before = new Date(now()).toISOString();
      const url = await o.gh.comment(meta.repo, meta.number, bodyFile);
      // the comment exists now: a failed lookup must not escalate, or the resume would search again
      const posted = await o.gh
        .issue(meta.repo, meta.number)
        .then((i) => i.comments.find((c) => c.url === url))
        .catch(() => undefined);
      saved = { commentUrl: url, commentId: commentIdOf(url), round, postedAt: posted?.createdAt ?? before };
    }
    await writeFileAtomic(gateFile, gateJson(saved));
    return saved;
  };

  /** Comment ids answered by this driver; a resume finds its refusals on the issue by their marker instead. */
  const refused = new Set<number>();

  /** Best-effort: one reply per unreadable `/percolator fix` comment, saying why; the gate waits on. */
  const refuse = async (io: { stepDir: string }, meta: IssueMeta, c: IssueComment, why: string, items: number): Promise<void> => {
    if (refused.has(c.id)) return;
    try {
      const marker = refusedMarker(c.id);
      if (!(await o.gh.findComment(meta.repo, meta.number, marker))) {
        const bodyFile = path.join(io.stepDir, 'refused.md');
        const text = `@${c.author} \`/percolator fix\` was not applied: ${why}.${items > 0 ? ' Reply again with numbers from the list above.' : ''}`;
        await writeFileAtomic(bodyFile, `${text}\n\n${marker}\n`);
        await o.gh.comment(meta.repo, meta.number, bodyFile);
      }
      refused.add(c.id);
    } catch {
      // tried again on the next tracker poll
    }
  };

  /** Polls for a local decision.json, and every `trackerPollMs` for an approver's command posted after `postedAt`. */
  const waitForDecision = async (
    io: { stepDir: string },
    meta: IssueMeta,
    approvers: string[],
    postedAt: string,
    itemCount: number,
  ): Promise<{ decision: Decision } | { escalated: NodeOutcome }> => {
    const decisionFile = path.join(io.stepDir, 'decision.json');
    const postedMs = Date.parse(postedAt);
    let decision: Decision | undefined;
    let lastPoll: number | undefined;
    let skipped: Set<number> | undefined;
    while (!decision) {
      if (await exists(decisionFile)) {
        const parsed = DecisionSchema.safeParse(await readJson(decisionFile).catch((e) => `unreadable: ${msg(e)}`));
        if (!parsed.success) {
          return { escalated: escalate(`${decisionFile} is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; ')}`) };
        }
        decision = parsed.data as Decision;
        break;
      }
      if (lastPoll === undefined || now() - lastPoll >= trackerPollMs) {
        lastPoll = now();
        try {
          const issue = await o.gh.issue(meta.repo, meta.number);
          const candidates: IssueComment[] = issue.comments
            .filter((c) => Date.parse(c.createdAt) > postedMs && approvers.includes(c.author.toLowerCase()))
            .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
          let others: boolean | undefined;
          for (const c of candidates) {
            const cmd = parseGateCommand(c.body, itemCount, o.runId);
            if (!cmd) continue;
            if (cmd.runId !== undefined) {
              if (cmd.runId !== o.runId) continue;
            } else {
              // ambiguous once is ambiguous for good: a bare command skipped while another gate waited is recorded
              // and never taken later, when that gate has ended (it was meant for one of them, maybe the other)
              skipped ??= await readSkipped(o.runDir);
              if (skipped.has(c.id)) continue;
              others ??= (await o.otherGatesWaiting?.()) ?? false;
              if (others) {
                skipped.add(c.id);
                await writeFileAtomic(skippedFile(o.runDir), `${JSON.stringify([...skipped])}\n`);
                continue;
              }
            }
            if (cmd.decision === 'invalid') {
              await refuse(io, meta, c, cmd.why, itemCount);
              continue;
            }
            const feedback = cmd.feedback === '' ? {} : { feedback: cmd.feedback };
            if (cmd.decision === 'fix') {
              const notes = Object.keys(cmd.notes).length === 0 ? {} : { notes: cmd.notes };
              decision = { decision: 'fix', agree: cmd.agree, ...notes, ...feedback, by: c.author, via: 'comment', url: c.url };
            } else {
              decision = { decision: cmd.decision, ...feedback, by: c.author, via: 'comment', url: c.url };
            }
            // a resume after the driver dies finds the decision here instead of asking again, and a later
            // attempt of the step reads what the owner decided last
            await writeFileAtomic(decisionFile, `${JSON.stringify(decision, null, 2)}\n`);
            break;
          }
        } catch {
          // retried on the next tracker poll
        }
        if (decision) break;
      }
      await sleep(pollMs).catch((err: unknown) => {
        throw new Aborted(err);
      });
    }
    return { decision };
  };

  /** Best-effort: the comment shows the outcome, and a later run reuses the round only by reading it. */
  const recordOnComment = async (
    io: { stepDir: string },
    meta: IssueMeta,
    commentId: number,
    round: number,
    decision: Decision,
    fix: FixResult | undefined,
  ): Promise<void> => {
    try {
      // a legacy url without `#issuecomment-` has no id: id 0 could be any other comment
      const current =
        commentId > 0 ? (await o.gh.issue(meta.repo, meta.number)).comments.find((c) => c.id === commentId) : undefined;
      const parsed = current && parseGateComment(current.body);
      if (current && parsed) {
        const next: GateComment =
          fix?.status === 'pass' && !fix.approve
            ? { ...parsed, approvedBy: decision.by, approved: `${fix.ticked} of ${fix.of} items go on.` }
            : decision.decision === 'approve' || fix?.approve
              ? { ...parsed, approvedBy: decision.by }
              : decision.decision === 'fix'
                ? withRejection(parsed, { round, by: decision.by, feedback: fixFeedback(decision) })
                : withRejection(parsed, { round, by: decision.by, ...(decision.feedback !== undefined ? { feedback: decision.feedback } : {}) });
        const body = renderGateComment(next);
        if (body !== current.body.replace(/\r\n/g, '\n')) {
          const bodyFile = path.join(io.stepDir, 'gate-comment.md');
          await writeFileAtomic(bodyFile, body);
          await o.gh.editComment(meta.repo, commentId, bodyFile);
        }
      }
    } catch {
      // the run goes on: the decision itself is already made
    }
  };

  return async (step, ctx, io) => {
    // a conditional gate (when_output: issues) stops only when there is something to approve
    const when = step.def?.when_output;
    if (when !== undefined && !ctx.graph.steps.some((s) => ctx.previousOutputs[s.id]?.[when])) return { status: 'pass', outputs: {} };
    const waitingPath = waitingFile(o.runDir);
    let wroteWaiting = false;
    try {
      // written once per attempt: a resume numbers the same items
      let items: ItemsFile | undefined;
      if (step.def?.findings !== undefined) {
        items = await readItems(io.stepDir);
        if (items === undefined) {
          items = await findingsItems(step, ctx, o.runDir, io.stepDir);
          await writeItems(io.stepDir, items);
        }
      }
      const meta = await issueMetaIfAny(o.runDir);
      if (meta === undefined) return await waitLocally(step, io);
      const approvers = (o.approvers ?? [await o.gh.user()]).map((a) => a.toLowerCase());
      // keyed on the round, not the attempt: an escalation after posting re-runs the gate in a new
      // attempt dir, and that attempt must find (not re-post) this round's comment
      const round = ctx.state.history.filter((h) => h.stepId === step.id && (h.status === 'pass' || h.status === 'fail')).length + 1;

      let commentUrl: string;
      let commentId: number;
      let postedAt: string;
      try {
        ({ commentUrl, commentId, postedAt } = await ensureGateComment(step, ctx, io, meta, round, items));
      } catch (err) {
        return escalate(`gate ${step.id}: ${msg(err)}`);
      }

      const waiting: Waiting = { stepId: step.id, stepDir: io.stepDir, since: new Date(now()).toISOString(), commentUrl };
      await writeFileAtomic(waitingPath, `${JSON.stringify(waiting, null, 2)}\n`);
      wroteWaiting = true;
      o.onWaiting?.(step.id, commentUrl);

      const waited = await waitForDecision(io, meta, approvers, postedAt, items?.items.length ?? 0);
      if ('escalated' in waited) return waited.escalated;
      const { decision } = waited;

      // decided once: the comment records what the outputs say
      const fix = asFix(step, items, decision);
      if (fix !== undefined && 'invalid' in fix) return invalidFix(io, fix.invalid);
      await recordOnComment(io, meta, commentId, round, decision, fix);

      await fs.rm(waitingPath, { force: true });
      wroteWaiting = false;
      return await decided(step, io, decision, fix);
    } catch (err) {
      if (err instanceof Aborted) throw err.cause;
      return escalate(`gate ${step.id}: ${msg(err)}`);
    } finally {
      if (wroteWaiting) await fs.rm(waitingPath, { force: true }).catch(() => {});
    }
  };
}
