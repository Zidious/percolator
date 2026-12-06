# Configuration

The config is `~/.percolator/config.yaml`, or the file you pass with `--config`. It holds **profiles**: each defines its **pipelines** (binds their stages and adds hook nodes), sets rules and pulls shared files from **grounds**. Every key is in `schema/percolator.schema.json`; point your editor at it for completion.

## Example config

This is what `perc init` writes:

```yaml
# Percolator config, written by `perc init`. Edit freely.
# Schema for editor completion and validation: the Percolator package's schema/percolator.schema.json
version: 1
profiles:
  default:
    match: { remote: "github.com/*/*" }     # which repos: globs host/owner/repo (or match.path)
    pipelines:
      feature:                              # tickets in, pull requests out: intake, groom, plan, implement, review, deliver
        default: true                       # what perc run uses without --pipeline
        bindings:
          intake: { builtin: github.intake }  # builtins are handled by Percolator itself
          groom:
            agent: claude                   # claude, codex or command
            model: opus
            skill: superpowers:brainstorming  # loaded as a plugin for claude; SKILL.md in the task otherwise
            prompt: |
              Let's brainstorm this ticket to make sure it matches expectations before we move on to planning or implementing it.
              Write the agreed ticket (goal, acceptance criteria, out of scope) as the groomed ticket, then stop: no plan and no code. If questions only the owner can answer are still open, don't leave them in the ticket: escalate with them (questions in done.json), each ending with "Recommended: <your recommendation>", and you will run again with the answers.
              If the inputs include a previous groomed ticket (previous_groom), start from it: keep what still holds, change what the ticket, its comments or the feedback changed; don't start over.
              Record in the groomed ticket every decision or clarification the owner gave you in the terminal.
          plan:
            agent: claude
            model: opus
            skill: superpowers:writing-plans
            prompt: |
              Record in plan.md every decision or clarification the owner gave you in the terminal.
              If questions only the owner can answer are open, escalate with them, each ending with "Recommended: <your recommendation>".
          implement:
            agent: claude
            model: opus
            skills: [superpowers:subagent-driven-development, superpowers:test-driven-development]
            prompt: |                       # how to cut a big change into stacked PRs (see stack below)
              When the stage contract says Percolator reads stack.md and the change is big, split it into a stack of pull requests (stack.md). Aim for about 500 net changed lines per pull request. A PR a little over that is fine when cutting it would split a behaviour change; otherwise cut at a behaviour change. Every PR must merge cleanly on the one below it. Small work stays one PR.
              In a PR of a stack, fix only what belongs to that PR; if you cannot finish a cherry-pick, escalate.
              End each question you escalate with "Recommended: <your recommendation>".
          review:
            agent: claude
            model: opus
            effort: medium                  # low … max, claude only
            skill: deep-dive-review
            max_rounds: 3                   # caps the review loop
            prompt: |                       # {{reviewed_head}}: the HEAD the previous round reviewed (empty in round 1)
              Review the branch diff (git diff {{base}}...HEAD) against the plan.
              In a round the owner granted at the cap, check only that each ticked finding is fixed and that its fix broke nothing nearby, not the whole change; what you verified goes in your final message, not in notes.md.
              End each question you escalate with "Recommended: <your recommendation>".
          deliver: { builtin: github.open_pr }
        nodes:
          pr-description:                   # writes outputs/pr_body.md; deliver puts it under "Closes #N"
            agent: claude
            model: opus
            before: deliver
            prompt: |
              Write the pull request description for this run to {{outputs_dir}}/pr_body.md, in Markdown.
              Cover what changed and why, from the implement summary in the inputs and the diff (git diff {{base}}...HEAD in {{worktree}}).
              Say in one line how self-review ended (the latest review findings are in the inputs), but do not copy the findings.
              List the grounds the run was built under, from groundVersions in {{run_dir}}/state.json.
              Do not write "Closes #…": Percolator adds it. Do not push, open the PR or comment on the issue; Percolator opens the PR with this text.
              Finish with status pass, even if you could not write a description; Percolator then opens the PR with only "Closes #…".
              End each question you escalate with "Recommended: <your recommendation>".
          # A second opinion on every plan round, and a gate where you tick the concerns that go back to plan.
          # It costs an extra agent per round. Uncomment both, then: perc validate --pipeline feature
          # plan-advice:
          #   agent: claude
          #   model: opus
          #   after: plan
          #   prompt: |
          #     Review the plan in the inputs against the groomed ticket: does it cover every acceptance criterion, in a workable order, without risky, missing or over-built work?
          #     Then triage each concern with evidence from the ticket, the plan or the code: write plan_review.md with one "## <short title> [agree]" section per concern
          #     (tag it [agree] when the evidence shows it is real, [disagree] when it does not, [owner] when only the owner can decide),
          #     each with what is wrong, the evidence, and what to change. With no concerns, write "No findings.".
          #     Do not change the plan or any code, and finish with status pass: the owner decides at approve-plan.
          #     After a fix at approve-plan, check only that each ticked concern is addressed and that addressing it broke nothing nearby.
          #     End each question you escalate with "Recommended: <your recommendation>".
          # approve-plan:
          #   kind: gate
          #   after: plan                  # after plan-advice: nodes on one hook point run in this order
          #   findings: plan_review        # one tick box per "## " section; [agree] ones start ticked in the panel
          #   show: [plan_review, plan]    # posted in the gate comment, and tabs in the panel
          #   verify_only: true            # after a fix, plan-advice checks only the ticked concerns
        stack:                              # a big change opens as stacked PRs, each on the one below it, each with its own run
          first_pr: ready                   # PR 1 opens ready for review (or draft); PRs 2… always open as drafts
          promote: ask                      # a draft at the bottom of the stack becomes ready once you approve on the ticket (or auto)
          on:                               # what perc watch starts on each event of the stack, with input pr
            merged: stack-restack           # the PR below merged
            base_moved: stack-restack       # the bottom PR conflicts with the base
            updated: stack-restack          # the PR below got new commits
            checks_failed: stack-checks     # a check failed on a PR of the stack
            closed: ask                     # a PR closed without merging: asks on the ticket what to do with the ones above
        triggers:
          - { stack: true }                 # perc watch follows the stacks of this pipeline's runs

      stack-restack:                        # moves a stacked PR onto its new base; perc watch starts it with input pr
        description: Restack a PR of a stack onto its new base, review what changed, push and promote it
        inputs:
          pr: { required: true, description: A PR of a stack (its URL) }
        stages: [intake, rebase, resolve, review, verify, push, promote]
        outputs:
          rebase: [conflicts, patch_changed, range_diff, new_base]
        bindings:
          rebase: { builtin: stack.rebase }   # git rebase --onto <new base>; conflicts are outputs, not a stop
          resolve:
            agent: claude
            model: opus
            prompt: |
              If the inputs list conflicts, resolve them in the worktree and run git rebase --continue. If they include review findings, fix them. Otherwise finish with status pass.
              Findings from verify are the tests that failed after the rebase: fix them too.
              If you changed any code, write true to patch_changed.md in your outputs, so review looks at your change; otherwise do not write it.
              End each question you escalate with "Recommended: <your recommendation>".
          review:
            when: { output: patch_changed, is: "true" }   # skipped when the PR's own patch did not change
            agent: claude
            model: opus
            skill: deep-dive-review
            max_rounds: 3
            prompt: |
              Review only what changed in this PR's own patch: the rebase's range_diff in the inputs, and git diff <new_base>...HEAD, where <new_base> is the commit in the rebase's new_base input. Commits that came from the base are not this PR's; do not review them.
              In a round the owner granted at the cap, check only that each ticked finding is fixed and that its fix broke nothing nearby; what you verified goes in your final message, not in notes.md.
              End each question you escalate with "Recommended: <your recommendation>".
          verify:
            command: [pnpm, test]           # your repo's tests
            on_fail: { back_to: resolve, max_rounds: 3 }
          push: { builtin: stack.push }     # pushes with a lease, retargets the PR
          promote: { builtin: stack.promote }   # readies a draft at the bottom of the stack, asking first

      stack-checks:                         # perc watch starts it when a check fails on a stacked PR
        description: Triage a failed check on a PR of a stack, fix it if the PR caused it, and comment on the PR
        inputs:
          pr: { required: true, description: A PR of a stack (its URL) }
        stages: [intake, triage, investigate, fix, push, post]
        outputs:
          triage: [cause, comment]
        nodes:
          approve-fix: { kind: gate, after: triage, when: { output: cause, is: related } }   # asks on the ticket before fixing
        bindings:
          triage:
            agent: claude
            model: opus
            prompt: |
              Is the failing check known (it also fails on the base, a flaky test, an open issue) or new? If new, is it caused by this PR's changes? Write cause.md: known, related or unrelated, and comment.md: your verdict with the evidence, for the PR. If the inputs include a rejection of the fix, write cause: declined and a comment saying the owner chose not to fix it.
              End each question you escalate with "Recommended: <your recommendation>".
          investigate:
            when: { output: cause, is: related }
            agent: claude
            model: opus
            prompt: |
              Find the root cause of the failing check in this PR's changes, starting from the triage comment in the inputs, and write it with where to fix it to diagnosis.md. Do not change code.
              End each question you escalate with "Recommended: <your recommendation>".
          fix:
            when: { output: cause, is: related }
            agent: claude
            model: opus
            skill: superpowers:test-driven-development
            prompt: |
              Fix the cause in the diagnosis in the inputs on the current branch, test first, and commit. Then write comment.md for the PR, saying what failed and what you changed.
              End each question you escalate with "Recommended: <your recommendation>".
          push: { when: { output: cause, is: related }, builtin: stack.push }
          post: { builtin: github.pr_comment }   # posts the latest comment.md on the PR

      # A second pipeline: stages you name, ending in an exit. Uncomment and adapt it, then
      # check it with: perc validate --pipeline dd-alert
      # dd-alert:
      #   description: Diagnose a Datadog alert and write a report
      #   ticket: none                 # runs without an issue
      #   inputs:
      #     alert_url: { required: true, description: Link to the alert }   # perc run --input alert_url=<url>
      #   stages: [intake, gather, diagnose, report]   # intake first; the last stage is the exit
      #   outputs:
      #     gather: [evidence]         # each stage must write outputs/<key>.md
      #     diagnose: [diagnosis]
      #   exit: none                   # the outputs stay in the run dir; nothing is posted
      #   bindings:
      #     gather:
      #       agent: claude
      #       model: sonnet
      #       prompt: |
      #         Collect the logs, metrics and recent deploys behind {{input_alert_url}} into evidence.md.
      #         End each question you escalate with "Recommended: <your recommendation>".
      #     diagnose:
      #       agent: claude
      #       model: opus
      #       prompt: |
      #         From the evidence in the inputs, find the likely cause and write it to diagnosis.md.
      #         End each question you escalate with "Recommended: <your recommendation>".

      # A short pipeline for small fixes, and a triage router that sends each ticket to feature or hotfix.
      # Uncomment both, then: perc validate --pipeline triage
      # hotfix:
      #   description: Small fix, no grooming
      #   stages: [intake, implement, review, deliver]
      #   exit: pr
      #   bindings:
      #     implement:
      #       agent: claude
      #       model: opus
      #       skill: superpowers:test-driven-development
      #       prompt: |
      #         End each question you escalate with "Recommended: <your recommendation>".
      #     review:
      #       agent: claude
      #       model: sonnet
      #       skill: deep-dive-review
      #       max_rounds: 2
      #       prompt: |
      #         Review the branch diff (git diff {{base}}...HEAD) against the ticket.
      #         In a round the owner granted at the cap, check only that each ticked finding is fixed and that its fix broke nothing nearby, not the whole change; what you verified goes in your final message, not in notes.md.
      #         End each question you escalate with "Recommended: <your recommendation>".
      # triage:
      #   description: Read the ticket and hand it to the pipeline that fits
      #   router: true                 # the last stage, route, starts a linked run of the pipeline it picks
      #   stages: [intake, route]
      #   routes:
      #     - { label: bug, to: hotfix }   # label rules are tried first, in order
      #   choose:                      # then this agent picks, writing pick.md
      #     agent: claude
      #     model: sonnet
      #     from: [feature, hotfix]
      #     confirm: unsure            # stop at the pick-pipeline gate only when the agent is unsure (or: always)
      #   fallback: feature            # used when nothing picked a pipeline
      #   triggers:
      #     - { label: triage }        # while perc watch runs, each issue labelled triage starts a triage run

      # A pipeline that plans once, then implements, reviews and delivers each slice of the plan in its own
      # linked run and PR, three at a time. Uncomment it, then: perc validate --pipeline epic
      # epic:
      #   description: Plan a big ticket, then build each slice in its own PR
      #   stages: [intake, plan, implement, review, deliver]
      #   exit: pr
      #   outputs:
      #     plan: [plan]
      #   fan_out:
      #     stage: implement           # implement and every stage after it run once per slice
      #     slices: { from: plan, output: slices }   # plan writes slices.md: one "## <title>" section per slice
      #     max_parallel: 3            # slices running at once (default 3)
      #   bindings:
      #     plan:
      #       agent: claude
      #       model: opus
      #       skill: superpowers:writing-plans
      #       prompt: |
      #         Write the plan to plan.md, and split the work into independent slices in slices.md, one "## <title>" section each.
      #         Record in plan.md every decision or clarification the owner gave you in the terminal.
      #         End each question you escalate with "Recommended: <your recommendation>".
      #     implement:
      #       agent: claude
      #       model: opus
      #       skills: [superpowers:subagent-driven-development, superpowers:test-driven-development]
      #       prompt: |
      #         End each question you escalate with "Recommended: <your recommendation>".
      #     review:
      #       agent: claude
      #       model: opus
      #       skill: deep-dive-review
      #       max_rounds: 3
      #       prompt: |
      #         Review the branch diff (git diff {{base}}...HEAD) against the plan.
      #         In a round the owner granted at the cap, check only that each ticked finding is fixed and that its fix broke nothing nearby, not the whole change; what you verified goes in your final message, not in notes.md.
      #         End each question you escalate with "Recommended: <your recommendation>".

      # A review of a pull request that steps aside once the PR has 2 or more reviewers. A script fetches the fact,
      # guards (when) read it: the first exit whose guard holds runs, the rest are skipped.
      # Uncomment it, then: perc validate --pipeline pr-review; run it with perc run --pipeline pr-review --input pr=#123
      # pr-review:
      #   description: Review a pull request unless it already has 2 reviewers
      #   ticket: none
      #   inputs:
      #     pr: { required: true, description: "#123 or a PR URL" }
      #   stages: [intake, reviewers, assess, post, done]   # post and done are both exits
      #   outputs:
      #     assess: [review]
      #   bindings:
      #     reviewers:                 # a script: its stdout becomes outputs/reviewers.md
      #       command: [gh, pr, view, "{input_pr}", --json, reviews, --jq, "[.reviews[].author.login] | unique | length"]
      #       stdout: reviewers
      #     assess:
      #       when: { output: reviewers, lt: 2 }   # skipped when the PR has 2 or more reviewers
      #       agent: claude
      #       model: opus
      #       prompt: |
      #         Review pull request {{input_pr}} (gh pr diff {{input_pr}}) and write your review to review.md. Do not post it.
      #         End each question you escalate with "Recommended: <your recommendation>".
      #     post: { when: { output: reviewers, lt: 2 }, builtin: github.pr_review }   # posts review.md on the PR
      #     done: { builtin: percolator.report }   # the else exit: runs only when post was skipped
```

