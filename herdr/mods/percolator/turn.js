// What sits under the selected run's active stop (the agent card, or the box saying what the run needs from you) and
// the lower half under the pipeline: how a finished run ended, and the history fold.

import { div } from 'gpui-kit';
import { v_flex, h_flex, Input, Textarea } from 'gpui-base';
import { agents, terminals } from 'herdr';
import {
  activeBox,
  agentAddress,
  ACTIONS,
  ATTENTION,
  agentCard,
  agentNote,
  agentTone,
  ago,
  askOf,
  attentionTag,
  boxActions,
  boxAsks,
  boxDriver,
  boxFiles,
  fileUrl,
  historyLabel,
  inputRows,
  outcomeOf,
  programInitial,
  reasonParts,
  subagentBox,
  textTone,
  timelineRows,
} from './model.js';
import { stopStrip } from './pipeline.js';
import { button, inlineReader, link, own, scrollY } from './ui.js';

/** A tick box and its label, a click toggles it (`on`). */
function tick(t, id, on, label, onClick, disabled) {
  return own(
    h_flex()
      .id(id)
      .gap(8)
      .items_start()
      .text_size(12)
      .text_color(disabled ? t.dim : t.foreground)
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click(onClick))
      .child(div().flex_none().text_color(on ? t.working : t.muted).child(on ? '☑' : '☐'))
      .child(div().flex_1().min_w(0).child(label)),
  );
}

/** The form of a run asking questions (a field and an N/A tick each) or about findings (a tick each, all off to start). */
function askForm(p, t, r) {
  const ask = askOf(r);
  const form = ask && p.asks?.[ask.key];
  if (!form) return div();
  const busy = Boolean(p.busy);
  const toggle = (list, i) => (_e, cx) => {
    list[i] = !list[i];
    p.actError = null;
    cx.notify();
  };
  if (ask.kind !== 'questions') {
    return v_flex()
      .flex_none()
      .gap(6)
      .children(ask.items.map((it, i) => tick(t, `finding-${it.n}`, form.ticks[i], `${it.n}. ${it.label}`, toggle(form.ticks, i), busy)));
  }
  return v_flex()
    .flex_none()
    .gap(10)
    .children(
      ask.items.map((it, i) =>
        v_flex()
          .gap(4)
          .child(div().text_size(12).text_color(t.foreground).child(`${it.n}. ${it.text}`))
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(
                own(
                  div()
                    .flex_1()
                    .min_w(0)
                    .px(8)
                    .py(4)
                    .rounded(6)
                    .border(1)
                    .border_color(t.border)
                    .bg(t.surface)
                    .text_size(12)
                    .text_color(form.na[i] ? t.dim : t.foreground)
                    .when(form.na[i], (el) => el.opacity(0.5))
                    .child(Input.new(form.inputs[i]).w_full().disabled(form.na[i])),
                ),
              )
              .child(div().flex_none().child(tick(t, `na-${it.n}`, form.na[i], 'N/A', toggle(form.na, i), busy))),
          ),
      ),
    );
}

const tag = (label, c) =>
  div().flex_none().px(6).py(1).rounded(4).text_size(10).font_semibold().border(1).border_color(c).text_color(c).child(label);


/** The run history's rows, newest first. */
function historyList(p, t, r) {
  const rows = timelineRows(r, Date.now());
  // the run's inputs sit at the bottom, the oldest end of a history listed newest first
  const inputs = inputRows(r);
  return v_flex()
    .py(4)
    .children([
      ...(rows.length === 0 ? [div().px(12).py(3).text_size(11.5).text_color(t.muted).child('Nothing has run yet.')] : []),
      ...[...rows, ...inputs].map((x) =>
            h_flex()
              .px(12)
              .py(3)
              .gap(10)
              .text_size(11.5)
              .child(div().w(10).flex_none().text_color(t[textTone(x.tone)]).child(x.mark))
              .child(div().w(130).flex_none().truncate().text_color(t.foreground).child(x.step))
              .child(div().w(60).flex_none().text_color(t.muted).child(x.round))
              .child(div().w(90).flex_none().text_color(t[textTone(x.tone)]).child(x.status))
              .child(div().w(50).flex_none().text_color(t.muted).child(x.started))
              .child(div().w(50).flex_none().text_color(t.muted).child(x.took))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_color(t.muted)
                  .when(Boolean(x.title), (el) => el.tooltip(x.title))
                  .child(x.note),
              )
              .when(Boolean(x.subagents && x.log), (el) =>
                el.child(
                  own(
                    div()
                      .id(`history-log-${x.key}`)
                      .flex_none()
                      .text_color(t.muted)
                      .cursor_pointer()
                      .hover((s) => s.text_color(t.foreground))
                      .on_click((_e, cx) => p.openLog(x.log, cx))
                      .tooltip(x.log)
                      .child(x.subagents),
                  ),
                ),
              ),
          ),
    ]);
}

