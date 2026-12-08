import type { StepHandler } from '../runtime/herdr-runtime.ts';
import { stackPromote } from '../stack/promote.ts';
import { stackPush } from '../stack/push.ts';
import { stackRebase } from '../stack/rebase.ts';
import { stackSeed } from '../stack/seed.ts';
import { percolatorStack } from '../stack/step.ts';
import { githubComment } from '../tracker/exits/comment.ts';
import { githubOpenIssues } from '../tracker/exits/issues.ts';
import { githubPrComment } from '../tracker/exits/pr-comment.ts';
import { githubPrivateForkPr } from '../tracker/exits/private-fork.ts';
import { githubRelease } from '../tracker/exits/release.ts';
import { percolatorReport } from '../tracker/exits/report.ts';
import { githubPrReview } from '../tracker/exits/review.ts';
import type { BuiltinName } from '../tracker/index.ts';
import { githubIntake } from '../tracker/intake.ts';
import { githubOpenPr } from '../tracker/pr.ts';
import { githubPrReply } from '../tracker/pr-reply.ts';
import { parseTicket } from '../tracker/ticket.ts';
import type { ValidateResult } from '../validate.ts';
import { runDir as runDirOf } from '../workspace/run-dir.ts';
import type { BoardMover } from './board.ts';
import { startLinkedRun } from './child.ts';
import { fanOut, percolatorSeed } from './fan-out.ts';
import { newRunId } from './meta.ts';
import type { RunMeta } from './meta.ts';
import type { DriverDeps } from './prepare.ts';
import { routeHandoff, routeRules } from './route.ts';

/** Builtins that may have no handler: a step running one escalates (`no builtin "<name>" is installed`). */
type OptionalBuiltin =
  | 'percolator.seed'
  | 'percolator.stack_seed';

/**
 * A handler for every builtin; `percolator.seed` only in a fan-out pipeline, so a seed step elsewhere escalates.
 * `percolator.stack_seed` only in a PR run of a stack.
 */
export type BuiltinHandlers = Record<Exclude<BuiltinName, OptionalBuiltin>, StepHandler> & Partial<Record<OptionalBuiltin, StepHandler>>;

/**
 * `openPr`, moving the ticket's card to pr_opened once it passes; a stack's PR runs after the first leave it, as the
 * card is the whole stack's. Its outcome is returned unchanged.
 */
export function movesCardOnPr(openPr: StepHandler, meta: Pick<RunMeta, 'stack'>, board: BoardMover | undefined): StepHandler {
  return async (step, ctx, io) => {
    const outcome = await openPr(step, ctx, io);
    if (outcome.status === 'pass' && (meta.stack === undefined || meta.stack.k === 1)) await board?.event('pr_opened');
    return outcome;
  };
}

