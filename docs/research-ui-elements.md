# Research: Telegram interactive elements (what can a bot offer the user?)

Status: research only — no implementation yet. Written after
`docs/research-topics.md` (private-chat topics were evaluated and skipped).
Scope: **which interactive surfaces exist in the Bot API, how each one is
laid out, and which one fixes "lists are centered and hard to read"** for
the session list / "which session am I in" problem.

## The problem this solves in this repo

Today the session list is an **inline keyboard**: one button per session,
`${statusGlyph} ${truncate(title, 30)} — ${details}` (bridge.ts:1138),
10 per page (bridge.ts:1122-1177). Inline keyboard rows are **centered** in
the client and their labels are centered inside the button, so the list
reads as a stack of centered fragments rather than a scannable column.
This doc answers: what else can the bot draw?

## The alignment fact (the crux)

Everything in the Bot API is left-aligned **except inline keyboards**:

| Surface | Layout | Alignment |
|---|---|---|
| Message text (regular) | text bubble | left |
| Message text (rich, 10.1+) | structured blocks | left; **table cells carry explicit `align`** |
| Reply keyboard | replaces the composer | left, buttons sized to content |
| Inline keyboard | under the message | **centered rows, centered labels** |
| Draft (`sendMessageDraft`) | in the composer | left |
| HTML widget (10.4) | embedded HTML/CSS | arbitrary |
| Mini App | full-screen web app | arbitrary |

=> Inline keyboards are fine for **≤3 short actions** and wrong for
**anything list-shaped**. Everything list-shaped should live in the
message body.

## Catalogue of interactive elements

### 1. Rich messages — `sendRichMessage` (Bot API 10.1, 2026-06-11)

The newest and, for this problem, the most relevant surface. "Highly
structured text" — clients render blocks natively.

*Blocks* (`InputRichBlock*`): headings, paragraphs, dividers, **lists**
(`<ul>`/`<ol>`/task lists, `InputRichBlockList`), **tables**
(`InputRichBlockTable`: `is_bordered`, `is_striped`, `is_compact`,
`caption`, colspan/rowspan, and per-cell `align: "left"|"center"|"right"`),
preformatted/code blocks, block & pull quotations, **collapsible details
blocks**, anchors/in-document links, footnotes, LaTeX, media blocks
(photo/video/audio/doc) with captions, collages, slideshows, maps.

*Buttons inside the message flow*:
- `RichBlockButtons` (`<tg-button-row>`) — a row of buttons rendered **in
  the message body**, with its own `align` ("left"/"center"/"right").
- `RichTextButton` (`<tg-button>`) — a button **inline inside a text
  block**, so a list item can carry its own action.
- `RichMessageButton` — the button object: `callback_data`, `url`,
  `web_app`, `login_url`, `copy_text`, `switch_inline_query(_current_chat)`,
  `disabled`, `style` ("danger"/"success"/"primary"/"link"),
  `icon_custom_emoji_id`.

*Input modes*: `InputRichMessage` accepts **exactly one** of `html`,
`markdown` (GitHub-flavored: tables with `:---` alignment specifiers, task
lists, headings, footnotes), or `blocks`. Markdown mode is the cheapest
path for us.

*Limits*: 32 768 chars, 500 blocks, 16 nesting levels, 50 media, 20
columns — **an order of magnitude more than the 4096 of a regular
message**. A 20-session list with a button per row is ~1.5 k chars in a
single message: **paging is not needed**, and never needed for the
session list.

*Editing*: `editMessageText` accepts `rich_message` → a rich message can
be edited in place (usable as a live status card). This also means the
session list can be a **single message that is edited as sessions
change** instead of one message per page.

*Tables*: `<table bordered striped compact>`, per-cell `align`
("left"/"center"/"right") and `valign`, `colspan`/`rowspan`, `<caption>`.
Markdown mode expresses the same as GFM: `|:---|---:|` = left/right
column alignment.

*Buttons*: `<tg-button type="callback_data" data="...">` inline in text,
`<tg-button-row align="left|center|right">` for a row of buttons.
`RichBlockTableCell.text` is a `RichText`, which may be a
`RichTextButton` → a **button inside a table cell** is representable in
the blocks API (verify rendering live).

*Task lists*: `- [ ]` / `- [x]` in markdown, `<input type="checkbox">`
in HTML. The checkbox state is **bot-owned** (the bot sends `is_checked`);
a *clickable* checkbox has to be a `<tg-button type="callback_data">`
whose label is `☑`/`☐`, with the bot re-editing the message.

*Drafts*: `sendRichMessageDraft` streams a partial rich message into the
composer as a 30-second preview; finalize with `sendRichMessage`.

*Already in the stack*: `@grammyjs/types@5.0.0` ships the rich types and
`sendRichMessage`/`sendRichMessageDraft`; `grammy@1.46.0` exposes
`ctx.api.sendRichMessage`, `ctx.replyWithRichMessage`,
`ctx.replyWithRichMessageDraft`. **No dependency upgrade.**

### 2. Inline keyboards — `InlineKeyboardMarkup` (the current UI)

`InlineKeyboardButton`: `callback_data` (1-64 bytes), `url`,
`web_app` (private chats only), `login_url`, `copy_text`, `switch_inline_query`,
`switch_inline_query_current_chat`, `switch_inline_query_chosen_chat`,
`callback_game`, `pay`, `disabled`, `style`, `icon_custom_emoji_id`.
Centered. Keep for short action rows only.

### 3. Reply keyboards — `ReplyKeyboardMarkup`

