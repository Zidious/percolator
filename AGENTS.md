# AGENTS.md — working on Percolator

Deterministic "software factory" engine. The `perc` CLI loads layered YAML config (core → grounds → profile → repo), builds a run graph for one pipeline (its stages + hooks + bounded back-edges; `feature` is the six-stage ticket → PR pipeline), walks it through pluggable runtimes, and persists run state for resume.

Update this file when you add a convention, a directory or a command. Do not document what individual functions do; that belongs in the code.

## Commands

```sh
pnpm install --frozen-lockfile        # lockfile is committed; CI does the same
pnpm typecheck                        # src + tests, no emit
pnpm test                             # all tests; pnpm test:watch to watch
node --test tests/util/paths.test.ts  # focused run
node --test --test-shard=1/4 "tests/**/*.test.ts"  # one CI shard; the flag must come before the glob (pnpm test -- --test-shard=… runs every file)
pnpm build                            # tsc → dist/ (gitignored)
pnpm schema                           # regenerate schema/percolator.schema.json after changing the zod schema
node src/cli.ts <command> …           # run perc from a checkout; `perc --help` lists commands
node src/cli.ts validate [--pipeline <name>]        # check every pipeline of the profile, or one
node src/cli.ts run [<ticket>] [--pipeline <name>] [--input key=value]...  # start a run of a pipeline (default: the profile's); no ticket for ticket: none
node src/cli.ts approve <id> [--pipeline <name>]  # answer a gate; --pipeline answers a router's pick-pipeline gate
node src/cli.ts answer <id> [--answer <n>=<text>]... [--na <n>]... [--agree <n>,…] [--reply <n>=<text>]... [--no-reply <n>]...  # answer a run paused on questions or findings at a cap, or tick a gate's findings (--answer on findings: a note; --reply/--no-reply: a gate's drafted replies)
node src/cli.ts stack <id> onto-base|drop|replan  # answer a stack whose PR was closed without merging
node src/cli.ts subagent <id> <agent-id>  # write a readable view of a sub-agent of the run to <attempt dir>/subagents/<agent-id>.md and print its path
node src/cli.ts pipelines [--repo <dir>] [--profile <name>] [--json]  # list the repo's pipelines (--json: the panel's contract)
node src/cli.ts config show [<key>] [--pipeline <name>] [--repo <dir>] [--profile <name>] [--json]  # the effective config, with sources and locks
node src/cli.ts config path [--layer user|repo]  # the file of a layer
node src/cli.ts skill [install --agent <claude|codex|copilot|cursor|gemini>]  # print the percolator-config skill; install: write a stub that runs it into the agent's home skills folder
node src/cli.ts delete <id>...|--finished [--yes]  # remove runs; keeps branches
node src/cli.ts watch [--repo <dir> [--pipeline <name>]...]... [--interval <s>] [--foreground]  # start runs from triggers (hc terminal percolator-watch); --pipeline picks a repo's pipelines; `watch stop` ends it
node src/cli.ts herdr install           # copy the panel, cup and layout into Herdr's app home and write perc.json (from a checkout: this checkout)
pnpm herdr:sync                       # mirror herdr/mods/* into the Herdr app (reloads live; the same crash-safe replace as herdr install; removes stale files, keeps perc.json); after any panel/cup change
pnpm pack:check                       # pack, install the tarball in a temp project, run perc --help (network; CI runs it)
node scripts/release.ts prepare|notes <v>  # used by the release workflows; never run prepare in the repo by hand
node tests/smoke/hc.smoke.ts          # manual smoke tests against the real hc / gh (gh.smoke.ts); flags in each file's header; never in pnpm test
node tests/smoke/panel.shots.ts [--out dir]   # screenshots of every fixture state at 280/380/720 and in the window; needs Herdr open
node tests/smoke/dry-run.ts [--out dir]       # dry-run config: every agent is the scripted tests/smoke/fake-agent.ts (questions, gate, findings at cap, back-edge cap, comment exit); prints the perc run lines; never in pnpm test
node tests/smoke/skill.smoke.ts       # sandboxed agent scenarios for skills/percolator-config; --verify <root> afterwards; never in pnpm test
```

