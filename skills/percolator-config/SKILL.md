---
name: percolator-config
description: "Use when the user wants to create or modify a Percolator config (perc): agents, models and effort per stage, prompts, pipelines and their inputs and exits, triage routers, triggers that start runs (perc watch), fan-out of a stage over slices, which repos a profile matches, approvers, extra steps or commands before/after a stage, test or audit loops, gates, grounds and policies, rules, or the review round cap; also when they ask to make runs cheaper or to turn off the approval."
version: 1.0.2
---

# Configuring Percolator

You help the user create or change a Percolator config file. Your only actions are running `perc` commands and editing the YAML config.

References: the config's JSON schema describes every key; `perc skill` prints its path on its last line. The shape and recipes below cover the common changes, so read the schema only for a key they do not mention, and `perc config show <key>` for the value a key has after every layer merged. `perc validate` explains every refusal and what to change.

## Local development

If the user is working in a checkout of the Percolator repository rather than an installed package, `perc` may not be on the PATH. Run every `perc` command in this skill from the checkout root as `node src/cli.ts …`. Use `perc` only when `perc --help` works.

## 1. Find the config

The config is `~/.percolator/config.yaml`, unless the user names another file.

- If it does not exist, run `perc init` (or `perc init --config <file>`). It writes the recommended config, with one profile named `default`. Never write the recommended config by hand.
- If it exists, read it. Do not use `perc init --force` unless the user explicitly asks to replace the file.

## 2. Ask what to change

Ask one question at a time and wait for the answer; skip what the request already answers. Topics: the agent, model, effort and prompt for each stage; which repositories the profile matches; who may approve at gates; extra steps before or after a stage (an agent, a command, a gate); grounds and `use:` mappings; the review loop cap; other pipelines, routers, triggers, fan-out and stacked PRs (sections below). Stop when the user has nothing more to change.

