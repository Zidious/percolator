import path from 'node:path';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { nodeExec } from '../util/exec.ts';
import type { Exec } from '../util/exec.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { defineExit } from './exits/define.ts';
import { latestOutput, latestOutputRel } from './exits/latest.ts';
import type { Gh, IssueComment } from './gh.ts';
import { replyMarker } from './markers.ts';
import { parsePr } from './ticket.ts';

/** One reply the owner approved at a gate (`replies.json`, written by the gate). */
type Reply = { n: number; id: string; comment?: string; body: string; post: boolean; applied: boolean };

const DISCUSSION = /#discussion_r(\d+)$/;
const PR_COMMENT = /#(?:issuecomment|pullrequestreview)-\d+$/;

/** The entries of `replies.json`, or why it cannot be read. */
function parseReplies(text: string): Reply[] | { why: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { why: 'it is not JSON' };
  }
  if (!Array.isArray(json)) return { why: 'it is not a list' };
  const fields: [keyof Reply, string, (v: unknown) => boolean][] = [
    ['n', 'a number', (v) => Number.isInteger(v) && (v as number) >= 1],
    ['id', 'text', (v) => typeof v === 'string' && v !== ''],
    ['body', 'text', (v) => typeof v === 'string'],
    ['post', 'true or false', (v) => typeof v === 'boolean'],
    ['applied', 'true or false', (v) => typeof v === 'boolean'],
  ];
  for (const [i, e] of json.entries()) {
    const entry = (e ?? {}) as Record<string, unknown>;
    for (const [key, is, ok] of fields) if (!ok(entry[key])) return { why: `entry ${i + 1} needs ${key} (${is})` };
    if (entry['comment'] !== undefined && typeof entry['comment'] !== 'string') {
      return { why: `entry ${i + 1} needs comment (text) or none` };
    }
  }
  return json as Reply[];
}

/** `commits.md`: lines `<item id> <sha>`, each item's sha cut to 7. */
function parseCommits(text: string | undefined): Map<string, string> {
  const shas = new Map<string, string>();
  for (const line of (text ?? '').split('\n')) {
    const m = /^(\S+)\s+([0-9a-f]{7,40})\b/i.exec(line.trim());
    if (m) shas.set(m[1]!, m[2]!.slice(0, 7));
  }
  return shas;
}

/**
 * `github.pr_reply`: posts the replies the owner approved at a gate (the latest `replies` output) on the PR (input
 * `pr`, else the latest `pr_url`), once: each body carries `replyMarker`, and one found on the PR is not posted
 * again. With the node's `resolve: true`, resolves the review threads of the applied items. Writes
 * `replies_posted` (per item: the reply's url, or why it was skipped).
 */
