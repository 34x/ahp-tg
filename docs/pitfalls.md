# Pitfalls — things that break only against the real host

Negative knowledge for the next client implementation (e.g. a bot for a
different IM): every entry is something that passed tests but failed live,
or a protocol subtlety easy to misread. Each entry names its layer —
protocol spec, SDK, ahpd (reference host), Telegram/grammy, or our mock —
because that decides whether a fix is portable or host-specific.

Entry format: symptom → why tests missed it → rule.

## Connection / transport

### WebSocket handshake refused (401 / "websocket failed to open")
- **Layer**: ahpd (auth is host-specific; protocol defines none).
- **Symptom**: reconnect loop, `TransportError: websocket failed to open`;
  the token was correct.
- **Why tests missed it**: InMemoryTransport has no handshake.
- **Rule**: ahpd reads the credential from HTTP **headers** on the upgrade
  request (`Authorization: Bearer` or `x-api-key`), never `?token=`. The
  SDK's `WebSocketTransport` cannot send headers (global WebSocket API) —
  open the socket yourself (Bun's WebSocket accepts `headers`) and hand it
  to `WebSocketTransport.fromSocket`.

### Config read from `.env` silently partial
- **Layer**: environment/Bun.
- **Symptom**: "missing vars" error that looks like `.env` is not loaded.
- **Rule**: Bun auto-loads `.env`; if only some vars are missing, they are
  simply absent from the file — check the file before blaming loading.

## Session identity

### createSession "did not confirm" although the session exists
- **Layer**: protocol + ahpd.
- **Symptom**: `/new` times out, web UI shows the session.
- **Why tests missed it**: the mock kept the requested URI as the catalog
  resource; ahpd rewrites it (`ahp-session:/<uuid>` → `opencode-acp:/<uuid>`).
- **Rule**: the `createSession` response is `null` — no identity. The
  session URI is **client-chosen**; correlate by subscribing to the exact
  requested URI (protocol instruction), then resolve the canonical catalog
  identity by exact uuid-suffix equality. `root/sessionAdded` carries no
  request-correlation field, so the event stream can never disambiguate
  concurrent creations by different clients.

### The chat URI is derived from the alias you used
- **Layer**: ahpd.
- **Symptom**: snapshot `defaultChat` ≠ catalog `defaultChat` for the same
  session; exact chat-equality lookups fail.
- **Rule**: resolve the canonical identity first (see above) and use the
  catalog's chat; match attachments by resource *or* chat URI.

## Model catalog

### The model list is empty until a session has run (ACP)
- **Layer**: protocol + ahpd (`packages/agent-acp`).
- **Symptom**: `/model` answers "No models advertised" for a fresh agent, even
  though the agent itself shows up in the root snapshot.
- **Why tests missed it**: the mock seeds the root snapshot with a full model
  list; the real host advertises every ACP agent with `models: []` at boot.
- **Rule**: ACP advertises models on `session/new` and `session/update`, never
  on `initialize` — the host cannot ask before a session exists, and its agent
  `probe` returns `{ models: [], customizations: [], commands: [] }` without
  spawning a server (ahpd `agent-acp/src/agent.ts`). The root snapshot
  therefore names the agent with an empty `models` list, and that emptiness is
  a real answer, not a loading state. The list fills only after a first
  session runs: the `session/new` handshake hears the server's model option,
  the host reads it and republishes via `root/agentsChanged`
  (`agent-acp/src/session/config.ts`, `configOptionsChanged`). No command,
  subscription, or re-subscribe can make the host learn the list sooner —
  `/model`'s fresh `ahp-root://` re-subscribe only picks up a publish the
  bridge's pump missed. The learned list is in-memory on the host: after a
  daemon restart it is gone until some session runs again.

### Verified against the real host (2026-11-14, ahpd 0.14.0)
- **Chain observed live**, all three steps in the journal within seconds:
  1. `/new` → host logs `created opencode-acp:/<id>` — **no model learning,
     no `root/agentsChanged`**; the ACP server is *not* spawned at create.
  2. First user message → host spawns the server, `session/new` handshake
     reports models: host logs `opencode-acp: 73 model(s): …`, then publishes
     `root/agentsChanged` (bridge: `agents changed (2) [opencode-acp:73, pi-acp:0]`).
  3. `/model` → fresh root snapshot carries `n=73`, keyboard renders.
- **Where models are NOT** (each checked live, all empty for a fresh agent):
  - `SessionState.config.schema.properties` on the session channel — contains
    only `permissionMode` for ACP agents; no model enum, no controls.
  - `resolveSessionConfig` answer — its schema has no `model` property for
    ACP agents (the web UI's New-session form falls back to the root list
    for exactly this reason, ahpw `New.tsx`).
  - Root catalog before the first turn: `agents=[opencode-acp:0, pi-acp:0]`.
- **Cost implication (bridge UX)**: picking a model *before* the first turn
  is impossible by protocol design — the model list does not exist yet, and
  the first message both spawns the agent and (usually) runs on the default
  model, so choosing a model first costs one throwaway turn. A true fix
  (spawn-on-create, or a `probe` that reports models) belongs in ahpd, not
  the bridge.
- **Web UI parity**: the web UI's composer model list reads the same root
  `AgentInfo.models` (`ahpw/Composer.tsx`), so it also shows nothing until a
  turn has run on the same host.

### Root cause found: the installed plugin lazy-spawns the ACP server
- **Layer**: ahpd plugin version difference (`@ahpd/agent-acp`), not the
  bridge, not the protocol.
- **What happens on `createSession`** (installed `@ahpd/sdk 0.14.0`):
  `createSession` → `createProviderSession` → `agent.create(wired)`. Model
  learning is wired as `onHandshake → learnModels(uri)` (`host/spawn.js:1480`),
  which reads `lead.models()` and publishes `root/agentsChanged` **only when
  non-empty and changed** (`host/catalogue.js:603`). The host is ready to
  learn models at create time.
- **Installed `@ahpd/agent-acp 0.14.0`** (`~/.config/ahpd/node_modules/
  @ahpd/agent-acp/dist/session.js:46-50`), verbatim: "The server is spawned
  **lazily, on the first turn**, so a session somebody opened and never used
  costs no subprocess." `acpSession()`'s `create` returns at once;
  `ctx.open()` (process spawn + ACP `session/new` handshake) runs only in the
  turn path (`session/turn.js:289`) and on-demand config lookups
  (`session/config.js:273/307/344`). `models()` (`session/config.js:241`)
  reads the handshake's model option — empty until something calls `open()`.
- **Thirdparty copy (newer) already fixes it**: `packages/agent-acp/src/
  session.ts:447-459` — "The server is opened **before the session is
  answered**, so the state a client is first served carries what the server
  offers, its modes, its options and its models" (VS Code citation at
  `agentHostStateManager`); `create` ends with
  `ctx.open().then(() => session, …)` — eager open at creation, so models
  are learned and published during `createSession`, before any message.
