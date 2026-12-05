// What sits under the selected run's active stop (the agent card, or the box saying what the run needs from you) and
// the lower half under the pipeline: how a finished run ended, and the history fold.

import { div } from 'gpui-kit';
import { v_flex, h_flex, Input, Textarea, TextView } from 'gpui-base';
import { agents, terminals } from 'herdr';
import {
  activeBox,
  agentAddress,
  ACTIONS,
  agentCard,
  agentNote,
  agentTone,
  ago,
  askOf,
  cardButtons,
  cardItems,
  cardTabs,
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

/** A card's text field (the panel's InputState for it, `p.cardField`), boxed; `dim` greys it out. */
function field(t, id, state, { dim = false, multi = false } = {}) {
  return own(
    div()
      .id(id)
      .w_full()
      .min_w(0)
      .px(8)
      .py(4)
      .rounded(6)
      .border(1)
      .border_color(t.border)
      .bg(t.surface)
      .text_size(12)
      .text_color(dim ? t.dim : t.foreground)
      .when(dim, (el) => el.opacity(0.5))
      .child(multi ? Textarea.new(state).w_full() : Input.new(state).w_full().disabled(dim)),
  );
}

/** One item of the asking tab (cardItems): `n. label` (a click expands it), its full text when expanded; a finding with
 *  its tick, tag, `@author · location` and comment link, its note field while noted or being noted (else + note), and a
 *  PR item's reply with its Post reply tick; a question with its recommendation, answer field and N/A. The item under
 *  the cursor is outlined while the card has focus. */
function cardItem(p, t, c, x, i, busy, key) {
  const at = c.focused && c.cursor === i;
  const head = own(
    h_flex()
      .id(`card-label-${x.n}`)
      .flex_1()
      .min_w(0)
      .gap(6)
      .items_start()
      .cursor_pointer()
      .hover((s) => s.opacity(0.85))
      .on_click((_e, cx) => p.cardExpand(i, cx))
      .child(div().flex_none().text_color(t.muted).child(x.expanded ? '▾' : '▸'))
      .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(`${x.n}. ${x.label}`)),
  );
  const text = x.expanded && div().id(`card-text-${x.n}`).pl(18).text_size(12).child(TextView.markdown(`card-md-${key}-${x.n}`, x.text));
  const row = v_flex()
    .id(`card-item-${x.n}`)
    .gap(4)
    .px(6)
    .py(4)
    .rounded(6)
    .border(1)
    .border_color(at ? t.accent : t.background);
  if (!('ticked' in x)) {
    return row
      .child(head)
      .when(Boolean(text), (el) => el.child(text))
      .when(x.recommendation !== undefined, (el) => el.child(div().pl(18).text_size(11).text_color(t.muted).child(`Recommended: ${x.recommendation}`)))
      .child(
        h_flex()
          .pl(18)
          .gap(8)
          .items_center()
          .child(div().flex_1().min_w(0).child(field(t, `card-input-${x.n}`, p.cardField('input', i), { dim: x.na })))
          .child(div().flex_none().child(tick(t, `card-na-${x.n}`, x.na, 'N/A', (_e, cx) => p.cardNa(i, cx), busy))),
      );
  }
  const noting = c.noting === i || x.note !== '';
  return row
    .child(
      h_flex()
        .gap(8)
        .items_start()
        .child(
          own(
            div()
              .id(`card-tick-${x.n}`)
              .flex_none()
              .text_size(12)
              .text_color(x.ticked ? t.working : t.muted)
              .when(!busy, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => p.cardTick(i, cx)))
              .child(x.ticked ? '☑' : '☐'),
          ),
        )
        .child(head)
        .when(x.tag !== null, (el) => el.child(tag(x.tag.label, t[x.tag.tone])))
        .when(!noting, (el) => el.child(link(t, `card-note-${x.n}`, '+ note', (_e, cx) => p.cardNote(i, cx), { disabled: busy }))),
    )
    .when(x.meta !== '' || x.link !== undefined, (el) =>
      el.child(
        h_flex()
          .pl(36)
          .gap(8)
          .items_center()
          .text_size(11)
          .text_color(t.muted)
          .when(x.meta !== '', (el) => el.child(div().min_w(0).truncate().child(x.meta)))
          .when(x.link !== undefined, (el) => el.child(link(t, `card-link-${x.n}`, 'Comment ↗', (_e, cx) => cx.open_url(x.link)).tooltip(x.link))),
      ),
    )
    .when(Boolean(text), (el) => el.child(text))
    .when(noting, (el) => el.child(div().id(`card-note-field-${x.n}`).pl(36).child(field(t, `card-note-input-${x.n}`, p.cardField('note', i)))))
    .when(x.reply !== null, (el) =>
      el.child(
        v_flex()
          .id(`card-reply-${x.n}`)
          .pl(36)
          .gap(4)
          .child(field(t, `card-reply-input-${x.n}`, p.cardField('reply', i), { dim: !x.reply.post, multi: true }))
          .child(
            tick(t, `card-post-${x.n}`, x.reply.post, 'Post reply', (_e, cx) => p.cardPost(i, cx), busy || !x.reply.switchable),
          ),
      ),
    );
}

