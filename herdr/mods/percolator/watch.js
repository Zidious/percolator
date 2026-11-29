// The Watch tab: the watcher's state with Start or Stop, the Restart to apply banner, then each offered repo whose
// pipelines have triggers, with its tick, its last poll and, per pipeline, its tick, its triggers in plain words and
// the active runs they started. watchtab.js holds its state and handlers; model.js its pure logic. Drawing only.

import { div } from 'gpui-kit';
import { h_flex, v_flex } from 'gpui-base';
import { startLabel, tickCount, watchBanner } from './model.js';
import { button, link, own } from './ui.js';

const MARK = { on: '✓', part: '■', off: '' };

/** A tick box: ✓, ■ or empty. */
const tickBox = (t, id, state, onClick) =>
  own(
    div()
      .id(id)
      .flex_none()
      .size(14)
      .rounded(3)
      .border(1)
      .border_color(state === 'off' ? t.border : t.accent)
      .flex()
      .items_center()
      .justify_center()
      .text_size(9)
      .text_color(t.accent)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(MARK[state]),
  );

const muted = (t, text) => div().flex_none().text_size(11).text_color(t.muted).child(text);
const errorLine = (t, text) => div().min_w(0).truncate().text_size(11).text_color(t.blocked).tooltip(text).child(text);

function headerRow(w, t, state, rows, ticks) {
  const p = w.panel;
  const n = tickCount(rows, ticks);
  const busy = (kind, label) => (w.busy === kind ? '…' : label);
  const btn =
    state.button === 'start'
      ? button(t, 'watch-start', busy('start', startLabel(n)), 'ok', (_e, cx) => w.start(cx), { disabled: n === 0 || Boolean(w.busy) })
      : state.button === 'stop'
        ? button(t, 'watch-stop', busy('stop', '■ Stop'), 'no', (_e, cx) => w.stop(cx), { disabled: Boolean(w.busy) })
        : null;
  return h_flex()
    .flex_wrap()
    .gap(8)
    .items_center()
    .child(div().flex_none().text_size(12).font_semibold().text_color(state.state === 'watching' ? t.done : t.foreground).child(state.line))
    .when(Boolean(btn), (el) => el.child(btn))
    .child(link(t, 'watch-refresh', 'Refresh', (_e, cx) => w.list(cx)));
}

function banner(w, t, b) {
  if (!b.changes && b.fresh.length === 0) return null;
  return v_flex()
    .flex_none()
    .gap(4)
    .px(10)
    .py(6)
    .rounded(6)
    .bg(t.raised)
    .border(1)
    .border_color(t.accent)
    .when(Boolean(b.changes), (el) => el.child(div().text_size(11.5).child(b.changes)))
    .children(b.fresh.map((line) => div().text_size(11.5).text_color(t.muted).child(line)))
    // a restart applies changed ticks only: the new-repo note alone asks for a tick first
    .when(Boolean(b.changes), (el) =>
      el.child(h_flex().child(button(t, 'watch-restart', w.busy === 'restart' ? '…' : 'Restart to apply', 'ok', (_e, cx) => w.restart(cx), { disabled: Boolean(w.busy) }))),
    );
}

function pipelineRow(w, t, row, p, ri, pi) {
  const id = `watch-${ri}-${pi}`;
  const dimmed = !p.ticked && !p.watched && p.note === 'not watched';
  return v_flex()
    .flex_none()
    .pl(22)
    .gap(2)
    .when(dimmed, (el) => el.opacity(0.55))
    .child(
      h_flex()
        .gap(6)
        .items_center()
        .min_w(0)
        .child(tickBox(t, `${id}-tick`, p.ticked ? 'on' : 'off', (_e, cx) => w.toggle(row.repo, p.name, cx)))
        .child(div().flex_none().text_size(11.5).text_color(t.accent).child(p.name))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).tooltip(p.triggers.join(' · ')).child(p.triggers.join(' · ')))
        .when(p.note !== '', (el) => el.child(muted(t, p.note === 'not watched' ? 'not watched' : `· ${p.note}`))),
    )
    .when(p.error !== null, (el) => el.child(div().pl(20).child(errorLine(t, p.error))))
    .when(p.runs !== null, (el) =>
      el.child(
        v_flex()
          .pl(20)
          .gap(1)
          .when(p.runs.length === 0, (el) => el.child(div().text_size(11).italic().text_color(t.muted).child('no active runs')))
          .children(
            p.runs.map((r, k) =>
              own(
                h_flex()
                  .id(`${id}-run-${k}`)
                  .gap(6)
                  .items_center()
                  .px(4)
                  .rounded(4)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => w.openRun(r.id, cx))
                  .child(div().flex_none().size(6).rounded(3).bg(r.needs ? t.blocked : t.working))
                  .child(div().min_w(0).truncate().text_size(11).child(r.text)),
              ),
            ),
          ),
      ),
    );
}

function repoRow(w, t, row, ri) {
  const poll = row.poll;
  const tone = poll?.endsWith('· ok') ? t.done : poll?.endsWith('· failed') ? t.blocked : t.muted;
  return v_flex()
    .flex_none()
    .gap(3)
    .pt(6)
    .when(poll === 'not watched', (el) => el.opacity(0.7))
    .child(
      h_flex()
        .gap(6)
        .items_center()
        .min_w(0)
        .child(tickBox(t, `watch-${ri}-tick`, row.tick, (_e, cx) => w.toggle(row.repo, null, cx)))
        .child(div().flex_none().text_size(12).font_semibold().tooltip(row.repo).child(row.name))
        .when(poll !== null, (el) => el.child(div().flex_none().text_size(11).text_color(tone).child(poll))),
    )
    .when(row.under !== '', (el) => el.child(div().pl(20).min_w(0).truncate().text_size(10.5).text_color(t.muted).child(row.under)))
    .when(row.pollError !== null, (el) => el.child(div().pl(20).child(errorLine(t, row.pollError))))
    .when(row.error !== null && row.error !== row.pollError, (el) => el.child(div().pl(20).child(errorLine(t, row.error))))
    .children(row.pipelines.map((p, pi) => pipelineRow(w, t, row, p, ri, pi)));
}

/** The Watch tab (`p`: the panel), filling the area under the title bar. */
export function watchView(p, t, _narrow) {
  const w = p.watch;
  const state = p.watcher ?? { state: 'off', label: 'Not watching', line: 'Not watching', button: 'start' };
  const rows = w.rows();
  const ticks = w.ticks();
  const b = watchBanner(rows, w.watcher(), w.mem().baseline);
  const loading = Object.values(w.lists).some((l) => l === 'loading');
  return v_flex()
    .m(10)
    .gap(6)
    .child(headerRow(w, t, state, rows, ticks))
    .when(Boolean(banner(w, t, b)), (el) => el.child(banner(w, t, b)))
    .when(state.state !== 'watching', (el) => el.child(muted(t, 'Start watches what is ticked:')))
    .when(rows.length === 0, (el) =>
      el.child(muted(t, loading ? 'Listing the pipelines…' : 'No repo with triggers yet: add a trigger to a pipeline, or add a folder')),
    )
    .children(rows.map((row, ri) => repoRow(w, t, row, ri)))
    .child(h_flex().pt(6).child(link(t, 'watch-add', '+ Add folder…', (_e, cx) => w.addFolder(cx))))
    .when(Boolean(w.error), (el) => el.child(errorLine(t, w.error)));
}
