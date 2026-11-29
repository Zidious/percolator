// The Watch tab's state and handlers (`panel.watch`): the repos whose pipelines have triggers, the owner's ticks of
// what `perc watch` should watch, and Start / Stop / Restart. watch.js draws it (watchView); model.js holds its pure
// logic. The ticks are kept in Herdr shared state (`percolator.watch`), except in fixtures mode, where they live on
// the view only, so screenshots never touch the owner's real choice.

import { exec, pickFolder, setShared, shared } from 'herdr';
import {
  effectiveTicks,
  nextDue,
  readWatchMemory,
  repoKey,
  repoName,
  toggleTick,
  watchArgv,
  watchOffered,
  watchRows,
} from './model.js';
import { fetchWatchPipelines, firstLine, watchFixtureRepos } from './source.js';

const MEMORY = 'percolator.watch';

export class WatchTab {
  constructor(panel) {
    this.panel = panel; // the view: its connection, runs, spaces, the last status's watcher
    this.lists = {}; // repoKey → readPipelines's result, or 'loading'
    this.memory = null; // readWatchMemory's shape; read on first use (the connection is known by then)
    this.fixtureRepos = []; // in fixtures mode, the repos watch-pipelines.json lists
    this.error = null; // the tab's error line
    this.busy = null; // 'start' | 'stop' | 'restart' while perc runs
    this.seq = 0; // each listing takes the next; an answer whose listing is not the latest is dropped
    this.listing = 0; // listings in flight: a status does not start another meanwhile
  }

  fixtures() {
    return this.panel.conn === 'fixtures';
  }

  mem() {
    this.memory ??= this.fixtures() ? readWatchMemory(null) : readWatchMemory(shared(MEMORY));
    return this.memory;
  }

  remember(memory, cx) {
    this.memory = memory;
    if (!this.fixtures()) setShared(MEMORY, memory);
    cx?.notify();
  }

  watcher() {
    return this.panel.watcherJson ?? { alive: false, repos: [] };
  }

  offered() {
    const p = this.panel;
    const added = this.mem().added;
    if (this.fixtures()) return watchOffered(this.watcher(), [], {}, [], [...this.fixtureRepos, ...added]);
    return watchOffered(this.watcher(), p.openSpaces(), p.picker?.tops ?? {}, p.runs, added);
  }

  ticks() {
    return effectiveTicks(this.mem(), this.watcher(), this.lists);
  }

  rows() {
    return watchRows({ offered: this.offered(), lists: this.lists, watcher: this.watcher(), ticks: this.ticks(), runs: this.panel.runs });
  }

  /** Shows the tab and lists the offered repos' pipelines. */
  open(cx) {
    this.panel.filter = 'watch';
    this.list(cx);
  }

  close(cx) {
    this.panel.filter = 'active';
    cx?.notify();
  }

  list(cx) {
    cx.spawn((cx) => this.load(cx));
  }

  /** Lists every offered repo's pipelines; a repo not listed yet shows as loading meanwhile. */
  async load(cx) {
    this.listing++;
    try {
      return await this.listOnce(cx);
    } finally {
      this.listing--;
    }
  }

  async listOnce(cx) {
    const seq = ++this.seq;
    if (this.fixtures()) this.fixtureRepos = await watchFixtureRepos(this.panel);
    const repos = this.offered();
    for (const r of repos) this.lists[repoKey(r)] ??= 'loading';
    cx.notify();
    const got = await Promise.all(repos.map((r) => fetchWatchPipelines(this.panel, r).catch((e) => ({ ok: false, error: String(e?.message ?? e) }))));
    if (seq !== this.seq) return false; // listed again since: that listing answers
    const lists = {};
    repos.forEach((r, i) => (lists[repoKey(r)] = got[i]));
    this.lists = lists;
    cx.notify();
    return true;
  }

