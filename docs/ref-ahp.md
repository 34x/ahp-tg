# AHP SDK quick reference

`@microsoft/agent-host-protocol@1.1.0` (installed). Client-side only — there is
no server-side host implementation in the package. Facts verified against the
installed source; use as the implementation reference for the AHP half of the
bridge.

## Building blocks

| Piece | What it is |
| --- | --- |
| `AhpClient` | Low-level client over an `AhpTransport`: `initialize`, `reconnect`, `subscribe`/`unsubscribe`, `dispatch(channel, action)`, `events()`, `stateChanges()`. |
| `WebSocketTransport.connect(url)` | Real transport. It cannot send handshake headers (global WebSocket API); the SDK suggests query-param auth, but the reference host `ahpd` requires `Authorization: Bearer` (or `x-api-key`) **headers** on the upgrade request — open the socket yourself and use `WebSocketTransport.fromSocket`. |
| `InMemoryTransport` | Bidirectional in-process transport for tests. |
| `MultiHostClient` + `HostClientHandle` | Higher-level per-host supervisor: built-in backoff/reconnect, root-state mirror, session-summary cache. Usable even for a single host. |
| `AhpStateMirror` | Applies snapshots/actions into typed state maps. |
| Reducers | Per-channel `reducer` exports; `rootReducer` for root. |

## Key state

