# Steering a run

Anything that needs you shows up in `perc status` (and in the Herdr panel). `perc status <id>` says what the run is waiting for and gives the exact command that answers it.

```mermaid
stateDiagram-v2
  [*] --> running: perc run
  running --> waiting: gate
  waiting --> running: approve, reject or answer
  running --> paused: questions, round cap, timeout or escalation
  paused --> running: perc resume or perc answer
  running --> completed: exit ran
  running --> failed: step failed with no loop
  completed --> [*]
  failed --> [*]
```

| You see | What it means | Answer |
|---|---|---|
| **Your turn · \<gate\>** | A gate waits for you, such as `approve-groom` after groom. | `perc approve <id>`, or `perc reject <id> "what to change"` to send it back. Approvers can also reply `/percolator approve` or `/percolator reject <what to change>` on the issue. |
| **Your turn · \<gate\>** with items | A gate with findings asks you to tick items. | `perc answer <id> --agree 1,3` (see [below](#answering-a-gate-with-findings)). |
| **Your turn · pick-pipeline** | A router's agent is unsure which pipeline fits. | `perc approve <id>` to take its pick, `perc approve <id> --pipeline <name>` to pick another, or `perc reject <id> "why"`. |
| **Your turn · \<step\> has questions** | An agent asked you something. | `perc answer <id> --answer 1="…" --na 2`. Your answers go to the same agent in its terminal. If that terminal has closed, the step runs again with them. |
| **Your turn · review findings at cap** | Review used all its rounds. | `perc answer <id> --agree 1,3` for one more round on those findings, or `perc answer <id>` with none ticked to deliver as is. |
| **Paused · \<step\>** | A loop hit its cap, a step timed out, or a step couldn't go on. The run's message says why and what to fix. | Fix what it names, then `perc resume <id>`. |
| **A stacked PR was closed** | A pull request of a stack was closed without merging while ones above it are open. | `perc stack <id> onto-base`, `drop` or `replan`, or reply `/percolator stack <id> …` on the issue. |
| **Failed · \<step\>** | A step failed with no loop to go back through. | Read the step's record, then start a new run with the `perc run …` line it prints. |
| **Stalled · driver stopped** | The process driving the run exited. | `perc resume <id>` |
| **agent blocked** | The agent is asking something in its terminal. | Answer it in that terminal. |

## Answering a gate with findings

A gate with `findings` lists its items, numbered, on the issue and in `perc status <id>`. Tick the ones you mean instead of retyping them:

```text
/percolator fix 1,3 3="keep the old flag as an alias"

Leave the docs for the next round.
```

Locally, `perc answer <id> --agree 1,3 --answer 3="…"` does the same. A note ticks its item, and lines after the command are general feedback. On a `ticked: back` gate, the ticked items go back to be fixed; ticking nothing approves. On a `ticked: forward` gate, only the ticked items go on. Items with drafted replies can be edited with `--reply <n>="…"` or held back with `--no-reply <n>`. The Herdr panel answers the same gate with tick boxes.

## A run's record

Each step's files are in `~/.percolator/runs/<run-id>/steps/<step>/<attempt>/`: its `task.md`, its `done.json`, its `outputs/`, and for an agent, the reports and logs its outputs link to. `perc status <id>` names each Claude session's log and the sub-agents it ran; `perc subagent <id> <agent-id>` writes a readable view of one.

`perc clean <id>` removes a run's worktree and terminals but keeps its record and branch. `perc delete <id>` removes the record too and keeps only the branch, and `perc delete --finished` deletes every completed or failed run.
