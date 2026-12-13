import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cardButtons, cardTabs, readConfig, runNextChoices } from '../../herdr/mods/percolator/model.js';
import { readPipelines } from '../../herdr/mods/percolator/status.js';
import { EXIT_KINDS } from '../../src/tracker/index.ts';

function readFixture(name: string): any {
  return JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', name), 'utf8'));
}

test('the fixture covers every state the panel draws', () => {
  const runs = readFixture('status.json').runs;
  const kinds = new Set(runs.map((r: any) => r.attention?.kind ?? r.status));
  for (const k of ['gate', 'cap', 'paused', 'questions', 'findings', 'failed', 'stalled', 'agent', 'running', 'completed', 'unreadable']) assert.ok(kinds.has(k), k);
  const t16 = runs.find((r: any) => r.id === 't16-20261121-040000-1a2b');
  assert.equal(t16.loops[0].round, 1);
  assert.equal(t16.steps.filter((s: any) => s.role === 'node' && s.status === 'pass').length, 4);
  assert.ok(t16.steps.some((s: any) => s.id === 'coverage' && s.status === 'fail'));
  const t17 = runs.find((r: any) => r.id === 't17-20261121-050000-3c4d');
  assert.deepEqual(t17.steps.filter((s: any) => s.role === 'core' && s.stage === 'implement').map((s: any) => s.id), ['implement.0', 'implement.1']);
});

test('the fixture is what perc writes: hooks carry their plain stage, loops go back to the region start of the stage before review', () => {
  const runs = readFixture('status.json').runs.filter((r: any) => r.status !== 'unreadable');
  for (const r of runs) {
    // feature's stages are the six core stages; another pipeline's are those of its core steps
    const stages: string[] =
      r.pipeline === 'feature'
        ? ['intake', 'groom', 'plan', 'implement', 'review', 'deliver']
        : [...new Set<string>(r.steps.filter((s: any) => s.role === 'core').map((s: any) => s.stage))];
    for (const s of r.steps) assert.ok([...stages, 'before-all', 'after-all'].includes(s.stage), `${r.id} ${s.id}`);
    const before = stages[stages.indexOf('review') - 1];
    const start = r.steps.find((s: any) => s.stage === before)?.id;
    for (const l of r.loops.filter((l: any) => l.id === 'review')) assert.equal(l.to, start, r.id);
  }
  const to = (id: string) => runs.find((r: any) => r.id.startsWith(`${id}-`)).loops[0].to;
  assert.deepEqual([to('t8'), to('t16'), to('t4')], ['lint-plan', 'lint-baseline', 'implement']);
  assert.equal(runs.find((r: any) => r.id.startsWith('t17-')).currentStep, 'implement.1');
});

test('the fixture is schema 4: every readable run has its pipeline, inputs, parent, children and opened issues', () => {
  const j = readFixture('status.json');
  assert.equal(j.schema, 4);
  for (const r of j.runs.filter((r: any) => r.status !== 'unreadable')) {
    assert.equal(typeof r.pipeline, 'string', r.id);
    assert.equal(typeof r.inputs, 'object', r.id);
    assert.ok('ticket' in r && 'parent' in r && Array.isArray(r.children) && Array.isArray(r.opened), r.id);
  }
});

test('every ask in the fixtures is schema 4: items with their text and label, and tabs', () => {
  for (const f of ['status.json', 'watch-off.json']) {
    const asks = readFixture(f).runs.filter((r: any) => r.attention?.asked !== undefined);
    for (const r of asks) {
      const { items, tabs } = r.attention.asked;
      assert.ok(items.every((i: any) => typeof i.text === 'string' && typeof i.label === 'string'), `${f} ${r.id}`);
      assert.ok(Array.isArray(tabs), `${f} ${r.id}`);
    }
    if (f === 'status.json') assert.ok(asks.length > 0);
  }
});