- **Root state**: `agents: AgentInfo[]` — `provider`, `displayName`,
  `description`, `models: SessionModelInfo[]` (`id`, `provider`, `name`,
  `policyState`, …). **The model catalog is root-level, not session-level**;
  no `listModels` command exists — the catalog arrives with the root
  snapshot and updates via the `root/agentsChanged` action. **Lifecycle:
  at boot the list is empty** — ACP advertises models on `session/new` only,
  the host's agent `probe` returns none, and a filled list is published
  via `root/agentsChanged` only after some session has run (see
  pitfalls.md, "The model list is empty until a session has run";
  verified against ahpd 0.14.0: session *create* does not spawn the ACP
  server — the first user message does, and only the handshake that
  follows reports the models). The session state config
  (`SessionState.config.schema`) and the `resolveSessionConfig` answer
  carry **no** model property for ACP agents — the root catalog is the
  only place models appear. A selection is
  `ModelSelection { id, config? }` carried per message: `Message.model` on
  the dispatched `chat/pendingMessageSet` message ("the model this message
  will be sent with"); absent = host default. There is no session-level or
  chat-level model field; clients MAY mirror the pick into the chat draft
  (`chat/draftChanged`), which the bridge does not do.
- **Session summary** (`listSessions` items): `resource` (URI), `title`,
  `provider` (agent), `workingDirectories`, `status` (bitset), `createdAt`,
  `modifiedAt`, `chats: SessionChatSummary[]`, `defaultChat`.
- **Session status bitset** — use bitwise `&`, not equality:
  `Idle`, `InProgress`, `InputNeeded`, plus `Error`, `IsRead`, `IsArchived`.
  "A turn is running" = `status & InProgress`.
- **Session state**: same fields inlined, plus `lifecycle`
  (`creating|ready|failed`), `chats: ChatSummary[]`, `defaultChat`, config.
- **Chat state**: `turns: Turn[]` (tail window; cursor indicates more history),
  `queuedMessages`, active-turn fields, tool calls.
- **`Turn`**: `id`, `message` (user message), `responseParts: ResponsePart[]`
  — complete turn content in stream order (text, tool calls, reasoning,
  content refs). **Display text = concatenation of markdown parts.**
  Also `usage`, `state` (how the turn ended), `duration`.

## Commands (client → server)

| Command | Params that matter for the bridge |
| --- | --- |
| `listSessions` | `channel: ahp-root://`, optional `limit`/`cursor` pagination; server orders most-recently-modified first. |
| `createSession` | Required: client-chosen session URI (e.g. `ahp-session:/<uuid>`). Optional: `provider`, `workingDirectories`, `config`, `activeClient`. **Create-with-defaults = URI only.** The bridge seeds `provider` + `workingDirectories[0]` from the `/new` pickers when used, else from the attached session when there is one. |
| `resourceList` | `channel: ahp-root://`, `uri: file://…` — the `/new` folder browser's listing (directories first). Requires a `file:` URI; a path must be converted first. |
| `disposeSession` | — |
| `createChat` | Capability-gated (`AgentCapabilities` multi-chat). Not needed: **every session starts with a default chat.** |
| `reconnect` | Replays from `lastSeenServerSeq`; snapshot on `subscribe`. |

## Actions (client-dispatchable ones we care about)

| Action | Notes |
| --- | --- |
| `chat/pendingMessageSet` | Submit user text. `kind: 'steering' \| 'queued'`; `id`; `message`. Host decides consumption. The /model pick rides on `message.model { id }` (see Root state above). |
| `chat/turnCancelled` | Cancel a turn. Needs `turnId` (from chat state) + `duration` (opaque, producer-supplied convention). |
| `chat/turnResume` | Resume after error — out of v0.1.0 scope. |

Server-emitted actions the bridge watches: `chat/turnStarted`, `chat/delta`,
`chat/responsePart`, `chat/toolCallStart/Ready/Complete`, `chat/turnComplete`,
`chat/error`, `chat/inputRequested`, `session/titleChanged`,
`session/chatAdded/chatRemoved`, `root/sessionAdded/Removed/SummaryChanged`,
`root/agentsChanged` (agent/model catalog refresh for `/model`).

## Tool-call confirmation / permission requests (NOT yet handled)

Agent permission prompts (opencode via ACP, and any agent that gates tools)
arrive through the **tool-call confirmation flow**, not `chat/inputRequested`
— a mid-turn InputNeeded without an input request means a tool is parked in
`pending-confirmation` (src/bridge.ts falls back to "waiting for input this
bot cannot handle yet"; this is the gap).

- **Request**: server dispatches `chat/toolCallReady` for the tool call —
  it transitions to `pending-confirmation` — carrying `invocationMessage`
  (what confirmation is needed), `confirmationTitle` (short prompt title,
  e.g. "Run in terminal", "Write file"), optional `riskAssessment`,
  optional `edits` (file-edit preview), and optional
  `options?: ConfirmationOption[]` (choices beyond allow/deny; answer with
  `selectedOptionId`). Mid-execution permission checks re-dispatch
  `toolCallReady` for an already-`running` tool (reducer test-cases
  026/027/028: running→pending-confirmation, approve→running,
  deny→cancelled).
- **Answer** (client-dispatchable, `chat/toolCallConfirmed`, union):
  - approve: `{ approved: true, confirmed: <ToolCallConfirmationReason>,
    editedToolInput?, selectedOptionId? }` → tool transitions to `running`.
  - deny: `{ approved: false, reason: Denied | Skipped, reasonMessage?,
    userSuggestion?, selectedOptionId? }` → tool transitions to `cancelled`.
  - Both carry the tool call's `turnId` + `toolCallId` (ToolCallActionBase).
- **Live-verified (stg probing 2026-11-15, see pitfalls.md "Tool
  confirmation")**: ahpd dispatches TWO `toolCallReady` actions — an
  announcement with `confirmed: "not-needed"` + `toolInput`, then the
  gated re-dispatch with `invocationMessage`, `confirmationTitle` and
  `options` (`once`/`always` approve, `reject` deny, `group` 1/2). The
  ask also surfaces as `session/inputNeededSet` on the session channel
  with `request.kind: "toolConfirmation"`. A deny via option sends
  `{ approved: false, selectedOptionId }` without `reason`.
- **Client-contributed tools** normally get `confirmed: 'not-needed'` and
  run without confirmation; the confirmation flow is for server-side/MCP
  tools gated by permission policy.

## Message attachments → what ahpd does with them

`Message.attachments` (chat state, `channels-chat/state.ts:878`) supports four
variants; the bridge plans to use `embeddedResource` (base64 + contentType).
Verified against `thirdparty/ahpd/packages/sdk/src/resources/attachments.ts`:

- **Image limits**: `IMAGE_LIMIT = 5 MB` raw bytes, `IMAGE_TYPES` = jpeg/png/
  gif/webp only (state.ts:37, :43). Text: `TEXT_LIMIT = 64 KB` utf8.
- **No rejection path.** An attachment that is oversize, unsupported mime
  (e.g. `image/heic`), or undecodable is **silently downgraded**: `partOf`
  returns undefined and `partsOf` appends a text line
  "The user provided the following references: - <label>" instead. The turn
  still runs; the agent just cannot see the content. An AHP/ACP *error* can
  still come later from the provider itself.
- **Images are gated by the agent's `promptCapabilities.image`** (ACP-level,
  not surfaced to AHP clients): without it, images also degrade to reference
  lines. PDFs never inline (not in IMAGE_TYPES, not `isTextual`) — reference
  line only.
- **`resource` attachments** (`file://`) are read and inlined only when the
  attachment is a *snapshot* the host wrote for this message; a workspace
  file referenced by URI becomes a reference line for the model to open via
  its own tools. This is why the bridge inlines instead of writing files.
- Bridge consequences (docs/image.md): inline only what satisfies IMAGE_LIMIT
  + IMAGE_TYPES; oversized/undecodable → our own inline TG reply before
  dispatch (ahpd would not error, it would just drop the content).

## Implications for the bridge spec

- `/status` fields (title, agent, working directory, state) are all
  session-level on `SessionSummary` — no extra calls. The `agents:` block is
  the same root catalog `/model` and the `/new` agent picker already read
  (`RootState.agents`, kept current by `root/agentsChanged`) — also no extra
  call, and it can legitimately be empty or model-less.
- "No streaming" = render once from `turns` after `turnComplete`; no
  edit loop, no delta handling needed for display.
- Reconnect path: snapshot on subscribe + seq replay is built into the
  protocol; `MultiHostClient` gives backoff for free.
- Mock host for tests: hand-roll a minimal JSON-RPC server over
  `InMemoryTransport` — surface is ~6 methods/actions
  (initialize, listSessions, createSession, subscribe+snapshot,
  pendingMessageSet, turn lifecycle emissions).

## Facts learned while building (installed 1.1.0)

- **Ambient const enums.** `SessionStatus`, `ActionType`, `PendingMessageKind`
  are `declare const enum` in the `.d.ts` but real runtime objects in the
  `.js`. `verbatimModuleSyntax` forbids referencing ambient const enums as
  values (TS2748), so it is switched off in `tsconfig.json`; without that,
  dispatch payloads and status bits can only be spelled as untyped literals.
- **Type imports.** `SessionSummary` (and the rest of the wire types) come
  from the package root; `/hosts` exports only `HostedSessionSummary`,
  `HostState`, `MultiHostClient`, `isConnected`, policy helpers.
- **`ReconnectPolicy` shape** is
  `{ backoff, jitter, maxAttempts: number | null, resetOnSuccess }` with
  `backoff: { kind: 'immediate' } | { kind: 'constant', delayMs } |
  { kind: 'exponential', initialMs, factor, capMs }`.
  `maxAttempts: 0` disables reconnecting; `null` retries forever.
  Tests use a short `constant` delay — `immediate` starves the event loop
  while a host is deliberately down.
- **`transportFactory` is consulted once per connect attempt.** That is the
  host-swap seam: queue a fresh `InMemoryTransport.pair()` half and the
  supervisor reconnects onto a brand-new mock host with no production-code
  changes. `AhpTransport.close()` takes no arguments.
- **`dispatch` is fire-and-forget.** It returns a `DispatchHandle`
  (`{ clientSeq }`), never a response: no ack, no host-side error. It throws
  only locally (`HostNotConnectedError` / `ClientClosedError`, or from a stale
  handle after a reconnect). So busy-state replies must be decided from the
  session summary, not from a dispatch outcome — and a message accepted while
  the host is down is simply lost.
