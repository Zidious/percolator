# Integrations

`perc` is complete on its own: it starts runs, waits at gates and takes your answers on the command line. An integration adds a view on top. It reads perc's JSON output and answers by running `perc` commands, as you would by hand. It never talks to the engine directly.

```mermaid
flowchart LR
  you[You] -->|perc commands| perc
  panel[Herdr panel] -->|reads --json, runs perc commands| perc
  perc -->|hc| terminals[Agent terminals]
  perc -->|gh| github[GitHub]
```

| Contract | What it gives | Version | Types |
|---|---|---|---|
| `perc status --json` | Every run: its steps, what it needs from you, the runs it started, and the watcher | `schema: 4` | `src/run/status-json.ts` |
| `perc pipelines --json` | The pipelines a repo can start, with their inputs, steps and triggers | `schema: 2` | `src/run/pipelines-json.ts` |
| `perc config show --json` | The effective config, each value with its source and lock | `schema: 1` | `src/config/show.ts` |

A breaking change to a contract bumps its `schema` number; an integration that reads an older one must be updated.

## Herdr

The [Herdr](https://herdr.dev) app gives each run a space of its own, and the Percolator panel shows a live board of every run with buttons for the same commands: approve, reject, answer, resume, delete, start a run, and watch.

To set it up, install perc, then run `perc herdr install` once. It installs the panel, the status-bar cup and the layout into Herdr, connects them to this perc and switches Herdr to the layout. Run it again after upgrading perc.

What the panel shows and how it behaves is in [`herdr/RECIPE.md`](../herdr/RECIPE.md).

## GitHub Project boards

A run can move its ticket's card across the columns of the GitHub Project boards the issue is on. It is off until a pipeline sets `board: {}`; the keys are described in [Configuration](configuration.md#moving-the-tickets-card-on-a-project-board). The `gh` token needs the project scope: run `gh auth refresh -s project` once.

The card moves when the run starts, when it waits for you (at a gate, or whenever the run pauses for you: questions, an escalation, a round cap), when it opens its pull request, and when a stack's pull requests have all merged. On each board, perc looks for the column in the `Status` field first, then in the board's other single-select fields, and takes the first column whose name matches the event. Names are compared ignoring case and punctuation; without an explicit name, common ones match (for example `In Progress`, `Has PR`, `Done`).

Cards only move forward. A card already further along stays where it is, and a card in a final column such as `Done` never moves. Waiting is the one exception: it parks a card that is still at or before the started column, and the card returns to the started column when the run carries on (the gate's decision, either way, an answer or a resume). A resume at a gate that is still to decide leaves the card in waiting until that gate decides. A card you moved past the started column in the meantime stays there; one you moved back before it goes forward to the started column again. The card is shared by every run on the ticket, so it stays in waiting while another run that parked it there still waits. A run does not claim a card you put in waiting yourself, so its gate's decision leaves that card there, but the run's next start (a resume, or an answer that restarts it) takes it back to the started column. Waiting needs a started column in the same field.

`merged` is for stacked pull requests only: `perc watch` sees the whole stack merged and moves the card, which needs the pipeline's `{ stack: true }` trigger (see [Stacked PRs](pipelines.md#stacked-prs)). A plain run's pull request closes its issue, so GitHub's own "Item closed" workflow moves that card. A fan-out slice's pull request closes nothing, so move that card by hand or with the board's workflows.

A board that cannot be read or has no matching column, or a move that fails, never stops a run. It shows as a warning in `perc status` and the panel.
