import path from 'node:path';
import { runGit } from '../grounds/git.ts';
import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { stackPrBody } from '../stack/body.ts';
import { readStack, updateStackPr, writePrDescription } from '../stack/file.ts';
import { cliStackGit } from '../stack/git.ts';
import type { StackGit } from '../stack/git.ts';
import { oneLine } from '../util/errors.ts';
import { writeFileAtomic } from '../util/fs.ts';
import type { Gh } from './gh.ts';
import { defineExit } from './exits/define.ts';
import type { ExitResult } from './exits/define.ts';
import { latestOutput } from './exits/latest.ts';
import { noticedNotes } from './exits/notes.ts';
import { issueMetaIfAny } from './intake.ts';

/**
 * `Closes #<n>` (none without an issue), then the trimmed description, then the notes of the verify rounds. A fan-out slice's PR is one of several
 * for the issue: it says `Part of #<n>`, so merging it leaves the issue open for the other slices.
 */
export function prBody(issueNumber: number | undefined, description?: string, o: { slice?: boolean; notes?: string } = {}): string {
  const text = description?.trim();
  const ref = o.slice === true ? 'Part of' : 'Closes';
  const parts = [
    ...(issueNumber !== undefined ? [`${ref} #${issueNumber}`] : []),
    ...(text ? [text] : []),
    ...(o.notes ? [o.notes] : []),
  ];
  return parts.length === 0 ? '' : `${parts.join('\n\n')}\n`;
}

const defaultPush = async (worktree: string, branch: string): Promise<void> => {
  await runGit(['push', '--set-upstream', 'origin', '--', branch], worktree);
};

export function githubOpenPr(o: {
  gh: Gh;
  runDir: string;
  worktree: string;
  branch: string;
  base: string;
  /** for a run without an issue: the repo (`host/owner/repo`), and the pipeline and run id of its title */
  repo?: string;
  pipeline?: string;
  runId?: string;
  /** a fan-out slice run: its PR is titled `<issue title or pipeline>: <slice title>` and closes nothing */
  slice?: { title: string };
  /**
   * a PR run of a stack: PR `k` of `n`, whose parent run (dir `parentDir`) keeps stack.json and the PR's description;
   * PR 1 opens per `firstPr`, the others as drafts
   */
  stack?: { parentDir: string; parent: string; k: number; n: number; firstPr: 'ready' | 'draft'; git?: StackGit };
  push?: (worktree: string, branch: string) => Promise<void>;
}): StepHandler {
  return defineExit('github.open_pr', o.runDir, async (_step, ctx, io): Promise<ExitResult> => {
    const sg = o.stack;
    const resumeRun = o.runId === undefined ? 'resume the run' : `perc resume ${o.runId}`;
    const git = sg?.git ?? cliStackGit;
    if (sg !== undefined) {
      const busy = await git.inProgress(o.worktree);
      if (busy !== undefined) {
        return {
          escalate: `a ${busy} is still in progress in ${o.worktree}; finish it (git ${busy} --continue), then ${resumeRun}`,
        };
      }
    }
    const issue = await issueMetaIfAny(o.runDir);
    const repo = issue?.repo ?? o.repo;
    if (repo === undefined) return { escalate: 'the run has no issue and no repository to open the PR in' };
    const description = await latestOutput(ctx, o.runDir, 'pr_body');
    const notes = await noticedNotes(ctx, o.runDir);
    const rest = [description?.trim(), notes].filter((x): x is string => !!x).join('\n\n');
    const stackFile = sg === undefined ? undefined : await readStack(sg.parentDir);
    if (sg !== undefined && stackFile === undefined) return { escalate: `${path.join(sg.parentDir, 'stack.json')} does not exist; restore it or delete run ${sg.parent}` };
    const body =
      sg !== undefined && stackFile !== undefined
        ? stackPrBody({
            issue: stackFile.issue,
            k: sg.k,
            n: sg.n,
            parent: sg.parent,
            prs: stackFile.prs.map((p) => ({ title: p.title, ...(p.url !== undefined ? { url: p.url } : {}) })),
            rest,
          })
        : prBody(issue?.number, description, { slice: o.slice !== undefined, ...(notes ? { notes } : {}) });
    const sectionTitle = stackFile?.prs.find((p) => p.k === sg?.k)?.title ?? '';
    const fallback =
      sg !== undefined
        ? `${issue?.title ?? o.pipeline} (${sg.k}/${sg.n}): ${sectionTitle}`
        : o.slice !== undefined ? `${issue?.title ?? o.pipeline}: ${o.slice.title}` : (issue?.title ?? `${o.pipeline}: ${o.runId}`);
    const title = (await latestOutput(ctx, o.runDir, 'pr_title'))?.trim() || fallback;

    await (o.push ?? defaultPush)(o.worktree, o.branch);
    const bodyFile = path.join(io.stepDir, 'pr-body.md');
    await writeFileAtomic(bodyFile, body);

    // a crash after createPr leaves the PR but no saved pr_url: look it up first, then edit
    const existing = await o.gh.findPr(repo, o.branch);
    const draft = sg !== undefined && (sg.k >= 2 || sg.firstPr === 'draft');
    let url: string;
    let number: number;
    if (existing) {
      await o.gh.editPr(repo, existing.number, bodyFile);
      url = existing.url;
      number = existing.number;
    } else {
      url = await o.gh.createPr(repo, {
        base: o.base.replace(/^origin\//, ''),
        head: o.branch,
        title,
        bodyFile,
        ...(draft ? { draft: true } : {}),
      });
      const parsed = /\/pull\/(\d+)/.exec(url)?.[1];
      if (parsed !== undefined) number = Number(parsed);
      else {
        // gh printed something else: the PR may still exist, so ask for it by its branch
        const made = await o.gh.findPr(repo, o.branch);
        if (!made) {
          return {
            escalate: `gh pr create printed "${oneLine(url).slice(0, 200)}", not a PR URL, and no open PR has the branch ${o.branch}; check the repository's PRs, then ${resumeRun}`,
          };
        }
        url = made.url;
        number = made.number;
      }
    }
    if (sg !== undefined) {
      await writePrDescription(sg.parentDir, number, rest);
      const head = await git.revParse(o.worktree, 'HEAD');
      const onto = await git.revParse(o.worktree, o.base);
      await updateStackPr(sg.parentDir, sg.k, {
        number,
        url,
        state: draft ? 'draft' : 'ready',
        ...(head !== undefined ? { head } : {}),
        ...(onto !== undefined ? { onto } : {}),
      });
    }
    return { write: { pr_url: url } };
  });
}
