/** Names of the builtin nodes Percolator handles itself; the single source for validation and drive. */
export const BUILTIN_NAMES = [
  'github.intake',
  'github.open_pr',
  'github.comment',
  'github.open_issues',
  'percolator.report',
  'github.release',
  'github.pr_review',
  'github.pr_reply',
  'github.private_fork_pr',
  'percolator.route_rules',
  'percolator.route',
  'percolator.fan_out',
  'percolator.seed',
  'percolator.stack',
  'percolator.stack_seed',
  'stack.rebase',
  'stack.push',
  'stack.promote',
  'github.pr_comment',
] as const;
export type BuiltinName = (typeof BUILTIN_NAMES)[number];

/** How a pipeline ends: each exit kind is run by one builtin on the pipeline's last stage. */
export const EXIT_KINDS = ['pr', 'comment', 'issue', 'none', 'release', 'pr_review', 'private_fork_pr', 'stack_promote', 'pr_comment'] as const;
export type ExitKind = (typeof EXIT_KINDS)[number];

export type Exit = {
  /** the builtin that runs the exit stage */
  builtin: BuiltinName;
  /** what Percolator does there, for errors: "Percolator <verb> itself" */
  verb: string;
  /** the output key the exit writes, part of the exit stage's contract (none: it may write nothing) */
  output?: string;
  /**
   * what the pipeline must declare for this exit, checked at validate: a required ticket, a required input
   * (`is` says what it is, for the error that asks for it), a tag (an input or an earlier stage's output), or the
   * output an earlier step must write for the exit to post (`comment`: comment.md)
   */
  needs?: { ticket?: true; input?: { name: string; is: string }; tag?: true; output?: string };
};

export const EXITS: Readonly<Record<ExitKind, Exit>> = Object.freeze({
  pr: { builtin: 'github.open_pr', verb: 'opens the PR', output: 'pr_url' },
  comment: { builtin: 'github.comment', verb: 'posts the comment', output: 'comment_url', needs: { ticket: true, output: 'comment' } },
  issue: { builtin: 'github.open_issues', verb: 'opens the issues' },
  none: { builtin: 'percolator.report', verb: 'ends the run' },
  release: { builtin: 'github.release', verb: 'tags the release', output: 'release_url', needs: { tag: true } },
  pr_review: { builtin: 'github.pr_review', verb: 'posts the review', output: 'review_url', needs: { input: { name: 'pr', is: 'the pull request to review' }, output: 'review' } },
  private_fork_pr: { builtin: 'github.private_fork_pr', verb: 'opens the PR', output: 'pr_url', needs: { input: { name: 'advisory', is: 'the GHSA id' } } },
  stack_promote: { builtin: 'stack.promote', verb: 'promotes the PR', output: 'promoted', needs: { ticket: true, input: { name: 'pr', is: 'the stacked pull request' } } },
  pr_comment: { builtin: 'github.pr_comment', verb: 'posts the comment on the PR', output: 'comment_url', needs: { input: { name: 'pr', is: 'the pull request to comment on' }, output: 'comment' } },
});

/** The exit a stage binding runs: a single node whose builtin is an exit's. */
export function exitOf(nodes: readonly { builtin?: string }[] | undefined): ExitKind | undefined {
  return nodes?.length === 1 ? EXIT_KINDS.find((k) => EXITS[k].builtin === nodes[0]!.builtin) : undefined;
}

/** The exit tail: the trailing stages whose binding runs an exit (exitOf), in stage order. */
export function exitTail(
  stages: readonly string[],
  bindingOf: (stage: string) => readonly { builtin?: string }[] | undefined,
): { stage: string; kind: ExitKind }[] {
  const tail: { stage: string; kind: ExitKind }[] = [];
  for (let i = stages.length - 1; i >= 0; i--) {
    const kind = exitOf(bindingOf(stages[i]!));
    if (kind === undefined) break;
    tail.unshift({ stage: stages[i]!, kind });
  }
  return tail;
}
