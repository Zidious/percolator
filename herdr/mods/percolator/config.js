// The Config tab: one pipeline of a repo's profile as `perc config show --json` gives it, read only, drawn as a flow.
// A breadcrumb `repo › profile › pipeline ↻` (each a menu), the description, the What you changed | Everything toggle
// and the settings pills; then the stages on a rail like the run view's, each dot in the colour of the layer that set
// it, hooks on a branch where they run and the exit tail as a branch of exits; a clicked row opens its value, where it
// was set and Open ↗. Then the folded sections and the legend of layer colours. configtab.js holds its state and
// handlers; model.js its pure logic (configFlow).

import { div } from 'gpui-kit';
import { Collapsible, Input, Popover, h_flex, v_flex } from 'gpui-base';
import { configFlow, repoChoices, repoName, sameRepo } from './model.js';
import { link, own } from './ui.js';

// sizes copied from pipeline.js (its spine and stage stops), so the two rails look alike
const SPINE = 24;
const STOP = 16; // a stage's dot
const NODE = 10; // a hook's dot
const RING = 3; // a stage stop's ring (border 1 + padding 2) around its dot
const TOP = 2; // a stage row's dot sits this far down, level with its name
const AT = TOP + RING + STOP / 2; // the centre of a stage row's dot

/** A piece of the spine in its column: from the top or `y` down to `y` or the bottom (null: that end). */
const vline = (t, from, to) =>
  div()
    .absolute()
    .left(SPINE / 2 - 1)
    .w(2)
    .bg(t.border)
    .when(from === null, (el) => el.top_0())
    .when(from !== null, (el) => el.top(from))
    .when(to === null, (el) => el.bottom_0())
    .when(to !== null, (el) => el.h(to));

/** The spine column of item `i` of `n`, its line meeting the dot at `y` (a stage row's, or the middle). */
function spine(t, i, n, y, stop = null) {
  const mid = y ?? '50%';
  return div()
    .flex_none()
    .w(SPINE)
    .relative()
    .flex()
    .flex_col()
    .items_center()
    .when(y !== null, (el) => el.pt(TOP))
    .when(y === null, (el) => el.justify_center())
    .when(n > 1 && i === 0, (el) => el.child(vline(t, mid, null)))
    .when(n > 1 && i === n - 1, (el) => el.child(vline(t, null, mid)))
    .when(i > 0 && i < n - 1, (el) => el.child(vline(t, null, null)))
    .when(Boolean(stop), (el) => el.child(stop));
}

/** The spine under item `i`, through an opened row's details. */
const through = (t, i, n) => div().flex_none().w(SPINE).relative().when(i < n - 1, (el) => el.child(vline(t, null, null)));

const gate = (row) => row.who === 'Approval gate';

/** A dot in the row's layer colour: filled, or a ring when a guard may skip it. */
const dot = (t, row, size, square = false) =>
  div()
    .flex_none()
    .size(size)
    .rounded(square ? 2 : size / 2)
    .border(2)
    .border_color(t[row.color])
    .bg(row.hollow ? t.surface : t[row.color]);

const lockTag = (t, row) =>
  div()
    .flex_none()
    .px(4)
    .rounded(4)
    .border(1)
    .border_color(t.blocked)
    .text_size(9.5)
    .text_color(t.blocked)
    .tooltip(row.lockTip)
    .child('locked');

const small = (t, text, tip = null) => div().min_w(0).truncate().text_size(10.5).text_color(t.muted).when(Boolean(tip), (el) => el.tooltip(tip)).child(text);

