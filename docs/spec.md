# ahp-tg — Specification (v0.1.0)

A Telegram front-end for an AHP host. One process, two ends:
AHP over WebSocket on one side, the Telegram Bot API on the other.
It is a **thin client** — it talks to the AHP host exactly like any other
AHP client and to Telegram exactly like any bot. It runs no agents and
owns no session truth; sessions, chats, turns and state live on the host.

Versioning: v0.1.0 is this spec. The next release (v0.2) is where
non-text input, media and channel-based multi-session designs land.

## 1. Scope (v0.1.0)

- Create a new session.
- List available sessions.
- Select an agent/model — agent inherited from the attached session when
  starting another; host default on first contact (no per-bot override).
  Model picked per session via `/model`.
- Simple chat interaction with the attached session.

## 2. Non-goals (v0.1.0)

- Multi-user: the bot serves **one owner** (their Telegram user id is
  configured); messages from anyone else are silently dropped — no reply,
  no processing.
- Non-text input (voice, stickers, photos) from the owner: out of v0.1.0,
  expected in v0.2.
- Groups and forum topics: out of scope. (The only Telegram-native path to
  "one chat per session" is a user-created channel with topics — noted as a
  future design, not built now.) **Note (2026-11):** this paragraph predates
  Bot API 9.3/9.4 — bots now get *private-chat topics* natively
  (`createForumTopic` in a DM). Still out of scope for v0.1.0; see
  `docs/research-topics.md` for the evaluation.
- Multiple concurrent attachments: one private chat, one attached session
  at a time. Switching detaches; it never cancels.
- Media beyond text: no photos, no uploads to the agent.
- Streaming: no in-place edits; the bot sends complete messages only.
- Tool-call approval and agent input requests (elicitation) from Telegram:
  out of v0.1.0. If the session enters an input-needed state, the bot says
  it cannot handle that yet.
- Session-config overrides beyond agent/folder/model: no config override.
  A new session inherits the attached session's agent and folder; with no
  attachment it uses host defaults. When several agents are registered,
  `/new` asks which one to use; `/new` then asks for a folder (recents,
  browser, or the current/default one). Model selection is in scope:
  `/model` lists the attached agent's models, paginated; the pick is bridge
  state held on the attachment (lost on restart/re-attach, like the
  attachment itself) and rides on every dispatched turn as `Message.model`
  — the protocol's per-message selection mechanism; there is no
  session-level model field and no draft/UI sync.
- Chat selection within a session: the bot talks to the session's
  `defaultChat`; other chats in the session are ignored.

## 3. Mapping

One Telegram private chat ↔ one AHP session at a time.

- Telegram side: a user has exactly one direct chat with a bot; that
  `chat_id` is the whole conversation identity.
- AHP side: a session is the unit of work; input lands on the session's
  `defaultChat`. Sessions may contain several chats (forks, side-chats) —
  the bot does not see or touch them. Every session starts with a default
  chat already; no explicit chat creation is needed in v0.1.0.
