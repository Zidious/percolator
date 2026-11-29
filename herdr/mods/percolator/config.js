// The Config tab: the effective config of a repo's profile as `perc config show --json` gives it, read only. A row of
// repo chips, one of profiles (or a Profile field before any view lists them), one of pipelines and Reload; then the
// layers and each pipeline's settings, stages, nodes, rules and mappings, then the profile's, each value with its
// source chip, its lock and Open file ↗. configtab.js holds its state and handlers; model.js its pure logic.

import { div } from 'gpui-kit';
import { Input, h_flex, v_flex } from 'gpui-base';
import { configGroups, repoChoices, sameRepo, sourceChip } from './model.js';
import { link, own } from './ui.js';

/** A pickable chip: the picked one is outlined in the accent colour. */
const pick = (t, id, label, on, onClick, tip = null) =>
  own(
    div()
      .id(id)
      .flex_none()
      .px(8)
      .py(2)
      .rounded(10)
      .border(1)
      .border_color(on ? t.accent : t.border)
      .text_size(11)
      .text_color(on ? t.foreground : t.muted)
      .when(on, (el) => el.bg(t.background))
      .cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_click(onClick)
      .child(label),
  );

const tag = (t, text, tone) =>
  div().flex_none().px(5).rounded(4).bg(t.raised).border(1).border_color(t.border).text_size(10).text_color(tone ?? t.muted).child(text);

const rowOf = (t, label, children) =>
  h_flex()
    .flex_wrap()
    .gap(6)
    .items_center()
    .child(div().flex_none().w(52).text_size(11).text_color(t.muted).child(label))
    .children(children);

function pickers(c, t, repos) {
  const view = c.view;
  const all = c.repo && !repos.some((r) => sameRepo(r.repo, c.repo)) ? [{ repo: c.repo, open: false }, ...repos] : repos;
  const repoChips = repoChoices(all).map((r, i) =>
    pick(t, `cfg-repo-${i}`, r.name, sameRepo(r.repo, c.repo), (_e, cx) => c.pickRepo(r.repo, cx), r.repo),
  );
  const profiles = view?.profiles ?? [];
  const profileChips =
    profiles.length > 0
      ? [
          pick(t, 'cfg-profile-auto', 'auto', c.profile === null, (_e, cx) => c.pickProfile(null, cx), 'The profile that matches the repo'),
          ...profiles.map((n, i) => pick(t, `cfg-profile-${i}`, n, c.profile === n, (_e, cx) => c.pickProfile(n, cx))),
        ]
      : c.profileInput
        ? [own(div().w(180).px(8).py(2).rounded(6).border(1).border_color(t.border).bg(t.surface).text_size(11.5).child(Input.new(c.profileInput).w_full()))]
        : [];
  const pipelineChips = [
    pick(t, 'cfg-pipe-all', 'All', c.pipeline === null, (_e, cx) => c.pickPipeline(null, cx)),
    ...c.names.map((n, i) => pick(t, `cfg-pipe-${i}`, n === view?.default ? `${n} (default)` : n, c.pipeline === n, (_e, cx) => c.pickPipeline(n, cx))),
  ];
  return v_flex()
    .flex_none()
    .gap(6)
    .child(rowOf(t, 'Repo', repoChips.length > 0 ? repoChips : [div().text_size(11).text_color(t.muted).child('No repo yet')]))
    .child(rowOf(t, 'Profile', profileChips))
    .child(rowOf(t, 'Pipeline', pipelineChips))
    .child(
      h_flex()
        .gap(8)
        .items_center()
        .child(link(t, 'cfg-reload', 'Reload', (_e, cx) => c.reload(cx)))
        .when(c.loading, (el) => el.child(div().text_size(11).text_color(t.muted).child('Loading…')))
        .when(Boolean(view), (el) =>
          el.child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(`profile ${view.profile} · ${view.configFile}`)),
        ),
    );
}

// under 320 the link is its arrow alone, so a row keeps room for its summary
const openLink = (c, t, id, file, tip, fold) => link(t, id, fold ? '↗' : 'Open file ↗', (_e, cx) => c.openFile(file, cx)).tooltip(tip);

function layers(c, t, view, { narrow, fold }) {
  return v_flex()
    .flex_none()
    .gap(2)
    .child(div().pt(4).text_size(11.5).font_semibold().child('Layers'))
    .children(
      view.layers.map((l, i) =>
        h_flex()
          .gap(8)
          .items_center()
          .min_w(0)
          .child(tag(t, sourceChip(l.source)))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(narrow ? '' : l.source))
          .when(l.file !== null, (el) => el.child(openLink(c, t, `cfg-layer-${i}`, l.file, l.file, fold))),
      ),
    );
}

function valueRow(c, t, row, id, { narrow, fold }) {
  return h_flex()
    .id(id)
    .gap(8)
    .items_center()
    .min_w(0)
    .py(2)
    .child(div().flex_none().w(narrow ? 90 : 160).truncate().text_size(11.5).font_semibold().tooltip(row.key).child(row.label))
    .child(div().flex_1().min_w(0).truncate().font_family('monospace').text_size(11).text_color(t.muted).tooltip(row.summary).child(row.summary))
    .child(tag(t, row.chip))
    .when(row.locked, (el) => el.child(div().flex_none().tooltip(row.lockTip).child(tag(t, 'locked', t.blocked))))
    .when(row.file !== null, (el) => el.child(openLink(c, t, `${id}-open`, row.file, row.place, fold)));
}

function groups(c, t, view, at) {
  return configGroups(view).map((g, gi) =>
    v_flex()
      .flex_none()
      .gap(2)
      .pt(8)
      .child(div().text_size(12.5).font_semibold().child(g.title))
      .children(
        g.sections.map((s, si) =>
          v_flex()
            .flex_none()
            .pl(8)
            .child(div().pt(4).text_size(11).text_color(t.muted).child(s.title))
            .children(s.rows.map((row, ri) => valueRow(c, t, row, `cfg-${gi}-${si}-${ri}`, at))),
        ),
      ),
  );
}

/** The Config tab (`c`: the panel's ConfigTab), filling the area under the title bar; `at`: the panel's shape
 *  ({ narrow, fold }); `repos`: startRepos's items. */
export function configView(c, t, at, repos) {
  const view = c.view;
  return v_flex()
    .m(10)
    .gap(6)
    .child(pickers(c, t, repos))
    .when(Boolean(c.error), (el) =>
      el.child(
        div().flex_none().px(10).py(5).rounded(6).bg(t.raised).border(1).border_color(t.border).text_size(11.5).text_color(t.blocked).truncate().tooltip(c.error).child(c.error),
      ),
    )
    .when(!view && !c.error, (el) => el.child(div().text_size(12).text_color(t.muted).child(c.loading ? 'Loading the config…' : '')))
    .when(Boolean(view), (el) => el.child(layers(c, t, view, at)).children(groups(c, t, view, at)));
}
