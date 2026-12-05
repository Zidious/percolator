import path from 'node:path';
import type { StepHandler } from '../../runtime/herdr-runtime.ts';
import { writeFileAtomic } from '../../util/fs.ts';
import type { Gh } from '../gh.ts';
import { exitMarker } from '../markers.ts';
import { parsePr } from '../ticket.ts';
import { defineExit } from './define.ts';
import { latestOutput } from './latest.ts';

/** The `pr_comment` exit: posts the latest `comment` output on the pull request in `inputs.pr`, once per run and step. */
export function githubPrComment(o: {
  gh: Gh;
  runDir: string;
  runId: string;
  repo: string;
  inputs: Record<string, string>;
}): StepHandler {
  return defineExit('github.pr_comment', o.runDir, async (step, ctx, io) => {
    const pr = parsePr(o.inputs['pr'] ?? '', o.repo);
    const text = await latestOutput(ctx, o.runDir, 'comment');
    if (text === undefined) return { escalate: 'no step wrote a comment output; write comment.md in the stage before the exit' };
    const marker = exitMarker(o.runId, step.id);
    const bodyFile = path.join(io.stepDir, 'comment-body.md');
    await writeFileAtomic(bodyFile, `${text.trimEnd()}\n\n${marker}\n`);
    // a crash after posting leaves the comment but no saved comment_url: find it by its marker and edit it
    const existing = await o.gh.findComment(pr.repo, pr.number, marker);
    let url: string;
    if (existing) {
      await o.gh.editComment(pr.repo, existing.id, bodyFile);
      url = existing.url;
    } else {
      url = await o.gh.comment(pr.repo, pr.number, bodyFile);
    }
    return { write: { comment_url: url } };
  });
}