export function githubPrReply(o: {
  gh: Gh;
  runDir: string;
  runId: string;
  repo: string;
  worktree: string;
  inputs: Record<string, string>;
  exec?: Exec;
}): StepHandler {
  const exec = o.exec ?? nodeExec;
  return defineExit('github.pr_reply', o.runDir, async (step, ctx, io) => {
    const rel = latestOutputRel(ctx, 'replies');
    if (rel === undefined) return { write: { replies_posted: 'No replies to post.' } };
    // a recorded replies output whose file is gone holds approved replies: never pass over them
    const text = await latestOutput(ctx, o.runDir, 'replies');
    if (text === undefined) return { escalate: `${rel} is missing; restore it (or answer the gate again) and resume the run` };
    const replies = parseReplies(text);
    if (!Array.isArray(replies)) return { escalate: `${rel} is invalid: ${replies.why}; fix it and resume the run` };
    if (replies.length === 0) return { write: { replies_posted: 'No replies to post.' } };
    // the reply marker and commits.md key on the id: a second item with it would read as already posted
    const twice = replies.find((r, i) => replies.findIndex((x) => x.id === r.id) !== i);
    if (twice !== undefined) {
      return { escalate: `${rel} has two items with id ${twice.id}; give each item its own id (## F<n> …) and resume the run` };
    }

    const ref = o.inputs['pr']?.trim() || (await latestOutput(ctx, o.runDir, 'pr_url'))?.trim();
    if (!ref) return { escalate: 'no PR to reply on; give the run --input pr=<n> or run it after github.open_pr' };
    const pr = parsePr(ref, o.repo);

    const shas = parseCommits(await latestOutput(ctx, o.runDir, 'commits'));
    let head: Promise<string> | undefined;
    const shortHead = async (): Promise<string> => {
      const r = await exec('git', ['rev-parse', '--short', 'HEAD'], { cwd: o.worktree });
      if (r.code !== 0) throw new Error(`git rev-parse --short HEAD failed in ${o.worktree}: ${r.stderr.trim()}; check the worktree and resume the run`);
      return r.stdout.trim();
    };
    const commitOf = async (id: string) => shas.get(id) ?? (await (head ??= shortHead()));

    // what is already on the PR, so a resume finds the replies it posted before instead of posting them again
    let onPr: IssueComment[] | undefined;
    const existing = async () =>
      (onPr ??= [...(await o.gh.prReviewComments(pr.repo, pr.number)), ...(await o.gh.prComments(pr.repo, pr.number))]);

    const onThisPr = (link: string): boolean => {
      try {
        const ref = parsePr(link);
        return ref.repo === pr.repo && ref.number === pr.number;
      } catch {
        return false;
      }
    };

    const linkOf = (r: Reply): { ours: boolean; id: string | undefined } => {
      const ours = r.comment !== undefined && onThisPr(r.comment);
      return { ours, id: ours ? DISCUSSION.exec(r.comment!)?.[1] : undefined };
    };

    // a link may point at any comment of a thread; GitHub replies and resolves through the thread's first one.
    // Map every link before posting, so one on no thread escalates before anything is posted.
    const roots = new Map<string, number>();
    for (const r of replies) {
      const id = linkOf(r).id;
      if (id === undefined || roots.has(id) || !(r.post || (step.def?.resolve === true && r.applied))) continue;
      const root = await o.gh.reviewThreadRoot(pr.repo, pr.number, Number(id));
      if (root === undefined) {
        const posts = r.post;
        const resolves = step.def?.resolve === true && r.applied;
        const skip = posts && resolves ? 'its post and applied' : posts ? 'its post' : 'its applied';
        return {
          escalate: `comment ${id} of item ${r.id} is on no review thread of ${pr.repo}#${pr.number}; fix its Comment: link in ${rel} (or set ${skip} to false) and resume the run`,
        };
      }
      roots.set(id, root);
    }

    const lines: string[] = [];
    for (const r of replies) {
      const { ours, id: thread } = linkOf(r);
      let line: string;
      if (!r.post) line = 'skipped: not to be posted';
      else if (r.comment === undefined) line = 'skipped: no comment to reply to';
      else if (!ours || (thread === undefined && !PR_COMMENT.test(r.comment))) line = `skipped: ${r.comment} is not a PR comment`;
      else {
        const marker = replyMarker(o.runId, r.id);
        let url = (await existing()).find((c) => c.body.includes(marker))?.url;
        if (url === undefined) {
          const body = r.body.includes('{commit}') ? r.body.replaceAll('{commit}', await commitOf(r.id)) : r.body;
          const bodyFile = path.join(io.stepDir, `reply-${r.n}.md`);
          if (thread !== undefined) {
            await writeFileAtomic(bodyFile, `${body.trim()}\n\n${marker}\n`);
            url = await o.gh.replyToReviewComment(pr.repo, pr.number, roots.get(thread)!, bodyFile);
          } else {
            await writeFileAtomic(bodyFile, `Re: ${r.comment}\n\n${body.trim()}\n\n${marker}\n`);
            url = await o.gh.prComment(pr.repo, pr.number, bodyFile);
          }
        }
        line = url;
      }
      if (step.def?.resolve === true && r.applied && thread !== undefined) {
        await o.gh.resolveReviewThread(pr.repo, pr.number, roots.get(thread)!);
        line += ' (thread resolved)';
      }
      lines.push(`${r.id}: ${line}`);
    }
    return { write: { replies_posted: lines.join('\n') } };
  });
}