/** A row's opened details: its key, its value, where it was set and Open ↗ (the only place that opens a file). */
function details(c, t, row) {
  const lines = row.yaml === '' ? ['not bound'] : row.yaml.split('\n');
  return v_flex()
    .flex_1()
    .min_w(0)
    .my(2)
    .p(8)
    .gap(1)
    .rounded(8)
    .border(1)
    .border_color(t.accent)
    .bg(t.raised)
    .child(div().truncate().font_family('monospace').text_size(10.5).text_color(t.muted).child(row.key))
    .children(lines.map((l) => div().truncate().font_family('monospace').text_size(10.5).text_color(t.foreground).child(l)))
    .child(
      h_flex()
        .pt(5)
        .gap(6)
        .items_center()
        .min_w(0)
        .child(dot(t, { ...row, hollow: false }, 8))
        .child(small(t, row.place ? `set in ${row.chip} · ${row.place}` : `set in ${row.chip}`, row.place))
        .when(row.file !== null, (el) =>
          el.child(div().flex_1()).child(link(t, `cfg-open-${row.key}`, 'Open ↗', (_e, cx) => c.openFile(row.file, cx)).tooltip(row.file)),
        ),
    );
}

/** A clickable row's body: opens (or closes) its details. */
const clickable = (c, t, row, el) =>
  own(
    el
      .id(`cfg-row-${row.key}`)
      .rounded(6)
      .cursor_pointer()
      .when(c.expanded === row.key, (e) => e.bg(t.raised))
      .hover((s) => s.bg(t.raised))
      .on_click((_e, cx) => c.expand(row.key, cx)),
  );

function stageStop(c, t, row) {
  // the ring around the opened stage; always there, so opening does not move the row
  return div()
    .flex_none()
    .p(2)
    .rounded(12)
    .border(1)
    .border_color(c.expanded === row.key ? t.foreground : t.surface)
    .child(dot(t, row, STOP));
}

function stageBody(c, t, row, at) {
  const body = v_flex()
    .flex_1()
    .min_w(0)
    .pl(8)
    .pr(6)
    .pt(TOP + 1)
    .pb(6)
    .child(
      h_flex()
        .gap(6)
        .items_center()
        .min_w(0)
        .child(div().flex_none().text_size(11.5).font_semibold().text_color(t.foreground).child(row.name.toUpperCase()))
        .when(row.locked, (el) => el.child(lockTag(t, row))),
    )
    .when(row.who !== '', (el) => el.child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).tooltip(row.who).child(row.who)))
    .when(Boolean(row.detail) && !at.fold, (el) => el.child(small(t, row.detail, row.detail)))
    .when(Boolean(row.when), (el) => el.child(small(t, row.when)))
    .when(Boolean(row.note), (el) => el.child(small(t, row.note)));
  return clickable(c, t, row, body);
}

/** A hook or an exit: a branch off the spine to its dot, then its words on one line. */
function branchBody(c, t, row, at, exit) {
  const body = h_flex()
    .flex_1()
    .min_w(0)
    .py(3)
    .pr(6)
    .items_center()
    .child(div().flex_none().ml(-SPINE / 2).w(exit ? 16 : 20).h(2).bg(t.border))
    .child(dot(t, row, exit ? 12 : NODE, gate(row)))
    .when(!exit, (el) => el.child(div().flex_none().ml(7).font_family('monospace').text_size(11).text_color(t.muted).child(row.name)))
    .child(
      div()
        .min_w(0)
        .ml(exit ? 7 : 6)
        .truncate()
        .text_size(exit ? 11.5 : 10.5)
        .text_color(exit ? t.foreground : t.muted)
        .tooltip(exit ? `${row.name}: ${row.who}` : row.who)
        .child(row.who),
    )
    .when(Boolean(row.when), (el) => el.child(div().flex_none().ml(6).text_size(10.5).text_color(t.muted).child(row.when)))
    .when(Boolean(row.detail) && !at.fold && !exit, (el) => el.child(div().min_w(0).ml(6).truncate().text_size(10.5).text_color(t.dim).tooltip(row.detail).child(row.detail)))
    .when(row.locked, (el) => el.child(div().flex_none().ml(6).child(lockTag(t, row))));
  return clickable(c, t, row, body);
}