Releases: run the release-pr workflow (admins), merge its release/next PR; release.yml publishes (percolator-cli, beta), then tags and releases.

## Hard rules

- **Node ≥ 24.** CI runs Node 24 on ubuntu, windows, macos.
- **pnpm only.** Never `npm`/`npx`. Only `pnpm add`/`pnpm remove`, with the owner's agreement, may change the lockfile.
- **Minimal deps.** Runtime: `zod`, `yaml`. Dev: `typescript`, `@types/node`. New deps need the owner's agreement; prefer Node built-ins.
- **Native TypeScript.** Relative imports use `.ts`. Erasable syntax only: no `enum`, `namespace`, constructor parameter properties. `import type` for types.
- **Cross-platform.** Windows (the owner's OS), Linux, macOS are first-class. `node:path`, never concatenated paths; `expandHome` for `~`; `samePath`/`toPosix` (`src/util/paths.ts`) to compare.
- **No shell spawning.** Argv arrays only, never `shell: true`. Put `--` before config-supplied positionals and reject values starting with `-`.
- **Atomic writes.** Dirs: build in a tmp sibling, then rename. Crash-critical files (run state, `percolator.lock`): `writeFileAtomic`.
- **LF** line endings.
- **Never commit `docs/superpowers/` or `.superpowers/`** (local specs/plans and subagent scratch), not even with `git add -f`. What a spec decides that must outlive it goes into code, tests or this file.
- **Strict TDD for every step**, bug and review fixes included: RED (test fails for the expected reason), GREEN (minimum code), refactor. No production code without a failing test first; if code came first, delete it. Load `superpowers:test-driven-development` before implementing. Reports paste RED and GREEN output; missing RED is a blocking review finding. Tests assert behaviour, including error message text, never just mocks.
- **Tests:** `node:test` + `node:assert/strict` (translate vitest-style sketches). `tests/` mirrors `src/`; fixtures in `tests/fixtures/`; temp dirs via `fs.mkdtemp(path.join(os.tmpdir(), ...))`; output pristine.
- **Commits:** follow [Conventional Commits](https://www.conventionalcommits.org): `<type>(<scope>)?: <summary>`, type one of `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `chore`, `ci`, `build`, `revert`; `!` or a `BREAKING CHANGE:` footer for breaking changes. PR titles follow the same form, since a squash merge makes the title the commit. No agent attribution trailers; never amend or push unless asked.

## Layout

Read the module before changing it.

| Dir | What |
|---|---|
| `src/cli.ts` | `perc` entry: arg parsing, commands, exit codes (0 ok, 1 error/failed run, 2 usage); `COMMANDS` builds both the help and the dispatch (a new command is one entry) |
| `src/config/` | zod schema (single source for config keys), YAML loading with located errors, profiles; `pipelines.ts`: pipeline specs, the default pipeline, checks across pipelines (routes, next, triggers); `triggers.ts`: trigger kinds, and `onTrigger`, through which everything that treats kinds differently goes (a kind without a handler fails typecheck); `show.ts`: `perc config show` (the effective config, its JSON contract and text); `keys.ts`: config keys against the schema |
| `src/grounds/` | git grounds: resolve and pin (`percolator.lock`), layers, mappings |
| `src/graph/` | core stages and contracts, layer merge with locks, rules, graph build; `guards.ts`: the checks on `when` guards and the exit tail (what a guard may not skip) |
| `src/engine/` | `runGraph`, run state, `Runtime` interface; `guard.ts`: evaluating a `when` guard and its words |
| `src/runtime/` | `HerdrRuntime`: task rendering, terminal lifecycle, outputs collection |
| `src/run/` | run lifecycle: prepare, launch/drive, driver lock, metadata; `request.ts`: `--input` parsing and the run request checked against its pipeline; `pick-pipeline.ts`: the pipeline a ticket asks for (label, `/percolator run` comment); `child.ts`: linked child runs; `route.ts`: a router's decision (`route.json`) and handoff; `fan-out.ts`: the fan-out and seed builtins (`fanout.json`, slice runs); `pipelines-json.ts`: `perc pipelines`; `answer.ts`: what a paused run asks and the owner's answer (`perc answer`); `session.ts`: an attempt's Claude sessions (`sessions.json`) and finding their logs; `subagents.ts`: a Claude session's sub-agents, listed and rendered (the only reader of Claude's sub-agent format); `subagent-view.ts`: `perc subagent`; `builtins.ts`: the handler of every builtin, typed by `BUILTIN_NAMES` (a new builtin gets its entry there); `resumable.ts`: the checks before a run is driven again; `outputs.ts`: the latest output of a key; `capture.ts`: `perc capture` (internal), which saves a script step's stdout; `status-json.ts`: the panel's contract types; `status-text.ts`: the human `perc status` text; `next-steps.ts`: what to do next; `delete.ts`: `perc clean` and `perc delete` |
| `src/tracker/` | GitHub: tickets, `gh` client, intake, approval gate, PRs; `BUILTIN_NAMES` is the single source of builtin node names, `EXITS` of exit kinds; `markers.ts`: the hidden markers in everything posted (their text must not change); `gate-store.ts`: the gate's files on disk (`waiting.json`, `decision.json`, `gate.json`); `gate-command.ts`: parsing `/percolator approve|reject|fix` comments; `gate-items.ts`: a findings gate's items (`items.json`: tags, PR fields, reply drafts, the earlier answer's preset); `gate-comment.ts`: the gate comment, rendered and parsed back; `pr-reply.ts`: `github.pr_reply`, which posts a gate's approved replies on the PR |
| `src/tracker/exits/` | one handler per exit builtin (comment, issues, report, release, review, private fork PR, PR comment), each built with `defineExit` (outputs, collection and the `<builtin>: ` escalation prefix); what an exit needs from its pipeline goes in its `EXITS` entry |
| `src/stack/` | stacked PRs: `file.ts`: `stack.json` and `stack-seen.json` (and each PR's description in `stack-prs/`), every write of `stack.json` under `withStackLock`; `cut.ts`: implement's `stack.md`; `step.ts`: the stack step; `seed.ts`: a PR run's seed; the event builtins `rebase.ts`, `push.ts`, `promote.ts`; `events.ts`: event detection (pure); `watch.ts`: the watch side (what the `stack` trigger does each poll); `closed.ts`: the answer to a closed PR, shared by `perc stack` and the watcher; `body.ts`: PR bodies and the closed-PR question; `git.ts`: `StackGit`; `status.ts`: the stack in `perc status` |
| `src/herdr/` | clients for `hc` and `herdr-app`; `install.ts`: `perc herdr install`; `mods.ts`: replacing a mod folder crash-safely (shared with `pnpm herdr:sync`) |
| `src/adapters/` | agent argv builders (`claude`, `codex`, `command`); rules only one agent has go in its adapter's `check` |
| `src/workspace/` | worktrees, run/step dirs, ground materialization, skill plugins |
| `src/skill/` | the shipped percolator-config skill: perc skill prints it (skill.ts); install.ts: the agents' home skills folders and the stub perc skill install writes |
| `src/util/` | paths, atomic fs, argv-only exec; `cron.ts` (cron with time zones, Intl only), `sections.ts` (`## ` sections of drafted issues and slices; `findingItems`, the items of a findings file), `errors.ts` (`UsageError`) |
| `src/watch/` | `perc watch`: trigger polling, the firing ledger (`~/.percolator/watch/fired.json`), the watch loop; `heartbeat.ts`: its heartbeat (`watch.json`) and who is watching; `control.ts`: starting and stopping the watcher terminal |
| `src/validate.ts` | config → graph validation pipeline |
| `templates/` | recommended config written by `perc init` |
| `skills/` | agent-agnostic skills shipped in the package |
| `scripts/` | repo tooling run by package scripts (`herdr-sync.ts`; `release.ts`: version + changelog; `pack-check.ts`); typechecked, tested under `tests/scripts/` |
| `.github/workflows/` | `ci.yml`, `release-pr.yml`, `release.yml` |
| `herdr/` | Herdr panel (`mods/percolator/`, plain JS, pure logic in `model.js` with its `ATTENTION` and `ACTIONS` tables (a new attention kind or action is one entry), what the cup needs too in `status.js` (`model.js` re-exports it), the start picker drawn in `start.js` over its state and handlers in `startpicker.js`, the Config tab drawn in `config.js` over its state and handlers in `configtab.js`, the Watch tab drawn in `watch.js` over its state and handlers in `watchtab.js`) and status-bar cup (`mods/percolator-cup/`), layout, fixtures |
| `docs/` | user-facing topic pages linked from `README.md` (how it works, configuration, pipelines, steering, integrations, development); `docs/superpowers/` is local scratch, never committed |

## Conventions

- **Test fakes:** never spawn the real `hc`, `herdr-app` or `gh`: use `FakeHc`, `FakeHerdrApp`, `FakeGh`, `ExecRecorder` (`tests/helpers/`). Unit tests use `FakeGit` (`FakeStackGit` for stack code); real git only via `makeRepo()` / `setupRunEnv()` (copies of a repo built once per test process). A test that only needs run dirs, not a worktree, uses `fakeRunEnv()` and `fakeRunDir()` instead of `setupRunEnv()` and `prepareRun`. Git-heavy files run independent tests in a `describe` with `{ concurrency: true }`, or register them with `concurrentTests` (`tests/helpers/concurrent.ts`, at most `CONCURRENCY` at once) and call its `end()` last; a test that sets `process.env` stays a plain serial `test`. Engine tests use `FakeRuntime`.
- **No prompts:** git and gh run with prompt-free env (`gitEnv`, the gh client's env); credentials in URLs are redacted from errors.
- **Errors:** one line, name the file or run, say what to do next; tests assert the exact text. A mistake in how perc was called subclasses `UsageError` (`src/util/errors.ts`): the CLI prints it with the usage and exits 2.
- **Panel contract:** `perc status --json` and `herdr/mods/percolator/status.js` with `model.js` (its only readers) change together; so do `perc pipelines --json` (`src/run/pipelines-json.ts`) and the start picker's readers in `status.js` and `model.js`, and `perc config show --json` (`src/config/show.ts`) and the Config tab's readers in `model.js`. After changing either mod, run `pnpm herdr:sync` so the running app shows it (Herdr does not follow symlinks or junctions). Herdr refuses cross-mod imports, so the cup carries copies of the panel's `status.js`, `mark.js`, `source.js`; re-copy them, and `tests/herdr/cup.test.ts` keeps them equal.
- **Resume-safe:** run ids, terminal names and posted comments are deterministic or marked (`src/tracker/markers.ts`) so a resume finds them instead of duplicating them.
- **Docs stay true:** `README.md` (the newcomer path) and `docs/*.md` (the topic pages it links) are the user-facing docs. A change that makes anything in them wrong (requirements, stages, the example config in `docs/configuration.md`, config keys, statuses and how to answer them, integrations, setup) updates them in the same commit, including the diagrams in `assets/diagram-*-{light,dark}.svg` (both themes). A new integration gets a row in the Integrations table and its own `##` section in `docs/integrations.md`. New reference material goes in the docs page it belongs to, not the README. `tests/docs.test.ts` checks their links. Check them before calling the work done.

## Design decisions to keep

- **Pipelines:** every pipeline starts with intake and ends with its exit tail (one or more stages, each bound to one exit builtin; first match runs), except a router (it ends with the built-in `route` stage) and a fan-out parent (it ends at its fan-out step; each slice run ends with the exit). The feature pipeline's stages are intake, groom, plan, implement, review, deliver unless `pipelines.feature.stages` lists others; its approve-groom gate is built in (required) after groom, in feature only, so a feature whose stages leave out groom has none, and a feature with its own stages gets no default intake or exit binding. Every stage must be bound or the engine refuses to start. No built-in bindings for `groom`…`review`; `perc init` writes the recommended config (`pipelines.feature`). Top-level `bindings`/`nodes` belong to `feature`; top-level `rules` apply to every pipeline.
- **Guards skip, never change the graph:** a step whose `when` does not hold is recorded `skipped` (decided once, never on resume) and writes nothing; guards read only outputs of steps that ran and the run's inputs, never an agent's say. In an exit tail, the first exit whose guard holds runs and the rest are skipped; none running fails the run. A locked step cannot be guarded off by a later layer.
- **Routing hands off:** a router's route step starts a new linked run; a run's graph never changes once it starts.
- **Fan-out runs children:** each slice is a linked run `<parent>-s<i>` from the fanned stage to the exit; the parent waits for them.
- **Stacks:** a stacking run cuts implement's commits into child runs `<run>-p<k>` on branches `percolator/<run>-p<k>`, run bottom first; the parent ends with `skipRest`; after the run, `perc watch` (trigger `stack`) owns the stack through `stack.on` pipelines; one restack rule: `rebase --onto <new base> <onto>`; every write of `stack.json` goes through `withStackLock`; a run paused at a promote gate blocks only its own PR (`blockingRunOn`).
- **Bounded loops:** review (and any `max_rounds` stage) caps at 3 rounds by default, then pauses and asks the owner which findings to fix: ticked ones go back for one more round, none ticked delivers. In a round granted there only the ticked findings count (it fails only on one not fixed or a regression its fix caused; how much it checks is the config's prompt) and writes any other problem it notices to `notes` (only problems, never what it verified), never to `findings`. The PR body does not carry the findings; it does carry the notes of every verify round (a granted round, or the round after a fix at a `verify_only` gate), under `## Noticed in <stage>, not fixed` (so do the comment exit's body and the `none` exit's `notes` output); a back-edge (`on_fail: { back_to, max_rounds }`) at its cap escalates to the owner.
- **Locks:** `required: true` wins over merge order. A locked target may only be restated deep-equal; otherwise `LockViolation`, located at the attempt: `"<file>:<line>: <path>: locked by <file>:<line> (required: true); remove this <binding|node|mapping> or restate it exactly"` (mappings read `mapping <name> is locked by …`); a core lock reads `"… locked by Percolator core (required: true); remove this node: <name> is built in"`.
- **Completion** = `done.json` + `outputs/<key>.md`; hc status is only for attention.
- **Worktrees in the repo:** `<repo>/.worktrees/<run-id>`, listed in `.git/info/exclude`, so the repo's agent trust covers them. Run dirs stay in `~/.percolator/runs`, reached via `--add-dir` (`~/.percolator` must be trusted in Claude Code once).
- **Terminal ownership:** a terminal not labelled `percolator.run` = this run is never re-attached, adopted, killed or removed. One exception: `perc delete` ends live terminals whose cwd is inside the run's worktree (the run space's own shell, ones opened there), which would otherwise hold it open on Windows. The watcher terminal (`percolator-watch`, labelled `percolator.role=watcher`) is the only terminal outside any run that perc ends or removes (`perc watch`, `perc watch stop`), and only when it carries that label.
- **Driver pane:** the panel peeks at the driver (`terminal.peek`), never puts it in a pane: closing a Herdr pane ends its terminal, and with it the run.