/** "History ▸ N attempts" under the pipeline, closed by default; open, the run history in a box that scrolls past 200px. */
export function historyFold(p, t, r) {
  const open = p.historyOpen;
  return v_flex()
    .flex_none()
    .gap(6)
    .pt(8)
    .border_t(1)
    .border_color(t.border)
    .child(
      own(
        h_flex()
          .id('history-toggle')
          .gap(6)
          .items_center()
          .cursor_pointer()
          .text_size(11.5)
          .text_color(t.muted)
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => {
            p.historyOpen = !p.historyOpen;
            cx.notify();
          })
          .child(historyLabel(r, open)),
      ),
    )
    .when(open, (el) =>
      el.child(
        own(
          v_flex()
            .id('history-frame')
            .flex_none()
            .max_h(200)
            .rounded(6)
            .bg(t.background)
            .border(1)
            .border_color(t.border)
            .child(scrollY('history', historyList(p, t, r))),
        ),
      ),
    );
}

function rejectBox(p, t) {
  return v_flex()
    .flex_none()
    .gap(6)
    .child(
      own(
        div()
          .w_full()
          .h(76)
          .px(10)
          .py(6)
          .rounded(6)
          .border(1)
          .border_color(t.blocked)
          .bg(t.surface)
          .text_size(12)
          .text_color(t.foreground)
          .child(Textarea.new(p.feedback).w_full().h_full()),
      ),
    )
    .child(
      h_flex()
        .flex_wrap()
        .gap(8)
        .items_center()
        .child(button(t, 'reject-send', 'Send', 'no', (_e, cx) => p.sendReject(cx), { busy: p.busy === 'reject', disabled: Boolean(p.busy) }))
        .child(button(t, 'reject-cancel', 'Cancel', '', (_e, cx) => p.cancelReject(cx), { disabled: Boolean(p.busy) }))
        .child(div().text_size(11).text_color(p.rejectError ? t.blocked : t.muted).child(p.rejectError ?? 'Ctrl+Enter sends · Esc cancels')),
    );
}

/** `el` with the error of the last action, or what fixtures mode would have done. */
function said(p, t, el) {
  return el
    .when(Boolean(p.actError), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(p.actError)))
    .when(Boolean(p.said), (el) => el.child(div().text_size(11).text_color(t.accent).child(p.said)));
}

/** The agent working the active stop: its program, Herdr's status for it, its terminal; a click opens the terminal.
 *  Dim and inert while the terminal is not live. Under the stop (`narrow`) the link says just Open ↗. */
function agentBox(p, t, card, narrow) {
  const on = Boolean(card.address);
  return own(
    h_flex()
      .id('agent-card')
      .mt(2)
      .mb(8)
      .px(9)
      .py(6)
      .gap(8)
      .items_center()
      .rounded(7)
      .bg(t.background)
      .border(1)
      .border_color(on ? t.working : t.border)
      .text_size(11.5)
      .text_color(on ? t.foreground : t.dim)
      .when(on, (el) =>
        el
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            p.openAgent();
            cx.notify();
          }),
      )
      .child(
        div()
          .flex_none()
          .size(18)
          .rounded(4)
          .bg(t.raised)
          .flex()
          .items_center()
          .justify_center()
          .text_size(10)
          .font_semibold()
          .child(programInitial(card.program)),
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .child(
            h_flex()
              .min_w(0)
              .gap(4)
              .child(div().flex_none().child(`${card.program} ·`))
              .child(div().min_w(0).truncate().text_color(t[agentTone(card.status)]).child(card.status)),
          )
          .child(div().min_w(0).truncate().text_size(10.5).text_color(t.muted).child(card.since ? `${card.name} · ${card.since}` : card.name)),
      )
      .child(div().flex_none().font_semibold().text_color(on ? t.working : t.dim).child(narrow ? 'Open ↗' : 'Open terminal ↗')),
  );
}

/** The live attempt's sub-agents under its agent card: the label and its session log, then a row each (its mark, its
 *  name indented by depth, its time); a click on a row opens it, `<n> earlier ▾` unfolds the rest and `Show fewer ▴` folds them back. Nothing without any. */
