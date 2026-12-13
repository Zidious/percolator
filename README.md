<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Zidious/percolator/main/assets/mark-on-dark.svg">
    <img alt="Percolator" src="https://raw.githubusercontent.com/Zidious/percolator/main/assets/mark-on-light.svg" width="96">
  </picture>
</p>

<h1 align="center">Percolator</h1>

<p align="center"><b>Tickets in. Pull requests out.</b></p>

<p align="center"><a href="https://www.npmjs.com/package/percolator-cli"><img alt="npm" src="https://img.shields.io/npm/v/percolator-cli/beta"></a></p>

Percolator is a deterministic software factory. Point `perc` at a GitHub issue and it walks the ticket through fixed stages, running the agent you choose at each one, and ends with a pull request. It stops for your approval where you ask it to, and it saves every step, so a stopped run picks up where it left off.

## What you need

- **Node 24** or later, and **git**, on Windows, Linux or macOS.
- **[`gh`](https://cli.github.com)**, logged in (`gh auth login`). Percolator reads issues and opens pull requests through it.
- **The `gh stack` extension**, 0.3.0 or later, for stacked pull requests, which the example config's `feature` pipeline opens: `gh extension install github/gh-stack`.
- **`hc`**, Herdr's terminal CLI. Every step runs in a terminal it starts.
- **The agent CLIs your config names**, such as `claude` or `codex`.
- Optional: **the [Herdr](https://herdr.dev) app**, for a workspace per run and the Percolator panel. Without it, set `runtime: { space: false }` in your profile.

Install it with `npm install -g percolator-cli@beta` (or `pnpm add -g percolator-cli@beta`). Percolator is in beta. `perc --version` shows which version you have.

## Quick start

| | Command | What it does |
|---|---|---|
| 1 | `perc init` | Writes an example config to `~/.percolator/config.yaml`. |
| 2 | `perc skill install --agent claude` | Lets your agent edit the config for you (also `codex`, `copilot`, `cursor`, `gemini`). |
| 3 | `perc validate` | Checks the config and prints the steps each pipeline's run would walk. |
| 4 | `perc run owner/repo#42` | Starts a run on the issue. |

`perc status` lists your runs and what each one needs from you. `perc --help` lists every command.

> [!IMPORTANT]
> **Before your first run with `claude` agents,** trust the repo and `~/.percolator` once in Claude Code. Agents read their task and write their results under `~/.percolator/runs`.

## A run, stop by stop

A run walks its pipeline's stages in order. The example config's `feature` pipeline runs:

1. **intake** reads the issue.
2. **groom** sharpens the ticket, then the run **waits for your approval** at the `approve-groom` gate of the default config. Rejecting with feedback grooms it again.
3. **plan** writes the plan.
4. **implement** makes the change on its own branch.
5. **review** checks it and sends it back to implement until it passes, 3 rounds at most. After that, you pick which findings still get fixed.
6. **deliver** opens the pull request.

You choose the agent, model and prompt for each stage, and you can add your own steps, gates and pipelines. A change too big for one pull request becomes a stack of small ones.

## Where next

- [How it works](docs/how-it-works.md): the run graph, worktrees, and why runs are deterministic and bounded.
- [Configuration](docs/configuration.md): profiles, stages, hooks and gates, shared policy, locks.
- [Pipelines](docs/pipelines.md): your own pipelines, exits, conditions, triage, triggers, fan-out and stacked PRs.
- [Steering a run](docs/steering.md): what each status means and how to answer it.
- [Integrations](docs/integrations.md): the Herdr panel and the JSON that integrations read.
- [Config reference](docs/reference/config.md): every config key.
- [Local development](docs/development.md): running perc from a checkout, and releases.