test('the fixture has a ticketless run and a hotfix run', () => {
  const runs = readFixture('status.json').runs;
  const dd = runs.find((r: any) => r.pipeline === 'dd-alert');
  assert.equal(dd.ticket, null);
  assert.deepEqual(Object.keys(dd.inputs), ['alert_url']);
  assert.equal(dd.attention.kind, 'gate');
  assert.equal(dd.attention.message, 'approve or reject here (no issue to comment on)');
  assert.equal('commentUrl' in dd.attention, false);
  const hotfix = runs.find((r: any) => r.pipeline === 'hotfix');
  assert.equal(hotfix.ticket.number, 21);
  assert.equal(hotfix.status, 'running');
  assert.deepEqual(hotfix.steps.filter((s: any) => s.role === 'core').map((s: any) => s.id), ['intake', 'reproduce', 'fix', 'review', 'deliver']);
});

test('the empty fixture has no runs and no watcher', () =>
  assert.deepEqual(readFixture('empty.json'), { schema: 4, runs: [], watcher: { alive: false, repos: [] } }));

test("status.json's watcher has a failed poll and active runs started by triggers", () => {
  const j = readFixture('status.json');
  assert.deepEqual(j.watcher, {
    alive: true,
    since: '2026-11-21T05:00:00.000Z',
    intervalS: 60,
    repos: [
      { dir: '/home/me/src/percolator', pipelines: ['triage', 'nightly'], polledAt: '2026-11-28T10:14:00.000Z' },
      { dir: '/home/me/src/api', pipelines: null, polledAt: '2026-11-28T10:14:02.000Z', error: 'config.yaml:31: pipelines.fix-ci.triggers.0: set ticket: none' },
    ],
  });
  const active = (pipeline: string) =>
    j.runs.filter((r: any) => r.pipeline === pipeline && r.trigger !== null && !['completed', 'failed'].includes(r.status));
  assert.equal(active('triage').length, 2);
  assert.equal(j.runs.filter((r: any) => r.pipeline === 'triage' && r.trigger !== null && r.status === 'completed').length, 1);
  assert.deepEqual(active('review-pr').map((r: any) => r.trigger.kind), ['dependabot']);
});

test('the fixture has a triage parent with a hotfix child, and a triage run waiting at its pick', () => {
  const j = readFixture('status.json');
  const parent = j.runs.find((r: any) => r.pipeline === 'triage' && r.status === 'completed');
  const child = j.runs.find((r: any) => r.pipeline === 'hotfix');
  assert.equal(child.parent, parent.id);
  assert.deepEqual(parent.children, [{ id: child.id, pipeline: 'hotfix', status: child.status }]);
  const pick = j.runs.find((r: any) => r.pipeline === 'triage' && r.status === 'waiting');
  assert.deepEqual([pick.currentStep, pick.attention.actions, pick.attention.choices], ['pick-pipeline', ['pick', 'reject'], ['hotfix', 'feature']]);
  assert.equal(pick.attention.message, 'pick the pipeline for this ticket (the agent suggests hotfix)');
});

test('the fixture has a fanned-out run with a finished, a running and a pending slice', () => {
  const runs = readFixture('status.json').runs;
  const parent = runs.find((r: any) => r.children.some?.((c: any) => c.slice));
  assert.equal(parent.status, 'running');
  // the parent's graph ends at its fan-out step, which waits for the slices
  assert.equal(parent.steps.at(-1).id, parent.currentStep);
  assert.deepEqual(
    parent.children.map((c: any) => [c.id, c.slice.index, c.status]),
    [1, 2, 3].map((i) => [`${parent.id}-s${i}`, i, ['completed', 'running', 'pending'][i - 1]]),
  );
  for (const c of parent.children) {
    const run = runs.find((r: any) => r.id === c.id);
    if (c.status === 'pending') {
      assert.equal(run, undefined, c.id);
      continue;
    }
    assert.deepEqual([run.parent, run.pipeline, run.status, run.ticket.ref], [parent.id, parent.pipeline, c.status, parent.ticket.ref], c.id);
    // a slice starts with its seed intake, then the fanned stage
    assert.deepEqual(run.steps.slice(0, 2).map((s: any) => s.id), ['intake', parent.currentStep], c.id);
  }
  assert.ok(runs.find((r: any) => r.id === `${parent.id}-s1`).pr.url);
});

