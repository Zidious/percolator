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
import { parseGateComment, renderGateComment, withRejection } from './gate-comment.ts';
import type { GateComment } from './gate-comment.ts';
import { DecisionSchema, earlierGate, gateJson, readGate, readJson, waitingFile } from './gate-store.ts';
import type { Decision, SavedGate, Waiting } from './gate-store.ts';
import { issueMetaIfAny } from './intake.ts';
import type { IssueMeta } from './intake.ts';
import { parseCommand } from './prior-groom.ts';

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

async function renderOutputs(runDir: string, runId: string, outputs: Record<string, string>, cap: number): Promise<string> {
  const parts: string[] = [];
  let budget = cap;
  for (const key of Object.keys(outputs).sort()) {
    const rel = outputs[key]!;
    if (!rel.toLowerCase().endsWith('.md')) continue;
    const abs = path.resolve(runDir, rel);
    const text = (await fs.readFile(abs, 'utf8')).trim();
    if (text.length > budget) {
      // run-relative: a local absolute path would leak into a public comment
      parts.push(`### ${key}\n\n${text.slice(0, budget)}\n… (truncated; full text in ${toPosix(rel)} of run ${runId})`);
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

const escalate = (reason: string): NodeOutcome => ({ status: 'escalate', outputs: {}, reason });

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

  /** approval.md on approve (pass), findings.md with the feedback on reject (fail). */
  const decided = async (step: Step, io: { outputsDir: string }, decision: Decision): Promise<NodeOutcome> => {
    await fs.mkdir(io.outputsDir, { recursive: true });
    let status: 'pass' | 'fail';
    if (decision.decision === 'approve') {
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
    io: { stepDir: string },
    meta: IssueMeta,
    round: number,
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
    const frame = { runId: o.runId, stepId: step.id, round, rejected: found?.g.rejected ?? [] };
    // GitHub refuses a body over 65536 chars: the header and every round's feedback come first
    const cap = Math.min(OUTPUT_CAP, BODY_CAP - renderGateComment({ ...frame, outputs: '' }).length);
    const outputs = await renderOutputs(o.runDir, o.runId, previousStepOutputs(step, ctx), cap);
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

  /** Polls for a local decision.json, and every `trackerPollMs` for an approver's command posted after `postedAt`. */
  const waitForDecision = async (
    io: { stepDir: string },
    meta: IssueMeta,
    approvers: string[],
    postedAt: string,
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
            const cmd = parseCommand(c.body, o.runId);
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
            decision = {
              decision: cmd.decision,
              ...(cmd.feedback === '' ? {} : { feedback: cmd.feedback }),
              by: c.author,
              via: 'comment',
              url: c.url,
            };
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
  ): Promise<void> => {
    try {
      // a legacy url without `#issuecomment-` has no id: id 0 could be any other comment
      const current =
        commentId > 0 ? (await o.gh.issue(meta.repo, meta.number)).comments.find((c) => c.id === commentId) : undefined;
      const parsed = current && parseGateComment(current.body);
      if (current && parsed) {
        const next: GateComment =
          decision.decision === 'approve'
            ? { ...parsed, approvedBy: decision.by }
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
        ({ commentUrl, commentId, postedAt } = await ensureGateComment(step, ctx, io, meta, round));
      } catch (err) {
        return escalate(`gate ${step.id}: ${msg(err)}`);
      }

      const waiting: Waiting = { stepId: step.id, stepDir: io.stepDir, since: new Date(now()).toISOString(), commentUrl };
      await writeFileAtomic(waitingPath, `${JSON.stringify(waiting, null, 2)}\n`);
      wroteWaiting = true;
      o.onWaiting?.(step.id, commentUrl);

      const waited = await waitForDecision(io, meta, approvers, postedAt);
      if ('escalated' in waited) return waited.escalated;
      const { decision } = waited;

      await recordOnComment(io, meta, commentId, round, decision);

      await fs.rm(waitingPath, { force: true });
      wroteWaiting = false;
      return await decided(step, io, decision);
    } catch (err) {
      if (err instanceof Aborted) throw err.cause;
      return escalate(`gate ${step.id}: ${msg(err)}`);
    } finally {
      if (wroteWaiting) await fs.rm(waitingPath, { force: true }).catch(() => {});
    }
  };
}