  toggle(repo, pipeline, cx) {
    const ticked = toggleTick(this.ticks(), repo, pipeline, this.lists);
    this.remember({ ...this.mem(), ticked }, cx);
  }

  /** + Add folder…: a folder to offer from now on (once), listed at once. */
  addFolder(cx) {
    cx.spawn(async (cx) => {
      const dir = await pickFolder({ prompt: 'Repo to watch' }).catch(() => null);
      if (!dir) return;
      const m = this.mem();
      if (!m.added.some((a) => repoKey(a) === repoKey(dir))) this.remember({ ...m, added: [...m.added, dir] }, cx);
      this.error = null;
      if (!(await this.load(cx))) return;
      if (!this.rows().some((r) => repoKey(r.repo) === repoKey(dir) && r.pipelines.length > 0)) {
        this.error = `${repoName(dir)} has no pipelines with triggers`;
      }
      cx.notify();
    });
  }

  start(cx) {
    const argv = watchArgv(this.rows(), this.ticks());
    if (!argv || this.busy) return;
    this.perform('start', [argv], cx);
  }

  stop(cx) {
    if (this.busy) return;
    this.perform('stop', [['watch', 'stop']], cx);
  }

  restart(cx) {
    const argv = watchArgv(this.rows(), this.ticks());
    if (this.busy) return;
    this.perform('restart', argv ? [['watch', 'stop'], argv] : [['watch', 'stop']], cx);
  }

  /** Runs each perc argv in turn, stopping at the first that fails; a start stores the ticks and the baseline. */
  perform(kind, argvs, cx) {
    const p = this.panel;
    const starts = argvs.some((a) => a[1] !== 'stop');
    const ticked = this.ticks();
    const baseline = this.offered().map(repoKey);
    if (this.fixtures()) {
      p.notice = `Fixtures: would run ${argvs.map((a) => `perc ${a.join(' ')}`).join(', then ')}`;
      cx.notify();
      return;
    }
    this.busy = kind;
    this.error = null;
    p.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let ok = true;
      for (const argv of argvs) {
        const res = await exec(p.perc.node, [p.perc.cli, ...argv], { timeout: 120000 }).catch((e) => ({
          code: -1,
          stdout: '',
          stderr: String(e?.message ?? e),
        }));
        if (res.code !== 0) {
          this.error = firstLine(res.stderr) || `perc ${argv.join(' ')} exited ${res.code}`;
          ok = false;
          break;
        }
      }
      this.busy = null;
      // a started watcher beats only after its first poll: until then the tab says Starting…, not Start again
      p.watchStartedAt = ok && starts ? Date.now() : null;
      if (ok && starts) this.remember({ ...this.mem(), ticked, baseline });
      p.refresh(cx);
      await this.load(cx);
      cx.notify();
    });
  }

  /** A run under a pipeline: opened as a board row's click opens it, on Active. */
  openRun(id, cx) {
    const p = this.panel;
    p.reveal(id);
    p.select(id, cx);
    p.revealRow();
    cx.notify();
  }

  /** After each status: a watcher first seen alive while no baseline is stored (one started outside the panel; a
   *  start from the panel stores its own, which outlives a panel reload) takes the offered repos as the baseline of
   *  the new-repo note; a schedule's next time that has come lists the pipelines again, unless a listing is in flight. */
  onStatus(cx, now = Date.now()) {
    const alive = this.watcher().alive === true;
    if (alive && !this.seenAlive && this.mem().baseline === null) this.remember({ ...this.mem(), baseline: this.offered().map(repoKey) });
    this.seenAlive = alive;
    if (this.listing === 0 && nextDue(this.lists, now)) this.list(cx);
  }

  /** `watch/toggle/<repo-name>[/<pipeline>]`: that tick, the repo matched by its folder name. */
  toggleNamed(name, pipeline, cx) {
    const row = this.rows().find((r) => repoName(r.repo) === name);
    if (row) this.toggle(row.repo, pipeline, cx);
  }
}