test('the pipelines fixture is what perc pipelines --json writes: feature (default), hotfix, dd-alert, spike and pr-review', () => {
  const read = readPipelines(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'pipelines.json'), 'utf8'));
  assert.ok(read.ok, 'readPipelines accepts it');
  const ps: any[] = read.data.pipelines;
  assert.deepEqual(ps.map((p) => p.name), ['feature', 'hotfix', 'dd-alert', 'spike', 'pr-review']);
  assert.deepEqual(ps.map((p) => [p.default, p.ticket]), [[true, 'required'], [false, 'required'], [false, 'none'], [false, 'optional'], [false, 'none']]);
  const ids = (name: string) => ps.find((p) => p.name === name).steps.map((s: any) => s.id);
  assert.deepEqual(ids('feature'), ['intake', 'groom', 'approve-groom', 'plan', 'implement', 'review', 'deliver']);
  assert.deepEqual(ids('hotfix'), ['intake', 'reproduce', 'fix', 'review', 'deliver']);
  assert.deepEqual(ids('dd-alert'), ['intake', 'gather', 'diagnose', 'report']);
  assert.deepEqual(ids('spike'), ['intake', 'research', 'write-up', 'report']);
  const dd = ps.find((p) => p.name === 'dd-alert');
  assert.equal(dd.exit, 'none');
  assert.deepEqual(dd.inputs, [{ name: 'alert_url', required: true, description: 'Datadog alert URL' }]);
  assert.deepEqual(ps[0].loops.map((l: any) => [l.from, l.to]), [['review', 'implement']]);
});

test('the fixture has a finished run that offers run next and one hidden by a live run on its ticket', () => {
  const runs = readFixture('status.json').runs;
  const pipelines = readFixture('pipelines.json').pipelines;
  const of = (prefix: string) => runs.find((r: any) => r.id.startsWith(`${prefix}-`));
  assert.deepEqual(runNextChoices(of('t3'), pipelines, runs), {
    tickets: ['github.com/zidious/percolator#3'],
    pipelines: ['feature', 'hotfix', 'spike'],
  });
  assert.equal(runNextChoices(of('t21-triage'), pipelines, runs), null, 'the hotfix child is live on #21');
  // a ticketless run whose issue exit opened two issues offers them (the picker's ticket is a select)
  const audit = of('audit');
  assert.equal(audit.ticket, null);
  assert.deepEqual(runNextChoices(audit, pipelines, runs)?.tickets, ['github.com/zidious/percolator#31', 'github.com/zidious/percolator#32']);
});

test('the fixture has a findings run with two review slots, both files in its box', () => {
  const t26 = readFixture('status.json').runs.find((r: any) => r.id === 't26-20261125-030000-ab12');
  assert.deepEqual(t26.attention.review.map((r: any) => r.step), ['review.0', 'review.1']);
  assert.equal(t26.attention.asked.items.length, 5);
});

