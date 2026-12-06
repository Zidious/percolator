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
