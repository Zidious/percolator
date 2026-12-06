# The engine

Nothing in Percolator is improvised at run time. The config is merged into a graph before the first step starts, the graph is fixed for the whole run, and each step's result is written to disk before the next step begins.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagram-engine-dark.svg">
  <img alt="Engine: four config layers merge into the run graph of one pipeline (feature shown), which the engine walks through a runtime that starts agent terminals with hc; state goes to the run directory, code to a worktree, and GitHub is reached through gh. Runs start from perc run, a router's route step, a fan-out step or a stack step (new linked runs, one per slice for a fan-out, one per PR for a stack) or a perc watch trigger, and a run's graph never changes once it starts." src="../assets/diagram-engine-light.svg" width="100%">
</picture>

The layers merge into one graph per pipeline: its stages, your hooks and bounded back-edges (loops back to an earlier stage, with a round cap). `runGraph` hands each step to the runtime and saves state after it. A step counts as done only when it has written `done.json` and its outputs. The terminal's status is used only to notice an agent that needs you.

Each run works in its own git worktree at `<repo>/.worktrees/<run-id>`, on a branch named `percolator/<run-id>`. The worktree is inside the repo, so the repo's agent trust covers it, and Percolator lists `.worktrees/` in `.git/info/exclude` so it never shows up in `git status`.

**Deterministic**

- The graph is built and validated before the first step. A router does not change its own graph: it hands the ticket to a new, linked run (see [Triage](pipelines.md#triage)). A fan-out does not either: each slice is a linked run of its own (see [Fan-out](pipelines.md#fan-out)). Nor does a stack: after implement, a stacking run cuts its commits into one linked run per pull request, run bottom first, and then ends; once it has, `perc watch` follows the stack and starts the pipelines its events name (see [Stacked PRs](pipelines.md#stacked-prs)).
- Grounds are pinned to a commit in `percolator.lock`.
- Run ids, terminal names, posted comments and what an exit creates are stable or marked, so a resume finds them instead of duplicating them.

**Bounded**

- Every loop has a round cap. Review and a stage that loops through `max_rounds` pause at their cap and ask you about the findings left (`perc answer`); in a round you grant there only the findings you ticked count (the template's review prompt checks only those), and anything new it notices goes to its notes, which the PR or comment body carries instead of asking you again; an `on_fail` back-edge pauses the run and escalates to you. A gate without `on_fail` loops back to the stage it follows the same way, 3 rounds at most.
- `perc resume` on a run paused at an `on_fail` cap grants exactly one more round.