/** The heading of the exit tail, where the spine forks into the exits. */
const forkBody = (t) =>
  h_flex()
    .flex_1()
    .min_w(0)
    .py(4)
    .items_center()
    .child(div().flex_none().ml(-SPINE / 2 - 4).size(8).rounded(2).bg(t.muted))
    .child(div().min_w(0).ml(9).truncate().text_size(10.5).font_semibold().text_color(t.muted).child('ENDS WITH ONE OF (first that matches)'));

/** The flow's items in rail order: start hooks, each stage between its before and after hooks, the exits, end hooks. */
function railItems(flow) {
  const hooks = (rows) => rows.map((row) => ({ kind: 'hook', row }));
  const items = [...hooks(flow.start)];
  for (const s of flow.stages) items.push(...hooks(s.before), { kind: 'stage', row: s }, ...hooks(s.after));
  if (flow.exits.length > 0) {
    items.push({ kind: 'fork', row: null });
    for (const e of flow.exits) items.push(...hooks(e.before), { kind: 'exit', row: e }, ...hooks(e.after));
  }
  items.push(...hooks(flow.end));
  return items;
}

function rail(c, t, flow, at) {
  const items = railItems(flow);
  const n = items.length;
  return v_flex()
    .flex_none()
    .children(
      items.flatMap((it, i) => {
        const line =
          it.kind === 'stage'
            ? h_flex().items_stretch().child(spine(t, i, n, AT, stageStop(c, t, it.row))).child(stageBody(c, t, it.row, at))
            : it.kind === 'fork'
              ? h_flex().items_stretch().child(spine(t, i, n, null)).child(forkBody(t))
              : h_flex().items_stretch().child(spine(t, i, n, null)).child(branchBody(c, t, it.row, at, it.kind === 'exit'));
        if (it.row === null || c.expanded !== it.row.key) return [line];
        return [line, h_flex().items_stretch().child(through(t, i, n)).child(div().flex_1().min_w(0).pl(it.kind === 'stage' ? 8 : 16).child(details(c, t, it.row)))];
      }),
    );
}

/** A folded section: `title (n)`, closed until clicked; rows as `name · who` with a colour edge. */
function fold(c, t, f, fi, at) {
  const open = c.isOpen(f.title);
  const rows = v_flex()
    .pl(10)
    .pb(4)
    .gap(1)
    .children(
      f.rows.flatMap((row, ri) => {
        const line = own(
          h_flex()
            .id(`cfg-fold-${fi}-${ri}`)
            .gap(8)
            .items_center()
            .min_w(0)
            .py(2)
            .pl(7)
            .pr(6)
            .border_l(3)
            .border_color(t[row.color])
            .rounded(2)
            .cursor_pointer()
            .when(c.expanded === row.key, (e) => e.bg(t.raised))
            .hover((s) => s.bg(t.raised))
            .on_click((_e, cx) => c.expand(row.key, cx))
            .child(div().flex_none().w(at.narrow ? 80 : 120).truncate().text_size(11.5).font_semibold().tooltip(row.key).child(row.name))
            .child(div().flex_1().min_w(0).truncate().font_family('monospace').text_size(10.5).text_color(t.muted).tooltip(row.who).child(row.who))
            .when(row.locked, (el) => el.child(lockTag(t, row))),
        );
        return c.expanded === row.key ? [line, h_flex().pl(10).child(details(c, t, row))] : [line];
      }),
    );
  return Collapsible.new()
    .open(open)
    .child(
      own(
        h_flex()
          .id(`cfg-fold-${fi}`)
          .gap(6)
          .items_center()
          .py(3)
          .cursor_pointer()
          .text_size(11.5)
          .text_color(open ? t.foreground : t.muted)
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => c.toggleFold(f.title, cx))
          .child(div().flex_none().w(10).child(open ? '▾' : '▸'))
          .child(`${f.title} (${f.rows.length})`),
      ),
    )
    .content(rows);
}