- Chat resolution (host facts, probed): a `SessionSummary` does not have to
  name a chat — the live host publishes compact summaries without
  `defaultChat`/`chats`; the chat catalog and routing hint live on the
  **session channel** (`SessionState.defaultChat`, else first
  `SessionState.chats[]`). Aliasing makes two more rules load-bearing:
  (1) a chat uri embeds the resource alias its session channel was addressed
  under, `ahp-chat://default/<b64(<alias>)>`; the host stores and emits turn
  events under the alias the session was **created** with — a bridge-created
  pi-acp session's catalog carries the canonical `pi-acp:/<uuid>` identity
  while its turn chat is `ahp-chat://default/<b64("ahp-session:/<uuid>")>`.
  (2) a session-channel read under an alias answers a chat named after THAT
  alias; reading the canonical alias therefore answers a chat no turn event
  ever flows on (a phantom that subscribes fine). So the bridge resolves the
  chat via the uuid-only creation alias `ahp-session:/<uuid>` first and only
  falls back to the canonical uri; the catalog's chat fields are treated as
  display-only, never as routing truth. Picking a session, tapping ⏹ stop,
  or creating one all resolve the target chat from the session-channel
  snapshot at that moment; a chat-less session answers with an error instead
  of a dead button. `reverifyAttachment` (§8) never clears an attachment
  just because a summary omits or rewrites the chat field: it keeps the
  chat resolved at attach time and re-resolves only when the known chat
  dropped (an attachment never "follows" the catalog's chat).
- Attachment (which session the chat is on right now) is bridge state,
  not host state. The bridge remembers it at runtime; after a restart the
  attachment is gone (first-contact behavior, §6).
- Sessions themselves persist on the host across bridge restarts.

## 4. Commands

| Command | Behavior |
| --- | --- |
| `/new` | Create a new session and attach to it. With several agents registered it first asks which agent to use; then asks for the folder — up to 6 recent folders from the host's session list, a `resourceList`-backed browser (Up / enter / Use here), or the current/default folder. A picked agent/folder overrides the seed; otherwise the new session inherits the attached session's agent (`provider`) and folder (`workingDirectories[0]`); on first contact the host default agent/folder is used. |
| `/folder` | Same flow as `/new` (the folder picker, including the agent question when several agents are registered). |
| `/sessions` | Inline keyboard of host sessions (from `listSessions`); each entry shows the session's title, agent and folder. Picking one attaches to it. Includes a "new" entry labelled with the agent/folder the new session will use. With zero sessions: just "new" + "no sessions". |
| `/cancel` | Cancel the current turn of the attached session. |
| `/status` | Attached session: title, agent, working directory, state (idle / running / waiting-for-input) — all session-level fields on the host. Plus a list of all other active (in-progress) sessions, plus the host's agent catalog (`RootState.agents`): one row per agent — `provider`, display name (when it differs), model count (`no models yet` for an unprobed ACP agent, see pitfalls) — with the attached session's agent marked `← here`; the list is capped and an overflow row states how many agents are left. Nothing is shown while the host is offline: the catalog is host state, never bridge memory. **Always actionable**: the one command (besides `/help`) that works while the bot runs at all, regardless of the host or the attachment — it is exempt from the §8 host-offline gate and answers from the bridge's own state first, the host catalog second. Degraded views: host offline or catalog failure → the attached session's identity plus the host's problem (never the generic offline/⚠️ reply); catalog answered but session gone → "no longer on the host"; no attachment → still a status: the header + the `/sessions` selector itself (the very same command path, stop-marks on busy rows included); host offline → the header plus bridge state, no fake list — never a bare refusal. |
| `/model` | Inline keyboard of the attached agent's models, labelled `<provider>/<model>` — the same keyboard style as `/sessions`, but **paginated**: 8 model buttons per page with more/prev navigation. Sources, in the order the web UI reads them: the session state config (`SessionState.config.schema`, exactly `properties['model']`), the pre-creation `resolveSessionConfig` / `sessionConfigCompletions` answer (same field), then the root catalog (`RootState.agents[].models`, refreshed on `root/agentsChanged`). Picking one sets the model for the attached session: every later turn is dispatched with `Message.model { id }`; the current pick is marked ✓ and shown by `/status`. No session attached → refused; agent advertises no models → said so. |
| `/help` | List the available commands with one line each. **The help text is derived from the bot's command registration** (the grammy configuration) — never a hardcoded string, so adding a command updates `/help` and the unknown-command reply automatically. |

Model is a root-level concept on the host (per-agent model catalogs in
`RootState.agents[].models`), not a session field — the bridge mirrors the
root snapshot's agent list and keeps it current via `root/agentsChanged`.
Some agents expose model choices through their session-config schema
instead; `/model` consults that first (reading exactly the `model`
property — other string-enum controls like `reasoningEffort` are not
models) and falls back to the root catalog.

Unknown commands (typos included) get the same dynamically derived command
list as `/help`.

### Update processing

All owner updates are processed **strictly in arrival order** — including
simultaneous sends from multiple Telegram client instances. While an
operation is in flight (e.g. `/new` awaiting session creation), later
messages wait their turn; there is no dropping, reordering, or
"already creating" state. A stuck operation surfaces as an error reply,
never a deadlock.

Switching sessions (`/new` or picking from `/sessions`) while a turn is
running: detach and attach to the new session **without cancelling** the
old one. The old turn keeps running on the host; its result is not shown
in Telegram. The bot notes this.

## 5. Chat behavior

- Plain text message from the owner → sent to the attached session via
  the host's message-submission mechanism (`chat/pendingMessageSet`; the
  host decides how it is consumed).