`feature` stacks: when implement judges the change big, it writes `stack.md` and each part becomes its own PR, reviewed in its own run, PR 1 on the base and each next one on the PR below. `stack` sets how: `base` (default `runtime.base`, else the repo's default branch), `first_pr` (`ready` or `draft`), `promote` (`ask` or `auto`) and `on`, the pipeline `perc watch` starts on each event of the stack (`merged`, `base_moved`, `updated`, `checks_failed`; `closed: ask`). The `stack: true` trigger is what makes `perc watch` follow them; while it is not running, nothing starts on its own, and `perc status <id>` lists each event with the `perc run` line that starts it by hand. `stack-restack` and `stack-checks` are those pipelines: change `verify`'s command to your repo's tests. A pipeline without `stack` opens one PR, as before. See [Stacked PRs](pipelines.md#stacked-prs).

## Profiles

```yaml
profiles:
  work:
    match: { remote: "github.com/acme/*" }
    tracker: { kind: github, approvers: [alice, bob] }
    use:
      - { from: team, file: graph.yaml, as: graph }   # the team's bindings, nodes and rules (see Grounds)
  personal:
    match: { path: "~/src/**" }
    runtime: { space: false }
    bindings: { … }                                    # as in the example config
```

Profiles are checked in order; the first whose `match.remote` or `match.path` fits the repo wins, and `--profile <name>` picks one by hand. Each profile must bind every stage of each of its pipelines (for `feature`, all six, or every stage it lists), itself, through a `graph` ground or through the profile it extends. Bindings and nodes written at the top of a profile, as in the `personal` and `acme` examples, belong to `feature`; when one profile sets the same stage or node in both places, `pipelines.feature` wins.

```yaml
profiles:
  acme:                                   # above default, which would also match acme's repos
    extends: default
    match: { remote: "github.com/acme/*" }
    tracker: { kind: github, approvers: [bob] }
    bindings:
      implement: { agent: codex }         # replaces default's implement binding whole
  default:
    match: { remote: "github.com/*/*" }
    bindings: { … }
```

`extends` starts a profile from another one: that profile's pipelines, bindings, nodes, rules and `use` come first as their own layer, so this profile replaces a stage's binding or a node by name (as a whole: restate any key it should keep) and adds mappings, and a `required: true` there still locks. `tracker` and `runtime` are inherited unless this profile sets them, each as a whole block. `match` and `trust_repo_config` are never inherited. One level only: a profile cannot extend one that extends another.

`tracker.approvers` lists the GitHub logins whose `/percolator approve <run-id>`, `/percolator reject <run-id> …` or `/percolator fix <run-id> …` comments count at a gate (the run id may be left out while only one gate waits on the issue; see [Steering](steering.md)). On a gate with `findings`, the comment numbers the items first; `/percolator fix <run-id> 1,3 3="<note>"` ticks items 1 and 3 (a note ticks its item too), and every line after the command line is general feedback. A `fix` that names a number not in the list, names none, or has a note perc cannot read gets one reply saying why, and the gate keeps waiting. Without `approvers`, only the GitHub user running `perc` counts. Local `perc approve`/`reject` record your `gh` login (the OS user if gh is not logged in).

| `runtime` key | What it does |
|---|---|
| `base` | Branch the run starts from and opens its PR against. Detected from the repo when left out. |
| `worktree_root` | Put worktrees here instead of `<repo>/.worktrees/`. |
| `keep_terminals` | Keep step terminals open after they finish. |
| `space` | `false` skips creating a Herdr space per run. |

### Let an agent edit it

Percolator ships a `percolator-config` skill. `perc skill` prints it from the perc you have installed, so it always matches your version. Give it to your agent and ask for the change you want: it edits the YAML, then runs `perc validate` until the config is clean.

`perc skill install --agent <agent>` writes a small stub skill into your home folder. The stub tells the agent to run `perc skill` and follow what it prints.

| Agent | Command | Where the stub lands |
|---|---|---|
| Claude Code | `--agent claude` | `~/.claude/skills/percolator-config/SKILL.md` |
| Codex | `--agent codex` | `~/.agents/skills/percolator-config/SKILL.md` |
| Copilot | `--agent copilot` | `~/.agents/skills/percolator-config/SKILL.md` |
| Cursor | `--agent cursor` | `~/.agents/skills/percolator-config/SKILL.md` |
| Gemini | `--agent gemini` | `~/.gemini/skills/percolator-config/SKILL.md` (Antigravity CLI reads it too) |

`~` is your home folder on every OS. Codex, Copilot and Cursor share one stub, so installing for one covers the three. Rerun the install after you upgrade perc, to refresh the stub's description. It refuses a `percolator-config` skill that perc did not write: remove that one, then rerun. For any other agent, tell it to run `perc skill` and follow it, or add that line to the repo's `AGENTS.md` or `CLAUDE.md`.

## Node fields

| Field | For | What it does |
|---|---|---|
| `kind` | all | `agent`, `builtin`, `script` or `gate`. Inferred from `agent`, `builtin` or `command` when left out. |
| `agent` `model` `effort` `skill` `skills` | agent | Which agent runs the step, and with what. Rejected on any other kind. |
| `prompt` | agent | Inline text, or `{ from: <ground>, file: … }`. It goes under `## Task` in the agent's task file, after Percolator's stage contract, which says only where the outputs go, their format and what Percolator does itself: how to do the work (what to review and against what, when to split, how to ask) comes from the prompt, its skills and the repo's `AGENTS.md` / `CLAUDE.md`. Template variables: `{{run_id}}`, `{{ticket}}`, `{{step}}`, `{{stage}}`, `{{round}}`, `{{max_rounds}}`, `{{worktree}}`, `{{branch}}`, `{{base}}`, `{{run_dir}}`, `{{outputs_dir}}`, `{{pipeline}}`, `{{input_<name>}}`, and `{{reviewed_head}}`: the HEAD the step's previous round started from (what an earlier review round reviewed), empty in its first round, so a later round can look at `git diff {{reviewed_head}}...HEAD` alone. The prompt renders the same in every round, so say what to do when it is empty: "Review git diff {{reviewed_head}}...HEAD; if no commit is given there (round 1), review git diff {{base}}...HEAD." An unknown name escalates the step. |
| `builtin` | builtin | `github.intake`; `github.pr_reply` (see [Replying on the PR](#replying-on-the-pr-githubpr_reply)); `stack.rebase` or `stack.push`, which act on the stacked PR in input `pr` (see [Stacked PRs](pipelines.md#stacked-prs)); or on an exit stage the builtin of an exit, such as `github.open_pr` (see [Exits](pipelines.md#exits)). |
| `command` | script | An argv array, never a shell string. `{run_dir}`, `{outputs_dir}`, `{worktree}` and `{input_<name>}` (a run input the pipeline declares, else `perc validate` refuses it; a declared one the run was not given is empty) are filled in; an argument that starts with `-` only because of an input fails the step (see [Script steps](pipelines.md#script-steps-stdout-and-inputs)). |
| `stdout` | script | Saves what the command prints to standard output as this output key (`outputs/<key>.md`). |
| `before` / `after` | nodes | Hook point: a stage, or `all`. At most one of the two. `before: all` and `after: all` run once, before or after the whole run, not around every stage. |
| `on_fail` | nodes | `{ back_to: <earlier stage>, max_rounds: n }`: a bounded back-edge. `n` counts failed rounds, the first run included, so `1` escalates on the first fail. A gate without it goes back to the stage it follows (`after: X` to X, `before: X` to the stage before X; a stage with no agent, such as intake or a script-only stage, cannot act on the feedback, so it goes back to the nearest earlier stage with one, and a gate with none at or before it is refused), 3 rounds at most; a gate after a looping stage's work (`after: review`) counts as a round of that loop, so the stage that loop goes back to must have an agent, and one before it (`before: review`) goes back at once, before the stage runs. |
| `max_rounds` | a stage's binding | Round cap for the review loop (default 3). On another stage's binding it makes that stage loop back to the one before it. In a list binding only the last slot's is read. |
| `once` | hooks | Skip the hook once it has passed in this run, so a loop does not re-run it. |
| `timeout_s` | agent, script | Escalate to you if the step is not done after n seconds; its terminal keeps running, and `perc resume` re-attaches to it. Builtins and gates ignore it. |
| `when` | all | Run the step only when its guard holds, else skip it: `{ output\|input: <key>, is\|in\|lt\|lte\|gt\|gte: <value> }` or `{ not: <guard> }` (see [Guards](pipelines.md#guards)). Not with `when_output`. |
| `when_output` | gate | Short for `when: { output: <key> }`: stop only when an earlier step wrote this output (like `issues`); otherwise the gate is skipped. Rejected on any other kind. |
| `findings` | gate | The output whose items (one per `## ` section) the owner ticks at this gate; `/percolator fix`, `perc answer` and the panel take the ticks. Rejected on any other kind. |
| `show` | gate | Outputs to post in the gate comment and show as tabs, in order (at least one, output keys): the first in full, later ones folded; one too long for the comment is replaced by its path, and one never written says so. Rejected on any other kind. |
| `ticked` | gate | With `findings`: `back` (default) sends the ticked items back to the gate's `on_fail.back_to`, else the stage the gate follows (outputs `findings`: the ticked items with their notes and your general feedback, and `ticked`); `forward` goes on with only the ticked ones (outputs `approval`, `ticked` with their notes, `declined` with the rest, and `replies` when items carry reply drafts); an approve there goes on with none, every item declined. Ticking nothing at a `back` gate approves. |
| `noted` | gate | With `ticked: forward`: `back` (default): a note on an item sends the whole answer back to the gate's `on_fail.back_to`, else the stage the gate follows (`findings` lists the noted items under `# Redo`, the other ticked items under `# Approved`, the rest under `# Declined`; the stage redoes the noted items and writes the findings output again in full, the others unchanged); `forward` lets it go on with its note. |
| `verify_only` | gate | With `findings` and `ticked: back`: in the round after a fix only the ticked items count: it fails only on one not addressed or a regression its fix caused, and anything else it notices goes to `notes.md`. How much that round checks is up to its step's prompt (the template's commented `plan-advice` checks only the ticked concerns). |
| `resolve` | builtin | `github.pr_reply` only: `true` also resolves the review thread of each applied item. |
| `required` | all | Locks the node: later layers may only restate it unchanged. |

## Hooks, gates and loops

```yaml
profiles:
  default:
    nodes:
      audit:
        command: [pnpm, audit, --prod]
        after: implement
        on_fail: { back_to: implement, max_rounds: 2 }
      sign-off:
        kind: gate
        after: plan
```

- `audit` runs after implement. If it fails, the run goes back to implement once; if it fails again (two failed rounds), the run pauses and escalates to you.
- `sign-off` adds a second human gate after plan, which you answer the same way as `approve-groom`. It has no `on_fail`, so rejecting it sends the run back to plan with your feedback, 3 rounds at most, then it escalates to you.
- A gate without `on_fail` must have a stage to go back to: `perc validate` refuses one `before: all`, `after: all` or `before: intake` (`gate "pre" runs before intake, so a reject has no earlier stage to go back to; attach it after intake or a later stage, or remove it`). It also refuses one after the exit stage (`after: deliver`, a gate after the exit in its binding, or `after: route` in a router), since a reject would deliver again: attach it before the exit stage, or give it an `on_fail`. It refuses one with no stage that has an agent at or before the stage it goes back to, such as `after: intake` when intake is `github.intake` (`gate "x" runs after intake, so a reject has no earlier stage with an agent to go back to; attach it after groom or a later stage, or remove it`). And it refuses one after a looping stage's work whose loop goes back to a stage with no agent, such as `after: review` when implement is a script (`gate "qa" runs after review, whose loop goes back to implement, a stage with no agent to act on a reject; give it on_fail: { back_to: <stage>, max_rounds: <n> }, or attach it before review`). A loop stage bound only to a gate is that stage's loop, so it goes back to the stage before it as before.
- **Upgrading:** before this release a rejected gate without `on_fail` failed the run, and such a gate was accepted anywhere. A config with one in a place refused above no longer validates: give it an `on_fail` or move it. A run started before the upgrade whose config has a gate without `on_fail` that now gets its own loop back cannot be resumed (`run <id> was started with a different graph (its config or the Percolator version changed since); start a new run`): start it again with `perc run`. A gate after a looping stage's work (`after: review`) gets no loop of its own, so such a run resumes, and a reject of that gate now starts another round of the loop instead of failing the run.
- `back_to` must point to an earlier stage. A `before: all` hook cannot loop.
- `before`/`after` must name a stage of the node's own pipeline, or `all`.
- Any step that writes a `pr_body` output sets the PR description; the last one in run order wins.

### A gate that ticks findings

The example config's commented `plan-advice` and `approve-plan` nodes add a second opinion on every plan and a gate where you tick the concerns that go back to plan, instead of retyping them in a reject. Each `## ` section of the `findings` output is an item (an output that is only `No findings.` has none):

```markdown
## F3 Retry loop never gives up [agree]

Author: @reviewer
Comment: https://github.com/o/r/pull/12#discussion_r123
Location: src/retry.ts:40

The loop has no cap; give it one.

### Reply if fixed

Capped at 5 tries in {commit}.

### Reply if declined

The caller already times out after 30 s.
```

- A heading ending in `[agree]`, `[disagree]` or `[owner]` is tagged; the panel starts `[agree]` items ticked. The item's id is the first word of its heading without trailing `:` `.` `)` `,` (`## F3 …` and `## F3: …` both give `F3`), which `commits.md` names.
- `Author:`, `Comment:` and `Location:` lines, before the first `###`, are optional: the panel shows them, and an author ending in `[bot]`, or no `Comment:` link (a CI item), means its reply is not posted.
- `### Reply if fixed` and `### Reply if declined` are drafted replies, for a `ticked: forward` gate followed by `github.pr_reply`.

How you answer it (`/percolator fix`, `perc answer`, the panel's card) is in [Answering a gate with findings](steering.md#answering-a-gate-with-findings).

### Replying on the PR: `github.pr_reply`

```yaml
nodes:
  reply:
    builtin: github.pr_reply
    after: deliver
    resolve: true
```

`github.pr_reply` posts the replies you approved at a `ticked: forward` gate, once the fixes are pushed. It reads the latest `replies` output (`replies.json`, which the gate writes when its items carry `### Reply if fixed` or `### Reply if declined` drafts: `[{ n, id, comment, body, post, applied }]`) and posts each entry with `post: true` and a `comment` link: one to a review comment (`#discussion_r<id>`) is a reply on that thread; one to a PR comment or review (`#issuecomment-<id>`, `#pullrequestreview-<id>`) is a new PR comment starting `Re: <link>`. `{commit}` in a reply becomes the item's commit from the latest `commits` output (`commits.md`, lines `<item id> <sha>`; the first 7 characters), else the worktree's short `HEAD`.

- **The PR** is input `pr` (`#123`, `owner/repo#123` or a pull request URL), else the latest `pr_url` (so it runs after `github.open_pr`). With neither, it escalates: `github.pr_reply: no PR to reply on; give the run --input pr=<n> or run it after github.open_pr`.
- **Once:** each reply ends with `<!-- percolator:reply run=<run id> item=<item id> -->`; one already on the PR is not posted again, so `perc resume` after a failure posts only what is missing.
- **A review comment link** (an item's `Comment:` with `#discussion_r<id>`) may point at any comment of a thread, a reply too: the step finds the thread that holds it and replies on, and with `resolve: true` resolves, the thread's first comment (GitHub refuses a reply to a reply). A link on no thread of the PR escalates before anything is posted: `github.pr_reply: comment <id> of item <item id> is on no review thread of <repo>#<n>; fix its Comment: link in <path> (or set its post to false) and resume the run` (`its applied` when the item would only resolve, `its post and applied` when it would do both). A link to another PR or an issue is skipped (`skipped: <link> is not a PR comment`).
- **What it runs:** it reads the PR's comments through `gh api` (review comments, the review threads over GraphQL, and the conversation through `repos/<owner>/<repo>/issues/<n>/comments`) and posts PR comments with `gh pr comment`, never through `gh issue` (`node tests/smoke/gh.smoke.ts --pr <owner/repo#n>` lists what it reads, read-only).
- **`resolve: true`** resolves the review thread of every applied item whose link is a review comment, posted or not.
- **Output** `replies_posted`: one line per item, `<item id>: <reply link>` or `<item id>: skipped: <why>`, with ` (thread resolved)` when it resolved one. No `replies` output: it passes with `No replies to post.`; a `replies` output whose file is gone escalates (`github.pr_reply: <path> is missing; restore it (or answer the gate again) and resume the run`).
- A `replies.json` it cannot read escalates: `github.pr_reply: <path> is invalid: <why>; fix it and resume the run`; so do two items with one id (their marker and `commits.md` line would collide), before anything is posted: `github.pr_reply: <path> has two items with id <id>; give each item its own id (## F<n> …) and resume the run`; a `gh` failure, or `git rev-parse` failing for `{commit}`, escalates with the `github.pr_reply: ` prefix.

## Grounds: shared policy from git

```yaml
grounds:
  team: { git: https://github.com/acme/factory, ref: v3 }
  local: { path: ~/src/policies }
profiles:
  default:
    use:
      - { from: team, file: security.md, as: policy, applies_to: [implement, review], required: true }
      - { from: team, dir: skills, as: skills }
      - { from: team, file: graph.yaml, as: graph }
```

A ground is a git repo at a ref, or a local path. `perc validate` pins each git ground to a commit in `percolator.lock`; `--update` moves the pins.

`use` maps a file or dir into the run `as` one of `policy`, `context`, `skills`, `plugins`, `prompt` or `graph`. `applies_to` limits a mapping to the steps it names: `*`, stages or node names. A profile's (or the repo's) `use` is shared by every pipeline of the profile, so its `applies_to` may name stages or nodes of any of them: `[implement, fix, review]` is fine with a `feature` and a `bugfix` pipeline, and each run gets the mapping only on the named steps its own pipeline has. A name that no pipeline in the profile has is refused (`"nope" names no stage or node that any pipeline in profile "default" has`); while one of the pipelines does not build (its own error says why), names are not refused for lack of it. A pipeline's own `use` (`pipelines.<name>.use`) may name only that pipeline's stages and nodes. A `graph` mapping is a whole config fragment: its pipelines, bindings, nodes and rules become a layer. So a team ground can ship whole pipelines: a later layer sets a pipeline's keys over the ground's, key by key, and binds or replaces its stages and nodes by name, unless the ground locked the pipeline with `required: true`.

## Rules and locks

```yaml
rules:
  allowed_agents: [claude]
  allowed_models: [opus, sonnet]
  max_rounds_ceiling: 3
  require_skills:
    - { stage: implement, skills: [superpowers:test-driven-development] }
  required_nodes:
    - { name: audit, after: implement }
```

Rules check the merged graph, so a team ground can set what every profile must do: which agents and models are allowed, which skills a stage must load, and which nodes must exist. `max_rounds_ceiling` caps every loop, not only review: a stage's `max_rounds` (review's default 3 included) and every `on_fail.max_rounds` above it are refused (`allows 5 review rounds, over max_rounds_ceiling 3 (from <where the rule is set>); set max_rounds to 3 or less`), and the built-in gates' rounds are clamped to it. Top-level `rules` apply to every pipeline; `pipelines.<name>.rules` to that pipeline only.

Layers merge in order: core, then grounds, then your profile, then the repo. A later layer replaces a stage's binding or a node by name, sets a pipeline's own keys over the earlier ones, and rules from every layer all apply. A target marked `required: true` (a binding, a node, a mapping, or a pipeline's own keys) is locked: later layers may only restate it unchanged.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagram-layers-dark.svg">
  <img alt="Two layers merging: the profile replaces the ground binding for review, but cannot change the audit node the ground locked with required: true; rules from both layers apply." src="../assets/diagram-layers-light.svg" width="100%">
</picture>

A locked step cannot gain or change a `when` either, and a later layer cannot put an exit ahead of a locked exit (see [Guards](pipelines.md#guards)). Changing a locked target fails validation:

```text
~/.percolator/config.yaml:14: profiles.default.nodes.audit: locked by ~/.percolator/grounds/team@3f2a9c1e04b7/graph.yaml:5 (required: true); remove this node or restate it exactly
```

> [!NOTE]
> **Repo config is opt-in.** A repo can carry `.percolator/percolator.yaml` as the last layer. That file can add nodes that run commands, so Percolator ignores it unless the profile sets `trust_repo_config: true`.

## Seeing the effective config

`perc config show` prints the config a run would use, after every layer merged: each pipeline's settings, stages (its bindings, in stage order, with the `github.intake` and exit builtin core binds for a named pipeline that leaves them unbound), nodes, rules and mappings, then, once for the profile, the rules that apply to every pipeline, the mappings, the grounds (with their pinned version) and the profile's own blocks (`extends`, `match`, `trust_repo_config`, `tracker`, `runtime`). Under each value it names its source (`core`, `ground:<ground>/<file>@<commit12>`, `profile:<name>`, `repo:.percolator/percolator.yaml`, or `config` for grounds), the file and line it was set at, and the layer that locked it:

```text
$ perc config show bindings.review.max_rounds --profile default
profile default  ~/.percolator/config.yaml
layers: core, ground:team/graph.yaml@3f2a9c1e04b7, profile:default

pipeline feature (default)
  stages
    bindings.review.max_rounds = 3
      ground:team/graph.yaml@3f2a9c1e04b7  ~/.percolator/grounds/team@3f2a9c1e04b7/graph.yaml:4  locked by ground:team/graph.yaml@3f2a9c1e04b7
```

- **`<key>`** limits it to one value or a subtree: a path as you write it in a profile (`bindings.review`, `pipelines.bugfix`, `tracker.approvers`, `bindings.deliver.0.builtin`); `pipelines.feature.bindings.…` is the same as `bindings.…`, and both include the stages feature adds itself; `pipelines` alone is every pipeline's values. A key the schema does not have is refused (exit 2); one that is not set prints `<key>: not set`.
- **`--pipeline <name>`** shows that pipeline only (the profile's values stay); without it, every pipeline of the profile.
- **`--repo <dir>`** reads the repo layer of that repo (default the current directory); outside a repo no profile matches, so pass `--profile`.
- **`--json`** prints the same as a stable contract (`schema: 1`): `profile`, `configFile`, `repo`, `default`, `profiles`, `pipelines`, `layers` (each `{ source, file }`) and `values` (each `{ key, value, source, file, line?, locked, lockedBy?, pipeline?, help? }`, `help` being the schema's description of the key). The Herdr panel's Config tab reads it.

A config that does not validate fails with the same message as `perc validate`. `perc config path` prints the config file; `perc config path --layer repo [--repo <dir>]` prints the repo layer's file (`.percolator/percolator.yaml` at the repo's top), whether or not it exists. Neither command changes any file: edit the YAML (or ask the `percolator-config` skill), then look again.