/** One dot and short name per layer; a layer with a file opens it. */
function legend(c, t, flow) {
  return h_flex()
    .flex_wrap()
    .gap(10)
    .items_center()
    .pt(8)
    .children(
      flow.legend.map((l, i) =>
        h_flex()
          .id(`cfg-layer-${i}`)
          .flex_none()
          .gap(4)
          .items_center()
          .text_size(10.5)
          .text_color(t.muted)
          .child(div().flex_none().size(8).rounded(4).bg(t[l.color]))
          .child(l.chip)
          .when(l.file !== null, (el) =>
            own(el.cursor_pointer().hover((s) => s.text_color(t.foreground)).tooltip(`Open ${l.file} ↗`).on_click((_e, cx) => c.openFile(l.file, cx))),
          ),
      ),
    );
}

/** A breadcrumb segment: `label ▾`, opening a menu of `items` ({ label, on, pick }). */
function crumb(c, t, name, label, items, at) {
  const trigger = h_flex()
    .id(`cfg-crumb-${name}`)
    .min_w(0)
    .when(at.fold, (el) => el.max_w(60))
    .gap(4)
    .items_center()
    .px(8)
    .py(2)
    .rounded(6)
    .bg(c.menu === name ? t.selected : t.raised)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .child(div().min_w(0).truncate().text_size(12).text_color(t.foreground).child(label))
    .child(div().flex_none().text_size(9).text_color(t.muted).child('▾'));
  const menu = v_flex()
    .min_w(140)
    .max_w(320)
    .p(4)
    .gap(1)
    .rounded(8)
    .border(1)
    .border_color(t.border)
    .bg(t.popover)
    .children(
      items.map((it, i) =>
        own(
          div()
            .id(`cfg-${name}-${i}`)
            .px(8)
            .py(3)
            .rounded(4)
            .truncate()
            .text_size(12)
            .text_color(it.on ? t.accent : t.foreground)
            .when(it.on, (el) => el.font_semibold())
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .when(Boolean(it.tip), (el) => el.tooltip(it.tip))
            .on_click((_e, cx) => it.pick(cx))
            .child(it.label),
        ),
      ),
    );
  // the Popover owns the press on its trigger: no own() here, which would stop it
  return Popover.new(`cfg-menu-${name}`)
    .open(c.menu === name)
    .on_open_change((open, cx) => c.setMenu(name, open, cx))
    .trigger(trigger)
    .content(menu);
}

const sep = (t) => div().flex_none().text_size(12).text_color(t.muted).child('›');

function breadcrumb(c, t, repos, at) {
  const view = c.view;
  const all = c.repo && !repos.some((r) => sameRepo(r.repo, c.repo)) ? [{ repo: c.repo, open: false }, ...repos] : repos;
  const repoItems = repoChoices(all).map((r) => ({ label: r.name, tip: r.repo, on: sameRepo(r.repo, c.repo), pick: (cx) => c.pickRepo(r.repo, cx) }));
  const profiles = view?.profiles ?? [];
  const profileCrumb =
    profiles.length > 0
      ? crumb(
          c,
          t,
          'profile',
          c.profile ?? view.profile,
          [
            { label: 'auto', tip: 'The profile that matches the repo', on: c.profile === null, pick: (cx) => c.pickProfile(null, cx) },
            ...profiles.map((n) => ({ label: n, on: c.profile === n, pick: (cx) => c.pickProfile(n, cx) })),
          ],
          at,
        )
      : c.profileInput
        ? own(div().w(at.fold ? 110 : 170).px(8).py(1).rounded(6).border(1).border_color(t.border).bg(t.surface).text_size(11.5).child(Input.new(c.profileInput).w_full()))
        : div().text_size(12).text_color(t.muted).child(view?.profile ?? 'auto');
  const shown = c.shown();
  const pipelineItems = (view?.pipelines ?? []).map((n) => ({
    label: n === view.default ? `${n} (default)` : n,
    on: n === shown,
    pick: (cx) => c.pickPipeline(n, cx),
  }));
  return h_flex()
    .flex_none()
    .gap(5)
    .items_center()
    .min_w(0)
    .pb(8)
    .border_b(1)
    .border_color(t.border)
    .child(repoItems.length > 0 || c.repo ? crumb(c, t, 'repo', c.repo ? repoName(c.repo) : 'Pick a repo', repoItems, at) : div().text_size(11).text_color(t.muted).child('No repo yet'))
    .child(sep(t))
    .child(profileCrumb)
    .when(pipelineItems.length > 0, (el) => el.child(sep(t)).child(crumb(c, t, 'pipeline', shown, pipelineItems, at)))
    .child(div().flex_1())
    .when(c.loading, (el) => el.child(div().flex_none().text_size(11).text_color(t.muted).child('Loading…')))
    .child(link(t, 'cfg-reload', '↻', (_e, cx) => c.reload(cx)).tooltip('Reload'));
}

