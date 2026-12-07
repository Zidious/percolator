# Local development

Most people install perc from npm (see the [README](../README.md#what-you-need)). A checkout is the contributor path. You need Node 24 or later and pnpm 12 or later. From a checkout, run perc with `node src/cli.ts`:

```sh
git clone https://github.com/Zidious/percolator
cd percolator
pnpm install --frozen-lockfile
node src/cli.ts --help
node src/cli.ts init
node src/cli.ts run Zidious/percolator#8
```

Exit codes: `0` ok, `1` error or failed run, `2` usage.

To contribute, see [`AGENTS.md`](../AGENTS.md) for the test and build commands and the hard rules.

## Releases

Percolator is published to npm as `percolator-cli`, on the `beta` tag. Versions are `0.1.0-beta.N`.

1. Run the **release-pr** workflow (Actions, release-pr, Run workflow; repo admins only). It opens or updates the `release/next` pull request with the next version and its `CHANGELOG.md` entry. When no commit since the last release is releasable (`feat`, `fix`, `perf` or a breaking change), it opens nothing.
2. CI does not run on that PR, because it is opened with the workflow token. The release workflow checks (typecheck, tests, build, pack check) before it publishes. If `main` requires status checks, close and reopen the PR (that runs CI as you), or merge it as an admin bypassing them.
3. Before merging, if anything merged to `main` since the release PR was opened, re-run **release-pr**; it updates the PR with those commits. Then merge the PR. The **release** workflow then publishes to npm under `beta` with provenance, then tags `v<version>`, and creates the GitHub prerelease. Re-running a failed release finishes what is left: each step skips what is already done. The tag comes only after the publish, so a failed publish leaves no tag, and **release-pr** refuses to move past that version until its release run is re-run.
4. If the PR was merged anyway after `main` moved, the release run stops with `main moved since the release PR was prepared, so its CHANGELOG entry misses commits; revert the release commit on main, then re-run release-pr.` and publishes nothing. Revert the release commit on `main` (`git revert <sha>`, commit type `revert:`; a revert is not releasable), then re-run **release-pr** and merge the new PR. It prepares the same version again, with every commit since the last release.

Do not run `node scripts/release.ts prepare` by hand in the repo; the workflow does.

### One-time setup (owner)

1. Settings, Actions, General: allow GitHub Actions to create and approve pull requests.
2. Settings, Environments: create `RELEASE`. Only the publish job runs in it, and npm accepts the publish only from that environment.
3. First publish: run **release-pr**, check out `release/next`, run `pnpm install --frozen-lockfile`, log in to npm (`pnpm login`), then run `pnpm publish --access public --tag beta --no-git-checks` once (pnpm refuses to publish from a branch other than `main` without `--no-git-checks`); it publishes `0.1.0-beta.0`. Then on npmjs.com set `percolator-cli`'s trusted publisher: GitHub Actions, repository `Zidious/percolator`, workflow `release.yml`, environment `RELEASE`. Then merge the PR; `release.yml` skips the publish that is already done, then tags and releases.

There is no npm token: publishing uses trusted publishing (OIDC).