function subagentList(p, t, r) {
  const box = subagentBox(r, Date.now(), p.subagentsOpen);
  if (!box) return null;
  const rows = box.rows.map((x) =>
    own(
      h_flex()
        .id(`subagent-${x.id}`)
        .gap(6)
        .items_center()
        .min_w(0)
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => p.openSubagent(r.id, x.id, cx))
        .child(div().w(10).flex_none().text_color(t[textTone(x.tone)]).child(x.mark))
        .child(div().flex_1().min_w(0).pl(Math.max(0, x.depth - 1) * 12).truncate().text_color(t.foreground).child(x.name))
        .when(x.time !== '', (el) => el.child(div().flex_none().text_color(t.muted).child(x.time))),
    ),
  );
  return v_flex()
    .flex_none()
    .mb(8)
    .px(9)
    .py(6)
    .gap(3)
    .rounded(7)
    .bg(t.background)
    .border(1)
    .border_color(t.border)
    .text_size(10.5)
    .text_color(t.muted)
    .child(
      h_flex()
        .gap(8)
        .items_center()
        .child(div().flex_1().min_w(0).truncate().child(box.label))
        .child(
          own(
            div()
              .id('subagents-log')
              .flex_none()
              .font_semibold()
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => p.openLog(box.log, cx))
              .tooltip(box.log)
              .child('Session log ↗'),
          ),
        ),
    )
    .when(box.earlier > 0, (el) =>
      el.child(
        own(
          div()
            .id('subagents-earlier')
            .cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => {
              p.subagentsOpen = !p.subagentsOpen;
              cx.notify();
            })
            .child(`${box.earlier} earlier ▾`),
        ),
      ),
    )
    .children(rows)
    .when(box.fold !== null, (el) =>
      el.child(
        own(
          div()
            .id('subagents-fewer')
            .cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => {
              p.subagentsOpen = false;
              cx.notify();
            })
            .child(box.fold),
        ),
      ),
    );
}

/** The box of a run that needs you: the tag, the message and its age, the detail, the file to review, the buttons.
 *  It is as tall as its content: its reader scrolls past half the area, so the buttons sit right under the file. In
 *  the right column of two (`fill`) it also shrinks to the height left and its body (all between the title and the
 *  buttons) scrolls, so the title and the buttons stay in view. */
function attentionBox(p, t, r, kind, narrow, fill = false) {
  const a = r.attention;
  const acts = boxActions(r);
  const card = agentCard(r, terminals(), agents(), Date.now());
  const live = Boolean(agentAddress(r, terminals()));
  const drv = boxDriver(r);
  const buttons = h_flex()
    .flex_none()
    .flex_wrap()
    .gap(8)
    .items_center()
    .children(
      // pick is one button per pipeline the gate may pick
      acts.flatMap((x) =>
        x === 'pick'
          ? (a.choices ?? []).map((name) =>
              button(t, `pick-${name}`, `Run ${name}`, 'ok', (_e, cx) => p.act('pick', cx, name), {
                busy: p.busy === 'pick',
                disabled: Boolean(p.busy),
              }),
            )
          : x === 'answer'
            ? [
                button(t, 'act-answer', ACTIONS.answer.label, ACTIONS.answer.style, (_e, cx) => p.submitAnswer(cx), {
                  busy: p.busy === 'answer',
                  disabled: Boolean(p.busy),
                }),
              ]
            : [
              button(t, `act-${x}`, ACTIONS[x]?.label ?? x, ACTIONS[x]?.style ?? '', (_e, cx) => p.act(x, cx), {
                busy: p.busy === x,
                disabled: Boolean(p.busy) && p.busy !== x,
              }),
            ],
      ),
    )
    .when(Boolean(a.commentUrl), (el) => el.child(button(t, 'github', 'GitHub ↗', '', (_e, cx) => cx.open_url(a.commentUrl))))
    .when(live, (el) => el.child(button(t, 'open-terminal', 'Open terminal ↗', '', () => p.openAgent())))
    .when(Boolean(drv), (el) => el.child(button(t, 'box-driver', drv.label, '', () => p.peekDriver())));
  const files = boxFiles(r); // more than one: a tab per file above the reader
  const why = reasonParts(a.detail, a.transcript); // a saved agent screen in the detail: drawn as a link
  const head = [
    // narrow: the tag and the age on a line of their own, so the message wraps at its words, not inside them
    h_flex()
      .flex_none()
      .gap(8)
      .items_center()
      .child(tag(attentionTag(kind), t.blocked))
      .when(!narrow, (el) => el.child(div().flex_1().min_w(0).text_size(12.5).font_semibold().child(a.message)))
      .when(narrow, (el) => el.child(div().flex_1()))
      .child(div().flex_none().text_size(11).text_color(t.muted).child(`${ago(a.since, Date.now())} ago`)),
    narrow && div().text_size(12.5).font_semibold().child(a.message),
  ].filter(Boolean);
  const body = [
    Boolean(a.detail) && !why && div().text_size(11.5).text_color(t.muted).child(a.detail),
    Boolean(why) &&
      v_flex()
        .gap(4)
        .text_size(11.5)
        .text_color(t.muted)
        .when(why.before.trim() !== '', (el) => el.child(div().child(why.before.trimEnd())))
        .child(
          h_flex()
            .flex_wrap()
            .gap(4)
            .items_center()
            .child(link(t, 'transcript', 'transcript.txt ↗', (_e, cx) => cx.open_url(fileUrl(p.resolve(a.transcript)))).tooltip(a.transcript))
            .when(why.after.trim() !== '', (el) => el.child(div().min_w(0).child(why.after.replace(/^[,;]\s*/, '').trim()))),
        ),
    Boolean(card) &&
      h_flex()
        .gap(4)
        .text_size(11)
        .text_color(t.muted)
        .child(div().flex_none().child(`${card.program} ·`))
        .child(div().flex_none().text_color(t[agentTone(card.status)]).child(card.status))
        .child(div().min_w(0).truncate().child(`· ${card.name}`)),
    files.length > 1 &&
      h_flex()
        .flex_none()
        .flex_wrap()
        .gap(8)
        .children(
          files.map((f, i) =>
            link(t, `box-tab-${i}`, f.label, (_e, cx) => {
              p.pickBoxFile(f.path, cx);
              cx.notify();
            }).when(p.boxFile === p.resolve(f.path), (el) => el.text_color(t.accent)),
          ),
        ),
    Boolean(p.boxFile) && inlineReader(p, t, p.boxFile, 'box-reader'),
    ATTENTION[kind]?.asks === true && askForm(p, t, r),
  ].filter(Boolean);
  const foot = [
    (acts.length > 0 || Boolean(a.commentUrl) || live || Boolean(drv)) && buttons,
    p.rejecting && rejectBox(p, t),
  ].filter(Boolean);
  const box = v_flex()
    .id('attention-box')
    .when(fill, (el) => el.flex_shrink_1().min_h(0))
    .when(!fill, (el) => el.flex_none())
    .mt(2)
    .mb(8)
    .px(9)
    .py(8)
    .gap(8)
    .rounded(7)
    .bg(t.background)
    .border(1)
    .border_color(t.blocked)
    .children(head)
    .when(!fill, (el) => el.children(body))
    .when(fill && body.length > 0, (el) => el.child(scrollY('box-body', v_flex().gap(8).children(body))))
    .children(foot);
  return said(p, t, box);
}

