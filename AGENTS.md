# AGENTS.md — working on Percolator

The `perc` CLI loads layered YAML config (core → grounds → profile → repo), builds a fixed run graph for one pipeline, walks it through pluggable runtimes, and persists run state for resume.

Keep this file to what an agent would get wrong without it and cannot learn from the code. Do not list files or describe what code does.

## Commands

```sh
pnpm install --frozen-lockfile        # the lockfile is committed
pnpm typecheck                        # src + tests, no emit
pnpm test                             # all tests
node --test --test-timeout=180000 --test-force-exit tests/util/paths.test.ts  # focused run; without both flags a hung test never exits
node --test --test-shard=1/4 --test-timeout=180000 --test-force-exit "tests/**/*.test.ts"  # one CI shard; flags go before the glob
pnpm build                            # tsc → dist/
pnpm schema                           # after changing the zod schema
pnpm herdr:sync                       # after any panel or cup change, so the running Herdr app shows it
pnpm pack:check                       # pack, install and run perc --help (network)
node src/cli.ts <command> …           # perc from a checkout; perc --help lists commands
```

The manual scripts in `tests/smoke/` (`*.smoke.ts`, `dry-run.ts`, `panel.shots.ts`; each header gives its flags) need the real tools and never run in `pnpm test`. Releases go through the release-pr workflow; never run `scripts/release.ts prepare` by hand.

## Hard rules

- **Node ≥ 24**, on Windows (the owner's OS), Linux and macOS alike. Use `node:path`, `expandHome` for `~`, and `samePath`/`toPosix` to compare paths.
- **pnpm only**, never `npm`/`npx`. Only `pnpm add`/`pnpm remove`, with the owner's agreement, may change the lockfile.
- **Minimal deps.** Runtime: `zod`, `yaml`. Dev: `typescript`, `@types/node`. Anything new needs the owner's agreement.
- **Native TypeScript, erasable syntax only:** `.ts` in relative imports, `import type` for types, no `enum`, `namespace` or constructor parameter properties.
- **No shell.** Argv arrays only, never `shell: true`. Put `--` before config-supplied positionals and reject values starting with `-`.
- **Atomic writes.** Build dirs in a tmp sibling, then rename; crash-critical files (run state, `percolator.lock`) use `writeFileAtomic`.
- **LF** line endings.
- **Never commit `docs/superpowers/` or `.superpowers/`**, not even with `git add -f`.
- **Strict TDD** for every change, review fixes included: a failing test first (RED, for the expected reason), then the minimum code (GREEN). Load `superpowers:test-driven-development` first. Reports paste RED and GREEN output.
- **Tests:** `node:test` + `node:assert/strict`; `tests/` mirrors `src/`; temp dirs via `fs.mkdtemp(path.join(os.tmpdir(), …))`; output pristine. Assert behaviour, including error text, never just mocks.
- **Commits and PR titles** follow Conventional Commits. No agent attribution; never amend or push unless asked.

## Where a new thing is one entry

A new command, builtin, exit, trigger kind, marker, attention kind or panel action is added in one table, and typecheck or tests flag what else it needs:

- `COMMANDS` in `src/cli.ts`
- `BUILTIN_NAMES` and `EXITS` in `src/tracker/`, with handlers in `src/run/builtins.ts` and `src/tracker/exits/`
- `onTrigger` in `src/config/triggers.ts`
- `src/tracker/markers.ts` (the text of existing markers must not change)
- `ATTENTION` and `ACTIONS` in `herdr/mods/percolator/model.js`

## Conventions

- **Test fakes:** never spawn the real `hc`, `herdr-app` or `gh`; use the fakes in `tests/helpers/`. Use real git only through `makeRepo()`/`setupRunEnv()`, and `fakeRunEnv()` when a test needs run dirs but no worktree. Git-heavy files run independent tests concurrently (`concurrentTests`); a test that sets `process.env` stays serial.
- **No prompts:** git and gh run with prompt-free env; credentials in URLs are redacted from errors.
- **Errors:** one line that names the file or run and says what to do next. A mistake in how perc was called subclasses `UsageError` (exit 2).
- **Panel contract:** `perc status --json`, `perc pipelines --json` and `perc config show --json` change together with their readers in `herdr/mods/percolator/`. The cup keeps copies of the panel's `status.js`, `mark.js` and `source.js` (Herdr refuses cross-mod imports); re-copy them.
- **Resume-safe:** run ids, terminal names and posted comments are deterministic or marked, so a resume finds them instead of duplicating them.
- **Docs:** `README.md` and `docs/*.md` explain concepts, setup and common tasks; document what is relevant and helpful to a reader, and update them only when one of those changes. Never quote error text, list edge cases or describe output formats: the error message, `perc --help` and the config schema carry those.

## Invariants no test protects

- A run's graph is fixed when it starts. Routers, fan-outs and stacks start linked runs instead of changing it.
- A step is complete when it has written `done.json` and its `outputs/<key>.md`. The terminal's status is only for attention.
- Worktrees live at `<repo>/.worktrees/<run-id>` (excluded in `.git/info/exclude`) so the repo's agent trust covers them; run dirs live in `~/.percolator/runs`.
- perc never re-attaches, adopts, kills or removes a terminal not labelled `percolator.run` = this run. The exceptions are `perc delete`, which ends live terminals inside the run's worktree, and the watcher terminal labelled `percolator.role=watcher`.
- The panel peeks at the driver (`terminal.peek`) and never puts it in a pane, because closing a pane ends its terminal and the run with it.
