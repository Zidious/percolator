# Config reference

Generated from `src/config/schema.ts` by `pnpm schema`; do not edit. [Configuration](../configuration.md) explains how the pieces fit together.

## Config file

| Key | Type | Description |
|---|---|---|
| `version` | `1` | Config format version; must be 1. |
| `grounds` | map of name → [Ground](#ground) | Named sources of policies, skills, prompts and graph fragments: git repos or local paths. |
| `profiles` | map of name → [Profile](#profile) | Named profiles; the first whose match fits the repo wins, or pick one with --profile. |

## Profile

| Key | Type | Description |
|---|---|---|
| `extends` | string | Another profile this one starts from: its bindings, nodes, rules and use come first as their own layer, and its tracker and runtime apply unless this profile sets them; match and trust_repo_config are never inherited; one level only. |
| `bindings` | map of name → [Node](#node) or list of [Node](#node) | What runs each core stage (intake, groom, plan, implement, review, deliver); after all layers merge, every stage must be bound. |
| `nodes` | map of name → [Node](#node) | Extra nodes by name: hooks, gates and nodes required by rules. |
| `rules` | [Rules](#rules) | Checks on the merged graph; rules from every layer all apply, to every pipeline. |
| `pipelines` | map of name → [Pipeline](#pipeline) | Named pipelines: each its own stages, bindings, nodes, inputs and exit; top-level bindings and nodes belong to feature. |
| `use` | list of [Mapping](#mapping) | Files or dirs from grounds mapped into the run as policy, context, skills, plugins, prompt or graph. |
| `match` | object | Which repos use this profile; the first matching profile wins; without it, only --profile picks it. |
| `match.remote` | string or list of string | Glob or globs matched against the repo's remote URL. |
| `match.path` | string or list of string | Glob or globs matched against the repo's path; ~ is expanded. |
| `tracker` | object | Issue tracker used for tickets, gates and pull requests. |
| `tracker.kind` | `github` | Tracker type; only github. |
| `tracker.approvers` | list of string | GitHub logins whose approve/reject comments count at a gate; default the gh user running perc. |
| `runtime` | object | How runs are set up: worktrees, base branch, terminals and the Herdr space. |
| `runtime.worktree_root` | string | Put worktrees under &lt;root&gt;/&lt;repo&gt;/; relative to the config file, ~ expanded; default &lt;repo&gt;/.worktrees. |
| `runtime.base` | string | Branch the run starts from and opens its PR against; detected from the repo when left out. |
| `runtime.keep_terminals` | boolean | Keep step terminals open after they finish; default false. |
| `runtime.space` | boolean | Create a Herdr space per run; default true (false skips it). |
| `trust_repo_config` | boolean | Load the repo's own config file as the last layer; default false (refused). |

## Pipeline

| Key | Type | Description |
|---|---|---|
| `default` | boolean | This is the profile's default pipeline; at most one per profile; default: feature. |
| `description` | string | What the pipeline is for; shown when picking a pipeline. |
| `stages` | list of string | Ordered stage names; the first must be intake and the last is the exit stage; only feature may leave it out. |
| `outputs` | map of name → list of string | Output keys each stage must write (stage → keys); a stage left out requires none, unless it is a feature stage. |
| `exit` | `pr` \| `comment` \| `issue` \| `none` \| `release` \| `pr_review` \| `private_fork_pr` \| `stack_promote` \| `pr_comment` | How the pipeline ends: pr, comment, issue, none, release, pr_review, private_fork_pr, stack_promote, pr_comment; runs the matching builtin on the last stage when it is unbound. |
| `ticket` | `required` \| `optional` \| `none` | Whether a run needs a ticket (an issue): required, optional or none; default required. |
| `board` | object | Move the ticket's card forward on every GitHub Project board the issue is on, on these run events; needs a ticket. |
| `board.started` | string | Column the card moves to when the run starts; default the first of In Progress, Doing, WIP the board has. |
| `board.waiting` | string | Column while the run waits on you at a gate or a pause; back to started's column when answered; no default (unset: the card stays). |
| `board.pr_opened` | string | Column when the first PR opens (a stack's PR 1, a fan-out's first slice PR); default Has PR, In review or Code review. |
| `board.merged` | string | Column when perc watch sees every PR of a stack merged (stacks only); default Done, Closed or Released. |
| `inputs` | map of name → [Input](#input) | Named values a run takes (perc run --input key=value), available to prompts as {{input_&lt;name&gt;}}. |
| `router` | boolean | This pipeline is a triage router: its last stage, route, hands the ticket to another pipeline; default false. |
| `routes` | list of object | Router only: label rules tried in order before the choose agent; the first match wins. |
| `routes[].label` | string | Issue label that picks the pipeline. |
| `routes[].to` | string | Pipeline the ticket goes to when the issue has the label. |
| `choose` | object | Router only: the agent that picks a pipeline when no label rule matched; without it the fallback applies. |
| `choose.agent` | string | Which agent picks the pipeline. |
| `choose.model` | string | Model the agent uses; default the agent's own. |
| `choose.effort` | `low` \| `medium` \| `high` \| `xhigh` \| `max` | Reasoning effort for the agent (claude only); default the agent's own. |
| `choose.skill` | string | One skill the agent loads. |
| `choose.skills` | list of string | Skills the agent loads. |
| `choose.command` | list of string | Argv array, never a shell string: the program for agent: command; passed as given ({run_dir}, {outputs_dir}, {worktree} are not filled in). |
| `choose.prompt` | string or object | Task prompt for the agent; default: pick one of from and write pick.md (pipeline and whether it is unsure). |
| `choose.prompt.from` | string | Name of the ground the prompt file comes from. |
| `choose.prompt.file` | string | Prompt file inside the ground. |
| `choose.from` | list of string | Pipelines the agent may pick from. |
| `choose.confirm` | `unsure` \| `always` | When the pick-pipeline gate asks you to confirm the pick: unsure (only when the agent is unsure) or always; default unsure. |
| `fallback` | string | Router only: the pipeline used when nothing else picked one; default the profile's default pipeline, or feature when that is a router. |
| `triggers` | list of [Trigger](#trigger) | What starts runs of this pipeline while perc watch runs: schedule, label, pr_opened, dependabot, check_failed or stack. |
| `fan_out` | object | Run one stage, and every stage after it, once per slice in parallel linked runs; the run waits for them all. |
| `fan_out.stage` | string | Stage run once per slice, each in its own linked run; neither intake nor the exit stage. |
| `fan_out.slices` | object | Where the slices come from. |
| `fan_out.slices.from` | string | Earlier stage that writes the slices. |
| `fan_out.slices.output` | string | Output key of that stage holding the slices: one "## &lt;title&gt;" section per slice. |
| `fan_out.max_parallel` | integer | Most slices running at once; default 3. |
| `stack` | [Stack](#stack) | Open the PRs of this pipeline as a stack: one PR per section of implement's stack.md, each on the one below. |
| `next` | string | Issue exit only: the pipeline each opened issue starts a linked run of; default none (the issues just stay open). |
| `bindings` | map of name → [Node](#node) or list of [Node](#node) | What runs each of the pipeline's stages; after all layers merge, every stage must be bound. |
| `nodes` | map of name → [Node](#node) | Extra nodes of this pipeline by name: hooks, gates and nodes required by rules. |
| `rules` | [Rules](#rules) | Checks on this pipeline only; top-level rules apply to every pipeline. |
| `use` | list of [Mapping](#mapping) | Files or dirs from grounds mapped into this pipeline's runs. |
| `required` | boolean | Locks the pipeline's settings (every key but bindings, nodes, rules and use): later layers may only restate them; default false. |

## Node

| Key | Type | Description |
|---|---|---|
| `kind` | `agent` \| `builtin` \| `script` \| `gate` | agent, builtin, script or gate; inferred from agent, builtin or command when left out. |
| `agent` | string | Which agent runs the step (agent nodes only). |
| `model` | string | Model the agent uses (agent nodes only); default the agent's own. |
| `effort` | `low` \| `medium` \| `high` \| `xhigh` \| `max` | Reasoning effort for the agent (agent nodes only, claude only); default the agent's own. |
| `skill` | string | One skill the agent loads (agent nodes only). |
| `skills` | list of string | Skills the agent loads (agent nodes only). |
| `prompt` | string or object | Task prompt for an agent node: inline text, or { from: &lt;ground&gt;, file: … }; {{run_id}}, {{worktree}} and the other task variables are filled in; default: carry out the stage contract (bindings) or the node's purpose (hooks). |
| `prompt.from` | string | Name of the ground the prompt file comes from. |
| `prompt.file` | string | Prompt file inside the ground. |
| `builtin` | string | Builtin to run: github.intake or github.open_pr or github.comment or github.open_issues or percolator.report or github.release or github.pr_review or github.pr_reply or github.private_fork_pr or percolator.route_rules or percolator.route or percolator.fan_out or percolator.seed or percolator.stack or percolator.stack_seed or stack.rebase or stack.push or stack.promote or github.pr_comment (builtin nodes). |
| `command` | list of string | Argv array, never a shell string: the script for a script node ({run_dir}, {outputs_dir}, {worktree} filled in), or the program for agent: command. |
| `before` | string | Hook point: run this node before a stage, or before all; at most one of before/after. |
| `after` | string | Hook point: run this node after a stage, or after all; at most one of before/after. |
| `once` | boolean | Skip the hook once it has passed in this run, so a loop does not re-run it; default false. |
| `on_fail` | object | Bounded back-edge: on fail, loop back to an earlier stage until max_rounds rounds have failed (the first run counts). |
| `on_fail.back_to` | string | Earlier stage the run loops back to when this node fails. |
| `on_fail.max_rounds` | integer | Failed rounds allowed before escalating to you, the first run counts; 1 escalates on the first fail; required. |
| `max_rounds` | integer | Round cap for the review loop, read from the last node bound to review; default 3. |
| `timeout_s` | number | Escalate to you if the step is not done after this many seconds (agent and script nodes only); default no timeout. |
| `when_output` | string | Gate nodes only: stop only when an earlier step wrote this output (like issues); otherwise pass at once. Default always stop. |
| `findings` | string | Gate nodes only: the output whose items (one per "## " section) the owner ticks at this gate. |
| `show` | list of string | Gate nodes only: outputs to post in the gate comment and show as tabs, in order. |
| `ticked` | `back` \| `forward` | Gate nodes only, with findings: what ticked items mean: back (send them back to fix, the default) or forward (go on with only these). |
| `noted` | `back` \| `forward` | Gate nodes only, with ticked: forward: where an item the owner noted goes: back (to the stage the gate follows, the default) or forward. |
| `verify_only` | boolean | Gate nodes only, with findings and ticked: back: in the round after a fix only the ticked items count; how much that round checks is up to its step's prompt. |
| `resolve` | boolean | github.pr_reply builtin only: resolve the review threads of the items that were applied. |
| `when` | [Guard](#guard) | Run this node only when the guard holds: { output\|input: key, is\|in\|lt\|lte\|gt\|gte: value } or { not: guard }; otherwise it is skipped. Not together with when_output. |
| `stdout` | string | Script nodes only: write the script standard output to this output key. |
| `escalation` | boolean | Accepted but not used yet; has no effect. |
| `required` | boolean | Locks the node (in bindings, the whole stage binding): later layers may only restate it unchanged; default false. |

## Guard

| Key | Type | Description |
|---|---|---|
| `output` | string | Output key of an earlier step to test (an output key like reviewers). |
| `input` | string | Run input (--input key=value) to test. |
| `is` | string or number | Holds when the value equals this text. |
| `in` | list of string or number | Holds when the value equals one of these texts. |
| `lt` | number | Holds when the value, read as a number, is less than this. |
| `lte` | number | Holds when the value, read as a number, is at most this. |
| `gt` | number | Holds when the value, read as a number, is greater than this. |
| `gte` | number | Holds when the value, read as a number, is at least this. |
| `not` | [Guard](#guard) | Holds when the inner guard does not; stands alone. |

## Trigger

| Key | Type | Description |
|---|---|---|
| `schedule` | string | Cron expression (minute hour day-of-month month day-of-week) of when a ticketless run starts. |
| `timezone` | string | IANA time zone the schedule is read in, like Europe/London; default the time zone of the machine running perc watch. |
| `inputs` | map of name → string | Inputs each scheduled run gets. |
| `label` | string | Issue label that starts a run on the issue. |
| `pr_opened` | `true` or object | true, or { not_author } to skip some authors; the run gets the PR as input pr. |
| `pr_opened.not_author` | list of string | GitHub logins whose pull requests are skipped. |
| `dependabot` | `true` | true; the run gets the PR as input pr. |
| `check_failed` | object | Which failed check runs start a run; the run gets inputs branch and run_url. |
| `check_failed.branch` | string | Branch whose failed checks start a run. |
| `check_failed.workflow` | string | Only failures of this workflow (its file name); default any workflow. |
| `stack` | `true` | true; perc watch follows the stacks of this pipeline's runs and starts their stack.on pipelines. |

## Stack

| Key | Type | Description |
|---|---|---|
| `base` | string | Branch PR 1 targets and the run works from; default runtime.base, else the repo's default branch. |
| `first_pr` | `ready` \| `draft` | How PR 1 opens: ready or draft; default ready. PRs 2… always open as drafts. |
| `promote` | `ask` \| `auto` | Opening a draft for review once the PR below it merged: ask (a gate on the ticket) or auto; default ask. |
| `on` | object | The pipeline perc watch starts for each event of the stack: merged, base_moved, updated, checks_failed (each takes input pr and the stack's ticket); closed: ask. |
| `on.merged` | string | Pipeline started when the PR below merged. |
| `on.base_moved` | string | Pipeline started when the stack base moved on. |
| `on.updated` | string | Pipeline started when the PR below was updated. |
| `on.checks_failed` | string | Pipeline started when a check of a PR fails. |
| `on.closed` | `ask` | ask: a PR closed without merging asks the owner what to do. |

## Input

| Key | Type | Description |
|---|---|---|
| `required` | boolean | The run cannot start without this input; default false. |
| `description` | string | What the input is; shown as the field hint when starting a run. |

## Rules

| Key | Type | Description |
|---|---|---|
| `require_skills` | list of object | Skills that agent nodes in a stage must load. |
| `require_skills[].stage` | `*` or string | Stage whose agent nodes must load the skills, or * for every stage; a named stage must be bound to an agent node. |
| `require_skills[].skills` | list of string | Skills each agent node in that stage must load. |
| `allowed_agents` | list of string | Agents that agent nodes may use; default any agent. |
| `allowed_models` | list of string | Models agent nodes may use; when set, every agent node must name one of them; default any model. |
| `max_rounds_ceiling` | integer | Highest round cap allowed for the review loop and on_fail back-edges; default no ceiling. |
| `required_nodes` | list of string or object | Nodes that must be defined: a name, or { name, before \| after } to also fix where it attaches. |
| `required_nodes[].name` | string | Name of the node that must exist. |
| `required_nodes[].before` | string | The node must be attached before this stage (or all); exactly one of before/after. |
| `required_nodes[].after` | string | The node must be attached after this stage (or all); exactly one of before/after. |

## Mapping

| Key | Type | Description |
|---|---|---|
| `from` | string | Name of the ground (under grounds) the file or dir comes from. |
| `file` | string | File inside the ground to map; exactly one of file or dir. |
| `dir` | string | Directory inside the ground to map; exactly one of file or dir. |
| `as` | `policy` \| `context` \| `skills` \| `plugins` \| `prompt` \| `graph` | What the mapping is: policy (binding rules), context (reference), skills, plugins, prompt (accepted but not used yet; has no effect), or graph (a config fragment layer). |
| `applies_to` | list of string | Stages or node names the mapping applies to; default all stages (["*"]). |
| `required` | boolean | Locks the mapping: later layers may only restate it unchanged; default false. |

## Ground

| Key | Type | Description |
|---|---|---|
| `git` | string | URL of the git repo the ground is cloned from. |
| `ref` | string | Branch, tag or commit to use; perc validate pins it to a commit in percolator.lock. |
| `path` | string | Local directory used as the ground; ~ is expanded. |
