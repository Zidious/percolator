# Configuration

Your config lives in `~/.percolator/config.yaml`. `perc init` writes the example config ([`templates/config.yaml`](../templates/config.yaml)); edit it freely. Every key is listed in the [config reference](reference/config.md), and editors that read JSON Schema complete and check it from the package's `schema/percolator.schema.json`.

```yaml
version: 1
grounds: { … }                  # shared policy from git (see Grounds)
profiles:
  default:
    match: { remote: "github.com/*/*" }
    tracker: { kind: github, approvers: [alice] }
    pipelines:
      feature:
        default: true
        bindings:               # what runs each stage
          groom: { agent: claude, model: opus, prompt: "…" }
          implement: { agent: codex }
          …
        nodes: { … }            # your hooks and gates
```

## Let an agent edit it

`perc skill install --agent <agent>` gives your agent the `percolator-config` skill (`claude`, `codex`, `copilot`, `cursor` or `gemini`). Ask it for the change you want: it edits the YAML and runs `perc validate` until the config is clean. For any other agent, tell it to run `perc skill` and follow what it prints. After you upgrade perc, `perc skill` names any installed stub that is out of date and the install command that refreshes it.

## Profiles

A profile holds everything for a set of repos: its pipelines, who approves, and how runs are set up. Profiles are checked in order, and the first whose `match` fits the repo wins; `--profile <name>` picks one by hand.

```yaml
profiles:
  acme:
    extends: default                      # start from default, change only what differs
    match: { remote: "github.com/acme/*" }
    tracker: { kind: github, approvers: [bob] }
    bindings:
      implement: { agent: codex }         # replaces default's implement binding as a whole
  default:
    match: { remote: "github.com/*/*" }
    …
```

`tracker.approvers` lists the GitHub logins whose `/percolator approve` and `/percolator reject` comments count at a gate. Without it, only the GitHub user running `perc` counts. `runtime` sets the base branch, where worktrees go, and whether runs get a Herdr space.

## Stages and nodes

Each stage is bound to a **node**: an `agent` (`claude`, `codex`, or any `command`), a `script` (a `command` argv array, never a shell string), a `builtin` that Percolator runs itself, or a `gate` that waits for you. A stage may bind a list of nodes, run in order.

Percolator gives each agent a task file with the facts: its inputs, which outputs to write and in what format, and what Percolator does itself. **How** to do the work comes from your `prompt`, its skills and the repo's `AGENTS.md` or `CLAUDE.md`. So a review prompt should say what to review and against what. Prompts can use `{{run_id}}`, `{{ticket}}`, `{{step}}`, `{{stage}}`, `{{round}}`, `{{max_rounds}}`, `{{worktree}}`, `{{branch}}`, `{{base}}`, `{{reviewed_head}}` (where the previous round started, empty in round 1, so give a fallback: "Review git diff {{reviewed_head}}...HEAD; if no commit is given there (round 1), review git diff {{base}}...HEAD."), `{{run_dir}}`, `{{outputs_dir}}`, `{{pipeline}}` and `{{input_<name>}}`. Scripts get `{run_dir}`, `{outputs_dir}`, `{worktree}` and `{input_<name>}` in their `command`.

## Moving the ticket's card on a project board

A pipeline with a ticket can set `board: {}` to have its runs move the ticket's card across the columns of the GitHub Project boards the issue is on. The keys `started`, `waiting`, `pr_opened` and `merged` each take a column name; an event left out is matched by common column names (`waiting` has none, so it moves nothing until you name a column). `perc config show` lists the columns each event looks for. How the cards move is in [Integrations](integrations.md#github-project-boards).

## Hooks, gates and loops

```yaml
nodes:
  audit:
    command: [pnpm, audit, --prod]
    after: implement
    on_fail: { back_to: implement, max_rounds: 2 }
  sign-off:
    kind: gate
    after: plan
```

- A **hook** runs `before` or `after` a stage, or `all` (once, around the whole run).
- **`on_fail`** sends the run back to an earlier stage when the node fails. After `max_rounds` failed rounds, the run pauses and asks you.
- A **gate** waits for you. Rejecting it sends your feedback back to the stage it follows, 3 rounds at most.
- **Review** loops back to the stage before it until it passes, 3 rounds unless its binding sets `max_rounds`. At the cap, you pick which findings get one more round.

### A gate that ticks findings

A gate with `findings: <output>` lists that output's `## ` sections as items for you to tick, instead of retyping them in a reject. `ticked: back` (the default) sends the ticked items back to be fixed; `ticked: forward` goes on with only the ticked ones. The example config has one commented out (`plan-advice` and `approve-plan`). An item may carry `Author:`, `Comment:` and `Location:` lines and drafted replies (`### Reply if fixed`, `### Reply if declined`), which the `github.pr_reply` builtin posts on the pull request once you've answered. How to answer one is in [Steering a run](steering.md#answering-a-gate-with-findings).

## Grounds: shared policy from git

```yaml
grounds:
  team: { git: https://github.com/acme/factory, ref: v3 }
profiles:
  default:
    use:
      - { from: team, file: security.md, as: policy, applies_to: [implement, review], required: true }
      - { from: team, dir: skills, as: skills }
      - { from: team, file: graph.yaml, as: graph }
```

A ground is a git repo at a ref, or a local path. `perc validate` pins each git ground to a commit in `percolator.lock`, and `--update` moves the pins. `use` maps a file or folder from a ground into runs as a policy, context, skills, plugins or a `graph`: a whole config fragment, so a team can ship pipelines, nodes and rules.

## Rules and locks

```yaml
rules:
  allowed_agents: [claude]
  max_rounds_ceiling: 3
  require_skills:
    - { stage: implement, skills: [superpowers:test-driven-development] }
  required_nodes:
    - { name: audit, after: implement }
```

Rules check the merged graph, so a team ground can set what every profile must do. Layers merge in order: core, then grounds, then your profile, then the repo. A later layer replaces a binding or node by name, and rules from every layer apply. Anything marked `required: true` is locked: later layers may only restate it unchanged. A later layer's `stages` must also keep the stage of a locked binding, and the stage a locked node runs before or after.

```mermaid
flowchart LR
  ground["ground: team/graph.yaml<br/>review: claude<br/>audit (required: true)"] --> merged
  profile["profile: default<br/>review: codex<br/>audit changed ✗"] --> merged
  merged["merged graph<br/>review: codex<br/>audit as the ground locked it"]
```

> [!NOTE]
> **Repo config is opt-in.** A repo can carry `.percolator/percolator.yaml` as the last layer. That file can add steps that run commands, so Percolator ignores it unless the profile sets `trust_repo_config: true`.

## Seeing the effective config

`perc config show` prints the config a run would use, after every layer merged, and names where each value came from and what locked it. `perc config show <key>` shows one value or subtree (`bindings.review`, `tracker.approvers`), and `--pipeline <name>` one pipeline. `perc config path` prints the config file's path.