test('the fixture has a paused run with a transcript, and one without', () => {
  const runs = readFixture('status.json').runs;
  const crashed = runs.find((r: any) => r.attention?.transcript !== undefined);
  assert.equal(crashed.attention.message, 'implement paused');
  assert.ok(crashed.attention.detail.includes(crashed.attention.transcript));
  assert.ok(fs.existsSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', crashed.attention.transcript)));
  const t12 = runs.find((r: any) => r.id.startsWith('t12-'));
  assert.equal(t12.attention.message, 'plan paused');
  assert.equal(t12.attention.detail, 'contract: plan finished without outputs/plan.md');
});

test('the fixture has a schedule-trigger run, a completed comment-exit run and a run stalled in intake; every readable run carries trigger and comment', () => {
  const runs = readFixture('status.json').runs.filter((r: any) => r.status !== 'unreadable');
  for (const r of runs) assert.ok('trigger' in r && 'comment' in r, r.id);
  assert.ok(runs.some((r: any) => r.trigger?.kind === 'schedule' && typeof r.trigger.detail === 'string'));
  assert.ok(runs.some((r: any) => r.status === 'completed' && r.pr === null && typeof r.comment?.url === 'string'));
  assert.ok(runs.some((r: any) => r.attention?.kind === 'stalled' && r.currentStep === 'intake' && r.timeline.length === 1));
});

test('the fixtures have a run with a skipped step and a pipeline with two exits', () => {
  const run = readFixture('status.json').runs.find((r: any) => r.pipeline === 'pr-review');
  const post = run.steps.find((s: any) => s.id === 'post');
  assert.deepEqual([post.status, post.when, post.skipReason], ['skipped', 'output reviewers < 2', 'reviewers is 2, needs < 2']);
  assert.equal(run.status, 'completed');
  assert.ok(run.timeline.some((e: any) => e.step === 'post' && e.status === 'skipped'));
  const pl = readFixture('pipelines.json').pipelines.find((p: any) => p.name === 'pr-review');
  assert.deepEqual([pl.exit, pl.exits], ['pr_review', ['pr_review', 'none']]);
  assert.equal(pl.steps.find((s: any) => s.id === 'post').when, 'output reviewers < 2');
  for (const p of readFixture('pipelines.json').pipelines) assert.equal(p.exit, p.exits[0], p.name);
  for (const p of readFixture('pipelines.json').pipelines) {
    assert.equal(p.steps.filter((s: any) => s.exit === true).length, p.exits.length, p.name);
  }
});

test('the config fixture is what perc config show --json writes: five pipelines (a guarded stage, two exits, a router, a fan-out), a core value, a locked ground value, a repo value, a profile block', () => {
  const read = readConfig(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'config.json'), 'utf8'));
  assert.ok(read.ok);
  const j = read.data;
  assert.ok(j.values.some((v) => v.source === 'core' && v.file === null));
  assert.ok(j.values.some((v) => v.source.startsWith('ground:') && v.locked && v.lockedBy === v.source));
  assert.ok(j.values.some((v) => v.source.startsWith('repo:')));
  assert.ok(j.values.some((v) => v.key === 'tracker' && v.pipeline === undefined));
  const keys = new Set(['key', 'value', 'source', 'file', 'line', 'locked', 'lockedBy', 'pipeline', 'help']);
  for (const v of j.values) for (const k of Object.keys(v)) assert.ok(keys.has(k), `${v.key}: ${k}`);
  assert.deepEqual(j.pipelines, ['feature', 'bugfix', 'release-notes', 'triage', 'epic']);
  assert.ok(j.values.some((v) => v.pipeline === 'triage' && v.key === 'pipelines.triage.router' && v.value === true));
  assert.ok(j.values.some((v) => v.pipeline === 'release-notes' && v.key.startsWith('pipelines.release-notes.bindings.') && (v.value as any)?.when !== undefined));
  assert.ok(j.values.some((v) => v.pipeline === 'epic' && v.key === 'pipelines.epic.fan_out'));
});

test('watch-pipelines.json is schema 2 and each listed repo has a pipeline with triggers', () => {
  const listings = readFixture('watch-pipelines.json') as Record<string, unknown>;
  assert.deepEqual(Object.keys(listings), ['/home/me/src/percolator', '/home/me/src/api', '/home/me/src/web']);
  for (const [repo, listing] of Object.entries(listings)) {
    const read = readPipelines(JSON.stringify(listing));
    assert.ok(read.ok, `${repo}: ${read.ok ? '' : read.error}`);
    assert.equal(read.data.repo, repo);
    assert.ok(read.data.pipelines.some((p: any) => p.triggers.length > 0), repo);
  }
});

