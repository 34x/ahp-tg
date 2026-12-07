# grammy quick reference

`grammy@1.46.0` (installed). Facts verified against the installed package.
Implementation reference for the Telegram half of the bridge.

## Building blocks

| Piece | Notes |
| --- | --- |
| `new Bot(token)` + `bot.start({ onStart })` | Long-polling, 30 s default timeout. Invalid token surfaces as an API error at init → fail-fast at boot is trivial. |
| `Bot` config `client: ApiClient` | **Dependency-injection seam for tests** — pass a fake implementing `getMe`, `sendMessage`, `answerCallbackQuery`, polling. (grammy's test-bot module is not published in the npm package.) |
| `ctx.from` / `ctx.chat` | Sender and conversation. Owner gating = compare `ctx.from.id` to `TG_OWNER_ID`. |
| `ctx.callbackQuery` | Inline keyboard callbacks; `callback_data` carries routing. |
| `bot.command('new', …)` | Command filters; grammy matches without the slash. Unhandled commands pass through → a default handler gives help text (covers typos). |
| `new InlineKeyboard().text(label, data).row()` | The `/sessions` picker. |
| `bot.on('callback_query')` | Routes callback data. |
| `bot.catch(…)` | Global error handler. |

## Facts / limits

- **Conversation identity**: one private chat per user per bot; `chat_id`
  is the whole identity. No "multiple private chats" exist in the Bot API;
  bots cannot create groups or channels (no such API methods) — the only
  "one chat per session" path is a user-created channel with topics
  (future design, not v0.1.0).
- **4096-char message limit**: a Bot API limit; grammy does not enforce or
  split. v0.1.0 uses plain text → simple block-boundary split (paragraphs /
  line breaks, never mid-word), numbered messages.
- **Formatting**: parse mode is a per-message option. grammy does no
  escaping. v0.1.0 avoids HTML entirely; safe re-escaping is a later
  release's problem.
- **Non-text updates**: detectable via update-type checks
  (`ctx.message.voice`, `.sticker`, `.photo`, …) → the "text only for now"
  reply is trivial.
- **No timeouts on long turns**: long-poll has no message-level timeout;
  nothing to do for long-running agent turns.
- **Concurrency**: single-threaded JS; a per-chat busy flag in bridge state
  guards double-tapped commands (e.g. two rapid `/new`).- **429 handling**: Bot API rate limits arrive as API errors with
  `retry_after` — v0.1.0 (complete messages only) is far below the limit;
  handle by respecting `retry_after` in the error path.

## Test double: `grammy-testing` (used instead of a hand-rolled `ApiClient`)

`grammy-testing@0.26.0` drives a real `Bot` in-process and captures outgoing
API calls, so integration tests exercise the actual handler chain.

| Piece | Notes |
| --- | --- |
| `prepareBot(bot)` | → `{ chats }`; no network, no `bot.start()`. |
| `chats.newUser({ id })` | A participant: `sendText`, `sendCommand`, `sendPhoto`, `replies`. Replies are routed by user, so simulating "two client instances, one owner" needs **distinct user ids**; extend the bridge's owner set explicitly (`Bridge.setOwnerIds`). |
| `user.replies.all` | Captured replies as `Reply` objects (`text`, `buttons`, `clickButton`). Read-only array — type helper params as `User`/`Reply` from `grammy-testing`, not structural literals. |
| `reply.clickButton(matcher)` | Matcher is the **button text** or `{ callbackData }`. `callbackData` is the stable handle: labels carry titles and ids. |
| `user.sendPhoto()` etc. | Produces a non-text message update → the §5 "text only" path. |
