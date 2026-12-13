# Pipelines

A pipeline is a named list of stages, what runs each one, the inputs a run takes, and how it ends. `feature` is built in; every other pipeline lists its own stages under `pipelines:`.

```yaml
pipelines:
  hotfix:
    description: Small fix, no grooming
    inputs:
      severity: { description: sev1 … sev3 }
    stages: [intake, implement, review, deliver]
    exit: pr
    bindings:
      implement: { agent: claude, model: opus, prompt: "Fix the issue. Severity: {{input_severity}}." }
      review: { agent: claude, model: sonnet, max_rounds: 2 }
```

- `stages` start with `intake` and end with the **exit**. Left unbound, intake reads the issue and the exit stage runs the builtin of `exit`.
- `inputs` are values a run takes with `--input <name>=<value>`; prompts read them as `{{input_<name>}}`.
- `ticket` is `required` (the default), `optional` or `none`. A `ticket: none` pipeline runs on its inputs alone, and its gates are answered with `perc approve` or `perc reject`.
- `default: true` marks the pipeline `perc run` uses without `--pipeline`.
- The init config's `feature` has an `approve-groom` gate after groom. Remove it to skip the approval, change it like any gate, or copy it into another pipeline with groom, where an approved groomed ticket is reused too.

`perc validate` checks every pipeline of the profile, and `perc pipelines` lists the ones a repo can use. Every key is in the [config reference](reference/config.md#pipeline).

## Exits

The exit is a builtin that Percolator runs itself, never an agent. It reads what earlier stages wrote and acts on GitHub.

| `exit` | What it does | Needs |
|---|---|---|
| `pr` | Pushes the branch and opens a pull request, with the `pr_body` output as its description. | |
| `comment` | Posts the `comment` output on the issue. | a ticket |
| `issue` | Opens one issue per `## <title>` section of the `issues` output. `next: <pipeline>` starts a run of that pipeline on each. | |
| `none` | Nothing: the outputs stay in the run's record. | |
| `release` | Publishes a GitHub release with the `release_notes` output. | input or output `tag` |
| `pr_review` | Posts the `review` output on a pull request as a comment review. | input `pr` |
| `pr_comment` | Posts the `comment` output on a pull request. | input `pr` |
| `private_fork_pr` | Opens the fix in a security advisory's private fork. | input `advisory` |
| `stack_promote` | Readies a stacked draft pull request for review. | input `pr` |

`perc validate` tells you what a pipeline must declare for its exit.

### More than one exit

A pipeline other than `feature` may end in several exit stages, each bound to one exit builtin. The first whose condition holds runs; the last has no condition, as the "else":

```yaml
pipelines:
  pr-review:
    ticket: none
    inputs: { pr: { required: true, description: "#123 or a PR URL" } }
    stages: [intake, reviewers, assess, post, done]
    outputs: { assess: [review] }
    bindings:
      reviewers:
        command: [gh, pr, view, "{input_pr}", --json, reviews, --jq, "[.reviews[].author.login] | unique | length"]
        stdout: reviewers                    # what gh prints becomes the reviewers output
      assess: { when: { output: reviewers, lt: 2 }, agent: claude, prompt: "Review {{input_pr}} and write review.md." }
      post: { when: { output: reviewers, lt: 2 }, builtin: github.pr_review }
      done: { builtin: percolator.report }   # the else exit
```

## Guards

`when` runs a step only when its condition holds; otherwise the step is skipped. A guard reads only the run's own data: the outputs of steps that ran and the run's inputs. To decide on an outside fact, fetch it in an earlier script step, as `reviewers` does above.

```yaml
when: { output: issues }                       # a step wrote the issues output
when: { output: outcome, is: reproduced }      # ...and its text is exactly "reproduced"
when: { output: outcome, in: [reproduced, flaky] }
when: { output: reviewers, lt: 2 }             # read as a number: lt, lte, gt, gte
when: { input: severity, in: [sev1, sev2] }
when: { not: { output: reviewers, lt: 2 } }
```

`perc status` shows each skipped step and why.

## Starting a run

```sh
perc run owner/repo#42                                        # the default pipeline
perc run owner/repo#42 --pipeline hotfix --input severity=sev2
perc run --pipeline dd-alert --input alert_url=https://…      # a ticket: none pipeline
```

Without `--pipeline`, a run uses the pipeline the issue asks for (a `pipeline:<name>` label, or an approver's `/percolator run <name>` comment), else the profile's default. A ticket has at most one live run at a time. The Herdr panel's **+ New run** starts the same `perc run`.

## Triage

A router reads the ticket and hands it to the pipeline that fits, as a new linked run.

```yaml
pipelines:
  triage:
    router: true
    stages: [intake, route]          # route is built in
    routes:
      - { label: bug, to: hotfix }   # label rules, first match wins
    choose:                          # an agent picks when no rule matched
      agent: claude
      from: [feature, hotfix]
      confirm: unsure                # ask you only when the agent is unsure
    fallback: feature
```

The route is decided in order: a pipeline the issue names, then the first matching `routes` rule, then the `choose` agent, then `fallback`. When the agent is unsure, the run waits for you to pick (see [Steering a run](steering.md)). Mark the router `default: true` to send every `perc run <ticket>` through it.

## Triggers and perc watch

`triggers` start runs of a pipeline without you, while `perc watch` runs.

```yaml
pipelines:                # only the keys triggers need; stages, bindings and exit as usual
  nightly:
    ticket: none
    triggers: [{ schedule: "0 6 * * 1-5", timezone: Europe/London }]
  triage:
    triggers: [{ label: triage }]
  review-pr:
    ticket: none
    inputs: { pr: { required: true } }
    triggers: [{ pr_opened: true }, { dependabot: true }]
  fix-ci:
    ticket: none
    inputs: { branch: { required: true }, run_url: { required: true } }
    triggers: [{ check_failed: { branch: main } }]
```

| Trigger | Starts a run |
|---|---|
| `schedule` | On a cron schedule, without a ticket. |
| `label` | On each issue that gets the label. |
| `pr_opened` | On each pull request opened, with input `pr`. |
| `dependabot` | On each Dependabot pull request, with input `pr`. |
| `check_failed` | On each failed workflow run on the branch, with inputs `branch` and `run_url`. |
| `stack` | On the events of this pipeline's stacks (see [Stacked PRs](#stacked-prs)). |

```sh
perc watch --repo ~/src/app --repo ~/src/api                # every pipeline with triggers
perc watch --repo ~/src/app --pipeline triage               # only triage
perc watch stop
```

Each firing starts exactly one run, even across restarts. Nothing fires while the watcher is stopped, and it doesn't make up pull requests or failed checks it missed. A schedule makes up its latest missed time, and a `label` trigger still starts runs for issues labelled meanwhile. The Herdr panel's Watch tab picks what to watch and starts and stops the watcher.

## Fan-out

`fan_out` runs one stage, and every stage after it, once per slice of an earlier stage's output, each slice in its own linked run with its own branch and pull request.

```yaml
pipelines:
  epic:
    stages: [intake, plan, implement, review, deliver]
    exit: pr
    fan_out:
      stage: implement
      slices: { from: plan, output: slices }   # one "## <title>" section per slice
      max_parallel: 3
    bindings: { … }                            # plan, implement and review, as usual
```

The parent run waits for every slice, and a slice's pull request says `Part of #N`. Keep fan-out on its own pipeline and send big tickets there with a router rule such as `{ label: epic, to: epic }`.

## Stacked PRs

`stack:` lets a run open a big change as a stack of small pull requests, each on the one below. Stacks are built on GitHub's `gh stack` extension, so `perc validate` and every run of a `stack:` pipeline need it, version 0.3.0 or later:

```sh
gh extension install github/gh-stack
```

```yaml
pipelines:
  feature:
    outputs: { plan: [layers] }    # plan cuts the change into layers
    stack:
      max_prs: 5                   # the most layers a stack may have
      first_pr: ready              # later PRs open as drafts
      promote: ask                 # ask before readying the next draft
      on: { merged: stack-restack, base_moved: stack-restack, updated: stack-restack, checks_failed: stack-checks, closed: ask }
    nodes:
      layer-checks: { after: implement, agent: claude, layers: each, prompt: "…" }
    triggers:
      - { stack: true }            # perc watch keeps the stack up to date
```

**Layers.** The stage whose `outputs` list `layers` plans them: when the change is big, it writes `layers.md` with one `## <title>` section per layer, in the order they merge. Each layer must merge on its own without changing what already works, so new code comes before anything uses it. `layers.md` also maps each of the ticket's acceptance criteria to the layer that delivers it. A small change writes one layer or none and opens as one pull request. The plan is told the `max_prs` cap, and a plan with more layers pauses the run for you to replan or split the ticket.

**One run builds the whole stack.** Percolator makes one branch per layer, and the build stage commits each layer on its own branch, bottom up. A fix a higher layer needs lower down is committed on the lower layer and carried up with `gh stack rebase`.

**Checks per layer, review once.** Each pull request of a stack must merge safely on its own, so a node with `layers: each` runs once per layer, bottom up, on that layer's branch; in a script, `{layer}` names the branch. The example's `layer-checks` agent runs each layer's tests and fixes them there. Every other node is `layers: top`, the default: it runs once on the top layer, which holds the whole change. Review is one of those: it checks the whole change against the ticket's acceptance criteria once, and commits each fix on the layer it belongs to. A whole-change check such as an acceptance or end-to-end test is an ordinary `top` node after review. Without a stack, `each` runs once, like `top`.

**Opening the stack.** After review, Percolator opens every layer's pull request with `gh stack`. Each says which acceptance criteria it delivers, and the last one closes the issue. The agent that writes `pr_body` is told to write one section per layer, and each section becomes its layer's description; a description not split into layers goes on the top pull request.

**The watcher.** After the run, `perc watch` follows the stack. When a pull request of the stack merges or changes, or the base moves, it starts `stack-restack`, which restacks every open layer of the stack with `gh stack rebase` (an agent resolves any conflict), reviews what the restack changed in the layers' own patches, checks every open layer, bottom up, and pushes. When someone pushes to a pull request by hand, only the layers above it are restacked; a push to the top pull request starts nothing. Commits pushed by hand are kept, and a branch GitHub rebased by itself is taken as it is; a force-push that drops commits pauses the run for you. When a check fails, the watcher starts `stack-checks`; when the pull request caused the failure and you approve a fix, it fixes it on that layer, restacks the layers above onto the fix and pushes, keeping hand pushes the same way. The example config has both pipelines. If a pull request is closed without merging while ones above it are open, Percolator asks on the issue what to do (see [Steering a run](steering.md)).