test('watch-off.json is a status with no watcher and runs started by triggers', () => {
  const j = readFixture('watch-off.json');
  assert.equal(j.schema, 4);
  assert.deepEqual(j.watcher, { alive: false, repos: [] });
  assert.ok(j.runs.some((r: any) => r.trigger !== null && r.pipeline === 'triage'));
});

test("t16's live implement attempt has a session of 8 sub-agents, one running and one at depth 2; its plan attempt had 2", () => {
  const t16 = readFixture('status.json').runs.find((r: any) => r.id === 't16-20261121-040000-1a2b');
  const live = t16.timeline.at(-1);
  assert.deepEqual([live.step, live.attempt, live.status], ['implement', 2, 'running']);
  const subs = live.session.subagents;
  assert.equal(subs.length, 8);
  assert.deepEqual(subs.filter((s: any) => s.status === 'running').map((s: any) => s.id), ['a8b6c3d45f7a9e1a']);
  assert.deepEqual(subs.filter((s: any) => s.depth === 2).map((s: any) => s.id), ['a5e3f0a12c4d6b87']);
  for (const s of subs) assert.equal(s.log, `${live.session.log.replace(/\.jsonl$/, '')}/subagents/agent-${s.id}.jsonl`, s.id);
  const plan = t16.timeline.find((e: any) => e.step === 'plan');
  assert.deepEqual(plan.session.subagents.map((s: any) => s.status), ['done', 'done']);
  assert.equal(plan.endedAt, '2026-11-21T04:04:00.000Z');
});