- **Trade-off**: the 0.14.0 laziness saves a subprocess for a session that
  is opened and never used; the eager open pays that cost at create time.
  A middle path — spawn on create, close after inactivity (TTL sweep on the
  server process) — is a plugin-side idea to evaluate (`quietSince` already
  exists on held sessions; a wake path exists for sleeping sessions).
- **Fix for the bridge's host**: upgrade `@ahpd/server` + `@ahpd/agent-acp`
  to a version with the eager open. Until then, choosing a model before the
  first turn costs one throwaway turn on this host — the bridge cannot
  change that by protocol design.
- **Session config schemas carry non-model enum controls** (live, 2026-11-14
  stg): a session's `config.schema.properties` can include enum properties
  that are not model lists — e.g. `reasoningEffort` (low/medium/high). A
  "pick any string-enum property" heuristic on the /model keyboard grabbed
  that on a second call and showed reasoning options as models. The
  config-based model sources must read exactly `properties['model']` (the
  same field in both the session-state snapshot and `resolveSessionConfig`);
  anything else must fall through to the root catalog.

## Event delivery

### The bot process is not the connection's memory — restarts orphan turns
- **Layer**: our bridge (process lifecycle) + protocol (subscriptions,
  snapshots, and chat state are all per connection).
- **Symptom** (live, 2026-11-14 stg journal): a turn was dispatched and the
  service was SIGTERMed mid-stream; the host finished the turn (visible in
  the web client, which has its own connection) but Telegram got nothing.
  The next user message silently fell back to first contact and started a
  brand-new session.