/** What shows under the active stop (main.js hands it to the pipeline as `p.activeSlot`), or at the top of the right
 *  column of two. */
export function activeSlot(p, t, r, narrow, fill = false) {
  const kind = activeBox(r);
  if (kind === null) return div();
  if (kind === 'agent') {
    const card = agentCard(r, terminals(), agents(), Date.now());
    const subs = subagentList(p, t, r);
    const head = card ? agentBox(p, t, card, narrow) : div().mt(2).mb(8).text_size(11).text_color(t.muted).child(agentNote(card));
    return subs ? v_flex().flex_none().child(head).child(subs) : head;
  }
  return attentionBox(p, t, r, kind, narrow, fill);
}

/** How a run with nothing under its active stop stands: delivered, routed, done, unreadable, or its status. */
function outcome(t, r) {
  if (r.status === 'completed') {
    const o = outcomeOf(r);
    return h_flex()
      .gap(8)
      .items_center()
      .child(tag(o.tag, t.done))
      .when(Boolean(o.url), (el) => el.child(link(t, 'outcome-link', o.text, (_e, cx) => cx.open_url(o.url)).tooltip(o.url)))
      .when(!o.url && o.text !== '', (el) => el.child(div().min_w(0).truncate().text_size(12.5).child(o.text)));
  }
  if (r.status === 'unreadable') {
    return h_flex().gap(8).items_center().child(tag('UNREADABLE', t.muted)).child(div().min_w(0).text_size(12.5).truncate().child(r.error));
  }
  return h_flex().gap(8).items_center().child(tag(r.status.toUpperCase(), t.muted));
}

/** The lower half (one column) or the right column's body (two, `fill`): the parts detailParts puts there (the active
 *  box, how a finished run ended, the picked stop's strip), then the history fold. */
export function turn(p, t, r, narrow, side, fill = false) {
  const part = (x) => (x === 'box' ? activeSlot(p, t, r, narrow, fill) : x === 'outcome' ? outcome(t, r) : stopStrip(p, t, r, fill));
  const body = v_flex()
    .when(fill, (el) => el.flex_1().min_h(0))
    .when(!fill, (el) => el.flex_none())
    .px(16)
    .pt(8)
    .pb(12)
    .gap(10)
    .children(side.map(part));
  return (boxAsks(r) ? body : said(p, t, body)).child(historyFold(p, t, r));
}
