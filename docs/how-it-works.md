# How it works

Nothing in Percolator is improvised at run time. Before the first step starts, the config is merged into a graph of steps. The graph stays fixed for the whole run, and each step's result is saved to disk before the next step begins.

```mermaid
flowchart LR
  subgraph config[Config layers]
    core --> grounds --> profile --> repo
  end
  repo --> rungraph[Run graph<br/>one pipeline]
  rungraph --> engine[Engine]
  engine -->|starts terminals with hc| agents[Agents and scripts]
  engine -->|run state| rundir["~/.percolator/runs"]
  agents -->|code| worktree[Worktree and branch]
  engine -->|gh| github[GitHub]
```

## The run graph

A pipeline is a list of stages. The graph adds what you configured around them: hooks (extra steps before or after a stage), gates (where the run waits for you) and loops (a stage sending work back to an earlier one, with a cap on rounds). This is the `feature` pipeline from the example config, where `approve-groom` is a gate node:

```mermaid
flowchart LR
  intake --> groom --> gate{{approve-groom}} --> plan --> implement --> review --> deliver
  gate -. reject .-> groom
  review -. findings, up to 3 rounds .-> implement
```

A step is done only when it has written `done.json` and its outputs. Each step's outputs become inputs of the steps after it, so a stage reads what earlier stages wrote.

## Where the work happens

Each run works in its own git worktree at `<repo>/.worktrees/<run-id>`, on a branch named `percolator/<run-id>`. The worktree is inside the repo, so the repo's agent trust covers it, and it never shows up in `git status`. The run's record (each step's task, outputs and logs) lives in `~/.percolator/runs/<run-id>`.

A run that opens a stack of pull requests works on one branch per layer instead, `percolator/<run-id>-l<k>`, kept in step with GitHub's `gh stack` extension (see [Stacked PRs](pipelines.md#stacked-prs)).

## Deterministic

- The graph is built and checked before the first step, and never changes. A router or a fan-out does not change its own run: it starts new, linked runs. A stacking run always has its stack steps, which pass when the change is small enough for one pull request.
- Shared policy from git is pinned to a commit in `percolator.lock`.
- Run ids, terminal names and everything a run posts on GitHub are stable or marked, so a resumed run finds them instead of creating them twice.

## Bounded

- Every loop has a round cap. At the cap, the run pauses and asks you what to do.
- Every stop is visible in `perc status`, with the command that answers it (see [Steering a run](steering.md)).