- **Root cause**: subscriptions, attachment, and chat state are per
  process; the host's sessions survive, the bot's view does not.
- **Validated design** (user decision): the bot CANNOT know which session
  or turn the user still considers theirs — completed turns have no
  reliable attribution from the Telegram side, and a silent re-attach
  would "switch" the user onto a session they may have already finished
  elsewhere (parallel TG/web work). So the bridge never guesses: on boot,
  if the host reports busy sessions, it announces them proactively as the
  same /sessions list, and the user re-attaches explicitly. A mid-turn
  attach lands on a live subscription, so the remainder of the
  interrupted turn arrives through the normal event path; attaching to a
  turn that already finished shows it as idle (the result stays where it
  was produced).
- **Rule**: no cross-restart client-side memory of turns or attachment.
  Recovery is host state + explicit user choice, not reconstruction.

### Bot deaf after attach: no turn output, no errors, tests green
- **Layer**: protocol (delivery is per-subscribed-channel) + our mock.
- **Symptom**: "session created" then silence; the real host logged the
  turn error nobody saw.
- **Why tests missed it**: the mock broadcast actions to all subscribers;
  the real host delivers only to channels the connection subscribed to.
- **Rule**: turn events flow on the **chat** channel only — subscribe to
  the session's chat on every attach path. Session/root subscription is
  not enough. The supervisor replays subscriptions on reconnect.

### `chat/error` finalizes the turn by itself
- **Layer**: protocol.
- **Symptom**: bridge waiting for `turnComplete` after an error kept a dead
  turn "in flight"; no `turnComplete` follows (reducer: `endTurn(Error)`).
- **Rule**: clear turn state in the `chat/error` branch.

### Response parts are `{kind, content}`, not `{type, text}`
- **Layer**: protocol.
- **Symptom**: even successful turns rendered nothing live.
- **Why tests missed it**: the mock emitted the same invented shape the
  bridge read.
- **Rule**: `chat/responsePart` part: `{kind: "markdown", content}`;
  `chat/error` part: `{kind: "error", error: {message}}`; resumable errors
  carry `resumable: true` and are resumed with `chat/turnResume`.

### The final text is not in the stream — it is in the chat state
- **Layer**: protocol + ahpd.
- **Symptom**: bot silent on every successful turn while the web UI showed
  the answer; only errors surfaced.
- **Why tests missed it**: the mock emitted `chat/responsePart` with the
  full text inline; ahpd creates the markdown part with **empty content**
  and streams the text via `chat/delta` appends — interleaved with
  `chat/reasoning` deltas and tool-call parts.
- **Rule**: never accumulate stream events for display. Maintain the
  chat state (subscribe snapshot + `chatReducer` over actions) and, at
  `chat/turnComplete`, render the finished turn's markdown parts
  (protocol: "derive display text by concatenating markdown parts").
  `fetchTurns` is NOT the live transcript: it pages **older** turns and
  answers `{}` with a `chat/turnsLoaded` notification — the live turns
  live in the chat state.

### Trust has two different flows, neither in the AHP protocol
- **Layer**: ahpd (agent-acp plugin + SDK trust module).
- **Symptom**: hard refusal "…is not a folder this host trusts…" at turn
  start; no question is ever sent to the client for session starts —
  ACP carries no trust field.