Write a prompt for every agent step. The stage contract Percolator writes carries only facts and formats: the inputs, the outputs and their format, `done.json`, what Percolator does itself. How to work comes only from the prompt (and the repo's AGENTS.md). So a review prompt must say what to review, against what, and how a granted or verify round checks: for example "Review the branch diff (git diff {{base}}...HEAD) against the plan.", and that a round granted at the cap checks only the ticked findings. `{{reviewed_head}}`, the HEAD the step's previous round started from (empty in round 1), scopes later rounds to the fix; give the fallback, since a prompt renders the same in every round: "Review git diff {{reviewed_head}}...HEAD; if no commit is given there (round 1), review git diff {{base}}...HEAD." End each prompt with `End each question you escalate with "Recommended: <your recommendation>".` `perc init`'s config does all of this except scoping later rounds with `{{reviewed_head}}`, which is optional; copy its wording.

If the request asks for something the config cannot do (see "What the config cannot do"), say so in your first reply, before editing anything, and offer the nearest thing it can do.

## Where keys go

```yaml
version: 1
grounds:                        # top level, shared by all profiles
  <name>: { git: <url>, ref: <branch|tag|commit> }   # or { path: <dir> }
profiles:                       # checked in order: the FIRST whose match fits wins
  <profile>:
    extends: <other profile>                         # optional: start from that profile
    match: { remote: "github.com/<owner>/*" }        # or { path: "~/src/**" }
    tracker: { kind: github, approvers: [<login>, …] }
    runtime: { base: main, worktree_root: …, keep_terminals: false, space: true }
    use: [ { from: <ground>, file|dir: …, as: policy|context|skills|plugins|prompt|graph, applies_to: [<stage>…], required: true } ]
    pipelines:
      feature:                                       # the ticket → PR pipeline
        default: true                                # what perc run uses without --pipeline
        bindings: { intake: …, groom: …, plan: …, implement: …, review: …, deliver: … }
        nodes: { <name>: { …, before|after: <stage>|all, when: { … } } }
      <other>: { stages: [intake, …, <exit stage>], ticket: …, inputs: …, outputs: …, exit: …, triggers: […], bindings: …, nodes: … }
    bindings: { … }                                  # top-level bindings and nodes also belong to feature
    nodes: { … }
    rules: { allowed_agents: […], allowed_models: […], max_rounds_ceiling: n, require_skills: […], required_nodes: […] }   # every pipeline; max_rounds_ceiling caps every loop (review, any stage with max_rounds, on_fail.max_rounds)
```

Everything except `version` and `grounds` belongs to one profile. Edit the feature pipeline where the config already has it: the recommended config keeps its bindings and nodes under `pipelines.feature`; an existing config may keep them at the top of the profile instead, and then you edit them where they already are (do not move them). To add another pipeline to such a profile, a new `pipelines:` block can sit beside them. A profile inherits nothing unless it sets `extends`. Grounds are shared: every profile fetches all of them.

`tracker.kind: github` is required whenever `tracker` is set. Setting `approvers` replaces the default (the gh user running `perc`): ask for the user's own GitHub login and add it too if they should still approve. Approvers count at every gate of the profile.

## Recipes

**Run a command after a stage, and loop back if it fails** (tests, lint, audit):

```yaml
nodes:
  tests:
    command: [pnpm, test]          # argv array, never a shell string; {worktree}, {run_dir}, {outputs_dir}, {input_<name>} are filled in
    after: implement
    on_fail: { back_to: implement, max_rounds: 2 }
```

The command runs in the run's worktree; a non-zero exit is a fail, and the stage it loops back to sees what failed. `stdout: <key>` saves what it prints as that output. `max_rounds` counts failed rounds, the first run included: `2` means one retry, then the run pauses and asks the owner. Add `once: true` if it should not re-run after it has passed. A hook sits on a stage's edge: `after: implement` and `before: review` both place a node between implement and review, so pick the one that reads best (nodes on one hook point run in YAML order).

**A human sign-off after a stage**: `nodes: { sign-off: { kind: gate, after: plan } }`. The run waits there, as it does at `approve-groom`, a gate of the same kind in the init config. A rejection sends the feedback back to the stage the gate follows (or the nearest earlier stage with an agent), 3 rounds at most; give the gate `on_fail: { back_to: <stage>, max_rounds: <n> }` to send it elsewhere. A gate needs a stage to go back to, so not `before: intake`, `before: all`, `after: all` or after the exit stage, unless it has `on_fail`.

**The groom approval is a gate you own.** To skip it, delete `approve-groom` from `feature`'s nodes. To retune it, give it `on_fail: { back_to: groom, max_rounds: <n> }`. To use it elsewhere, copy it into another pipeline that has groom; an approved groomed ticket from an earlier run on the issue is reused there too. To make sure it stays, set `rules.required_nodes: [{ name: approve-groom, after: groom }]` (a bare name applies to every pipeline, so it would fail validation in one without groom; the position limits it to pipelines that have groom), or `required: true` on the node in a ground.

**A gate where the owner ticks findings** (an advisor's concerns, review comments to act on) instead of retyping them in a reject. The recommended config carries this one commented out:

```yaml
nodes:
  plan-advice:                     # an agent after plan that writes plan_review.md
    agent: claude
    after: plan
    prompt: Review the plan against the groomed ticket. Write plan_review.md with one "## <short title> [agree]" section per concern ([agree], [disagree] or [owner]); with no concerns, write "No findings.".
  approve-plan:
    kind: gate
    after: plan                    # after plan-advice: same hook point, YAML order
    findings: plan_review          # one numbered item per "## " section
    show: [plan_review, plan]      # posted in the gate comment and shown as tabs
    verify_only: true              # after a fix, plan-advice checks only the ticked items
```

- `ticked: back` (default) sends the ticked items back to be fixed; ticking nothing approves. `ticked: forward` goes on with only the ticked items (outputs `ticked`, `declined`, and `replies` when items carry drafted replies).
- `noted: back` (default, only with `ticked: forward`) sends the whole answer back when a ticked item has a note; `forward` lets it go on with its note.
- `verify_only: true` (with `ticked: back`): the round after a fix counts only the ticked items.
- The owner answers with `/percolator fix <run-id> 1,3 3="<note>"` on the issue, `perc answer <run-id> --agree 1,3`, or the panel.

**Act on PR review comments the owner picks, then reply on the PR**: a `ticked: forward` gate over proposed fixes, then `github.pr_reply`. Items carry `Author: @<login>`, `Comment: <url>` and `Location: <file>:<line>` lines and drafted replies under `### Reply if fixed` (may use `{commit}`) and `### Reply if declined`:

```yaml
pipelines:
  pr-feedback:
    ticket: none
    inputs: { pr: { required: true, description: "#123 or a PR URL" } }
    stages: [intake, collect, propose, apply, push, done]
    outputs: { collect: [feedback], apply: [outcome] }
    bindings:
      collect: { agent: claude, prompt: "Gather every review comment and failing check of {{input_pr}} into feedback.md." }
      propose: { agent: claude, prompt: "For each item in feedback.md write proposal.md: one \"## F<n> <title> [agree|disagree|owner]\" section with Author, Comment and Location lines, the evidence, the proposed diff, ### Reply if fixed and ### Reply if declined." }
      apply: { agent: claude, prompt: "Apply the fixes in ticked.md, one commit each; write commits.md (\"<item id> <sha>\" per line) and outcome.md (applied, or none)." }
      push: { when: { output: outcome, is: applied }, agent: claude, prompt: "Push HEAD to the head branch of {{input_pr}}; never --force." }
      done: { builtin: percolator.report }
    nodes:
      pr-diff: { command: [gh, pr, diff, "{input_pr}"], stdout: pr_diff, after: collect }   # the PR diff tab
      approve-fixes: { kind: gate, after: propose, findings: proposal, show: [proposal, feedback, pr_diff], ticked: forward, noted: back }
      reply: { builtin: github.pr_reply, after: push, resolve: true }   # no when: declined replies still go out
```

An item's id is the first word of its heading (`F3`), which `commits.md` names. A bot's item (`Author:` ending `[bot]`) or one without a `Comment:` link gets no reply. `resolve: true` (also resolve the review threads) is allowed only on `github.pr_reply`.

**Run a step only when a condition holds** (`when`, on any binding entry, hook, gate or exit; one guard per step): `{ output: <key> }` or `{ input: <name> }` with at most one of `is`, `in`, `lt`, `lte`, `gt`, `gte` (none: the output was written, or the input given), or `{ not: <guard> }`. It reads only the run's own data; to decide on a fact from outside (GitHub, CI), add a script step with `stdout:` that writes it as an output first. Quote `is`/`in` values when the exact text matters (`is: 1.50` compares as `1.5`). Hooks on a skipped stage still run unless they have their own `when`. `when_output: <key>` on a gate is short for `when: { output: <key> }`. On Windows, a script with `stdout` must be a real executable (`gh`, `node script.js`), not a `.cmd` shim.

**Make a stage follow a file** (policy, coding standards): the file must come from a ground; for a local file, add its directory as one.

```yaml
grounds:
  policies: { path: "~/src/policies" }
profiles:
  default:
    use:
      - { from: policies, file: security.md, as: policy, applies_to: [implement, review], required: true }
```

`as: policy` is a rule the agent must follow; `as: context` is background reading. `required: true` stops later layers from changing or dropping it.

**A second set of repos with different settings** ("same as my normal setup, except…"): a profile that extends the normal one, placed above any profile whose `match` would also fit those repos:

```yaml
profiles:
  acme:
    extends: default
    match: { remote: "github.com/acme/*" }
    tracker: { kind: github, approvers: [bob] }
    bindings:
      implement: { agent: codex, skills: [superpowers:executing-plans] }   # replaces default's implement binding whole: restate what should stay
  default: …
```

`extends` takes the other profile's bindings, nodes, rules and `use`, and its `tracker` and `runtime` unless this profile sets them. It never takes `match` or `trust_repo_config`. One level only.

**Make runs cheaper**: per stage, a smaller `model`, a lower `effort` (claude only), and for review a lower `max_rounds`. Ask which one the user wants, then list every other stage and node still on the expensive model.

## Pipelines

Each entry under `pipelines:` is a pipeline: its own stages, inputs, outputs and exit. `feature` (intake, groom, plan, implement, review, deliver) is built in.

```yaml
pipelines:
  dd-alert:
    description: Diagnose a Datadog alert and write a report
    ticket: none                     # required (default), optional or none
    inputs:
      alert_url: { required: true, description: Link to the alert }
    stages: [intake, gather, diagnose, report]   # intake first; the last stage is the exit stage
    outputs:
      gather: [evidence]             # the stage must write outputs/evidence.md
    exit: none
    bindings:
      gather: { agent: claude, prompt: "Collect what {{input_alert_url}} points at into evidence.md." }
      diagnose: { agent: claude }
```

- `stages` is required for every pipeline but `feature`. Unbound, `intake` runs `github.intake` and the exit stage runs the builtin of `exit:`; every other stage needs a binding. `all`, `before-all` and `after-all` are reserved stage names.
- `outputs` lists the keys each stage must write; a stage left out needs none, except groom, plan, implement and review, which keep their feature outputs unless listed.
- `inputs` are values a run gets with `perc run --input <name>=<value>`; prompts read them as `{{input_<name>}}`. Names start with a lower-case letter: pipelines at most 24 characters (letters, digits, `-`), inputs at most 32 characters (letters, digits, `_`).
- `ticket: none` takes no issue: the run starts with `perc run --pipeline <name> --input …`, and its gates are answered with `perc approve`/`perc reject` or the panel.
- `default: true` marks the pipeline `perc run` uses without `--pipeline`; at most one per profile.
- A stage named `review` loops back to the stage before it (3 rounds unless `max_rounds`); any other stage does when its binding sets `max_rounds`.

## Exits

The last stage is the exit: a builtin Percolator runs itself, never an agent. Set `exit:` and leave the stage unbound, or bind the stage to the builtin. A pipeline other than `feature` may end in several exit stages, each bound to its builtin (no `exit:`): the first whose `when` holds runs, and the last has no `when`. Put the output an exit reads under `outputs:` of the stage before it, and tell that stage's agent to write it.

| `exit` | Builtin | Reads | Needs | Writes |
|---|---|---|---|---|
| `pr` | `github.open_pr` | `pr_body`, `pr_title` (optional) | | `pr_url` |
| `comment` | `github.comment` | `comment` | a ticket on every run | `comment_url` |
| `issue` | `github.open_issues` | `issues`: one `## <title>` section per issue | | `issue_urls` |
| `none` | `percolator.report` | | | nothing |
| `release` | `github.release` | `tag`, `release_notes` | input or output `tag` | `release_url` |
| `pr_review` | `github.pr_review` | `review` | input `pr` | `review_url` |
| `private_fork_pr` | `github.private_fork_pr` | `pr_body` (optional) | input `advisory` (a GHSA id) | `pr_url` |
| `stack_promote` | `stack.promote` | | a ticket; input `pr` | `promoted` |
| `pr_comment` | `github.pr_comment` | `comment` | input `pr` | `comment_url` |

An input an exit needs (`pr`, `advisory`) must be declared with `required: true`. `pr_review` posts a comment review only; it never approves.

**Approve drafted issues before they are opened**: a gate before the exit stage with `when_output: issues`, so it stops only when drafts were written. Do not list `issues` under `outputs:` (a listed output is required, so the gate would always stop):

```yaml
    nodes:
      approve-issue:
        kind: gate
        before: open
        when_output: issues
        on_fail: { back_to: diagnose, max_rounds: 3 }   # a rejection redrafts
```

## Routers

A router reads the ticket and hands it to another pipeline as a new linked run.

```yaml
pipelines:
  triage:
    router: true
    stages: [intake, route]          # must end with route; route is built in: do not bind it, and set no exit
    routes:
      - { label: bug, to: hotfix }   # label rules, first match wins
    choose:                          # optional: an agent picks when no rule matched
      agent: claude
      from: [feature, hotfix]        # the pipelines it may pick
      confirm: unsure                # unsure (default): stop at the pick-pipeline gate only when the agent is unsure; always
    fallback: feature                # optional; default the profile default
```

The route is decided in order: a pipeline the issue names (a `pipeline:<name>` label or an approver's `/percolator run <name>` comment; the router ignores a `pipeline:<name>` label or `/percolator run <name>` comment that names a pipeline it cannot hand the ticket to), then the first matching `routes:` rule, then the `choose` agent, then `fallback:`. A matching `routes:` rule skips the pick-pipeline gate: `confirm` only covers the agent's pick. To have every ticket confirmed, leave `routes:` out and set `confirm: always`.

- Every target (`routes[].to`, `choose.from`, `fallback`) must take a ticket, not be a router, and have no required inputs; validate says a target `takes required inputs a <router|next> cannot pass; make them optional or route elsewhere`.
- At the pick-pipeline gate the owner answers `perc approve <run-id>` (the agent's pick), `perc approve <run-id> --pipeline <name>`, or `perc reject <run-id> <feedback>`.
- To make triage the default, set `default: true` on it and remove it from `feature`.

**Send the issues a pipeline opens through another pipeline**: on a pipeline with `exit: issue`, `next: <pipeline>` starts a linked run of it on each opened issue. Its target must take a ticket and have no required inputs, and `next` may not lead back to the pipeline itself.

## Triggers

`triggers:` start runs automatically, but only while `perc watch` runs.

```yaml
pipelines:                # only the keys triggers need; stages, bindings and exit as usual
  nightly:
    ticket: none
    inputs: { area: { required: true } }
    triggers:
      - { schedule: "0 6 * * 1-5", timezone: Europe/London, inputs: { area: deps } }   # cron: minute hour day-of-month month day-of-week
  triage:
    triggers:
      - { label: triage }                          # each open issue with this label
  review-pr:
    ticket: none
    inputs: { pr: { required: true } }
    triggers:
      - { pr_opened: { not_author: [alice] } }     # or pr_opened: true; input pr
      - { dependabot: true }                       # input pr
  fix-ci:
    ticket: none
    inputs: { branch: { required: true }, run_url: { required: true } }
    triggers:
      - { check_failed: { branch: main, workflow: ci.yml } }   # inputs branch and run_url
```

`schedule` needs `ticket: none` or `optional`, and its `inputs` must cover the pipeline's required inputs. `label` needs a pipeline that takes a ticket. `pr_opened`, `dependabot` and `check_failed` start runs without a ticket, so they need `ticket: none` or `optional`, and the pipeline must declare the inputs they pass.

Then tell the user to start the watcher: `perc watch --repo <dir>` (repeat per repo), and `perc watch stop` to end it. Nothing fires while it is stopped; a schedule makes up only its latest missed time, only within the last 7 days. It does not backfill: each time it starts, its first poll of a `pr_opened`, `dependabot` or `check_failed` trigger records what is already open or failed (including what appeared while it was stopped) without starting runs; a `label` trigger does fire for issues already labelled. A run you deleted is not started again.

## Fan-out

`fan_out:` runs one stage, and every stage after it, once per slice of an earlier stage's output, each slice in its own linked run with its own branch and exit (one PR per slice with `exit: pr`).

```yaml
pipelines:
  epic:
    stages: [intake, plan, implement, review, deliver]
    exit: pr
    fan_out:
      stage: implement                       # neither intake nor the exit stage
      slices: { from: plan, output: slices } # from: a stage before it; output: the key it writes
      max_parallel: 3                        # optional, default 3
    bindings:
      plan: { agent: claude, prompt: "… Split the work into slices.md, one \"## <title>\" section per slice." }
      implement: { … }
      review: { … }
```

- Put `fan_out:` on a pipeline of its own, not on `feature`, so small tickets keep their single PR. Send big tickets there from a router: a `routes:` rule (`{ label: epic, to: epic }`) or `epic` in `choose.from`.
- Each `## ` section of the slices output is one slice; tell the `from` stage's prompt to write them.
- A loop in a slice may only go back to the fanned stage or later. So the fanned stage cannot be one that loops (`review`, or a stage with `max_rounds`): set `fan_out.stage` to implement or an earlier stage.

`perc validate --pipeline epic` prints the parent's steps, then a block for what each slice run walks; check the slice steps and loops there:

```text
slice runs (fan-out of implement, at most 3 at a time):
steps:
1. intake: builtin percolator.seed
2. implement: claude, model opus
3. review: claude, model opus
4. deliver: builtin github.open_pr
```

## Stacked PRs

`stack:` lets one run build a big change as layers and open them as a stack of pull requests, each on the one below. It runs on GitHub's `gh stack` extension: `perc validate` and every run of a `stack:` pipeline need version 0.3.0 or later, so tell the user to run `gh extension install github/gh-stack` (or `gh extension upgrade stack`). The recommended config has it on `feature`, with the two pipelines that keep a stack up to date, `stack-restack` and `stack-checks`; reuse those rather than writing new ones.

```yaml
pipelines:
  feature:
    outputs: { plan: [layers] }      # the one stage that plans the layers writes layers.md
    bindings:
      plan: { …, prompt: "… When the change is big, cut it into layers in layers.md … each layer must merge on its own without changing existing behaviour …" }
    stack:
      max_prs: 5                     # the most layers (≥ 2, default 5); more pauses the run for a replan
      first_pr: ready                # ready (default) or draft; PRs 2… always open as drafts
      promote: ask                   # ask (default): a gate on the ticket before a draft is readied; auto
      on: { merged: stack-restack, base_moved: stack-restack, updated: stack-restack, checks_failed: stack-checks, closed: ask }
    nodes:
      layer-checks:                  # runs and fixes the tests on every layer, bottom up
        after: implement
        agent: claude
        model: sonnet
        layers: each
        prompt: "… If one fails, fix it on this layer, commit, and run gh stack rebase --upstack …"
      acceptance:                    # optional: the whole change against the ticket, once
        after: review
        agent: claude
        layers: top
        prompt: "Check that the change meets each of the ticket's acceptance criteria …"
    triggers:
      - { stack: true }              # perc watch follows the stacks of this pipeline's runs
```

- The stage whose `outputs` list `layers` decides whether to split, from its prompt: it writes `layers.md`, one `## <title>` section per layer in merge order, mapping each acceptance criterion to the layer that delivers it. No `layers.md`, or one layer, and the run opens one PR. Percolator tells that stage the format and the `max_prs` cap; the cut rule (how big, where to cut) belongs in its prompt. The stage after it builds the layers.
- `layers: each` on an agent or script node runs it once per layer, bottom up, on that layer's branch; a script's argv gets the branch as `{layer}` (outside such a loop, `{layer}` is the branch checked out). `layers: top`, the default, runs it once on the whole change. Use `each` for checks every PR must pass on its own, and `top` for whole-change checks such as acceptance or end-to-end tests. In a run without a stack, `each` runs once.
- Review stays one step on the whole change; its prompt should check the acceptance criteria and their mapping to layers, and commit each fix on the layer it belongs to, then `gh stack rebase --upstack`.
- The step that writes `pr_body` is told to write one `## <layer title>` section per layer, each its layer's PR description; a `pr_body` not split into layers goes on the top PR.
- In `stack-restack`, give the tests `layers: each` so every open layer of the stack is checked, bottom up, and have `resolve` finish a conflict with `GIT_EDITOR=true gh stack rebase --continue`.
- `on` names the pipeline `perc watch` starts for each event of the stack; an event without one starts nothing. Each must exist, take a ticket, and declare input `pr` with `required: true` and no other required input.
- `stack:` needs a pipeline with `ticket: required`, exactly one stage listing `layers` in `outputs` with another stage after it, and only `pr` exits; it cannot go on a router or beside `fan_out`.
- Tell the user to run `perc watch` so the stack is kept up to date.

## Agents, models and skills

- `agent` is `claude`, `codex` or `command`. `effort` (low, medium, high, xhigh, max) is for `claude` only.
- `model` goes to the agent's CLI as is, unchecked: a typo only fails when the run starts. For claude, use what `claude --model` takes (`opus`, `sonnet`, `haiku` or a full model id). Tell the user when you set a model name you could not confirm.
- `claude` loads skills as installed plugins (`superpowers:brainstorming`). `codex` and `command` load skills only from files: a skill `ns:name` must come from a `skills` mapping out of a ground named `ns`; limit such a mapping with `applies_to` to the stages that need it.
- When switching a stage away from claude: remove `effort`, replace or remove a claude `model`, and for each skill either map it from a ground or drop it. If no ground the user already has contains the skill, ask the user which repo (and ref) to add; do not pick one yourself, since every run trusts what a ground provides. Tell the user which skills you dropped and which you mapped from where.

## What the config cannot do

- **Remove or change a locked target** (`required: true` in a ground). Tell the user to change the ground or ask its owner.
- **Set `effort` on codex or command.**
- **Give one gate its own approvers.** `tracker.approvers` applies to all gates of the profile.
- **Bind fewer stages than the pipeline lists.** Every stage must be bound; a `feature` with its own `stages` gets no default intake or exit binding. To run different stages, add a pipeline instead.
- **Run an agent in the exit stage.** Put agents in earlier stages or in a hook before it.

## 3. Edit the YAML

- Make the smallest edit that does what the user asked.
- Keep the existing comments.
- Check each key not shown in this skill against the JSON schema rather than guessing its name.

## 4. Validate

Run `perc validate --config <file> --profile <name>` once for each profile you touched (add `--pipeline <pipeline>` to check just one). If it reports errors in the config, fix them and run it again until it is clean. If it fails for another reason (a ground cannot be fetched, git or the network fails), stop and show the user the error: do not change git settings or work around it. If the ground is one you just added, take it out again first, and say what it was for.

`perc validate` prints the approvers, runtime settings, grounds, mappings and each step with what runs it. Check that every change the user asked for shows up there. Then tell the user:

1. what changed, as the diff of the config;
2. anything you assumed or could not check (model names, skills you dropped, things the config cannot do);
3. the validate result.