/** What you changed | Everything. */
function toggle(c, t) {
  const side = (id, label, on, pick) =>
    own(
      div()
        .id(id)
        .px(8)
        .py(2)
        .text_size(11)
        .text_color(on ? t.foreground : t.muted)
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => pick(cx)))
        .child(label),
    );
  return h_flex()
    .flex_none()
    .rounded(6)
    .border(1)
    .border_color(t.border)
    .overflow_hidden()
    .child(side('cfg-changed', 'What you changed', c.changedOnly, (cx) => c.toggleChanged(cx)))
    .child(side('cfg-everything', 'Everything', !c.changedOnly, (cx) => c.toggleChanged(cx)));
}

const pill = (t, p) =>
  h_flex()
    .flex_none()
    .gap(5)
    .items_center()
    .px(8)
    .py(2)
    .rounded(6)
    .bg(t.raised)
    .text_size(11)
    .tooltip(p.key)
    .child(div().flex_none().size(6).rounded(3).bg(t[p.color]))
    .child(p.text);

function flowView(c, t, flow, at) {
  return v_flex()
    .flex_none()
    .gap(8)
    .when(flow.description !== null, (el) => el.child(div().text_size(11.5).text_color(t.muted).child(flow.description)))
    .child(
      h_flex()
        .flex_wrap()
        .gap(6)
        .items_center()
        .child(toggle(c, t))
        .children(flow.pills.map((p) => pill(t, p))),
    )
    .child(rail(c, t, flow, at))
    .when(flow.folds.length > 0, (el) =>
      el.child(
        v_flex()
          .flex_none()
          .pt(6)
          .border_t(1)
          .border_color(t.border)
          .children(flow.folds.map((f, fi) => fold(c, t, f, fi, at))),
      ),
    )
    .child(legend(c, t, flow));
}

/** The Config tab (`c`: the panel's ConfigTab), filling the area under the title bar; `at`: the panel's shape
 *  ({ narrow, fold }); `repos`: startRepos's items. */
export function configView(c, t, at, repos) {
  const view = c.view;
  const pipeline = c.shown();
  return v_flex()
    .m(10)
    .gap(8)
    .child(breadcrumb(c, t, repos, at))
    .when(Boolean(c.error), (el) =>
      el.child(
        div().flex_none().px(10).py(5).rounded(6).bg(t.raised).border(1).border_color(t.border).text_size(11.5).text_color(t.blocked).truncate().tooltip(c.error).child(c.error),
      ),
    )
    .when(!view && !c.error, (el) => el.child(div().text_size(12).text_color(t.muted).child(c.loading ? 'Loading the config…' : '')))
    .when(Boolean(view) && pipeline === null, (el) => el.child(div().text_size(12).text_color(t.muted).child('This profile has no pipelines')))
    .when(Boolean(view) && pipeline !== null, (el) => el.child(flowView(c, t, configFlow(view, pipeline, { changedOnly: c.changedOnly }), at)));
}