- **Rule**: the remedy the web client uses is a **client-side push**:
  `root/configChanged` with `config.workspaceTrust =
  {enabled: true, trustedUris: [file://...]}` on the root channel — a
  PER_CONNECTION key that vouches for folders on that connection only.
  **The client's own pushed value is readable back** in the root snapshot's
  `config.values` (verified live), so a client can compare the session's
  `workingDirectories` against it and ask BEFORE dispatching — no error-text
  parsing needed for the primary path. A separate flow (working-directory
  moves) is a genuine server→client request,
  `vscode/requestWorkspaceTrust {workspace}` → `{trusted}`. The refusal
  text itself is only the reactive fallback's trigger, and the folder is
  still taken from `workingDirectories`, never parsed from the message.

### Server→client requests exist outside the protocol's command maps
- **Layer**: ahpd.
- **Symptom**: the host refused a folder with "not a folder this host
  trusts"; the client never saw the question.
- **Rule**: ahpd asks the **connection** `vscode/requestWorkspaceTrust`
  `{workspace}` and expects `{trusted: boolean}`. It is not in the SDK's
  `ServerCommandMap`; install a generic `setServerRequestHandler` on
  `handle.rawClient()` **after every (re)connect** (fresh client per
  generation). Unanswered requests → host refuses.

## Mock seams

### A hand-rolled mock validates the implementation against itself
- **Layer**: our mock.
- **Symptom**: the three bugs above were all invisible: the mock mirrored
  the bridge's invented part shapes and had no subscription gating.
- **Rule**: the mock must enforce protocol delivery semantics
  (subscriptions gate actions) and mirror the real wire shapes exactly.
  When the mock and the bridge are written from the same (mis)reading,
  only a live host reveals the gap — prefer wire-shape fidelity over
  convenience shapes in mocks.

## Telegram / grammy

### callback_data is capped at 64 bytes
- **Layer**: Telegram.
- **Symptom**: (latent) sending session resource URIs or turn/request ids
  in callback data fails or truncates.
- **Rule**: carry short opaque keys (`inp:<n>`) and resolve them in an
  in-memory map; keys die with the turn (`expirePrompts`) or the prompt
  times out.

### Receipt ack (🤔) — semantics and limits of setMessageReaction
- **Layer**: Telegram.
- **Facts**:
  - The bridge reacts 🤔 to every owner update that passes gating (text,
    photos, commands — `src/tg/bot.ts` owner-gate middleware →
    `Bridge.ack`). The reaction **lingers by design**: no cleanup or
    replacement yet. Removing/replacing it later needs the *incoming*
    message id plumbed into per-turn state — the existing id tracking
    (`trustPrompts`/`toolConfirms`) covers only the bot's own prompt
    messages, not user messages.
  - `setMessageReaction` **replaces the whole reaction list**: if the user
    already reacted to their own message, the ack wipes their reaction.
    (Not yet live-verified against stg.)
  - A bot can set **one** reaction per message; custom emoji only if
    already on the message or admin-allowed; paid reactions are off-limits.
  - Chats can forbid reactions entirely → API error; every reaction site
    wraps in try/catch and logs (trust 🤝, tool-confirm outcome, ack) so a
    restricted chat never fails a turn.
- **Rule**: reaction sites are fire-and-forget affordances, never part of
  turn correctness — test/reaction.test.ts pins this.

### Re-answering a callback query is an API error
- **Layer**: Telegram.
- **Rule**: acknowledge exactly once per tap — branches that answer with
  text must not run after a generic acknowledge.

### Inline keyboards ride on the last chunk only
- **Layer**: Telegram (+ our 4096 splitting).
- **Rule**: when a message is split into `n/m` chunks, attach
  `reply_markup` to the final chunk only.

### `editMessageText` 400s on identical content
- **Layer**: Telegram.
- **Rule**: re-rendering a message to the exact same text (/status twice in
  a row onto one message) is an HTTP 400 "message is not modified" — treat
  it as success, not a failure.

### Pinning is write-only: no enumeration, no deletion notice
- **Layer**: Telegram.
- **Rule**: a bot can pin any non-service message in a private chat without
  administrator rights (unlike groups); pass `disable_notification: true` to
  keep the pin silent. But pins cannot be read back usefully: `getChat`
  exposes only the LATEST pin (no list-all), and deleting a pinned message
  pushes NO update — a bot tracking its pin flies blind and can only guess
  by comparing `getChat().pinned_message.message_id`. This blindness is why
  the pinned status card was removed (2026-02): pins stacked after restarts,
  and deleted cards surfaced only as failed edits. Any future pin feature
  must self-heal via `getChat` comparison, not a remembered message id.