- Non-text messages (voice, sticker, photo, …): rejected with a short
  "text only for now" reply in v0.1.0.
- A turn is running (host reports the session in progress) → message is
  **rejected** with a "still working" reply. No queueing, no steering.
- Turn end → the bot sends the assistant's final text as a complete
  message. The text of record is the **reducer-maintained chat state**
  (subscribe snapshot + `chatReducer` over actions, the transcript the web
  UI reads): at `chat/turnComplete` the bot renders the finished turn's
  markdown parts, joined in stream order. Stream events (`chat/delta`,
  `chat/responsePart`) are never accumulated for display — a turn carries
  reasoning, tool calls and multiple parts; only the finished state is
  authoritative. **Plain text** — no HTML/markdown rendering, which keeps
  the 4096-char split trivial (split on block boundaries:
  paragraph/line breaks, never mid-word; numbered consecutive messages).
  HTML parsing and safe re-escaping of agent output are deferred with
  formatting to a later release. No tool-call summaries, no metrics,
  no reasoning.
- Turn failure → the bot renders the host's ErrorInfo message as-is (no
  embellishment). When the host marks the error **resumable**, the message
  carries a "Resume" button that dispatches `chat/turnResume`.
- Structured elicitations (`chat/inputRequested`) → rendered as Telegram
  buttons: boolean questions as **Allow / Deny**, single-select questions
  as one button per option, plus a "Deny request" button that completes
  with `decline`. A tap submits `chat/inputAnswerChanged` (draft) and
  `chat/inputCompleted` on the host, so the turn continues. Callback data
  is capped at 64 bytes by Telegram, so taps carry short keys resolved
  in-memory by the bridge. Text/number/multi-select questions are not
  answerable here: the request is shown with a "not answerable here" note
  (the agent-side ask remains visible to the user either way).
- Folder trust is a **structured, proactive gate** (spec §5): the bot seeds
  this connection's root config (`subscribe ahp-root://` →
  `config.values.workspaceTrust`, mirrored on `root/configChanged` — the
  connection's own values are readable back, verified live) and, before
  dispatching anything, compares the session's
  `workingDirectories[0]` against that trust set with ahpd's own semantics
  (`enabled: false` trusts all; `enabled: true` trusts `trustedUris`
  prefixes). An uncovered folder renders **Allow / Deny**; Allow pushes
  `root/configChanged` with the union of trusted URIs and **the held
  message is dispatched automatically** — no "send again". Deny leaves the
  gate up. **The ask is proactive: it fires when the folder is chosen**
  (folder pick in `/new`, and `/sessions` attach) — not at the first
  message; the per-message gate remains only as the fallback for folders
  that change after attach (held text *and* held photos — a photo re-runs
  the full photo path after Allow). A reactive fallback (the ahpd refusal
  `chat/error`, detected by
  its text) offers the same remedy and retries the failed turn's message
  after Allow. The server→client request
  `vscode/requestWorkspaceTrust` (the working-directory-move path) is
  answered from its own Allow / Deny dialog; no answer in 5 minutes
  refuses. All handlers are (re)installed on every (re)connect.
