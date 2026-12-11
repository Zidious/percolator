# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/).

## [0.1.0-beta.3] - 2026-12-11

### Added

- **stack:** open, restack and push stacked PRs with gh stack (#134)
- **config:** add stack.max_prs and layers on agent and script nodes (#133)
- **tracker:** add a gh stack client and require gh stack 0.3.0 to stack (#132)
- **tracker:** read and move project board cards, forward only (#125)

### Fixed

- **config:** name a missing config file and point to perc init (#137)

## [0.1.0-beta.2] - 2026-12-07

### Added

- **skill:** perc skill names installed stubs that are out of date (#115)

### Fixed

- **runtime:** send the owner's answers to the escalated agent's live terminal instead of starting a fresh agent (#118)
- honour CLAUDE_CONFIG_DIR for Claude session logs, sub-agents and the skill stub (#117)
- **graph:** refuse a later layer's stages that leave out a locked binding's stage (#116)
- **runtime:** keep only facts and formats in perc's task text (#109)
- **grounds:** check a profile mapping's applies_to against every pipeline of the profile (#107)
- **ci:** shard the test suite and run git-heavy test files concurrently (#110)

## [0.1.0-beta.1] - 2026-12-05

### Added

- **Breaking:** **tracker:** gates tick findings, one tabbed card for every ask, github.pr_reply (#100)
- **stack:** split a big ticket into a reviewed stack of draft PRs (#98)

## [0.1.0-beta.0] - 2026-11-30

### Added

- **herdr:** perc herdr install puts the panel, cup and layout into Herdr (#92)
- **cli:** perc skill prints the config skill and perc skill install writes a stub for an agent (#91)
- show a step's sub-agents in perc status and the panel, and render one with perc subagent (#86)
- **status:** record each claude step's session and name its log (#85)
- let a step's agent use sub-agents inside its own session (#84)
- **herdr:** the Config tab draws one pipeline as a flow (#83)
- **herdr:** a Watch tab to pick, start and see what perc watch watches (#81)
- **config:** perc config show and path, plus a read-only Config tab in the Herdr panel (#80)
- pipeline guards — steps that run only when a condition holds, and more than one exit (#72)
- **herdr:** show how a run stands: muted finished runs, all inputs, comment link, trigger (#61)
- **herdr:** slice → parent link, Deleting…/Delete failed states, and perc delete removes the gate comment (#48)
- **engine:** a round granted at a findings cap verifies the ticked findings instead of re-reviewing (#44)
- **pipelines:** named pipelines and a triage router (#20)
- **herdr:** vertical pipeline panel linked to Herdr's agents (#19)
- **config:** profile extends, detailed validate output and a fuller percolator-config skill (#17)
- **config:** add descriptions to the config JSON schema (#11)
- **tracker:** reuse groomed tickets from the edited gate comment
- **tracker:** record gate decisions in the gate comment
- **tracker:** one gate comment per run and step, edited each round
- **panel:** coffee lines while a step runs; drop the agent tail
- **panel:** stops that have not started can't be selected
- **panel:** run history timeline with rounds, decisions and caps
- **tracker:** render and parse a single per-gate comment
- **panel:** browse a step's past rounds in the stop strip
- **herdr:** driver pane link shows and hides the driver in the run's space
- **tracker:** record the gh login as the local decision maker
- **status:** gate decisions and caps in the timeline
- **status:** report the driver's space and whether it is shown
- **templates:** pr-description hook writes the PR body
- **runtime:** briefs keep owner decisions and number review findings
- **status:** per-attempt timeline in perc status --json
- **tracker:** edit issue comments through gh api
- **tracker:** PR body is Closes #N plus an optional pr_body output
- **run:** keep the driver terminal out of the run's Herdr space
- **cli:** perc delete takes several run ids
- **herdr:** Delete… and Delete finished runs… buttons
- **herdr:** delete argv, confirm text and next selection in the panel model
- **cli:** perc delete --finished
- **cli:** perc delete <run-id>
- **run:** deleteRun removes a run's terminals, worktree and record
- **workspace:** worktreeDirty
- **templates:** recommend skills per stage, opus throughout, review at medium effort
- **config:** per-stage effort for claude agents
- **run:** reuse an approved groom, refine an unapproved one, log driver progress
- **tracker:** find prior groomed tickets and note local gate decisions
- **runtime:** say why a step paused when the agent exits without done.json
- **run:** put run worktrees in the repo and name spaces per run
- Percolator panel for Herdr, with perc status --json and perc herdr link (#9)
- perc init and the percolator-config skill- #3⁠
- **cli:** perc run, resume, status, approve, reject, clean
- **run:** drive a run end to end with resume checks
- **run:** prepare a run and launch its driver
- **run:** runtime config, run metadata, worktree removal and base detection
- **tracker:** github.open_pr with an evidence-carrying, idempotent PR
- **tracker:** approval gate via issue comment or perc approve/reject
- **tracker:** github.intake builtin
- **tracker:** ticket references and gh client
- **engine:** record the cap edge and current step; grantRound for resume
- **hc:** terminal labels and list by label
- record ground versions with their ref
- **config:** repo config is used only when the profile trusts it
- **grounds:** fragments use other declared grounds; enforce mapping locks
- **rules:** required_nodes may pin a hook position
- **runtime:** HerdrRuntime runs agent and script steps in hc terminals
- **runtime:** task file and file-based outcome contract
- **adapters:** claude, codex and command adapters with validate-time checks
- **workspace:** run folder with contained ground copies and per-step skill plugins
- **workspace:** idempotent per-ticket git worktree
- **herdr:** herdr-app space client
- **herdr:** hc client over argv-only exec
- **graph:** step provenance and mappingsFor; applies_to accepts step ids
- **cli:** perc validate and perc schema
- **engine:** graph walk with caps, back-edges, contracts and resume
- **engine:** persist a pending back-edge jump in run state
- **graph:** cross-cutting rule checks
- **graph:** compile spine, hooks and bounded back-edges
- **graph:** layer merge with locks and provenance
- **grounds:** explicit file/dir mappings and graph fragment layers
- **grounds:** fetch, cache and pin grounds via percolator.lock
- **config:** profile selection by remote/path with override
- **config:** zod schema, located config errors, JSON Schema
- **engine:** atomic resumable run state

### Fixed

- **Breaking:** **validate:** rule violations throw RuleViolationError instead of returning a graph
- **herdr:** a wheel over a nested scroll area scrolls only that area (#90)
- **herdr:** scroll the attention box body in two columns so every question, finding and button stays reachable (#89)
- **herdr:** the empty board offers + New run instead of the perc run line (#82)
- cap, pause and findings messages name the step once and count in the singular (#79)
- **answer:** split indented findings lists, fold group intros, keep code spans in labels (#78)
- verify rounds drop the stage's skills, tasks name the attempt and an artifacts dir, a findings preamble is no finding (#77)
- **review:** keep verify-round notes to problems and drop the lone round heading (#76)
- **smoke:** dry-nofind reaches its findings cap with nothing to tick (#75)
- **graph:** check the review round ceiling only on the last review slot (#74)
- **smoke:** the fake agent reads granted and nested round headers (#73)
- **herdr:** the start picker's repos follow the spaces, by name, with Refresh (#70)
- **herdr:** drop a run that left the Active tab from the selection; tabs on their own row (#63)
- **herdr:** fresh panel after docking, pick.md fields, content-sized reader, short escalation titles, full title bar at 380 (#59)
- crash on a closed pipe, a watch-stop race, and wording fixes (#42)
- a router's `choose` accepts `agent: command` but has no `command`, so it can't run (#40)
- findings at the review cap collapse into one item unless the review writes `## ` sections (#39)
- any open questions/feedback that's not resolve should be escalated (#30)
- **config:** validate errors should name the file and say what to do next (#13)
- **panel:** board rows show the state line instead of mini trains
- **panel:** peek at the driver, collapse run history, consistent link names
- **delete:** end terminals still open in the run's worktree
- **tracker:** harden the gate comment against corrupt state, long histories and id-less urls
- **tracker:** reuse an edited groom comment only on its own decision and outputs
- **panel:** live step rounds in the older-perc fallback
- **panel:** space the board round counter from the step name
- **panel:** round counters no longer clip on the board or the train
- **herdr:** driver toggle with no run selected; RECIPE typo
- **templates:** pr-description hook always passes; docs match the PR body
- **herdr:** unreadable delete confirm names the worktree, a busy delete says so, No finished runs clears once one is listed
- **cli:** perc delete de-duplicates ids and --finished skips a run removed after the listing
- **run:** deleteRun removes a worktree git can't remove (its .git gone, or the repo no longer a git repo)
- **herdr:** delete exactly the confirmed runs, plan the selection before exec, show No finished runs beside the button
- **status:** a failed run's next steps include perc delete
- **workspace:** worktreeDirty refuses to answer for the enclosing repo
- **run:** deleteRun removes an unlisted worktree dir, refuses a live lock and its own terminal, names hc and prune failures
- **hc:** read an object status (hc get) by its state
- **cli:** clean needs --force unless the run completed or failed
- **run:** record the driving process in driver.json so foreground drives are seen
- **run:** refuse a resume whose profile mappings changed since the run started
- **tracker:** truncation notes name run-relative paths, not local absolute ones
- **tracker:** key the gate comment on its round so an escalation never re-posts
- **run:** refuse a ticket outside the clone's origin; pass the PR title as --title=
- **run:** resolve a relative worktree_root against the config dir
- **tracker:** refuse path-like ticket refs; keep worktrees inside their root
- **cli:** status reports a dead driver even while waiting at a gate
- **run:** a failed space removes the new worktree and branch
- **tracker:** cap the gate comment's total output text
- **engine:** a granted jump voids an overtaken pending jump; test the grant guard
- **engine:** a granted round jumps back to the loop start
- **runtime:** sweepTerminals re-checks run ownership before removing
- **runtime:** check terminal ownership, adopt finished attempts, keep script exit codes, boot grace, sweep
- **graph:** deliver cannot be an agent; unknown builtins fail validation
- **workspace:** count dir mapping depth on the normalized path
- **workspace:** materialize parent dir mappings before sub-dirs
- **config:** only ENOENT means the repo layer is absent
- **grounds:** repo-layer use names its source; a restated mapping lock keeps its locker
- child processes never prompt (git env, exec env option)
- **grounds:** keep a mid-swap old mirror out of the leftover sweep
- **grounds:** re-check the url after a lost mirror race; sweep crash leftovers
- **config:** profile path matching through realpath and case folding; refuse ~user
- **runtime:** adopt invalid-done attempts, collect without relaunch, outlive perc, no hot wait loop
- **workspace:** copy mapped dirs before files, reject traversing skill names, re-add deleted worktrees
- remove a NUL byte from AGENTS.md; check root and schema files for NULs too
- **runtime:** escape the hash separator; adopt the newest live attempt
- **runtime:** survive hc wait errors, unique terminal names, adopt a live prior attempt
- **workspace:** compare worktree paths by realpath
- **engine:** loop on any review node's fail; clamp ctx.round at the cap
- **rules:** require_skills fails on a stage with no agent node
- **grounds:** report a missing path ground against the config file
- **git:** redact url credentials in git error messages
- **engine:** refuse to resume against a changed graph; validate run state shape
- **validate:** check node prompt files and mapping applies_to before start
- **validate:** find the repo layer at the git toplevel; only ENOENT means absent
- **grounds:** build mirrors atomically and tolerate concurrent runs
- **fs:** writeFileAtomic fsyncs, retries transient rename errors, never masks the error
- **lock:** validate percolator.lock with a schema and located errors
- **schema:** node names must be plain identifiers
- **mappings:** reject ":" in paths and symlinks escaping the ground
- **rules:** agent-only fields need agent nodes; allowed_models fails closed
- **cli:** detect direct run through symlinked bin
- **engine:** once hooks re-run until pass; escalate exempt from contracts; cap counters clamp
- **graph:** unique step ids, after-review hooks in loop, clamp gate rounds
- **graph:** pin core-gate ceiling exemption to core source
- **graph:** merged config never aliases inputs or core constants
- **grounds:** atomic materialise, url-keyed mirror, safe names and args
- **config:** /** matches its base dir; strip ssh ports
- **config:** readable union errors, report all config issues