### Per-bot identity is per-bot, not per-chat
- **Layer**: Telegram.
- **Rule**: `setMyName`/`setMyDescription` apply to every chat the bot is
  in at once, and Bot API rate-limits bot-metadata updates — never
  per-session or per-message state. Chat identity signals for one bot with
  one owner live in the chat itself, not the bot's profile.

### Private-chat topics: the Bot API can create but not list topics
- **Layer**: Telegram.
- **Facts** (Bot API 9.3/9.4, full record in docs/research-topics.md):
  `createForumTopic` works in a private chat, but there is **no
  `getForumTopics`** in the Bot API, and topic deletion arrives only as
  message-deletion updates — there is no "topic deleted" event.
- **Rule**: a bot that uses private-chat topics must keep its own
  persisted `message_thread_id → session` map; Telegram cannot be asked
  what topics exist. Stale bindings must self-heal. Also: `pinChatMessage`
  has no `message_thread_id` (chat-wide pins only), and
  `closeForumTopic`/`reopenForumTopic` are supergroup-only.
- **Enablement**: BotFather Mini App → Bot Settings → Threads Settings
  (not exposed in the BotFather chat menu). `getMe.has_topics_enabled`
  tells whether it is on. Enabling it makes 15% of in-bot Telegram Stars
  purchases a non-refundable fee (Bot Developer ToS §6.2.6).

