import { parseGateCommand } from './gate-command.ts';
import { parseGateComment } from './gate-comment.ts';
import type { IssueComment } from './gh.ts';

export type Command = { decision: 'approve' | 'reject'; feedback: string; runId?: string };

/**
 * The decision a comment makes, if its first line is an approve or reject command; the groom gate has no items and
 * refuses a fix, so none is read. A first word that is `self` or shaped like a run id names the run it answers
 * (`/percolator approve <run-id>`, `/percolator reject <run-id> <feedback>`).
 */
export function parseCommand(body: string, self?: string): Command | undefined {
  const cmd = parseGateCommand(body, Number.MAX_SAFE_INTEGER, self);
  if (!cmd) return undefined;
  return cmd.decision === 'approve' || cmd.decision === 'reject' ? cmd : undefined;
}

export type PriorDecision = { decision: 'approve' | 'reject'; by: string; url: string; feedback?: string };
export type PriorGroom = { text: string; gateUrl: string; decision?: PriorDecision };

const GATE = /^<!-- percolator:gate run=(\S+) step=(\S+) round=(\d+) -->/;
const NOTE = /^<!-- percolator:decision run=(\S+) step=(\S+) round=(\d+) decision=(approve|reject) -->\n(?:Approved|Rejected) locally by @(\S+) via `perc (?:approve|reject)`(?:: ([\s\S]*?))?\.?\n?$/;
const SECTION = '### groomed_ticket\n\n';
const END = /\n\n(?:### |Reply `\/percolator approve)/;

function groomedText(body: string): string | undefined {
  const at = body.indexOf(SECTION);
  if (at < 0) return undefined;
  const rest = body.slice(at + SECTION.length);
  const end = END.exec(rest);
  const text = (end ? rest.slice(0, end.index) : rest).trim();
  // a truncated ticket is not the whole ticket: not worth reusing
  return text === '' || /\n… \(truncated; /.test(`\n${text}`) ? undefined : text;
}

/**
 * The newest groomed ticket an earlier run posted on the issue (comments oldest first) in any gate comment
 * carrying a groomed_ticket section, whatever the gate's step is called, with the decision
 * on it: the first `/percolator approve|reject` by an approver after it, or the gate's own note of a local
 * decision. A decision posted after a newer gate comment belongs to that newer one. A gate comment edited in
 * place records its own decision (approval line, rejected round); a later `/percolator approve` is only a
 * fallback for a round-1 gate that died before recording, and a later reject is already in its history.
 */
export function findPriorGroom(comments: readonly IssueComment[], approvers: readonly string[]): PriorGroom | undefined {
  const allowed = new Set(approvers.map((a) => a.toLowerCase()));
  let current: (PriorGroom & { run: string; step: string; round: string; edited: boolean; lateApprove: boolean }) | undefined;
  for (const c of comments) {
    const body = c.body.replace(/\r\n/g, '\n');
    const gc = parseGateComment(body);
    if (gc) {
      if (!gc.outputs.includes(SECTION)) continue;
      const text = groomedText(gc.outputs);
      if (text === undefined) {
        current = undefined;
        continue;
      }
      const rejected = gc.rejected.find((r) => r.round === gc.round);
      const decision: PriorDecision | undefined =
        gc.approvedBy !== undefined
          ? { decision: 'approve', by: gc.approvedBy, url: c.url }
          : rejected
            ? { decision: 'reject', by: rejected.by, url: c.url, ...(rejected.feedback ? { feedback: rejected.feedback } : {}) }
            : undefined;
      // an edited comment keeps its round-1 createdAt: only in round 1 is a later approve this round's
      const lateApprove = gc.round === 1 && gc.rejected.length === 0;
      current = { text, gateUrl: c.url, run: gc.runId, step: gc.stepId, round: String(gc.round), edited: true, lateApprove, ...(decision ? { decision } : {}) };
      continue;
    }
    const g = GATE.exec(body);
    if (g) {
      if (!body.includes(SECTION)) continue;
      const text = groomedText(body);
      current = text === undefined ? undefined : { text, gateUrl: c.url, run: g[1]!, step: g[2]!, round: g[3]!, edited: false, lateApprove: true };
      continue;
    }
    if (current === undefined || current.decision !== undefined) continue;
    const note = NOTE.exec(body);
    if (note) {
      if (!current.edited && note[1] === current.run && note[2] === current.step && note[3] === current.round) {
        current.decision = {
          decision: note[4] as 'approve' | 'reject',
          by: note[5]!,
          url: c.url,
          ...(note[6] ? { feedback: note[6] } : {}),
        };
      }
      continue;
    }
    if (!allowed.has(c.author.toLowerCase())) continue;
    const cmd = parseCommand(body, current.run);
    // a command naming another run answers that run's gate, not this one
    if (cmd?.runId !== undefined && cmd.runId !== current.run) continue;
    if (cmd && !(current.edited && (cmd.decision === 'reject' || !current.lateApprove))) {
      current.decision = { decision: cmd.decision, by: c.author, url: c.url, ...(cmd.feedback ? { feedback: cmd.feedback } : {}) };
    }
  }
  if (current === undefined) return undefined;
  const { run: _run, step: _step, round: _round, edited: _edited, lateApprove: _lateApprove, ...prior } = current;
  return prior;
}
