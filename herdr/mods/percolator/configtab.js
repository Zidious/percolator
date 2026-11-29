// The Config tab's state and handlers (`panel.config`): `perc config show --json` for a repo, profile and pipeline,
// read only. config.js draws it (configView); model.js holds its pure logic. The panel never writes config files.

import { exec, readTextFile } from 'herdr';
import { configArgv, configFixture, fileUrl, narrowConfig, readConfig, startRepo } from './model.js';
import { firstLine } from './source.js';

export class ConfigTab {
  constructor(panel) {
    this.panel = panel; // the view: its connection, runs, spaces and the start picker's repo probes
    this.repo = null; // the repo shown; picked on open (startRepo) until the owner picks one
    this.profile = null; // --profile, or null: the profile that matches the repo
    this.pipeline = null; // --pipeline, or null: All
    this.view = null; // the last good answer (ConfigShowJson)
    this.names = []; // the pipelines of the last answer without --pipeline: the pipeline chips
    this.error = null; // the last answer's error; the view stays
    this.loading = false;
    this.seq = 0; // each fetch takes the next; an answer whose fetch is not the latest is dropped
    // Herdr keeps a text field's state across frames: made once, here (a profile to try before any view lists them)
    this.profileInput = panel.textState?.(
      { placeholder: 'Profile (Enter shows it)' },
      { change: () => {}, submit: (cx) => this.pickProfile(this.profileInput.value().trim() || null, cx) },
    );
  }

  /** Shows the tab (narrowed to `pipeline` when given, else All) and fetches. */
  open(cx, pipeline = null) {
    this.panel.filter = 'config';
    this.repo ??= startRepo(this.panel.openSpaces(), this.panel.picker?.tops ?? {}, this.panel.runs);
    this.pipeline = pipeline;
    this.fetch(cx);
  }

  close(cx) {
    this.panel.filter = 'active';
    cx?.notify();
  }

  reload(cx) {
    this.fetch(cx);
  }

  // another repo or profile has its own pipelines: back to All, whose answer lists them
  pickRepo(repo, cx) {
    this.repo = repo;
    this.pipeline = null;
    this.fetch(cx);
  }

  pickProfile(name, cx) {
    this.profile = name;
    this.pipeline = null;
    this.fetch(cx);
  }

  pickPipeline(name, cx) {
    this.pipeline = name;
    this.fetch(cx);
  }

  openFile(file, cx) {
    cx.open_url(fileUrl(file));
  }

  /** One `perc config show --json` (or config.json beside the fixture, narrowed here): readConfig's result. */
  async get() {
    const p = this.panel;
    const pick = { repo: this.repo, profile: this.profile, pipeline: this.pipeline };
    if (p.conn === 'fixtures') {
      const file = configFixture(p.fixture);
      const text = await readTextFile(file).catch(() => null);
      if (text === null) return { ok: false, error: `${file} not found; put config.json beside the status fixture` };
      const got = readConfig(text);
      return got.ok && pick.pipeline ? { ok: true, data: narrowConfig(got.data, pick.pipeline) } : got;
    }
    if (p.conn !== 'perc') return { ok: false, error: 'Run perc herdr link once to connect' };
    if (!pick.repo) return { ok: false, error: 'No repo to show: open a space in a repo, or start a run first' };
    const res = await exec(p.perc.node, [p.perc.cli, ...configArgv(pick)], { timeout: 30000 }).catch((e) => ({
      code: -1,
      stdout: '',
      stderr: String(e?.message ?? e),
    }));
    if (res.code !== 0) return { ok: false, error: `perc config show --json failed: ${firstLine(res.stderr) || `exit ${res.code}`}` };
    return readConfig(res.stdout);
  }

  fetch(cx) {
    const seq = ++this.seq;
    const all = this.pipeline === null;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const got = await this.get().catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
      if (seq !== this.seq) return; // the owner picked something else since: its own fetch answers
      if (got.ok) {
        this.view = got.data;
        if (all) this.names = got.data.pipelines;
        else if (!this.names.includes(this.pipeline)) this.names = [...this.names, this.pipeline]; // opened narrowed
        this.error = null;
      } else this.error = got.error;
      this.loading = false;
      cx.notify();
    });
  }
}