### Private-chat topics: writes by explicit thread id fail, reply-to works
- **Layer**: Telegram (server-side, twice in 2026).
- **Symptom**: `createForumTopic` succeeds and returns a
  `message_thread_id`, but every write into it fails with
  `400 Bad Request: message thread not found`; `deleteForumTopic` answers
  `TOPIC_ID_INVALID`; during the 2026-11-09→10 outage `createForumTopic`
  itself failed with `BOT_TOPIC_WRONG_HOME` and user-created topics
  dissolved (tdlib/telegram-bot-api#905, #944; same class after the 10.0
  rollout: #847).
- **Why it matters here**: the topic id is the only session selector the
  bot has, so a refused write loses the answer.
- **Rule**: write path = explicit `message_thread_id` → retry with
  `reply_parameters.reply_to_message_id` pointing at a message in that
  topic (delivered into the topic even when the explicit id is refused,
  #905, 2026-11-16) → fallback to a thread-less post in the General topic
  with a marker. Topics are an enhancement over a working single-chat
  mode, never the foundation.
- **Rule**: `sendChatAction` returns `ok` for an invalid thread id — it
  is NOT a topic-validity probe (#944).

### The turn's answer is the trailing markdown run, not every markdown part
- **Layer**: AHP / bridge.
- **Rule**: `chat/turnComplete` carries no text — the turn transcript's
  `responseParts` is the record. A multi-round turn interleaves earlier
  rounds' markdown narration with `toolCall`/`reasoning` parts, so
  concatenating ALL markdown parts dumps intermediate chatter. The turn's
  answer is the run of markdown parts from the bottom up to the first
  non-markdown part (`finalMessageOf`, src/bridge.ts). ahpd's own webhook
  bot takes the same view (join markdown parts at `turn_end`,
  packages/webhook/src/plugin.ts).

### A session is born title-less; the title arrives mid-turn on the root channel
- **Layer**: AHP / bridge.
- **Rule**: a fresh session's `SessionSummary.title` is provisional — ahpd
  seeds it EMPTY (VS Code parity: a session is titled from its FIRST
  message, `normalizeTitle`, ahpd sdk/src/sessions/catalog.ts) and sends the
  real title later as `root/sessionSummaryChanged { changes: { title } }`
  (partial `changes`, not a full summary), possibly while the turn is still
  running. Anything rendered from `listSessions` at creation time is stale
  the moment the first message lands — one reason the pinned status card was
  removed (2026-02). Anything that shows the title must re-render on
  `sessionSummaryChanged` events for the attached session, not only on
  /status (ahpd emits the event when `was.title !== now.title` —
  sdk/src/host/catalogue.ts `surfacedSessionChanged`).

## Env parsing

### `Number()` treats whitespace as 0
- **Layer**: JS.
- **Symptom**: `AHP_MAX_RECONNECT_ATTEMPTS=" "` silently disabled retries.
- **Rule**: trim + strict `/^\d+$/` parsing for numeric env vars.

## Tool confirmation

### Live-verified shapes (stg probing, 2026-11-15)
- **Layer**: AHP / bridge.
- **Rule**: tool confirmation flows as TWO `chat/toolCallReady` actions:
  first `{ confirmed: "not-needed", toolInput }` (announcement), then a
  re-dispatch with `{ invocationMessage, confirmationTitle, options }` when
  the permission policy gates the call (tool → `pending-confirmation`).
  ahpd options are `[{id:"once",label:"Allow once",kind:"approve",group:1},
  {id:"always",label:"Always allow",kind:"approve",group:1},
  {id:"reject",label:"Reject",kind:"deny",group:2}]` — labels/ids are
  host-owned; a client must render them verbatim, not invent Approve/Deny.
- **Symptom**: the bridge's "waiting for input this bot cannot handle yet"
  fallback is triggered by `session/inputNeededSet` on the SESSION channel —
  ahpd echoes the permission ask as `{ request: { kind: "toolConfirmation",
  toolCall: { status: "pending-confirmation", ... } } }`, not via
  `chat/inputRequested`.
- **Rule**: a deny answered with an option carries NO `reason` field:
  `chat/toolCallConfirmed { approved: false, selectedOptionId: "reject" }`.
  The tool then completes with `result.success: false` and an error message.
- **Rule**: ahpd often repeats `confirmationTitle` as `invocationMessage`
  (live: both `"/etc"` for a gated read) — clients must dedupe the prompt
  text or the same line renders twice. The gated dispatch also repeats the
  announcement's `toolInput`, so `tool:`/`args:` lines can be rendered from
  the second dispatch alone; the tool NAME however rides only the
  announcement / `toolCallStart`.

### Telegram outbound formatting (md-to-telegram)

- **Layer**: Telegram (+ our `src/tg/format.ts` wrapper over `md-to-telegram`).
- **Rule**: the 4096-char limit counts characters **after entity parsing** —
  `<b>hi</b>` is 2 visible chars, `&lt;` is 1. Splitting must size on visible
  length, which `splitMessage` does; our prefix accounting (`n/m `) is plain
  text and subtracts worst-case prefix room before splitting.
- **Rule**: `toTelegramHTML` only recognizes a fence when the opening ``` is
  on its own line (after a newline). Inline ``` mid-sentence ("text ```html")
  stays literal text, not a code block — LLM output does this; no fix needed
  but don't be surprised by literal backticks.
- **Rule**: on Telegram's `400 can't parse entities` the whole message fails
  (no partial render); `send()` retries the chunk without `parse_mode`.

### Image attachments (photo → agent, live-verified 2026-11-15)

- **Layer**: ahpd + bridge photo pass (docs/image.md).
- **Finding**: ahpd **rewrites a client-sent `embeddedResource` attachment**
  on acceptance: it persists the bytes to
  `~/.config/ahpd/sessions/attachments/<session-id>/<uuid>-<label>.jpg` and
  the turn's message then reports the attachment as
  `{ type: "resource", uri: file://…, contentType: "image/jpeg", sizeHint,
  _meta: { "vscode.agentHost.snapshotAttachment": { isSnapshot: true } } }`.
  The content survives; only its wire shape changes. Because the rewritten
  attachment is a *snapshot* with an image mime, ahpd's `partsOf` inlines it
  as an ACP image block — the agent sees the picture.
- **Consequence for tests**: MockAhpHost should NOT be made friendlier by
  simulating the rewrite; the assertion target is the client's dispatched
  `embeddedResource`, and the rewrite is ahpd-internal. If a future test
  needs the rewritten shape, it belongs to a smoke tier against a real host.
- **Rule**: the trust gate fires for photos too (folderNeedsTrust before
  dispatch). The offer carries no held message — a photo has no text to
  re-dispatch — so after the Allow tap the user re-sends the photo. Live
  flow: photo → offer → tap Allow → resend → dispatched.
- **Fact**: Telegram's `::photo` variants arrived ~243 KB for an iPhone
  photo (server-side compression) — far below ahpd's 5 MB IMAGE_LIMIT; the
  oversize check is expected to stay a dead path for compressed photos.
- **Fact**: service messages (Bot API service updates, e.g. a new chat
  member from a different user id) arrive as `kinds=message` with no text
  and no photo — they fall to `handleNonText` and are answered "Text only
  for now." Harmless but noisy; distinguish if it ever matters.

## Agent config / discovery

### An agent config file is picked up only if named after the internal agent id
- **Layer**: ahpd (`@ahpd/agent-acp` plugin).
- **Symptom**: a config dropped into `agents/` for an ACP agent is silently
  ignored — none of its settings take effect, with no error.
- **Why tests missed it**: this is a host-side discovery convention; the
  bridge never reads agent config files, so no test exercises the naming rule.
- **Rule**: ahpd finds an agent's record at `agents/<internal-id>.json` — the
  filename must equal the agent's internal id **exactly** (e.g.
  `pi-acp.json` for `pi-acp`). A file under any other name is never picked
  up; rename it to the internal id before expecting its settings to apply.

## Injected instructions (host-side prompt pollution)

### The host prepends its own tool boilerplate to the first prompt (ACP)
- **Layer**: ahpd + `@ahpd/sdk` (not pi, not the bridge, not the protocol).
- **Symptom**: the agent behaves as if told to call a tool it was never
  given — e.g. `add_artifact_or_reference` ("Record notable artifacts and
  references … so they are surfaced next to the chat input"), "do not record
  commits you create unless the user asks". It reads like a system-prompt
  section from pi or from us; it is neither, and the tool is absent from the
  tool list.
- **Where the words live** (traced 2026-11-15, `@ahpd/sdk` 0.14.0 installed
  at `~/.config/ahpd/node_modules/@ahpd/sdk`):
  `src/tools/artifacts.ts:182` (`ARTIFACT_TOOLS_INSTRUCTION`, mirrored in
  `dist/tools/artifacts.js:162`) → attached as each `HostTool.instruction`
  (`:199`) → collected by `src/host/tooling.ts:2032` (`instructions(uri)`,
  which walks `ctx.contributing` = everything `hostTools()` contributes,
  `src/tools/index.ts:26`) → handed to the backend as `Start.instructions`
  (`src/host/spawn.ts:985,1035`).
- **Rule (ACP-specific)**: ACP has no system-prompt channel, so
  `packages/agent-acp/src/agent.ts:241` + `session/turn.ts:324` prepend the
  strings as **text blocks of the first prompt of the chat** — "an ACP server
  keeps its own system prompt". So pi sees host text in the user turn, and it
  is said **once per chat**, not per turn. It is invisible in the wire shapes
  we assert on: the bridge never sends it, MockAhpHost never holds it.
- **Rule (no clean knob)**: it is not gated by anything we control.
  `artifactTools` exists only as a VS Code *root-config* mirror
  (`src/vscoderootconfig.ts:199`, default `false`) and is never read by the
  host; the only permission filter on contributed tools is
  `advancedPermission` (`tooling.ts:411`), and artifact tools set none.
  `hostTools: false` (agent-acp plugin option, or a record's
  `config.hostTools`, e.g. `~/.config/ahpd/agents/pi-acp.json`) drops the
  *tools* — the HTTP tools server is not started
  (`agent-acp/src/session/opening.ts:162`) — but `instructions(uri)` does not
  consult it, so on the source the wording still arrives. Only a real probe
  of that claim settles it.
- **Rule (actual off switch)**: remove the tools from the installed SDK copy,
  `~/.config/ahpd/node_modules/@ahpd/sdk/dist/tools/index.js` (`hostTools()`
  spreads `artifactTools()` at `:24`). Reverts on any `ahpd` update/reinstall,
  so treat it as a local experiment, not configuration.
- **Consequence for the bridge**: don't chase this in tests or in
  `MockAhpHost` — it is host chrome around the model, and adding it to the
  mock would be simulating a layer we do not own.

## rc.3 daemon deltas against 0.14 (bridge-compat, live-verified 2026-11-15)

###rc: the catalog lists a session only at its first turn
- **Layer**: ahpd rc.3 (fork, verified against `~/Documents/projects/thirdparty/ahpd-fork`
  at rc.3, scratch daemon on 9188/9189). 0.14 lists a created session
  within milliseconds.
- **Symptom**: on rc.3 a just-created session subscribes fine, carries a
  default chat, but `listSessions` has no entry and `lifecycle` reads
  "creating" until the first turn runs; the bridge's old canonical-identity
  wait then timed out ("/new never confirmed").
- **Rule**: attach from the created identity at once — the uuid is ours by
  construction and preserved by any host rewrite, so no other session's
  summary can be mistaken for it. Refine the attachment on
  `root/sessionAdded` arrival; verify a pre-catalog attachment by
  subscribing to the session channel (proof the host still knows it), never
  by a wall clock — a fixed grace expired exactly in the idle before the
  user's first message.
- **Corresponding upstream shape**: the trust and `artifactTools` root-config
  halves are server-held now (`root-config.json` next to `config.json`); the
  schema mirror in `vscoderootconfig.ts` declares them, the store files hold
  the values.

### pi: image support is decided by the model entry's capability flags, not ACP
- **Layer**: pi's own request building (seen 0.15-rc pipeline too, both fine once set).
- **Symptom**: `(image omitted: model does not support images)` in the LLM
  request for a model that does take images; ACP-side
  `promptCapabilities.image: true` was correctly advertised and honored.
- **Rule**: for a custom OpenAI-compatible provider, the model's entry in pi's
  model config must declare the capability explicitly; the ACP advertisement
  and ahpd's `blocksFor` gate only pass through what pi accepts.

### The bridge turns a photo's caption into the attachment label (fixed in-tree)
- **Symptom**: photo+caption arrived at the model as an image-only turn —
  no text, and the caption living as the attachment's filename.
- **Rule**: the caption is the turn's text; the label is only a filename.
  A photo with a caption is one question attached to one picture, and an
  empty-text turn leaves the model holding an image with no ask.

### Inline keyboards are the only centered surface in the Bot API
- **Layer**: Telegram (client rendering).
- **Symptom**: the session list (`bridge.ts:1138`) is an inline keyboard,
  one button per session — the rows render centered and the labels are
  centered inside the button, so a list of 10 sessions reads as centered
  fragments, not a scannable column. Cognitive load, hard to compare rows.
- **Rule**: **inline keyboards are for ≤3 short actions only.** Anything
  list-shaped goes in the message body, which is always left-aligned. Since
  Bot API 10.1 (2026-06-11) the body can be a **rich message**
  (`sendRichMessage`) with real lists, tables (per-cell `align`), and
  **buttons inside the text flow** (`<tg-button-row align="left">`,
  `RichTextButton`) — left-aligned, with the action in reading order.
  Full catalogue: docs/research-ui-elements.md.
- **Note**: the rich-message HTML parser is *not* the regular message HTML
  parser — `md-to-telegram` output (regular-message HTML subset) is not
  automatically valid rich HTML.

### Rich messages have no capability negotiation
- **Layer**: Telegram.
- **Facts**: rich messages (Bot API 10.1) and HTML widgets (10.4) are
  recent; the Bot API exposes no way to ask "does this client render rich
  messages?" — `getMe` has no such flag, and `Message.rich_message` is
  only present on messages the bot sent.
- **Rule**: keep a plain-text `sendMessage` fallback for every rich
  message, and verify rendering on the real client before relying on it.