test('the fixture has a run asking six questions with a file to read, for the two-column overflow (#60)', () => {
  const t60 = readFixture('status.json').runs.find((r: any) => r.id === 't60-20261130-040000-6a6a');
  assert.ok(t60, 't60-20261130-040000-6a6a is missing');
  assert.equal(t60.status, 'paused');
  assert.equal(t60.attention.kind, 'questions');
  assert.deepEqual(t60.attention.actions, ['answer']);
  assert.equal(t60.attention.asked.items.length, 6);
  assert.equal(t60.attention.review.length, 1);
  assert.ok(fs.existsSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', t60.attention.review[0].path)));
});

test('the fixture has a gate asking to tick findings back, a forward gate with replies, a cap with an [agree] item, questions with recommendations and a plain gate with show', () => {
  const runs = readFixture('status.json').runs;
  const fixtures = path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures');
  const of = (prefix: string) => runs.find((r: any) => r.id.startsWith(`${prefix}-`));

  const gate = of('t96');
  assert.deepEqual([gate.attention.kind, gate.attention.actions, gate.attention.asked.ticked, gate.attention.asked.backTo], ['gate-findings', ['answer', 'reject'], 'back', 'plan']);
  assert.deepEqual(cardTabs(gate).map((t: any) => t.label), ['Concerns · 4', 'plan.md', 'risks.md']);
  assert.deepEqual(gate.attention.asked.items.map((i: any) => [i.tag ?? null, i.ticked]), [['agree', true], [null, true], ['disagree', false], ['owner', false]]);
  assert.ok(gate.timeline.some((e: any) => e.step === 'approve-plan' && e.decision?.decision === 'fix' && e.decision.ticked === 2));
  assert.deepEqual(cardButtons(gate, null).map((b: any) => b.label), ['Send 2 back to plan', 'Approve as is', 'Reject…']);

  const fwd = of('pr-feedback');
  assert.equal(fwd.pipeline, 'pr-feedback');
  assert.deepEqual([fwd.attention.asked.ticked, fwd.attention.asked.noted, fwd.attention.asked.backTo], ['forward', 'back', 'triage']);
  assert.equal(cardButtons(fwd, null)[0].label, 'Apply 2', 'no note yet: the ticked items go on');
  assert.equal(cardTabs(fwd)[0].label, 'Feedback · 3');
  const [a, b, bot] = fwd.attention.asked.items;
  assert.deepEqual([a.author, a.link, a.location, a.reply.post], ['reviewer-a', 'https://github.com/Zidious/percolator/pull/101#discussion_r1001', 'src/tracker/gh.ts:42', true]);
  assert.equal(b.reply.text, b.reply.declined, 'an unticked item shows its declined reply');
  assert.deepEqual([bot.link, bot.reply.post], [undefined, false], 'a bot item has no comment to reply on');

  const cap = of('t97');
  assert.equal(cap.attention.kind, 'findings');
  assert.equal(cap.attention.asked.items[0].tag, 'agree');
  assert.equal(cardTabs(cap)[0].label, 'Findings · 3');

  const q = of('t98');
  assert.equal(q.attention.kind, 'questions');
  assert.deepEqual(q.attention.asked.items.map((i: any) => i.recommendation !== undefined), [true, true, false]);
  assert.equal(cardButtons(q, null)[0].disabled, undefined, 'Agree to all recommended is on');

  const plain = of('t100');
  assert.deepEqual([plain.attention.kind, plain.attention.asked.items], ['gate', []]);
  assert.deepEqual(cardTabs(plain).map((t: any) => t.label), ['groomed_ticket.md', 'risks.md']);
  assert.deepEqual(cardButtons(plain, null).map((b: any) => b.action), ['approve', 'reject']);

  // every raw tab points at a file that exists, or is marked missing and has no file (R18)
  for (const r of runs.filter((r: any) => r.attention?.asked)) {
    for (const t of r.attention.asked.tabs) {
      if (t.missing) assert.equal('file' in t, false, `${r.id} ${t.path}`);
      else assert.ok(fs.existsSync(path.resolve(fixtures, t.file)), `${r.id} ${t.file}`);
    }
  }
});

test('every ask in every fixture follows the status contract (src/run/status-json.ts)', () => {
  const dir = path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures');
  const only = (o: object, keys: string[], where: string) => {
    for (const k of Object.keys(o)) assert.ok(keys.includes(k), `${where}: unexpected key ${k}`);
  };
  const str = (v: unknown, where: string) => assert.equal(typeof v, 'string', where);
  let seen = 0;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    for (const r of Array.isArray(j.runs) ? j.runs : []) {
      const asked = r.attention?.asked;
      if (asked === undefined) continue;
      seen++;
      const at = `${f} ${r.id}`;
      only(asked, ['step', 'stage', 'attempt', 'items', 'tabs', 'ticked', 'noted', 'backTo'], at);
      str(asked.step, `${at} step`);
      assert.equal(typeof asked.attempt, 'number', `${at} attempt`);
      assert.ok(Array.isArray(asked.items) && Array.isArray(asked.tabs), at);
      if (asked.stage !== undefined) str(asked.stage, `${at} stage`);
      if (asked.ticked !== undefined || asked.noted !== undefined || asked.backTo !== undefined) assert.equal(r.attention.kind, 'gate-findings', `${at}: ticked/noted/backTo only on gate-findings`);
      if (asked.noted !== undefined) assert.ok(asked.ticked === 'forward' && ['back', 'forward'].includes(asked.noted), `${at} noted only with ticked: forward`);
      if (asked.ticked !== undefined) assert.ok(['back', 'forward'].includes(asked.ticked), `${at} ticked`);
      if (asked.backTo !== undefined) str(asked.backTo, `${at} backTo`);
      asked.items.forEach((it: any, i: number) => {
        const w = `${at} item ${i + 1}`;
        only(it, ['text', 'label', 'tag', 'recommendation', 'ticked', 'author', 'link', 'location', 'reply'], w);
        str(it.text, `${w} text`);
        str(it.label, `${w} label`);
        if (it.tag !== undefined) assert.ok(['agree', 'disagree', 'owner'].includes(it.tag), `${w} tag`);
        for (const k of ['recommendation', 'author', 'link', 'location']) if (it[k] !== undefined) str(it[k], `${w} ${k}`);
        if (it.ticked !== undefined) assert.equal(typeof it.ticked, 'boolean', `${w} ticked`);
        if (it.reply !== undefined) {
          only(it.reply, ['fixed', 'declined', 'text', 'post'], `${w} reply`);
          assert.equal(typeof it.reply.post, 'boolean', `${w} reply.post`);
          for (const k of ['fixed', 'declined', 'text']) if (it.reply[k] !== undefined) str(it.reply[k], `${w} reply.${k}`);
        }
      });
      asked.tabs.forEach((t: any, i: number) => {
        const w = `${at} tab ${i + 1}`;
        only(t, ['label', 'path', 'file', 'missing'], w);
        str(t.label, `${w} label`);
        str(t.path, `${w} path`);
        if (t.missing === true) assert.equal('file' in t, false, `${w}: a missing tab has no file`);
        else {
          assert.equal(t.missing, undefined, `${w} missing`);
          str(t.file, `${w} file`);
        }
      });
    }
  }
  assert.ok(seen >= 8, 'asks were checked');
});

