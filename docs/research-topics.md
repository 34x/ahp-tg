# Research: topics in private chats (bot forums) + session-management options

Status: research record, **not implemented** — no code in `src/` reads
`message_thread_id` yet. Question asked: *how hard is it to give the bot
Telegram-native private-chat topics, is the effort worth the UX, and what
other session-management shapes exist?*

Context: Bot API in force today is **10.4** (2026-11-09). The bridge is
single-owner, one attached AHP session at a time (`docs/spec.md` §2–§3),
`src/bridge.ts` ≈ 3100 lines with **54** send call sites and **63**
references to the single `this.attachment` field.

## The real problem: switch, observe, locate

The question behind the question is not "can bots have topics" but:

| Need | What actually solves it |
|---|---|
| **Switch** between sessions | **Topics solve it natively**: the DM's topic list becomes the session switcher (native tabs, native ordering, native deep links `t.me/<bot>/<thread_id>`). Nothing else in the Bot API is a session switcher. `/sessions` keyboards and reply-to routing are workarounds, not a switcher. |
| **Locate** (which session am I in) | **Topics solve it structurally**: the thread you are in *is* the session; its title is the session name. Cheap complement: a **context stamp** on every answer (session title + cwd + agent + model) — topic titles are 128 chars and carry no folder. |
| **Observe** (what is happening in the *other* sessions) | **Topics solve it only partially**: per-thread unread counters and a per-thread typing indicator (`sendChatAction` accepts `message_thread_id`) — but Telegram has no cross-thread status dashboard, and the Bot API exposes no session status at all. This half has no Telegram-native answer: it is the host's web UI (ahpw) or a self-edited "hub" message. |

So the honest split: **topics buy switch + locate; observation stays with
ahpd's web UI** (reachable from the chat as a Mini App / link button, ~half
a day) or with `/status` + a hub topic. A topic list with unread badges is
the closest thing to a dashboard Telegram offers.

## Platform risk (read this before committing)

Private-chat topics are nine months old and have broken **server-side**
twice since; the Bot API server's own tracker has the receipts:

| Issue | Window | Symptom | Status |
|---|---|---|---|
| [tdlib#847](https://github.com/tdlib/telegram-bot-api/issues/847) | after the Bot API **10.0** rollout (closed 2026-05-08) | `sendMessage` with `message_thread_id` refused for private-chat topics | fixed ("This should be fixed already" — levlam) |
| [tdlib#854](https://github.com/tdlib/telegram-bot-api/issues/854) | until 2026-06-09 | `message_thread_id` **silently ignored** when the target topic was deleted | fixed |
| [tdlib#944](https://github.com/tdlib/telegram-bot-api/issues/944) | 2026-11-09 ~15:33 → 2026-11-10 ~10:40 UTC | `createForumTopic` → `BOT_TOPIC_WRONG_HOME`; user-created topics dissolved; user→bot messages dropped server-side | closed, recovered ~10:40 UTC; older topics stayed dead |
| [tdlib#905](https://github.com/tdlib/telegram-bot-api/issues/905) | sporadic from 2026-09-25; 100% reproducible 2026-11-09→ | `createForumTopic` ok, then every bot write into the new topic → `400 message thread not found`; `deleteForumTopic` → `TOPIC_ID_INVALID` | closed 2026-11-10, but **still reported 2026-11-16** |

Two engineering rules fall out of that tracker:

1. **Do not rely on `message_thread_id` alone when writing.** In #905
   (2026-11-16 report) a write carrying only
   `reply_parameters.reply_to_message_id` pointing at a message *in* the
   topic **was delivered into the topic**, while the explicit
   `message_thread_id` write was refused. Robust write path:
   explicit thread id → reply-to-in-thread → thread-less (General) post.
2. **`sendChatAction` is not a validity probe** — it returns `ok` for an
   invalid thread id (willsch-ai, #944). Probe with `sendMessage`
   (+ `deleteMessage`), not with a chat action.

Consequence for this repo: topics must be an **enhancement layered over a
working single-chat mode**, never the foundation. Every write needs a
fallback, and the bridge should survive a topic outage by posting into the
General topic with a marker instead of going silent.

## Verdict

- Private-chat topics for bots are **real and supported** (Bot API 9.3,
  2025-12-31 → 9.4, 2026-02-09 → 10.4, 2026-11-09). The installed stack
  (grammy 1.46.0 / `@grammyjs/types` 5.0.0) already has every type and
  method needed — **no dependency upgrade**.
- Enablement is **one toggle in the BotFather Mini App** (Threaded Mode).
  There is **no Bot API method** to turn it on. Enabling it costs **15 % of
  all Telegram Stars purchases inside the bot** while it is on (Bot
  Developer ToS §6.2.6) — zero for a bot that sells nothing.
- Effort: **UI-only version ≈ 1–2 days**, **real per-topic sessions with
  parallelism ≈ 1–2 weeks**. The blocker is not Telegram, it is that the
  bridge's whole session model is one attachment (spec §2: "Multiple
  concurrent attachments … out of scope").
- Worth it **for switch + locate** — those two needs have no other
  Telegram-native answer. **Observation** must come from the host's web
  UI, not from Telegram.

## What Telegram actually offers (facts, with sources)

| Capability | Since | Source |
|---|---|---|
| Bot has *forum topic mode* in private chats; `User.has_topics_enabled` in `getMe` | 9.3 (2025-12-31) | [changelog](https://core.telegram.org/bots/api-changelog) |
| Inbound `Message.message_thread_id` / `is_topic_message` in private chats | 9.3 | [Message type](https://core.telegram.org/bots/api/types/message.md) |
| `message_thread_id` accepted by `sendMessage`/`sendPhoto`/…/`sendChatAction` in private chats | 9.3 | [sendMessage](https://core.telegram.org/bots/api/methods/sendmessage.md) |
| **Bot creates** topics in a private chat: `createForumTopic`; also `editForumTopic`, `deleteForumTopic`, `unpinAllForumTopicMessages` | 9.4 (2026-02-09) | [createForumTopic](https://core.telegram.org/bots/api/methods/createforumtopic.md) |
| Users may create/delete topics too: `User.allows_users_to_create_topics` (BotFather toggle) | 9.4 | [User type](https://core.telegram.org/bots/api/types/user.md) |
| Deep link `https://t.me/<bot_username>/<message_thread_id>` opens that topic (only for the user it exists for) | 10.4 (2026-11-09) | [changelog](https://core.telegram.org/bots/api-changelog) |
| `sendMessageDraft` — streaming preview in the composer (private chats, `message_thread_id` supported) | 9.5 (2026-03-01) | [sendMessageDraft](https://core.telegram.org/bots/api/methods/sendmessagedraft.md) |

Protocol-level detail (MTProto, richer than the Bot API): "Bot forums" give
the bot the `user.bot_forum_view` flag; with
`user.bot_forum_can_manage_topics` the *user* may also create/rename/delete
topics in the bot's private chat, and the client is supposed to swap the
"General" topic for a "Type any message to create a new thread" bubble.
Source: [core.telegram.org/api/forum](https://core.telegram.org/api/forum).

Enablement path (no API): **BotFather Mini App → Bot Settings → Threads
Settings → Threaded Mode**. The setting is *not* exposed in the BotFather
*chat* menu — a real, reproducible UI gap, see
[hermes-agent#48811](https://github.com/NousResearch/hermes-agent/issues/48811)
(their fix: "open the actual BotFather mini app"). Two switches exist
(threaded mode + "users may create topics").

Cost: Bot Developer ToS **§6.2.6 "Enabling Topics in Private Chats"** —
"all subsequent Telegram Stars purchases carried out within that TPA shall
be subject to a non-refundable fee of 15 %", applying while the feature is
enabled. Source: [telegram.org/tos/bot-developers](https://telegram.org/tos/bot-developers).
For a personal assistant bot that charges nobody: irrelevant. For a bot
selling digital goods: 15 % of revenue.

## The traps (these decide the effort)

1. **No topic enumeration in the Bot API.** `getForumTopics` exists only in
   MTProto; the Bot API method list has no equivalent. The bot therefore
   **cannot ask Telegram what topics exist** — it must remember every
   `message_thread_id` it created and every topic the user created
   (`forum_topic_created` service message → `Message.forum_topic_created`).
   ⇒ **New persisted state**: `topic_id → AHP session`. The bridge
   currently keeps the attachment in memory only, on purpose (pitfalls.md:
   "The bot process is not the connection's memory").
2. **Topic deletion has no service message.** MTProto delivers it as
   message-deletion updates, and the Bot API exposes no "topic deleted"
   event at all. A deleted topic leaves a stale binding → the mapping must
   self-heal (e.g. drop a binding whose session no longer exists).
3. **`pinChatMessage` has no `message_thread_id`** — a per-topic status
   card cannot be pinned; pinning is chat-wide only.
4. **`closeForumTopic`/`reopenForumTopic` are supergroup-only** — a bot
   cannot close a topic in a private chat (MTProto has `closed` on
   `forumTopic`, the Bot API method does not allow it in DMs).
5. **"General" topic is topic-less**: messages without `message_thread_id`
   land there; `message_thread_id` must be omitted when replying to it
   (sending thread id 1 explicitly is rejected).
6. **`is_name_implicit`** on `ForumTopic`/`ForumTopicCreated`: a topic
   created without an explicit name "likely needs to be changed by the
   bot" — a ready-made hook for ahpd's provisional session title.
7. **Enablement is UI-only** and was rolled out unevenly: a bot may report
   `has_topics_enabled: false` even when the bot is new (see #48811). The
   bridge must degrade gracefully when topics are off.

## Mapping onto ahp-tg (how a topic becomes a session)

- Incoming message carries `message_thread_id` → look up the binding →
  that AHP session is the target. **No binding** → create a session (and a
  topic) for it.
- Outgoing: every reply, typing action, keyboard and photo answer must
  carry the topic id.
- `/new` → `createForumTopic(chat_id, name)` → returns
  `ForumTopic.message_thread_id` → bind to the freshly created session;
  rename the topic when the host's real title arrives
  (`root/sessionSummaryChanged` → `editForumTopic`) — the same title race
  the bridge already handles for its own status card (pitfalls.md: "A
  session is born title-less").
- `/sessions` becomes redundant — **Telegram's own topic list is the
  session list**, with native rename, native deep links, native ordering.
  `/sessions` stays only for sessions that have no topic (created from the
  web UI).
- **The real win: parallelism.** Today the second message while a turn
  runs is rejected ("Still working on the previous message", spec §5).
  With topics, each topic carries its own session ⇒ several agent sessions
  genuinely in flight, each answering in its own thread.

### Effort, sized against this codebase

| Work | Size |
|---|---|
| `message_thread_id` plumbing through `send()` (54 call sites) | mechanical: keep a per-op "current thread" field set from the inbound message, so `send()` needs no signature change |
| Binding map + persistence (JSON file next to the bot state) | new module, ~100 lines |
| `createForumTopic` on `/new`, rename on title change, `forum_topic_created` → new session | ~150 lines + e2e |
| **One attachment → one attachment per topic** (`this.attachment` → map; `reverifyAttachment`, dispatch, trust gate, cancel targets, model/folder pickers, tool confirmations all assume a single session) | **the bulk of the work: a real refactor of spec §2's central assumption** |
| Per-topic turns running in parallel (op queue is global and serial) | queue must become per-topic |

Two honest estimates: *topics as navigation only* (one session at a time,
topics just label them) ≈ **1–2 days**; *topics as sessions* (parallel,
bidirectional title sync, user-created topics) ≈ **1–2 weeks** including
the e2e suite this repo demands.

## Other session-management options

| Option | What it gives | Cost / friction | Verdict |
|---|---|---|---|
| **A. Reply-to routing** (stay in one chat) | Bind a session to the bot's own message; replying to an old answer resumes that session. Approximates branching without any platform feature. | ~0.5–1 day, no platform dependency, works in every chat | **do this first** |
| **B. `sendMessageDraft` streaming** (9.5) | The answer streams into the composer while it is generated (30 s ephemeral preview, then the real message). Biggest perceived-latency win available. | ~1 day; `message_thread_id` supported | **do this first** |
| **C. Private-chat topics** (threaded mode) | Native tabs: per-session thread, native rename/create/delete, deep links, parallel sessions | BotFather toggle + 15 % Stars fee (if selling); 1–2 days (UI) to 1–2 weeks (full) | worth it for parallelism |
| **D. Forum supergroup as a session board** | Same topic mechanics, no fee, works today — but a group: bot must be admin with `can_manage_topics`, the owner must join, group artifacts leak into the chat | ~2–3 days; spec §2 scoped groups out | fallback if the Stars fee ever matters |
| **E. Telegram Business connection** (`business_connection_id`, `direct_messages_topic_id`) | A bot connected to the owner's *business account*; DM threads are keyed by **contact**, not by session | Wrong shape for a personal assistant; needs a business account + "business mode" in BotFather | **not applicable** |
| **F. Mini App → the host's own web UI (ahpw)** | The full session UX already exists in the host's web client; the Telegram side becomes a notifier + launcher. Matches the project's "thin client, host owns session truth" philosophy | Needs a public HTTPS URL (tunnel) and a Web App button; Telegram Web App init-data auth to redo | most "correct" long-term, biggest non-Telegram work |
| **G. Ephemeral messages** (10.2) | Per-user visible-only messages | Not a session store | n/a |

## Recommendation

Ordered against the real problem (switch / observe / locate):

1. **Observe — do it now, it is the cheapest half and needs no Telegram
   feature:** put ahpd's existing web UI (ahpw) behind one button in the
   bot chat ("Open sessions"), as a Mini App or a plain link. It already
   shows every session with live state; this is observation done. Needs a
   public HTTPS URL (tunnel) — half a day of Telegram-side work.
2. **Locate — now, ~half a day:** stamp every answer with the session's
   identity (title, cwd, agent, model) so the user always knows where
   they are. Works with or without topics; mandatory with topics (titles
   are short and carry no folder).
3. **Switch — private-chat topics, ~1–2 weeks for the honest version:**
   the only Telegram-native switcher. Budget for the write-path fallbacks
   (see the platform-risk section) and for the bridge refactor from one
   attachment to one attachment per topic, with a per-topic op queue.
   Update `docs/spec.md` §2 first (it still declares forum topics out of
   scope — outdated since Bot API 9.3).
4. Keep F (web UI) as the ceiling: if Telegram-side session management
   ever needs to exceed "one thread per session", the host's web client is
   already the better surface.

## Sources

- Bot API changelog (9.3 / 9.4 / 9.5 / 10.4 entries) — https://core.telegram.org/bots/api-changelog
- Method docs — [createForumTopic](https://core.telegram.org/bots/api/methods/createforumtopic.md), [editForumTopic](https://core.telegram.org/bots/api/methods/editforumtopic.md), [deleteForumTopic](https://core.telegram.org/bots/api/methods/deleteforumtopic.md), [sendMessage](https://core.telegram.org/bots/api/methods/sendmessage.md), [pinChatMessage](https://core.telegram.org/bots/api/methods/pinchatmessage.md), [sendMessageDraft](https://core.telegram.org/bots/api/methods/sendmessagedraft.md)
- Type docs — [User](https://core.telegram.org/bots/api/types/user.md), [Message](https://core.telegram.org/bots/api/types/message.md), [ForumTopic](https://core.telegram.org/bots/api/types/forumtopic.md)
- MTProto — [Forum topics (bot forums)](https://core.telegram.org/api/forum)
- Terms — [Bot Developer ToS §6.2.6](https://telegram.org/tos/bot-developers)
- Enablement gap — [hermes-agent#48811](https://github.com/NousResearch/hermes-agent/issues/48811)
- Local stack — `node_modules/@grammyjs/types@5.0.0` (`has_topics_enabled`, `allows_users_to_create_topics`, `createForumTopic`, `message_thread_id`, `sendMessageDraft` all present)
