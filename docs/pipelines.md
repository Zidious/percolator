# Pipelines

A pipeline is a named list of stages, what runs each one, the inputs a run takes and how it ends. `feature` is built in; every other pipeline lists its own stages under `pipelines:`.

```yaml
profiles:
  default:
    pipelines:
      feature: { default: true, bindings: { … }, nodes: { … } }    # as in the example config
      hotfix:
        description: Small fix, no grooming                       # shown by perc pipelines
        inputs:
          severity: { required: true, description: sev1 … sev3 }
        stages: [intake, implement, review, deliver]
        exit: pr
        bindings:
          implement: { agent: claude, model: opus, prompt: "Fix the issue. Severity: {{input_severity}}." }
          review: { agent: claude, model: sonnet, max_rounds: 2 }
```

| Key | What it does |
|---|---|
| `stages` | The stages in order. `intake` comes first and the last one is the exit stage (or the last few, when the pipeline has [more than one exit](#more-than-one-exit)). Required for every pipeline but `feature`, which runs its six stages unless it lists its own; a `feature` whose `stages` leave out groom has no `approve-groom` gate. |
| `bindings` / `nodes` | What runs each stage, and the pipeline's hooks and gates, as for `feature`. On every pipeline but `feature`, `intake` left unbound runs `github.intake` and the exit stage left unbound runs the builtin of `exit`; `feature` binds every stage itself, even with its own `stages`. The exit stage is never an agent. |
| `outputs` | Per stage, the output keys it must write (`outputs/<key>.md`). A stage left out needs none, except groom, plan, implement and review, which keep their feature outputs unless listed; `feature`'s stages keep their fixed outputs, and the exit stage writes its exit's output. |
| `exit` | How the run ends: `pr`, `comment`, `issue`, `none`, `release`, `pr_review`, `private_fork_pr`, `stack_promote` or `pr_comment` (see [Exits](#exits)). Optional when the last stage is bound to an exit builtin; when both are set they must agree. Refused when the pipeline ends in more than one exit stage: each one's binding names its builtin. |
| `inputs` | Named values a run takes with `--input <name>=<value>`; `required: true` refuses a run without it, `description` is the hint. Prompts read them as `{{input_<name>}}`. |
| `ticket` | `required` (default), `optional` or `none`. |
| `router` `routes` `choose` `fallback` | Make the pipeline a triage router, which hands the ticket to another pipeline (see [Triage](#triage)). |
| `next` | On a pipeline with an `issue` exit: each issue it opens starts a linked run of this pipeline (see [Exits](#exits)). |
| `triggers` | What starts runs of the pipeline while `perc watch` runs (see [Triggers and perc watch](#triggers-and-perc-watch)). |
| `fan_out` | `{ stage, slices: { from, output }, max_parallel }`: run `stage` and every stage after it once per `## ` section of the `output` that the earlier stage `from` writes, each slice in its own linked run, at most `max_parallel` (default 3) at a time (see [Fan-out](#fan-out)). |
| `stack` | `{ base, first_pr, promote, on }`: open a big change as stacked PRs, one per `## ` section of implement's `stack.md`, each on the one below and each from its own linked run; `perc watch` then keeps the stack up to date through the pipelines `on` names (see [Stacked PRs](#stacked-prs)). |
| `default` | `true` on the pipeline `perc run` uses without `--pipeline`; at most one per profile. Without one, `feature` is the default. |
| `description` | One line on what the pipeline is for. |
| `rules` / `use` | Rules and mappings for this pipeline only. |
| `required` | Locks the pipeline's own keys (all but `bindings`, `nodes`, `rules` and `use`): later layers may only restate them. |

Pipeline names start with a lower-case letter, then lower-case letters, digits and `-` (at most 24 characters); input names start with a lower-case letter, then lower-case letters, digits and `_` (at most 32 characters). `all`, `before-all` and `after-all` are reserved and cannot be stage names.

- **Loops.** A stage named `review` loops back to the stage before it, 3 rounds unless its binding sets `max_rounds`; any other stage loops the same way when its binding sets `max_rounds`. In a list binding, only the last slot's `max_rounds` counts, for the loop and for `max_rounds_ceiling`.
- **Gates.** `approve-groom` belongs to `feature`, after its groom stage. Another pipeline has no built-in gate; add one as a node with `kind: gate` where you want to decide. Rejecting a gate without `on_fail` sends the run back, with your feedback, to the stage it follows (`after: X` to X, `before: X` to the stage before X), or to the nearest earlier stage with an agent when that stage has none (intake, a script-only stage), 3 rounds at most. A gate after a looping stage's work (`after: review`) counts as a round of that loop instead, and is refused when the loop goes back to a stage with no agent; give it `on_fail` to send it elsewhere. A gate inside a review loop asks again on every review round.
- **Outputs.** Each step's outputs reach the steps after it as inputs, so a stage reads what the stages before it wrote.
- **Tickets.** A pipeline with `ticket: none` refuses a ticket and runs on its inputs alone: its intake writes them as the ticket (`ticket.md`, an `## Inputs` list), so later stages read them as they would read an issue. The run id, branch and Herdr space take the pipeline's name where a ticket run has the issue number (`dd-alert-20261122-…`), a PR it opens has no `Closes #N`, and its gates are answered with `perc approve`/`perc reject` or the panel, since there is no issue to comment on. It names its repository from the clone's `origin`; an SSH origin that uses a host alias from your SSH config (`git@gh-work:o/r`) names the host the alias connects to, as `ssh -G` reports it (the watcher and a bare `#123` ticket do the same). With `ticket: optional`, a ticket is fetched when one is given.

`perc validate` checks every pipeline of the profile and prints one block per pipeline; `perc validate --pipeline hotfix` checks just one. `perc pipelines [--repo <dir>] [--profile <name>]` lists the pipelines a repo can use, the default first, one line each:

```text
feature (default)  ticket required  exit pr  inputs -
hotfix  ticket required  exit pr  inputs severity
pr-review  ticket none  exit pr_review|none  inputs pr
```

With `--json` it is the contract the Herdr panel's start picker and Watch tab read (`schema: 2`): the `repo` and `profile` it read, then each pipeline's `name`, `default`, `router`, `ticket`, `inputs` (name, required, description), `exit` (one of the kinds under [Exits](#exits), or `route` for a router; the first one when there are several), `exits` (every exit in order), `description`, and the `steps` and `loops` its preview draws (a guarded step carries its guard in words, `when: "output reviewers < 2"`, and each exit step `exit: true`; a fan-out pipeline's steps end at its fan-out step, so none is marked), and `triggers` (each with its `id`, `kind`, `text` in plain words, and on a schedule `next` and `nextText`, its next time; a schedule whose expression or time zone is wrong has neither); a pipeline that fails validation is listed as `{ name, error, triggers }` instead.

## Exits

The last stage of a pipeline is its exit (a pipeline may have [more than one](#more-than-one-exit)): a builtin that Percolator runs itself, never an agent. It reads what earlier stages wrote, acts on GitHub through `gh`, and writes one output. Each one marks what it creates, so a resume after a crash finds it instead of creating it twice.

| `exit` | Builtin | What it does | What it needs | Writes | Found again on resume by |
|---|---|---|---|---|---|
| `pr` | `github.open_pr` | Pushes the run branch and opens a PR against the base: `Closes #N`, then the `pr_body` output if a step wrote one, then the notes of any verify round (a round granted at a findings cap, or the round after a fix at a `verify_only` gate) under `## Noticed in <stage>, not fixed`. Its title is the `pr_title` output if a step wrote one, else the issue's title (`<pipeline>: <run id>` without a ticket). In a PR run of a stack it opens part k of n instead, on the PR below, with the stack in its body (see [Stacked PRs](#stacked-prs)). | Nothing | `pr_url` | The open PR for the run branch |
| `comment` | `github.comment` | Posts the `comment` output on the run's issue, then the notes of any verify round. | A ticket on every run (`ticket: none` or `optional` is refused); a stage before it writes `comment.md`, else the step escalates | `comment_url` | `<!-- percolator:exit run=<id> step=<step> -->` in the comment, which it then edits |
| `issue` | `github.open_issues` | Opens one issue per `## <title>` section of the `issues` output, in the run's repo. With no `issues` output, or no sections, it opens nothing and the run ends done. A section with a bare `## ` heading escalates with `github.open_issues: draft <n> in issues.md has no title (a bare "## " heading); give it a title and resume`. | Nothing | `issue_urls` (one URL per line) | `<!-- percolator:issue run=<id> n=<i> -->` in each issue, and `created.json` in the step dir |
| `none` | `percolator.report` | Nothing: the run ends, and its outputs stay in the run dir until `perc delete` removes them. | Nothing | `notes` when a verify round wrote notes, else nothing | Nothing to find |
| `release` | `github.release` | Pushes the run branch and publishes a GitHub release of its head commit. The tag is the `tag` output, else input `tag`; the notes are the `release_notes` output. | Input `tag`, or `tag` under `outputs` of an earlier stage | `release_url` | `<!-- percolator:release run=<id> -->` in the release notes of the release with that tag; a tag that another release already has escalates with `github.release: tag "<t>" already has a release (<url>); pick another tag and resume` |
| `pr_review` | `github.pr_review` | Posts the `review` output on the pull request in input `pr`, as a comment review: never approve or request changes. | Input `pr` (`#123`, `owner/repo#123` or a pull request URL); a stage before it writes `review.md` | `review_url` | `<!-- percolator:review run=<id> -->` in the review |
| `private_fork_pr` | `github.private_fork_pr` | Creates the temporary private fork of the security advisory in input `advisory`, pushes the run branch there and opens the PR in it, with the `pr_body` output, then the notes of any verify round, and no `Closes #N`, so the fix stays private until the advisory is published. Its title is the `pr_title` output if a step wrote one (write one when the issue's title says too much), else the issue's title, else `Fix for <GHSA id>`. | Input `advisory`, a GHSA id (`GHSA-xxxx-xxxx-xxxx`) | `pr_url` | `fork.json` in the step dir, then the open PR for the run branch in the fork |
| `stack_promote` | `stack.promote` | Readies the draft PR of a stack in input `pr` once it is the bottom of the stack (it targets the stack base). With the stacking pipeline's `stack.promote: ask` (the default) it first asks on the ticket like a gate (`/percolator approve <run-id>` or `perc approve <run-id>`); a reject keeps the draft, and the run still ends done. With `auto` it readies it at once. A PR that is merged, closed, already ready, not at the bottom, or declined on an earlier ask is left as it is. | A ticket on every run; input `pr`, a PR of a stack Percolator follows | `promoted` | The gate's comment on the ticket; `stack-promote.json` in the run dir while it asks |
| `pr_comment` | `github.pr_comment` | Posts the `comment` output on the pull request in input `pr`; a resume edits the comment it already posted instead of adding another. | Input `pr` (`#123`, `owner/repo#123` or a pull request URL); a stage before it writes `comment.md` | `comment_url` | `<!-- percolator:exit run=<id> step=<step> -->` in the comment |

`perc validate` refuses an exit whose needs the pipeline does not declare, or declares without `required: true`, for example:

```text
exit pr_review needs input "pr" (the pull request to review); declare it under pipelines.<name>.inputs
```

A gate before the exit is the pipeline's choice. For example, to read the drafted issues before they are opened, add an `approve-issue` gate with `when_output`, so it stops only when there are drafts (`when_output: issues` is short for `when: { output: issues }`, see [Guards](#guards)):

```yaml
pipelines:
  dd-alert:
    ticket: none
    inputs: { alert_url: { required: true } }
    stages: [intake, gather, diagnose, open]
    outputs: { gather: [evidence] }    # issues stays unlisted: diagnose may write no issues.md
    exit: issue
    next: triage                         # optional: each opened issue starts a linked triage run
    bindings:
      gather: { … }
      diagnose: { agent: claude, prompt: "… For each issue to open, a \"## <title>\" section in issues.md; none to open: no issues.md." }
    nodes:
      approve-issue:
        kind: gate
        before: open
        when_output: issues              # no drafts: the gate is skipped and the run ends done
        on_fail: { back_to: diagnose, max_rounds: 3 }   # a rejection redrafts
```

Leave `issues` out of `outputs`: an output listed there is required, so the gate would always stop. `next` is only for an `issue` exit, and it must name a pipeline that takes a ticket and has no required inputs (a `next` run gets none); a `next` that leads back to its own pipeline, directly or through other pipelines' `next`, is refused. Each new issue gets its own linked run, recorded in the exit's `created.json` before it starts, so a resume starts only the ones still missing.

### More than one exit

A pipeline other than `feature` may end in several exit stages, each bound to one exit builtin alone: its **exit tail**, the run of stages at the end of `stages` whose bindings are exits. They are tried in order, and the first whose [guard](#guards) holds runs; once one has run, the ones after it are skipped (`exit post ran`). The last may have no `when`, as the "else". If every exit was skipped, the run fails with `no exit ran: post (output reviewers < 2), reply (output comment) were all false; fix the guards or add an unguarded exit last`. (With a single exit the run fails the same way when its guard does not hold: `no exit ran: post (output reviewers < 2) was false; fix the guard or remove it`.)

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
        stdout: reviewers                    # what gh prints becomes outputs/reviewers.md
      assess: { when: { output: reviewers, lt: 2 }, agent: claude, model: opus,
               prompt: Review pull request {{input_pr}} (gh pr diff {{input_pr}}) and write your review to review.md. Do not post it. }
      post: { when: { output: reviewers, lt: 2 }, builtin: github.pr_review }
      done: { builtin: percolator.report }   # the else exit
```

With 2 reviewers, `assess` and `post` are skipped and `done` runs; with 1, `assess` reviews, `post` posts the review and `done` is skipped. The same pipeline is commented out in the [example config](configuration.md#example-config).

- **`exit:`** is refused with more than one exit stage (`pipeline "pr-review" has 2 exit stages (post, done); remove exit: each exit stage's binding names its builtin`). Each exit's needs (above) are checked, and `next:` needs an `issue` exit somewhere in the tail.
- **Exits go last.** An exit stage before a stage that is not one is refused (`stage "post" is bound to an exit builtin, but "notify" after it is not; exits go last`), and so is an exit bound beside other nodes (`stage "post" binds an exit builtin among other nodes; bind the exit alone`).
- **Gates.** A gate without `on_fail` after any exit stage, or before an exit stage other than the first, is refused, since an exit may already have run: `gate "x" runs after post, an exit stage, so a reject would deliver again; attach it before post, or give it on_fail: { back_to: <stage>, max_rounds: <n> }`.
- **Fan-out.** The fanned stage cannot be one of the exits; each slice run walks the whole exit tail, first match per slice.

## Guards

`when` on a step (a stage's binding entry, a hook, a gate or an exit) runs it only when its guard holds; otherwise the step is **skipped**: it does not run, writes no outputs and is exempt from its stage's outputs. A guard reads only what the run holds: the outputs of steps that ran and the run's inputs. To decide on an outside fact (a PR's reviewers, a CI result), fetch it in an earlier script step that writes an output, as `reviewers` does above. Percolator decides every guard itself, never an agent.

```yaml
when: { output: issues }                       # a step that ran wrote outputs/issues.md (even empty)
when: { output: outcome, is: reproduced }      # ...and its text, trimmed, is exactly "reproduced"
when: { output: outcome, in: [reproduced, flaky] }
when: { output: reviewers, lt: 2 }             # the text read as a number: lt, lte, gt, gte
when: { input: severity, in: [sev1, sev2] }    # a run input; { input: severity } alone: the run was given it
when: { not: { output: reviewers, lt: 2 } }
```

- **The grammar.** A guard names exactly one of `output` or `input`, and at most one of `is`, `in`, `lt`, `lte`, `gt`, `gte`; with none it means "was written" (or "was given"). `not` wraps one guard and stands alone. Anything else is refused where it is written (`a guard names exactly one of "output" or "input"`, `a guard has at most one of is, in, lt, lte, gt, gte`, `a "not" guard stands alone: put the other keys inside it`). `when` and `when_output` together are refused (`set when or when_output, not both`); `when_output: <key>` on a gate is short for `when: { output: <key> }`.
- **What it reads.** An output is the latest one of that key from a step that ran: of the steps that wrote the key, the one whose latest record (skipped steps and contract errors left out) is most recent, with the owner's answers to a step overriding its outputs. Its file's text is compared with surrounding whitespace trimmed. A skip never hides an older output: a guard still reads what an earlier round wrote.
- **Text and numbers.** `is` and `in` compare text exactly, case included. Quote them when the exact text matters: YAML reads an unquoted number as a number, which is turned back into text, so `is: 1.50` compares as `1.5` (`is: "1.50"` keeps it). `lt`, `lte`, `gt` and `gte` take a number and read the value as one; a value that is not a number (or is empty) pauses the run with `<step>: when reads output "reviewers" as a number, but it is "two"; edit steps/review/1/outputs/reviewers.md in the run dir and resume, or start a new run after fixing the step that writes it`, and `perc resume` reads it again (changing the step's config changes the run's graph, which a resume refuses, so that needs a new run). An input that is not a number reads `…; start a new run with --input reviewers=<number>`.
- **Missing.** An output no step that ran wrote, or an input the run was not given, makes every comparison false, and so `not` of it true.
- **When it is decided.** When the run reaches the step, every time it does: a step in a loop is decided again each round. A decided step is never decided again on resume, nor is one that started running (a step that escalated or broke its contract runs again). A guard decides its own step only: hooks on a skipped stage still run unless they carry their own `when`. A skipped step never fails, so it never starts a loop round.
- **Skipped in status.** `perc status <id>` lists a skipped step with why, `post  skipped (reviewers is 2, needs < 2)` (others read `outcome is "flaky", needs "reproduced"`, `output issues was not written`, `input severity was not given`, or `exit post ran` for an exit after the one that ran); `perc status --json` gives the step `status: skipped` and its `skipReason`, and the Herdr panel draws it dimmed with the reason.

`perc validate` refuses a guard that could skip what a run needs:

| Refused | Error |
|---|---|
| `when` on `intake` or on the `fan_out.stage` | `stage "intake" cannot have a when: nothing runs before it; remove when` (`it fans out into slices` for the fanned stage) |
| A guard on an input the pipeline does not declare | `when reads input "severity", which pipeline "pr-review" does not declare; declare it under pipelines.pr-review.inputs` |
| A loop (`on_fail.back_to`, a `max_rounds` stage, a gate's reject) back to a guarded stage, unless the step that loops has the same guard | `test loops back to fix, which has a when (output outcome is reproduced); give test the same when, or loop back elsewhere`; when the step that loops is the built-in `approve-groom` gate, `approve-groom loops back to groom, which has a when (output ticket); approve-groom is built in, so remove the when from groom` |
| An exit without `when` that is not the last exit | `exit "done" has no when but is not the last exit; give it a when or move it last` |
| An unguarded last exit whose needed output (`comment` for `comment`, `review` for `pr_review`) only guarded stages write | `exit "post" needs output review, which only the guarded stage "assess" writes; give post a when (like assess's) or put an unguarded exit after it` |

**Locks.** A guard cannot make a locked step skip. A step locked with `required: true` cannot gain, change or lose a `when` in a later layer (the usual lock error: restate it exactly), and a later layer cannot put an exit ahead of an exit an earlier layer locked, since the first match would skip it: `exit "skip-it" runs before "deliver", which team/graph.yaml:4 locked (required: true); a locked exit cannot be skipped by another exit; move skip-it after deliver or remove it`. To make sure an exit always runs, lock it, and lock the pipeline's own keys (`required: true` on the pipeline) so its `stages` cannot change either. A guard the locking layer wrote itself applies as written.

### Script steps: `stdout` and inputs

- **A failing command writes findings.** A script step that exits non-zero (or fails through its done.json) without writing `findings.md` in `{outputs_dir}` gets one from Percolator: `## <step> failed: exit code <n>`, then the last 50 lines of its output. So the stage an `on_fail` loop goes back to reads what failed, and a guard on `findings` holds. A `findings.md` the command wrote itself is kept as written.
- **`stdout: <key>`** on a script step saves what its command prints to standard output as `outputs/<key>.md` (it still shows in the step's terminal); the exit code still decides pass or fail. Percolator runs the command through `perc capture`, an internal command (like `perc drive`), without a shell. On Windows that means the program must be a real executable (`gh`, `node script.js`), not a `.cmd` or `.bat` shim such as those npm and pnpm install.
- **`{input_<name>}`** in a script's `command` is the run's input, like `{run_dir}`, `{outputs_dir}` and `{worktree}`; a declared input the run was not given is empty, and `perc validate` refuses a name the pipeline does not declare: `command uses {input_pr}, which pipeline "pr-review" does not declare; declare it under pipelines.pr-review.inputs`. An argument that would start with `-` only because of the input fails the step with `<step>: input "pr" starts with "-"; pass a value that does not start with -`, so an input never reaches the program as a flag. A value after `=` in the config's own flag (`--repo={input_repo}`) is not checked.

## Starting a run

```sh
perc run owner/repo#42                                        # the default pipeline
perc run owner/repo#42 --pipeline hotfix --input severity=sev2
perc run --pipeline dd-alert --input alert_url=https://app.datadoghq.com/…   # ticket: none, run from the repo's clone
```

`--pipeline <name>` picks the pipeline. Without it, a run on a ticket uses the pipeline the issue asks for: a `pipeline:<name>` label, else the latest `/percolator run <name>` comment by an approver, else the profile's default. Without a ticket or a flag, the default is used, and if that one needs a ticket, the run is a usage error. `--input key=value` gives one input; repeat it for each. The value is everything after the first `=`, so it may hold `=`, spaces or a path. Before creating anything, `perc run` refuses an input the pipeline does not declare, a missing required input, and a ticket on a `ticket: none` pipeline (usage errors, exit code 2), and a pipeline the profile does not have. Inputs reach prompts as `{{input_<name>}}`, and intake lists them under `## Inputs` in the ticket. `--repo <dir>` runs in that repo's clone instead of the current directory.

**From the Herdr panel.** The panel starts the same `perc run`, never through `perc watch`:

- **+ New run** in the title bar (a `+` under 800px wide, the words from 800px) opens the start picker. Pick the repo first, since the pipelines come from it: the git repos of the spaces open in Herdr on this machine, each where its first terminal is now rather than the folder it was made in (spaces on another machine are left out), in space order and tagged `Open` (a space in a run worktree, `<repo>/.worktrees/<run-id>`, lists `<repo>`), then the repos earlier runs used, then **Choose folder…** and **Refresh**. Each repo is listed once, by its folder name (with its path under it when two share a name). The shown space's repo is preselected; when that space isn't in a git repo, the first open space's repo is, else the latest run's. A folder found not to be a repo is asked again each time the picker opens; **Refresh** asks again about every space's folder and lists the picked repo's pipelines again, so a folder made a repo while the picker is open, or a config you fixed after a failed listing, shows without closing it (a newly opened space is looked up on its own). While a space's repo is still being looked up, the preselection may move when it is found, until you pick, type anything or press Start in the picker (never when a key binding opened it on a named pipeline). Then pick the pipeline: the default is preselected, and each one shows its tags (`Default`, `No ticket`, `Ticket optional`) and its description. Last come the fields that pipeline asks for: a ticket field when it takes a ticket (a URL or `owner/repo#n`), and one field per input, its description as the placeholder. A typed ticket preselects the repo of the latest run on that GitHub repo.
- **▸ Run next…** in the header of a finished run, while no run on its ticket is live, opens the same picker on that run. It lists only the pipelines that take a ticket, and the ticket and repo are fixed (the repo shown at the top): the run's own ticket, or a choice among it and the issues its `issue` exit opened.
- The picker shows the exact `perc run …` line it will run. **Start** stays disabled until the pipeline's needs are met, and says why: `Pick a repo`, `Enter a ticket`, `A ticket cannot start with -` or `Enter <input>`. Enter in a field starts and Esc cancels; once started, the new run is selected.
- The picked pipeline's preview (its stages, gates, hooks, loops and exit) sits below the picker, and to its right in a window from 720px wide.
- The Herdr commands `percolator.new` (or `percolator.new/<pipeline>`, with that pipeline picked), `percolator.next` and `percolator.start` do the same from a key binding. With the panel's fixtures, Start only says `Fixture: would run perc run …`.

A ticket has at most one live run (`running` or `paused`): starting another pipeline on it is refused until that run finishes or is deleted. The run a router starts on its ticket is linked to the router's run, so it is not refused while that one is still live; neither are a fan-out's slice runs, beside their parent and each other, nor a stack's PR runs beside their parent. A run of a stack's event pipeline (one a `stack.on` names, given the `pr` of a stack) is refused only by a live run on its ticket that blocks that PR: a run waiting at another PR's promote gate does not (see [Stacked PRs](#stacked-prs)). A run on `feature` has the id `t<n>-<date>-<time>-<rand>`, on another pipeline `t<n>-<pipeline>-…`, without a ticket `<pipeline>-…`, a fan-out's slice `<parent>-s<i>`, and a stack's PR run `<parent>-p<k>`.

## Triage

A router is a pipeline that reads the ticket and hands it to another pipeline. Set `router: true` and end its `stages` with `route`, as the `triage` example in the [example config](configuration.md#example-config) does. The `route` stage is built in: it is never bound, and a router sets no `exit`. Mark the router `default: true` to send every `perc run <ticket>` without `--pipeline` through it.

| Key | What it does |
|---|---|
| `routes` | Label rules, `{ label, to }`, tried in order. |
| `choose` | The agent that picks when no rule matched: `agent`, `model`, `effort`, `skill(s)`, `prompt`, `command` (for `agent: command`) as on a node, `from` (the pipelines it may pick) and `confirm`: `unsure` (default) stops at the `pick-pipeline` gate only when the agent says it is unsure, `always` stops every time. |
| `fallback` | The pipeline used when nothing picked one. Default: the profile's default, or `feature` when the default is the router. |

The route step decides in this order and stops at the first answer:

1. **Named.** The issue names a pipeline: a `pipeline:<name>` label, or an approver's `/percolator run <name>` comment. A name the router cannot hand the ticket to (a `ticket: none` pipeline, or one with required inputs) is ignored, and the next step decides. (Naming one with `perc run --pipeline` skips the router altogether.)
2. **Rule.** The first `routes` rule whose label the issue has.
3. **Agent.** The `choose` agent writes `pick.md`: `pipeline: <name>`, `unsure: true|false`, then its reasons. A pick outside `from` counts as unsure. A sure pick goes ahead on its own; an unsure one (or every one, with `confirm: always`) waits at the `pick-pipeline` gate.
4. **Fallback.** `fallback`, when the agent made no valid pick and you approved without naming one, or when the router has no `choose`.

The decision goes to `route.json` in the run dir (`pipeline`, `by`: named, rule, agent, gate or fallback, and why), with the id of the child run, **before** that run starts, so a resume finds the child instead of starting a second one. The child is a new run of the chosen pipeline on the same ticket, linked to the router's run: the router's `route` output says `Routed to <pipeline> (<by>: <why>) → run <child>`, and `perc status --json` lists it under the router's `children` and gives the child's `parent`. The router's run completes once the child has started; the work goes on in the child. `perc delete` of the router's run leaves the child alone.

At the `pick-pipeline` gate:

| Answer | What happens |
|---|---|
| `perc approve <id>` | The agent's pick goes ahead, or the fallback when it made no valid pick. `perc status` names the pick: "pick the pipeline for this ticket (the agent suggests hotfix)". |
| `perc approve <id> --pipeline <name>` | `<name>` instead; it must be one of `choose.from`. `--pipeline` answers only a `pick-pipeline` gate. The panel's **Run `<name>`** buttons run this. |
| `perc reject <id> "<feedback>"` | The agent picks again with your feedback, 3 rounds at most. |

`perc validate` checks the routes across the profile: every `to`, `choose.from` entry and `fallback` must be a pipeline of the profile that takes a ticket, is not itself a router and has no required inputs (a route passes none: `… takes required inputs a <router|next> cannot pass; make them optional or route elsewhere`), and the router needs a ticket:

```text
router "triage" routes tickets, but pipeline "dd-alert" has ticket: none; route to a pipeline that takes a ticket
```

## Triggers and perc watch

`triggers` on a pipeline start runs of it without you. They fire only while `perc watch` runs: it polls each repo through `gh` and starts one run per firing, exactly as `perc run` would. Nothing fires while it is stopped, and nothing it missed is made up later, except that a schedule fires once for its latest missed time within the last 7 days.

```yaml
pipelines:                # only the keys triggers need; stages, bindings and exit as usual
  nightly:
    ticket: none
    inputs: { area: { required: true } }
    triggers:
      - { schedule: "0 6 * * 1-5", timezone: Europe/London, inputs: { area: deps } }
  triage:
    triggers:
      - { label: triage }
  review-pr:
    ticket: none
    inputs: { pr: { required: true } }
    triggers:
      - { pr_opened: { not_author: [alice] } }
      - { dependabot: true }
  fix-ci:
    ticket: none
    inputs: { branch: { required: true }, run_url: { required: true } }
    triggers:
      - { check_failed: { branch: main, workflow: ci.yml } }
```

| Trigger | Starts a run | The run gets | The pipeline needs |
|---|---|---|---|
| `schedule: "<cron>"` | On each matching minute: five fields (minute, hour, day of month, month, day of week; `*`, numbers, ranges, lists, `/steps`; 0 or 7 is Sunday), in `timezone` (an IANA name; default the machine's). | No ticket; the trigger's `inputs`. | `ticket: none` or `optional`; the `inputs` cover its required inputs. |
| `label: <name>` | Once for each open issue with the label, unless the issue already has a live run. | The issue as its ticket. | A ticket (`required` or `optional`). |
| `pr_opened: true` or `{ not_author: [<login>…] }` | On each open pull request (skipping those authors). | Input `pr`: the PR's URL. | `ticket: none` or `optional`, and input `pr`. |
| `dependabot: true` | On each open Dependabot pull request. | Input `pr`. | `ticket: none` or `optional`, and input `pr`. |
| `check_failed: { branch, workflow? }` | On each failed workflow run on the branch (of that workflow file only, when set), and again when a re-run of it fails. | Inputs `branch` and `run_url`. | `ticket: none` or `optional`, and inputs `branch` and `run_url`. |
| `stack: true` | Runs of the pipelines its `stack.on` names, on each event of the stacks this pipeline's runs opened (a PR below merged or changed, the base moved, a check failed on the PR's current head, the newest failed run of each workflow). A PR closed without merging below open ones asks on the ticket only with `stack.on.closed: ask`; without it, the stack stops being followed (see [Stacked PRs](#stacked-prs)). | The stack's ticket, and input `pr`: the PR's URL. | `stack:`; `perc validate` refuses the trigger without it (`a stack trigger follows the stacks of pipeline "<name>", which has no stack:; add stack: or drop the trigger`). |

`perc validate` refuses a pull request or check trigger on a pipeline that needs a ticket, for example:

```text
~/.percolator/config.yaml:31: profiles.default.pipelines.review-pr.triggers.0: a pr_opened trigger starts runs without a ticket; set ticket: none or ticket: optional
```

```sh
perc watch --repo ~/src/app --repo ~/src/api   # default: the current directory; --interval <s>, default 60, at least 15
perc watch --repo ~/src/app --pipeline triage --pipeline nightly --repo ~/src/api   # only triage and nightly in app; all of api
perc watch stop
```

A repo watches every pipeline with triggers, unless `--pipeline` after its `--repo` picks some: then only those fire, and an unpicked pipeline's triggers never do. Each `--pipeline` picks from the nearest `--repo` before it; with no `--repo`, from the current directory. A `--pipeline` before the first `--repo` (`--pipeline <name> comes before any --repo; put each --pipeline after the --repo it picks from`) and a repo given twice (`--repo <dir> is given twice; give each repo once`) are usage errors. A picked pipeline that the repo does not have, or that has no triggers, is that repo's poll error (`no pipeline <name> in <dir>; perc pipelines --repo <dir> lists them`, `pipeline <name> has no triggers in <dir>; add a trigger or stop watching it`); its other picked pipelines are still polled.

`perc watch` starts the watcher in its own hc terminal, `percolator-watch` (labelled `percolator.role=watcher`), and returns; `--foreground` runs it in yours. Each poll validates each repo's config (a broken one is logged and skipped until it is fixed). The watcher writes a heartbeat to `~/.percolator/watch/watch.json` when it starts and after each repo it polls, with each repo's picked pipelines and its last poll: when it finished, and its one-line error if it failed. `perc watch stop` asks the watcher to stop: it finishes the repo it is polling, including starting any run it fired, then exits; if it has not exited after 30 s, its terminal is ended. It asks even when the heartbeat is stale, as long as the watcher's process still runs on this machine and the `percolator-watch` terminal is live; a stale heartbeat with no live watcher terminal is only forgotten (`no watcher running`), since its pid may now belong to another process. A watcher that starts ignores a leftover request for its own pid. A watcher started with `--foreground` has no terminal and is only asked to stop: if it has not exited after 30 s, `perc watch stop` exits 1 with `the watcher (pid <pid>) did not stop within 30s; end pid <pid>`, and the request stays, so the watcher still stops at its next repo unless you end it first. A second `perc watch` while one runs is refused, and so is `perc watch --foreground` while the `percolator-watch` terminal is live or `watch.json` shows another watcher alive: `perc watch is already running as pid <pid>; stop it first (perc watch stop, or end pid <pid>)`. `perc status --json` reports the watcher under `watcher`: alive while its process runs on this machine and its heartbeat is fresh. The Herdr panel's Watch tab, opened from the eye in its title bar, picks which pipelines to watch, starts and stops the watcher, and shows each repo's last poll, its triggers in plain words and the active runs they started (see [Herdr](integrations.md#herdr)).

Every firing has a key (the issue, PR, workflow run or schedule time it is for) and goes in the firing ledger, `~/.percolator/watch/fired.json`, with its run id **before** the run starts. So each firing starts exactly one run, even when the watcher is restarted; one that crashed before its run started is retried with the same id. The first time a schedule is polled, it only records the time, so a new watcher does not start runs for times before it began; likewise each time the watcher starts, its first poll of a `pr_opened`, `dependabot` or `check_failed` trigger records the pull requests and failed runs already there (including those that appeared while it was stopped) without starting runs (a `label` trigger does start runs for issues labelled before the watcher began). Both happen per repo: a repo whose first poll fails (say its config does not validate) gets them, and the retry of firings that crashed before their run started, on its first poll that gets through. A PR or failed run that a trigger polls for the first time while another trigger of the pipeline fires it still starts its run. A firing whose run you deleted with `perc delete` is not started again. The key of a PR or failed run is dropped from the ledger once its run was prepared (or it was only recorded as seen), it is more than a week old, and the PR is closed or the failure is no longer in gh's list of recent failed runs. A `label` trigger fires once per issue; to ask for another run, remove the label and add it again while the watcher runs (a closed issue re-arms the same way, so reopening one that still has the label starts a run). An issue that already has a live run when it is labelled starts nothing, now or when that run finishes. A run a trigger started records that trigger in its `run.json` (`trigger`: the kind, and the cron and time zone, label, PR number or branch), and the Herdr panel names it on the run's header, for example `Started by label ready`. `perc run` never goes through the watcher. A schedule fires once per watched repo whose config has it. The watcher knows a trigger by its settings, not its place in the list: reordering triggers changes nothing, while editing one makes it a new trigger, whose first poll only records what is there (a `label` trigger still fires for labelled issues).

## Fan-out

`fan_out` runs one stage, and every stage after it, once per slice, each slice in its own linked run. Use it when an earlier stage (say `plan`) splits the work into parts that can be built, reviewed and delivered on their own: the `epic` example in the [example config](configuration.md#example-config) opens one PR per slice.

```yaml
pipelines:
  epic:
    stages: [intake, plan, implement, review, deliver]
    exit: pr
    fan_out:
      stage: implement                       # neither intake nor the exit stage
      slices: { from: plan, output: slices } # a stage before it, and the output key it writes
      max_parallel: 3                        # default 3
    bindings: { … }
```

- **Slices.** Each `## <title>` section of the `slices` output (`slices.md`) is one slice, in order. The output becomes a required output of the `from` stage, so it need not be listed under `outputs`.
- **The parent.** The run walks the stages before `stage`, then a fan-out step. That step writes the split to `fanout.json` in the run dir (each slice's index, run id and title) and starts the slice runs, keeping at most `max_parallel` unfinished at a time. It waits until every slice has finished, then completes with the `slices_done` output, one line per slice: `<i>. <title> → <PR url or status>`. The parent runs no exit of its own.
- **The slices.** Slice `i` is the run `<parent>-s<i>`, in its own worktree on branch `percolator/<parent>-s<i>`, from the parent's base. Its intake is a seed step: it copies the parent's latest outputs and its issue and writes `slice.md`, the slice's title and section. Then it runs from `stage` through the exit. A slice's PR says `Part of #N`, not `Closes #N`, so merging one leaves the issue open for the other slices, and is titled `<issue title>: <slice title>` (`<pipeline>: <slice title>` without a ticket) unless a step wrote `pr_title`. A loop in it may go back only to `stage` or later; `perc validate` refuses one that goes back further (`profiles.default.pipelines.epic.nodes.test.on_fail.back_to: test loops back to plan, which runs before the fan-out at implement; loop back to implement or later`). So `stage` cannot be a stage that loops, such as `review`, which goes back to the stage before it every round: `review loops back to implement every round, so it cannot start a fan-out slice; set fan_out.stage to implement or an earlier stage`.
- **Resume.** A resume of the parent reuses `fanout.json` and never splits again. It leaves finished slices alone and restarts the driver of an unfinished slice whose driver is gone.
- **Escalations.** If `from` wrote no `## ` sections, the parent pauses with `percolator.fan_out: plan wrote no slices (## <title> sections in slices.md); fix the output and resume`; if a section has no title, with `percolator.fan_out: slice 2 in slices.md has no title (a bare "## " heading); give it a title and resume`. If a slice run is deleted while the parent waits on it, the parent pauses with `percolator.fan_out: slice(s) <parent>-s2 deleted while running; perc resume <parent> to start it again`. If a slice pauses (an escalation or a gate) and no other slice is running, the parent pauses too, since nothing moves until the slice is answered: `percolator.fan_out: slice(s) <parent>-s2 paused; answer each (perc status <id>), then perc resume <parent>`. If a slice fails, the parent pauses once every slice has finished, naming the failed ones: `percolator.fan_out: slice(s) <parent>-s2 failed; perc delete each (its branch stays), then perc resume <parent> to run it again`. A failed run cannot be resumed, so run `perc delete <parent>-s<i>`, then `perc resume <parent>`: the parent starts that slice again, on its branch.
- **Status.** `perc status --json` lists the slices first among the parent's `children`, with their `slice` index and title (see [Integrations](integrations.md)); the Herdr panel shows one row per slice under the fan-out stage (see [Herdr](integrations.md#herdr)).
- **Delete.** `perc delete` of the parent leaves its slice runs; delete them by id.

`perc validate` prints the parent's block, whose steps end in the fan-out step (`implement: builtin percolator.fan_out`), then what each slice run walks, so you can check the slice steps and loops:

```text
slice runs (fan-out of implement, at most 3 at a time):
steps:
1. intake: builtin percolator.seed
2. implement: claude, model opus, skills superpowers:subagent-driven-development, superpowers:test-driven-development
3. review: claude, model opus, skills deep-dive-review
4. deliver: builtin github.open_pr

back-edges:
review → implement (max 3, ask)
```

To send only big tickets through fan-out, keep it on its own pipeline and point a [router](#triage) at it, with a `routes` rule such as `{ label: epic, to: epic }` or `epic` in `choose.from`.

## Stacked PRs

`stack:` lets a run open a big change as a stack of pull requests: PR 1 on the base, each next PR on the branch of the one below it, each small enough to review on its own. The `feature` pipeline that `perc init` writes stacks, and comes with the two pipelines that keep its stacks up to date after the run, `stack-restack` and `stack-checks` (see the [example config](configuration.md#example-config)):

```yaml
pipelines:
  feature:
    bindings:
      implement: { …, prompt: "Aim for about 500 net changed lines per pull request. … Small work stays one PR." }
    stack:
      first_pr: ready
      promote: ask
      on: { merged: stack-restack, base_moved: stack-restack, updated: stack-restack, checks_failed: stack-checks, closed: ask }
    triggers:
      - { stack: true }              # perc watch follows the stacks of feature's runs
```

| `stack` key | What it does |
|---|---|
| `base` | The branch PR 1 targets and the run works from (a run of the pipeline that ends in one PR targets it too). Default `runtime.base`, else the repo's default branch. |
| `first_pr` | `ready` (default) or `draft`: how PR 1 opens. PRs 2… always open as drafts. |
| `promote` | `ask` (default): a draft that comes to the bottom of the stack becomes ready for review only once you approve on the ticket; `auto`: at once. |
| `on.merged` | The pipeline `perc watch` starts on a PR whose PR below merged (or was dropped), and on a draft at the bottom whose promote was never asked. |
| `on.base_moved` | The pipeline started when the bottom PR conflicts with the stack base. |
| `on.updated` | The pipeline started when the PR below got new commits. |
| `on.checks_failed` | The pipeline started when a check fails on a PR of the stack (once per workflow: its newest failed run on the PR's current head, so a re-run that fails on that head fires again, and a failure on an older head does not). |
| `on.closed` | `ask`: a PR closed without merging, with open PRs above it, asks on the ticket what to do with them. Left out, such a close ends the stack: it is no longer followed (`closed`) and its PRs are left as they are. |

Each `on` pipeline runs on the stack's ticket with input `pr` (the PR's URL). An event whose key is not set starts nothing: while `perc watch` runs, `perc status <id>` lists it as pending with the key to set; with no watcher running, `perc status` observes the stack through `gh` and lists only the events a pipeline is set for.

**Split.** Implement decides. Its brief gives only the format of `stack.md` and when Percolator reads it: one `## <title>` section per PR, in order, each ending with a line `commit: <sha>`, the last commit of that PR on the run branch; the last PR ends at HEAD. When to split comes from implement's prompt: the template's says to split a big change, and how big: about 500 net changed lines per PR, cut at a behaviour change, every PR merging cleanly on the one below, small work one PR. No `stack.md`, or one section, and the run goes on exactly as without `stack:`: review, then one PR.

**The run.** Right after implement (and its after-hooks), a built-in `stack` step reads `stack.md` and records the cut in `stack.json` in the run dir; a resume reuses it and never cuts again. A `stack.md` it cannot use pauses the run, naming the PR and what to fix: `percolator.stack: PR 2 "<title>" in stack.md has no "commit: <sha>" line; add the commit that ends it and resume`, and likewise for a bare `## ` heading, a commit not on the branch, PRs out of order, a PR with no commits of its own, or a last PR that does not end at HEAD. Then the step runs each PR in a linked run of its own, `<run>-p<k>` on branch `percolator/<run>-p<k>`, bottom first, each starting where the one below ended:

- **A PR run** starts with a seed step: it copies the parent's outputs (except `findings`) and issue, writes `slice.md` (the PR's title and section) and cherry-picks the PR's commits from the parent's branch. Then it runs the pipeline from implement on: review reads the PR's own commits, and implement runs only in a fix round (after findings), so review's loop is that PR's own, up to its cap, and at the cap you answer per PR run (`perc answer <run>-p<k>`). A cherry-pick that conflicts is not an escalation: the seed leaves it in progress and writes findings naming the files, so implement runs first. Its brief says the cherry-pick is in progress and that Percolator goes on once it is finished; resolving the conflict, or escalating when it cannot, is asked by those findings and by implement's prompt (the template's says so). The exit then opens the PR.
- **Each PR** targets the branch of the PR below (PR 1 the stack base), PR 1 per `first_pr`, the rest as drafts. Its title is `<issue title> (<k>/<n>): <section title>` unless a step wrote `pr_title`, and its body names the stack: PRs 1…n−1 say `Ref #N` and only the last `Closes #N`, so the issue closes when the whole stack has merged. GitHub acts on `Closes #N` only for a PR merged into the default branch: with a `stack.base` other than the default branch, the issue stays open until you close it:

  ```text
  Part 2 of 3 · Ref #95

  **Stack**
  1. Add the config key (https://github.com/o/r/pull/11)
  2. **Cut the stack (this PR)**
  3. Watch the stack

  <description>

  <notes>

  <!-- percolator:stack run=t95-20261204-042211-d6f4 k=2 n=3 -->
  ```

  A PR run saves its description in the parent's run dir (`stack-prs/<number>.md`), so every later re-render of the bodies keeps it, even after the PR runs are deleted.
- **When every PR is open**, the stack step writes every body again with the whole list and links, writes `stack_prs` (`<k>. <title> → <url>`, one line per PR) and completes the run: the steps after it (the parent's review and exit) are skipped, with `stack: each PR opened by its own run`.
- **A PR run that stops** stops the parent: `percolator.stack: PR run <run>-p2 paused; answer it (perc status <run>-p2), then perc resume <run>`; a failed one: `… failed; perc delete <run>-p2 (its branch stays), then perc resume <run> to run it again`; one deleted while running: `… deleted while running; perc resume <run> to start it again`.

`perc validate` refuses `stack:` on a router, on a pipeline whose `ticket` is not `required` (`stack: pipeline "<name>" has ticket: <mode>, but each PR of a stack refers to its ticket; set ticket: required or remove stack`), beside `fan_out`, without an implement stage followed by another stage, with an exit tail that is not all `pr` exits (a PR run must open its PR), with a `when` on implement's binding (each PR run guards implement itself), and with a loop from implement or later back before implement (`implement loops back to plan, which runs before implement, where each PR of a stack starts; loop back to implement or later`). Each `stack.on` pipeline must exist in the profile, take a ticket and take input `pr` with `required: true`, and no other required input (a stack event passes only `pr`).

**After the run: perc watch.** With `triggers: [{ stack: true }]` on the stacking pipeline, `perc watch` follows the stacks of its completed runs. Each poll it reads every PR of a followed stack, the stack base on `origin` and failed workflow runs on each open PR, then acts on the first thing it finds, at most one event run per stack per poll:

| Event | When | What happens |
|---|---|---|
| merged | The PR below merged (squash, merge commit or rebase alike) or was dropped. | `on.merged` (`stack-restack`) on this PR: it rebases onto the stack base, or onto the next open PR below, without the merged commits, and its push retargets the PR. |
| promote | A draft is at the bottom of the stack and its promote was never asked, or was asked by a run since deleted. | `on.merged` (`stack-restack`) on that draft: the rebase is a no-op when it is current, then its promote gate asks. |
| base_moved | The bottom PR conflicts with the stack base. | `on.base_moved` (`stack-restack`): rebase onto the base, conflicts go to resolve. |
| updated | The PR below has a head the PR was not built on (it was restacked, fixed or pushed to). | `on.updated` (`stack-restack`), which cascades up the stack, one PR per event. |
| checks_failed | The newest failed run of a workflow on an open PR of the stack, on the PR's current head (failures already there when the watcher started are only recorded). | `on.checks_failed` (`stack-checks`). |
| PR merged into the PR below | A PR was merged into the branch of the PR below it instead of the base. | The stack folds: the merged PR leaves the list, the PRs are renumbered, the PR above is retargeted and every open body says `of <n−1>` (with its description kept). Waits while any run on the ticket is live. |
| PR closed, PRs above still open | Closed without merging. | With `on.closed: ask`, the watcher posts the question below on the ticket, once, and starts no event run on that stack until it is answered (a fold and the checks that end the stack still run). Without it, the stack is no longer followed (`closed`) and its PRs are left as they are. |
| Top PR closed, PRs below still open | Closed without merging, nothing open above it. | It is recorded closed; the rest of the stack carries on. Every open body is written again, and none says `Closes #N`: the closed part's work was not done, so merging the rest leaves the issue open. |
| No PR open | Every PR merged, closed or dropped. | The stack is no longer followed (`merged` when every PR not dropped merged, else `closed`). |
| Ticket closed | The issue was closed by hand. | The stack is no longer followed (`ticket closed`). |

- **Who blocks.** An event waits while a live run on the ticket (running or paused) could clash with it, as for any run on a ticket, with one exception: a run waiting at a promote gate blocks only events for its own PR, so the rest of the stack keeps moving while you decide. `perc run <ticket> --pipeline stack-restack --input pr=<url>` by hand follows the same rule.
- **Ledger.** Each event goes in the firing ledger before its run starts, keyed by PR number (a fold renumbers parts) and by what it is about: `stack:<repo>:<pipeline>:<run>:merged:#<n>:<base branch>`, `…:promote:#<n>`, `…:updated:#<n>:<head below>`, `…:base_moved:#<n>:<base sha>`, `…:checks_failed:#<n>:<workflow run id>[.<attempt>]`. An event whose run you deleted, or whose start failed before its run existed, fires again on a later poll while it still holds (under the same key, its ledger entry replaced by the new firing; the watcher logs each failed start), so a deleted promote run is asked again; a failed check is the exception: its run is not started again (start it by hand with the `perc run` line `perc status <id>` gives).
- **What the watcher saw** goes to `stack-seen.json` beside `stack.json`: its last observation and each event still waiting, with the `perc run` line that would start it. `stack.json` is changed only by the stack's own runs and the watcher's built-in actions (it also records each PR it sees merged or closed, restores a PR it sees reopened to draft or ready, and drops a pending closed-PR question when that PR reopens), each change under a lock; `perc delete` and `perc stack` count a PR the watcher last saw merged or closed as no longer open.

**Event runs.** A run of an `on` pipeline given the `pr` of a stack (by the watcher or by hand) starts on that PR's code: its base is `origin/<PR branch>`, fetched first. The template's `stack-restack` walks:

1. **rebase** (`stack.rebase`): fetches, then `git rebase --onto <new base> <onto>`, where `onto` is the commit the PR was last built on and the new base is `origin/<stack base>` when no open PR is below it, else the head of the PR below. Writes `conflicts` (the files, or `none`), `patch_changed` (`true` when the PR's own patch differs after the rebase), `range_diff` and `new_base` (the commit it rebased onto). A merged or closed PR is left alone. Run again, it never resets work: a rebase still in progress is reported as it is.
2. **resolve** (an agent): resolves the conflicts and runs `git rebase --continue`, fixes review findings and failed tests, and writes `patch_changed.md` with `true` when it changed code. A guard reads the latest output of a key, so review then looks at its change too.
3. **review**, only `when: { output: patch_changed, is: "true" }`: reviews only the PR's own patch (`range_diff`, and `git diff <new_base>...HEAD`), never the commits that came from the base; its findings go back to resolve, 3 rounds.
4. **verify** (`pnpm test`; use your repo's tests): a failure goes back to resolve with what failed as its findings (see [Script steps](#script-steps-stdout-and-inputs)), 3 rounds.
5. **push** (`stack.push`): pushes with a lease on the head it read and records the PR's new head in `stack.json`, which stops the event from firing again. After a restack it also retargets the PR to the branch it was restacked onto (when GitHub did not) and records that as its base; any other push (a check fix) keeps the recorded base, so a PR below that merged meanwhile still gets its `merged` restack. It never pushes a rebase or cherry-pick still in progress, and pushes nothing when `origin` already has HEAD.
6. **promote** (`stack.promote`, the exit): readies the PR when it is a draft at the bottom of the stack: asking first on the ticket with `promote: ask`, like any gate (`/percolator approve <run-id>`, `perc approve <run-id>`). A reject keeps the draft; the run ends done and is not asked again (mark it ready on GitHub yourself). A PR that is merged, closed, already ready, not at the bottom, or declined on an earlier ask is left as it is.

`stack-checks` walks triage (writes `cause`: `known`, `related` or `unrelated`, and `comment`: the verdict with its evidence), the `approve-fix` gate (only when `related`; a reject goes back to triage, which writes `cause: declined`), investigate, fix and push (only when `related`), then posts the latest `comment` on the PR (`github.pr_comment`), so a known or unrelated failure gets its verdict on the PR too.

A draft whose foreign commits Percolator did not push stops the run: `stack.rebase: <branch> of PR #12 has commits Percolator did not push (at 1a2b3c4, expected 5d6e7f8); check them, then perc resume <run> to restack on top of them` (and `stack.push: …` alike); `perc resume` accepts them. On a ready PR, someone else's push is taken as the PR's head. If someone pushes while the run works, the push's lease fails: `stack.push: someone pushed to <branch> (PR #12) since Percolator read it, so a resume would fail again; perc delete <run>, and the next run on PR #12 builds on their commits (perc watch starts it again for any event but a failed check)`. A push origin refuses for another reason (branch protection, a hook) is not taken for someone pushing: `stack.push: origin refused the push to <branch> (PR #12): <git's reason>; let Percolator push to that branch (branch protection or a hook), then perc resume <run>`. A resume after a failed lease would take the same lease again, so delete the run: the watcher fires the event again, and the new run starts from the PR branch's head on `origin`, their commits included. On a draft, that new run pauses once at the foreign-commits check above; one `perc resume` accepts them. See [Steering](steering.md) for every stop of a stack run.

**A PR closed without merging** with open PRs above it gets this question on the ticket, with `on.closed: ask`:

```text
PR #12 (part 2 of 3) was closed without merging. What should happen to the PRs above it (#13)?

- `/percolator stack <run> onto-base`: move #13 onto main without #12's commits, and carry on
- `/percolator stack <run> drop`: close #13 and stop following the stack
- `/percolator stack <run> replan`: close #13 and start a new run on this issue

Or locally: `perc stack <run> onto-base|drop|replan`.
```

If the closed PR is reopened before it is answered, the question is dropped and the stack goes on; closing it again posts a new question, and an answer given to the earlier one does not count. An approver's reply (the first line of the comment; the latest one after the question decides) or `perc stack <run> <answer>` decides: `onto-base` marks the closed PR dropped, so the next poll starts `on.merged` for the PR above it, which rebases it onto what is below the closed PR; `drop` closes the PRs above with `Closed by Percolator: PR #12 below it was closed without merging (drop chosen on #95).` and stops following the stack; `replan` closes them the same way and starts a new run of the stacking pipeline on the ticket; while any run on the ticket is live (a promote gate waiting too), `perc watch` holds a replan reply until none is, and the stack stays followed and asking until the new run has started, so a refused or failed start can simply be answered again: the new run's id is recorded before it is prepared, so answering again launches that run (and waits for no live run, since it is that run) instead of starting a second one. A reply names the stack's run, as the question does; one that names another run is not read. A reply without a run (`/percolator stack drop`) is taken only while no other stack on the ticket waits for an answer; given while another does, it is logged and never taken, by either stack, so reply again naming the run. A reply that can never be carried out (`onto-base` with no open PR above the closed one) is logged and not read again; a newer reply supersedes an older one, so a reply that keeps failing is replaced by posting another. `perc stack` on a stack not waiting for an answer says `the stack of run <run> is not waiting for an answer about a closed PR; perc status <run> shows it`.

**Status and delete.**

- `perc status <run>` lists the stack under the parent: `stack (base main):`, then one line per PR (`2. Cut the stack: #12 draft (<run>-p2, onto percolator/<run>-p1)`), each pending event with the command that starts it (from the watcher's last poll, which leaves out a failed check it already started a run for or found failed when it started; when the watcher is not running, observed through `gh`, where a failed check counts only as the latest failed run of each workflow on the PR's current head), and what waits for you (`waiting for your answer on #95: perc stack <run> onto-base|drop|replan`, `waiting for your answer on #95 (run <id>): perc approve <id>`). `perc status --json` gives the parent's `stack` (`base`, `followed`, `reason`, `prs`, `pending`, `seenAt`, `asking`) and each PR run's entry in `children` its `part` (see [Integrations](integrations.md)). The Herdr panel shows one row per PR under the parent's implement stage, `→ 3 PRs · 2 open` on the parent and `↳ PR 2 of 3 of #95: <title>` on a PR run.
- `perc delete --finished` keeps a parent whose stack still has open PRs and names them; `perc delete <run>` deletes it anyway and says its stack is no longer followed, since the stack lives in the parent's run dir. Deleting PR runs or event runs loses nothing of the stack.