Replaces the user's keyboard. `resize_keyboard: true` (buttons sized to
their content), `one_time_keyboard: true` (hidden after one tap),
`is_persistent`, `input_field_placeholder`, `selective`, `force_reply`.
`KeyboardButton` is **text-only for callbacks** — pressing a button sends
its label as a normal message, so the bridge needs a label→action map;
special buttons exist for `request_users`, `request_chat`,
`request_contact`, `request_location`, `request_poll`, `web_app`,
`request_managed_bot`. Not supported in channels or business accounts.
Left-aligned, but it eats the composer and is clunky for long labels.

### 4. HTML widgets — `sendWidget` (Bot API 10.4, 2026-11-09)

A message that carries an **HTML widget**: arbitrary markup/CSS laid out
by the bot, protected content (cannot be forwarded or copied), private
chats only in production, interactive via `WidgetQuery` →
`answerWidgetQuery`, `editMessageWidgetData`, `sendSharedWidget`.
This is the only surface that gives a **real in-chat dashboard** with
arbitrary layout (left-aligned tables, columns, live updates). Cost: an
HTTPS-hosted HTML page and a widget-query handler in the bridge.

### 5. Ephemeral messages (Bot API 10.2, 2026-07-14)

Messages visible only to one user + the bot; `ephemeral_message_parameters`
with `receiver_user_id` or `callback_query_id`; per-user commands via
`is_ephemeral` on `BotCommand`; editable via `editEphemeralMessage*`.
Value in groups; in a 1:1 owner chat it adds nothing.

### 6. Menu button — `setChatMenuButton`

The persistent button next to the input field: `MenuButtonCommands`,
`MenuButtonWebApp` (opens a Mini App), `MenuButtonDefault`. A home for
"open the session dashboard" that never pollutes the transcript.

### 7. Commands — `setMyCommands`

The "/" menu; flat, ≤32 chars, per-chat scope. Good for verbs
(`/sessions`, `/new`), not for lists.

### 8. Inline mode — `answerInlineQuery`

A picker reachable from any chat (`@bot <query>`), results are cards.
Useful as a global "switch session" shortcut, but card layout is not a
left-aligned list.

### 9. Drafts — `sendMessageDraft` / `sendRichMessageDraft`

A preview in the composer while the agent works; `can_stop` /
`keep_on_stop` + `MessageGenerationStopped` update give a native Stop
affordance. Left-aligned, native, zero layout work.

## Which surface for what

| You want | Use | Why |
|---|---|---|
| a **list** (sessions, files, models) | **rich message** — table or list in the body | left-aligned, 32 k chars (no paging), clickable rows, editable in place |
| **≤3 contextual actions** (Resume / Cancel / Refresh) | inline keyboard | centered is fine for a short action row; `callback_data` is exact |
| a **fixed set of verbs** always visible | reply keyboard whose **label is the command** (`/sessions`, `/new`, `/cancel`) | pressing the button sends exactly that text → the existing command router handles it, zero new mapping code. Costs: the composer is covered, the keyboard is bot-set state, the label is the wire format (no `callback_data`) |
| a **live dashboard** (all sessions + states) | one rich message, **edited** on every change | the closest Telegram-native answer to "observe" — revises the "observation needs the web UI" conclusion in research-topics.md |
| arbitrary layout / charts | HTML widget (10.4) or Mini App | the only surfaces with real CSS; need HTTPS hosting |

**Paging** is a symptom of using inline keyboards for lists. It disappears
in a rich message (fits in one message, editable in place). A reply
keyboard used for a list would need the same paging machinery — another
reason to keep it for a small fixed set of verbs.

## Recommendation for ahp-tg

1. **Session list → rich message.** An **ordered list** whose items are
   `title` + `cwd` + a `RichTextButton` ("switch"), or a **left-aligned
   table** (`| ● | session | cwd | state |`, `is_compact: true`,
   `is_striped: true`) for a read-only overview plus a separate button
   block. The list stops being a stack of centered buttons and becomes
   text you can scan; the action sits in reading order.
   Cheapest implementation: `InputRichMessage.markdown` with a GFM table
   (`|:---|:---|` for left alignment) — one string, no block JSON.
2. **Status card → an edited rich message.** `editMessageText` with
   `rich_message` on a pinned status message: current session title, cwd,
   agent, model, running state. This is the "which session am I in" fix
   and it is one message that gets updated in place.
3. **Session list → edited, not re-sent.** One "sessions" message the
   bridge updates when the session set changes (host events), instead of
   a new message per page.
4. **Keep inline keyboards for ≤3 actions** (Resume / Cancel / Refresh) —
   centered is fine there and they are unambiguous.
5. **Reply keyboard (optional):** a persistent bar of
   `/sessions · /new · /cancel · /help` whose labels *are* the commands —
   no new mapping code, no paging. Skip it if covering the composer is
   unwanted.
6. **Widget (10.4) or Mini App** only if we want a true dashboard; it
   needs HTTPS hosting and a second rendering stack — decide later.

## Open questions to verify live (staging)

- **Client support for rich messages**: Bot API 10.1 is from 2026-06-11;
  an old client may render a rich message as plain text or not at all.
  The Bot API offers no capability negotiation for this — the only
  signal is the user's client. Verify on the real client and keep a
  plain-text (`sendMessage`) fallback path.
- **Rich HTML ≠ message HTML**: the rich-message parser accepts a much
  larger tag set (`<table>`, `<ul>`, `<tg-button-row>`, …). `md-to-telegram`
  emits the *regular* message HTML subset — its output is **not**
  automatically valid rich HTML, and the two parsers are different.
  Decide whether to extend the converter or to use `markdown` mode.
- `sendRichMessage` + `message_thread_id` works (the parameter is
  documented) — irrelevant now that topics are skipped, but noted.
- Ephemeral/widget features are private-chat/group oriented; confirm the
  exact semantics before relying on them for a 1:1 owner chat.