test("the config fixture's exit help lists every exit kind", () => {
  const text = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'herdr', 'fixtures', 'config.json'), 'utf8');
  const helps = [...text.matchAll(/"help": "How the pipeline ends: ([^;]*);/g)].map((m) => m[1]);
  assert.ok(helps.length > 0);
  for (const h of helps) assert.equal(h, EXIT_KINDS.join(', '));
});

test('the config fixture declares approve-groom in the profile, not core', () => {
  const entry = readFixture('config.json').values.find((e: any) => e.key === 'nodes.approve-groom');
  assert.ok(entry, 'the fixture has an approve-groom node');
  assert.equal(entry.source, 'profile:work');
  assert.equal(entry.locked, false);
});

test('the stack fixture has an opened stack with a restack run on a PR, and a stack still building its layers', () => {
  const fx = readFixture('stack.json');
  assert.equal(fx.schema, 4);
  const stacks = fx.runs.filter((r: any) => r.stack !== null && r.stack !== undefined);
  assert.equal(stacks.length, 2);
  const [opened, building] = stacks;
  // opened: under the exit stage, PR 1 can merge, PR 2's restack runs and is listed
  assert.equal(opened.stack.anchorStage, 'deliver');
  assert.ok(opened.steps.some((s: any) => s.id === 'stack-open' && s.stage === 'deliver'));
  assert.deepEqual(opened.stack.prs.map((p: any) => [p.k, p.state, p.number, p.ready, p.restackDue]), [[1, 'ready', 11, true, false], [2, 'draft', 12, false, true], [3, 'draft', 13, false, false]]);
  const restack = fx.runs.find((r: any) => r.id === opened.stack.prs[1].run);
  assert.equal(restack.pipeline, 'stack-restack');
  assert.equal(restack.inputs.pr, opened.stack.prs[1].url);
  assert.deepEqual(opened.stack.pending.map((e: any) => [e.event, e.number]), [['updated', 12]]);
  // building: under the stage that wrote the layers, each with its checks, none opened
  assert.equal(building.stack.anchorStage, 'plan');
  assert.ok(building.steps.some((s: any) => s.id === 'stack-init' && s.stage === 'plan'));
  assert.deepEqual(building.stack.prs.map((p: any) => [p.state, p.number, p.checks]), [['local', null, 'pass'], ['local', null, 'fail'], ['local', null, null]]);
  for (const r of fx.runs) for (const c of r.children ?? []) assert.equal(c.part, undefined, r.id);
});