- Session enters input-needed state → one line: "the agent is waiting for
  input this bot cannot handle yet."
- New-session pickers (`/new`, `/folder`) keep their state in the bridge:
  the agent chosen in the first keyboard survives the folder keyboard; the
  folder browser is one message per directory, lists directories only
  (20 per page, up to the host), and its buttons carry short opaque keys
  resolved in memory (the 64-byte `callback_data` cap). Tapping a button
  from an older picker gets a "prompt expired" notice instead of acting.

## 6. First contact

No attached session (fresh start or after restart): the first plain
message **creates a new session** with the host default agent, attaches to
it, and replies with a short note that a new session was started. When a
session *is* attached (`/new` while working), creation sends that session's
`provider` and `workingDirectories[0]`, so the new session continues with
the same agent and folder. On first contact `provider` and
`workingDirectories` are omitted and the host defaults apply. Other optional
fields (config, extra directories) are always left to host defaults.

**Session identity correlation (settled).** The `createSession` response
is `null` — it carries no identity — and `root/sessionAdded` broadcasts
carry no request-correlation field, so an event can never tell a client
*which* concurrent creation was its own. The protocol's answer is that the
session URI is **client-chosen**: the bridge mints `ahp-session:/<uuid>`,
and after the create resolves it `subscribe`s to that exact URI (the
protocol instructs exactly this). The snapshot proves the host mapped the
request and carries the session's `defaultChat`. The canonical catalog
identity is then resolved by exact uuid-suffix equality (the uuid is
globally unique; hosts that rewrite the catalog resource, like ahpd mapping
`ahp-session:/<uuid>` to `opencode-acp:/<uuid>`, preserve it — the suffix
resolves the alias, it is not a fuzzy match). The comparison is spelled
`sameSession()` in the bridge and follows Postgres comparison semantics for
id-less values: an empty id plays SQL NULL, so `NULL = NULL` is never a
match, and `hasSessionId()` is the IS NOT NULL spelling of the guard. Turn events are only
delivered on the chat channel, so attaching always subscribes to the
session's chat as well; re-verification matches the attachment by resource
*or* chat URI.

## 7. Configuration

Env-only. Required:

| Var | Meaning |
| --- | --- |
| `TG_BOT_TOKEN` | Bot API token |
| `TG_OWNER_ID` | The owner's Telegram user id — **exactly one id**, no list. Misconfiguration means the bot answers nobody. |
| `AHP_URL` | Host WebSocket URL |
| `AHP_TOKEN` | Host connection token |

Optional (tune §8 reconnect behavior; defaults shown):

| Var | Meaning |
| --- | --- |
| `AHP_MAX_RECONNECT_ATTEMPTS` | `inf` (default) = retry forever; `0` = never retry; otherwise the attempt count. |
| `AHP_RECONNECT_BASE_DELAY_MS` | Initial backoff delay, default `1000`. |

## 8. Failure modes

| Failure | Behavior |
| --- | --- |
| Host unreachable | Bot keeps running; every message gets a "host offline" reply (except `/status` §4, which answers from bridge state in a degraded view); automatic reconnect with backoff; on recovery re-verify the attached session — if it's gone, fall back to first-contact behavior (§6). |
| Bot token invalid | Fail fast at boot. |
| `/cancel` with no running turn | Reply "nothing running". |
| Turn failure | One ⚠️ message with whatever the host responds with. Recovery = send a new message. |
| Bridge crash mid-turn | The turn continues on the host; on restart the attachment is gone (§6) — the user starts a new session or re-attaches via `/sessions`. |

## 9. Testing

Integration tests with mocks: a mocked AHP host and a mocked Telegram Bot
API in the same test process. The bridge runs against both; tests assert
the full behaviors end to end:

- first contact → session created, attached, note sent;
- plain message → turn starts → complete final message rendered;
- busy turn → "still working" rejection;
- `/new` folder picker → recents (from `listSessions`), browse, current/default;
- multi-agent `/new` → agent keyboard → folder picker → the picked provider is created;
- `/folder` runs the same new-session flow;
- `/sessions` keyboard → pick → re-attach;
- switch while busy → old turn not cancelled;
- the typing indicator is derived from host state: on while the attached
  session runs (even when another client started the work — learned from
  the chat snapshot on attach), off on idle attach, off within a refresh
  interval after completion, and never a stale pulse after a switch or `/new`;
- `/cancel` and the `⏹ stop` button (on busy sessions in `/sessions` and
  `/status`) forward `chat/turnCancelled` on the target session's chat
  channel with the turn id the host reports; only the host's echo settles
  it — an applied cancel confirms, a `rejectionReason` echo is surfaced
  verbatim and clears nothing client-side; a stop tap for a turn that
  already ended dispatches nothing and says so;
- a switch expires the left session's prompts: its input buttons answer
  "prompt expired" and dispatch nothing into the new session;
- `/status` shows attached session and all active sessions;
- `/model` lists the agent's models (session config, pre-creation config, or root catalog) and carries the pick on every dispatch;
- folder-trust gate: held message, Allow/Deny, the pushed `workspaceTrust`, and the reaction confirmation;
- `/help` and unknown commands both list the dynamically derived command set;
- two rapid updates from different client instances are processed in arrival order;
- host disconnect → "host offline" replies → reconnect → re-verify.

Mock seams (verified against installed SDKs, see §11):

- Telegram: grammy `Bot` accepts a custom `client: ApiClient` — the mock
  Bot API is a fake implementing the handful of methods used
  (`getMe`, `sendMessage`, `answerCallbackQuery`, polling).
- AHP: the SDK is client-side only. `InMemoryTransport` provides the
  test channel; tests hand-roll a minimal JSON-RPC AHP host covering the
  v0.1.0 surface (~6 methods/actions: initialize, listSessions,
  createSession, subscribe + snapshot, message submission, turn lifecycle).
  This mock host is the one chunk of new test code.

No unit-test suite is required for v0.1.0 beyond what the integration
tests cover.

## 10. Open questions

None — the v0.1.0 spec is settled.

## 11. Implementation decisions

Settled choices for building v0.1.0:

- **Layout** — side-by-side modules:
  ```
  src/
    index.ts     # lifecycle: config → host client → bot → graceful shutdown
    tg/          # grammy side: handlers, keyboards, help, chunk splitting
    ahp/         # host side: supervisor client, subscribe, session ops
    bridge.ts    # the only file where TG ⇄ AHP state is mapped
  test/          # mock AHP host + integration tests
  ```
- **AHP client layer** — `MultiHostClient` supervisor (single-host usage): built-in
  backoff/reconnect, root-state mirror, live session-summary cache (backs
  §8 reconnect behavior and the `/sessions`/`/status` lookups).
- **ahpd specifics (verified against 0.14.0)** — WebSocket auth via
  `Authorization: Bearer` handshake headers (not query params); `listSessions`
  is capped per page (follow `nextCursor`); the root catalog rewrites the
  session resource to the provider prefix, while the client-chosen URI stays
  valid as a subscribe alias (see §6 for the correlation rule this forces);
  folder trust is a server→client request (`vscode/requestWorkspaceTrust`)
  the client must answer with `{trusted: boolean}` or the host refuses the
  turn. All pitfalls collected in `docs/pitfalls.md`.
- **Test runner** — bun's built-in test runner.

SDK facts this spec relies on are recorded separately as quick references:

- `docs/ref-ahp.md` — AHP client SDK (`@microsoft/agent-host-protocol`)
- `docs/ref-grammy.md` — grammy / Telegram Bot API

The spec states requirements; those files record how the installed SDKs
meet them. Where a requirement depends on a host capability, the fallback
is "use whatever the host surface provides" (see `/status` in §4).