/** A raw tab's body: the file it names (its text unchanged, in the inline reader), or `<path> — not written`. */
function rawTab(p, t, tab) {
  if (tab.missing) return div().text_size(11.5).text_color(t.muted).child(`${tab.key} — not written`);
  return inlineReader(p, t, p.resolve(tab.file), 'card-reader');
}

/** The card that answers what the run asks (cardTabs): its tabs, the shown one's body (the items, or a raw file), with
 *  its state from the panel (`p.cardOf(r)`: { form, tab, cursor, noting, focused }); a click on it gives it focus. Null
 *  when the run has no card or the panel has no state for it yet. */
function askCard(p, t, r, fill = false) {
  const tabs = cardTabs(r);
  const c = tabs.length > 0 ? p.cardOf(r) : null;
  if (!c) return null;
  const shown = tabs.find((x) => x.key === c.tab) ?? tabs[0];
  const busy = Boolean(p.busy);
  const ask = askOf(r);
  const strip = h_flex()
    .flex_none()
    .flex_wrap()
    .gap(8)
    .children(
      tabs.map((x) =>
        link(t, `card-tab-${x.key}`, x.label, (_e, cx) => p.cardTab(x.key, cx)).when(x.key === shown.key, (el) => el.text_color(t.accent)),
      ),
    );
  const items = shown.key === 'ask' && ask && c.form;
  const body = items
    ? v_flex().when(!fill, (el) => el.flex_none()).gap(4).children(cardItems(ask, c.form).map((x, i) => cardItem(p, t, c, x, i, busy, ask.key)))
    : shown.key === 'ask'
      ? div()
      : rawTab(p, t, shown);
  // two columns (`fill`): the items (or the file) scroll under the tabs, so the buttons below stay in view; the cursor's
  // item is scrolled into view through p.cardScroll (its direct children are the items)
  const scrolled = fill && scrollY('card-body', items ? body : v_flex().child(body), p.cardScroll ?? null);
  return own(
    v_flex()
      .id('card')
      .when(fill, (el) => el.flex_shrink_1().min_h(0))
      .when(!fill, (el) => el.flex_none())
      .gap(8)
      .on_click((_e, cx) => p.cardFocus(cx))
      .child(strip)
      .child(scrolled || body),
  );
}

/** The card's buttons (cardButtons): each hands the panel its entry (`p.cardPress`). */
function cardButtonsRow(p, t, r) {
  const c = p.cardOf(r);
  const style = (b) => (b.action === 'reject' ? 'no' : b.none || b.action === 'agree-all' ? '' : 'ok');
  return cardButtons(r, c?.form ?? null).map((b) =>
    button(t, `card-btn-${b.action}${b.none ? '-none' : ''}`, b.label, style(b), (_e, cx) => p.cardPress(b, cx), {
      busy: p.busy === b.action && !b.none,
      disabled: Boolean(p.busy) || Boolean(b.disabled),
    }),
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
  const asking = askCard(p, t, r, fill); // the card, when the run has one: its buttons stand for the attention's
  const buttons = h_flex()
    .flex_none()
    .flex_wrap()
    .gap(8)
    .items_center()
    .children(
      // the card's buttons, else the attention's: pick is one button per pipeline the gate may pick
      asking ? cardButtonsRow(p, t, r) : acts.flatMap((x) =>
        x === 'pick'
          ? (a.choices ?? []).map((name) =>
              button(t, `pick-${name}`, `Run ${name}`, 'ok', (_e, cx) => p.act('pick', cx, name), {
                busy: p.busy === 'pick',
                disabled: Boolean(p.busy),
              }),
            )
          : x === 'answer'
            ? [] // only the card answers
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
    !asking &&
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
    !asking && Boolean(p.boxFile) && inlineReader(p, t, p.boxFile, 'box-reader'),
    !fill && asking, // in two columns the card scrolls its own items, below the body
  ].filter(Boolean);
  const foot = [
    (Boolean(asking) || acts.length > 0 || Boolean(a.commentUrl) || live || Boolean(drv)) && buttons,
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
    .when(fill && Boolean(asking), (el) => el.child(asking))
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
