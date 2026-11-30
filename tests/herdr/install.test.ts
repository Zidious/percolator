import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { herdrAppHome, herdrSource, installHerdr } from '../../src/herdr/install.ts';
import { FakeHerdrApp } from '../helpers/fake-app.ts';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'perc-install-'));
  dirs.push(d);
  return d;
};
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const tree = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();

function source(): string {
  const s = tmp();
  put(path.join(s, 'mods', 'percolator', 'mod.json'), '{"name":"percolator"}');
  put(path.join(s, 'mods', 'percolator', 'main.js'), 'panel');
  put(path.join(s, 'mods', 'percolator-cup', 'main.js'), 'cup');
  put(path.join(s, 'layouts', 'percolator.json'), '{"layout":"new"}\n');
  return s;
}

const args = (appHome: string, src: string, app: FakeHerdrApp) => ({
  appHome,
  source: src,
  node: '/n/node',
  cli: '/c/cli.js',
  app,
});

const lines = (appHome: string) => [
  `installed percolator -> ${path.join(appHome, 'mods', 'percolator')}`,
  `installed percolator-cup -> ${path.join(appHome, 'mods', 'percolator-cup')}`,
  `installed layout -> ${path.join(appHome, 'layouts', 'percolator.json')}`,
  `wrote ${path.join(appHome, 'mods', 'percolator', 'perc.json')}`,
];

test('herdrAppHome prefers HERDR_APP_HOME, else <home>/.config/herdr-app', () => {
  assert.equal(herdrAppHome({ HERDR_APP_HOME: '/x/app' }, '/h'), '/x/app');
  assert.equal(herdrAppHome({}, '/h'), path.join('/h', '.config', 'herdr-app'));
  assert.equal(herdrAppHome({ HERDR_APP_HOME: '' }, '/h'), path.join('/h', '.config', 'herdr-app'));
});

test("herdrSource is the repo's herdr folder", () => {
  const s = herdrSource();
  assert.equal(s, path.resolve(import.meta.dirname, '..', '..', 'herdr'));
  assert.ok(fs.existsSync(path.join(s, 'mods', 'percolator', 'mod.json')));
});

test('installHerdr without a Herdr config says to install Herdr and writes nothing', async () => {
  const appHome = path.join(tmp(), 'missing');
  await assert.rejects(installHerdr(args(appHome, source(), new FakeHerdrApp())), {
    message: `perc herdr install: no Herdr config at ${appHome}; install Herdr first`,
  });
  assert.equal(fs.existsSync(appHome), false);
});

test('installHerdr from a source without the panel says to reinstall perc and writes nothing', async () => {
  const appHome = tmp();
  const src = tmp();
  await assert.rejects(installHerdr(args(appHome, src, new FakeHerdrApp())), {
    message: `perc herdr install: ${path.join(src, 'mods', 'percolator')} not found; reinstall perc`,
  });
  assert.deepEqual(fs.readdirSync(appHome), []);
});

test('installHerdr from a source missing the cup or the layout says to reinstall perc and writes nothing', async () => {
  const parts = [path.join('mods', 'percolator-cup'), path.join('layouts', 'percolator.json')];
  for (const part of parts) {
    const appHome = tmp();
    const src = source();
    fs.rmSync(path.join(src, part), { recursive: true, force: true });
    await assert.rejects(installHerdr(args(appHome, src, new FakeHerdrApp())), {
      message: `perc herdr install: ${path.join(src, part)} not found; reinstall perc`,
    });
    assert.deepEqual(fs.readdirSync(appHome), []);
  }
});

test('installHerdr into an empty app home copies both mods and the layout, writes perc.json and switches', async () => {
  const appHome = tmp();
  const src = source();
  const app = new FakeHerdrApp();
  const said = await installHerdr(args(appHome, src, app));
  assert.deepEqual(tree(path.join(appHome, 'mods', 'percolator')), ['main.js', 'mod.json', 'perc.json']);
  assert.deepEqual(tree(path.join(appHome, 'mods', 'percolator-cup')), ['main.js']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(appHome, 'mods', 'percolator', 'perc.json'), 'utf8')), {
    node: '/n/node',
    cli: '/c/cli.js',
  });
  assert.ok(
    fs.readFileSync(path.join(appHome, 'layouts', 'percolator.json')).equals(
      fs.readFileSync(path.join(src, 'layouts', 'percolator.json')),
    ),
  );
  assert.deepEqual(app.switches, ['percolator']);
  assert.deepEqual(said, [...lines(appHome), 'switched Herdr to the percolator layout']);
});

test('installHerdr again replaces the mods and layout, removes stale files and rewrites perc.json', async () => {
  const appHome = tmp();
  put(path.join(appHome, 'mods', 'percolator', 'train.js'), 'stale');
  put(path.join(appHome, 'mods', 'percolator', 'perc.json'), '{"fixtures":"x"}');
  put(path.join(appHome, 'mods', 'other', 'main.js'), 'theirs');
  put(path.join(appHome, 'layouts', 'percolator.json'), '{"layout":"old"}');
  put(path.join(appHome, 'layouts', 'main.json'), 'main');
  const said = await installHerdr(args(appHome, source(), new FakeHerdrApp()));
  assert.equal(fs.existsSync(path.join(appHome, 'mods', 'percolator', 'train.js')), false);
  assert.equal(said[0], `${lines(appHome)[0]} (removed train.js)`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(appHome, 'mods', 'percolator', 'perc.json'), 'utf8')), {
    node: '/n/node',
    cli: '/c/cli.js',
  });
  assert.equal(fs.readFileSync(path.join(appHome, 'layouts', 'percolator.json'), 'utf8'), '{"layout":"new"}\n');
  assert.equal(fs.readFileSync(path.join(appHome, 'layouts', 'main.json'), 'utf8'), 'main');
  assert.equal(fs.readFileSync(path.join(appHome, 'mods', 'other', 'main.js'), 'utf8'), 'theirs');
});

test('installHerdr says how to pick the layout when Herdr cannot switch to it', async () => {
  const cases: [(app: FakeHerdrApp) => void, string][] = [
    [(a) => (a.layoutResult = 'not-running'), 'Herdr is not running: open it and pick the percolator layout with ctrl-shift-l'],
    [(a) => (a.layoutResult = 'not-shown'), 'Herdr did not switch layouts: pick the percolator layout with ctrl-shift-l'],
    [
      (a) => a.failSwitch('herdr-app not found on PATH'),
      'could not switch Herdr to the percolator layout: herdr-app not found on PATH; pick it with ctrl-shift-l',
    ],
  ];
  for (const [arrange, last] of cases) {
    const appHome = tmp();
    const app = new FakeHerdrApp();
    arrange(app);
    const said = await installHerdr(args(appHome, source(), app));
    assert.deepEqual(said, [...lines(appHome), last]);
  }
});