/** The builtin handlers of run `runId`, wired to its meta, its validated config, the driver deps and the run's gate (stack.promote asks through it). */
export function builtinHandlers({
  deps,
  meta,
  v,
  dir,
  runId,
  now,
  gate,
  board,
}: {
  deps: DriverDeps;
  meta: RunMeta;
  v: ValidateResult;
  dir: string;
  runId: string;
  now: () => Date;
  gate: StepHandler;
  board?: BoardMover;
}): BuiltinHandlers {
  const ticket = meta.ticket === undefined ? undefined : parseTicket(meta.ticket);
  // an issue exit's `next`: one linked run of that pipeline per issue it opened
  const nextRuns = (next: string | undefined) =>
    next === undefined
      ? {}
      : {
          next: {
            newId: (url: string) => newRunId({ issue: parseTicket(url).number, pipeline: next }, now()),
            start: (url: string, child: string) => startLinkedRun({ parent: meta, pipeline: next, ticket: url, runId: child }, deps),
          },
        };
  // the stack's event builtins act on the PR of the run's `pr` input
  const stackEvent = {
    gh: deps.gh, home: deps.home, runDir: dir, worktree: meta.worktree, repo: meta.repo, inputs: meta.inputs, runId, base: meta.base,
  };
  return {
    'github.intake': githubIntake({
      gh: deps.gh,
      runDir: dir,
      ...(ticket !== undefined ? { ticket } : {}),
      pipeline: meta.pipeline,
      runId,
      inputs: meta.inputs,
      ...(v.tracker?.approvers !== undefined ? { approvers: v.tracker.approvers } : {}),
    }),
    'github.open_pr': movesCardOnPr(githubOpenPr({
      gh: deps.gh,
      runDir: dir,
      worktree: meta.worktree,
      branch: meta.branch,
      base: meta.base,
      repo: meta.repo,
      pipeline: meta.pipeline,
      runId,
      ...(meta.fanOut !== undefined ? { slice: { title: meta.fanOut.title } } : {}),
      ...(meta.stack !== undefined
        ? {
            stack: {
              parentDir: runDirOf(deps.home, meta.stack.parent),
              parent: meta.stack.parent,
              k: meta.stack.k,
              n: meta.stack.n,
              firstPr: v.pipeline.stack?.first_pr ?? 'ready',
            },
          }
        : {}),
    }), meta, board),
    'github.comment': githubComment({ gh: deps.gh, runDir: dir, runId }),
    'percolator.report': percolatorReport({ runDir: dir }),
    'github.open_issues': githubOpenIssues({ gh: deps.gh, runDir: dir, runId, repo: meta.repo, ...nextRuns(v.pipeline.next) }),
    'github.release': githubRelease({
      gh: deps.gh,
      runDir: dir,
      worktree: meta.worktree,
      branch: meta.branch,
      repo: meta.repo,
      inputs: meta.inputs,
    }),
    'github.pr_review': githubPrReview({ gh: deps.gh, runDir: dir, runId, inputs: meta.inputs, repo: meta.repo }),
    'github.pr_reply': githubPrReply({
      gh: deps.gh,
      runDir: dir,
      runId,
      repo: meta.repo,
      worktree: meta.worktree,
      inputs: meta.inputs,
    }),
    'github.pr_comment': githubPrComment({ gh: deps.gh, runDir: dir, runId, inputs: meta.inputs, repo: meta.repo }),
    'percolator.route_rules': routeRules({
      gh: deps.gh,
      runDir: dir,
      spec: v.pipeline,
      specs: v.pipelines,
      profile: v.profile,
      ...(v.tracker?.approvers !== undefined ? { approvers: v.tracker.approvers } : {}),
    }),
    'percolator.route': routeHandoff({ deps, meta, spec: v.pipeline, specs: v.pipelines }),
    'percolator.fan_out': fanOut({ deps, meta, spec: v.pipeline }),
    'percolator.stack': percolatorStack({ deps, meta, spec: v.pipeline }),
    ...(v.pipeline.fan_out !== undefined
      ? { 'percolator.seed': percolatorSeed({ runDir: dir, meta, home: deps.home, output: v.pipeline.fan_out.slices.output }) }
      : {}),
    'stack.rebase': stackRebase(stackEvent),
    'stack.push': stackPush(stackEvent),
    'stack.promote': stackPromote({
      gh: deps.gh,
      gate,
      home: deps.home,
      runDir: dir,
      repo: meta.repo,
      inputs: meta.inputs,
      runId,
      promote: (stackPipeline) => v.pipelines[stackPipeline]?.stack?.promote ?? 'ask',
    }),
    ...(meta.stack !== undefined ? { 'percolator.stack_seed': stackSeed({ runDir: dir, meta, home: deps.home }) } : {}),
    'github.private_fork_pr': githubPrivateForkPr({
      gh: deps.gh,
      runDir: dir,
      worktree: meta.worktree,
      branch: meta.branch,
      base: meta.base,
      repo: meta.repo,
      inputs: meta.inputs,
    }),
  };
}
