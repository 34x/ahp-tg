// Minimal hand-rolled AHP host for integration tests.
//
// Speaks the server side of the JSON-RPC wire protocol over one half of an
// `InMemoryTransport` pair; tests drive the bridge's `MultiHostClient`
// against it. Covers the v0.1.0 surface: initialize, reconnect, subscribe,
// listSessions, createSession, ping, dispatchAction; plus server-emitted
// `action` notifications and `root/sessionAdded` / `root/sessionRemoved` /
// `root/sessionSummaryChanged`.

import { PROTOCOL_VERSION, SessionStatus } from "@microsoft/agent-host-protocol";
import { InMemoryTransport } from "@microsoft/agent-host-protocol/client";
import type { AhpTransport, JsonRpcMessage } from "@microsoft/agent-host-protocol/client";

const ROOT = "ahp-root://";

type Snapshot = { resource: string; state: unknown; fromSeq: number };

export interface MockSession {
  resource: string;
  /** Resource alias the session was created under, when different from
   * `resource` (host fact: a chat uri embeds the creation alias, so turn
   * events flow on the chat named after it, not after the canonical alias). */
  createdAs?: string;
  provider: string;
  title: string;
  status: number;
  createdAt: string;
  modifiedAt: string;
  workingDirectories: string[];
  defaultChat: string;
  /** Chat uri the CATALOG names for this session (alias-encoded:
   * `ahp-chat://default/<b64(resource)>`). When present it rides the
   * `listSessions` summary like the live host does for pi-acp sessions —
   * and it is a PHANTOM whenever it names no runtime chat. */
  catalogChat?: string;
  turns: Array<{ id: string; text: string; startedAt?: string; parts?: unknown[] }>;
}

export interface MockAgent {
  provider: string;
  displayName: string;
  description: string;
  models: Array<{ id: string; name: string; provider: string }>;
}

export interface MockAhpHostOptions {
  /** Agents advertised at root; the first is the "host default" for new sessions. */
  agents?: MockAgent[];
  /** Sessions present at boot (persisted across bridge restarts). */
  sessions?: MockSession[];
  /**
   * rc.3 daemon semantics: a created session stays out of the session catalog
   * (`listSessions`, root snapshot, `sessionAdded`) until its first turn runs;
   * the catalog entry then appears titled from that first message. Off — the
   * 0.14 way, cataloged at once — is the default.
   */
  deferCatalogUntilFirstTurn?: boolean;
  /** Canned reply for auto-completed turns; undefined disables auto-complete. */
  turnReply?: (text: string) => string;
  /**
   * Intermediate response parts the auto-completed turn emits BEFORE its
   * final markdown part — earlier markdown narration, tool calls, reasoning,
   * exactly as a multi-round host does. Emitted as `chat/responsePart` (and
   * `chat/delta` for markdown), then the final markdown part follows.
   */
  turnIntermediateParts?: (
    text: string,
  ) => Array<
    | { kind: "markdown"; content: string }
    | { kind: "toolCall"; toolName: string }
    | { kind: "reasoning"; content: string }
  >;
  /** When set, the auto-completed turn fails: emit chat/error with this text. */
  turnErrorReply?: (text: string) => string;
  /**
   * Delay (ms) before the auto-completion half of a turn fires. While the
   * delay is pending the session is InProgress, so tests can switch state
   * (detach, kill the host) mid-turn. 0 (the default) completes in the same
   * tick as the dispatch; may be derived per turn from the message text.
   */
  turnCompleteDelayMs?: number | ((text: string) => number);
  /**
   * Delay (ms) before `createSession` resolves. Lets a test send a second
   * update while first contact is still in flight (spec §4 ordering).
   */
  createSessionDelayMs?: number;
  /** Directory entries `resourceList` answers with (the /new folder browser). */
  listing?: Array<{ name: string; type: "directory" | "file" }>;
  /**
   * Pre-creation session config answer (`resolveSessionConfig`): the schema
   * may carry a `model` property (enum/enumLabels) the /model keyboard reads.
   */
  sessionConfig?: { schema?: Record<string, unknown>; values?: Record<string, unknown> };
  /**
   * Session-state config served on the session channel snapshot
   * (`SessionState.config`) — what the /model keyboard's first source reads.
   */
  sessionStateConfig?: { schema?: Record<string, unknown>; values?: Record<string, unknown> };
  /** Dynamic enum completions `sessionConfigCompletions` answers with. */
  configCompletions?: Array<{ value: string; label?: string }>;
  /**
   * When set, the next turn pauses on a structured elicitation
   * (`chat/inputRequested`) instead of auto-completing. The turn resumes
   * when the client submits `chat/inputCompleted` for the request: `accept`
   * completes with the canned reply, `decline` ends the turn in error.
   */
  inputRequest?: { requestId: string; questionId: string; message: string };
  /**
   * When set, every turn start asks the client connection for folder trust
   * (`vscode/requestWorkspaceTrust`), exactly like ahpd does for untrusted
   * folders. `trusted !== true` refuses the turn with a hard chat/error.
   */
  trustAsk?: boolean;
  /**
   * When set, every `chat/turnCancelled` is rejected with this reason — the
   * spec's "server MUST reject when there is no active turn" branch, forced
   * deterministically so a test can observe how the client handles a refusal.
   */
  cancelRejection?: string;
  /**
   * Plugin-style trust refusal (like ahpd's agent-acp at session start):
   * turns fail with the "not a folder this host trusts" chat/error until the
   * client pushes `root/configChanged { workspaceTrust }` for the folder.
   */
  trustRefuse?: boolean;
  /**
   * When set, the turn parks a tool call in `pending-confirmation`, exactly
   * like ahpd's permission gate (docs/pitfalls.md "Tool confirmation"):
   * toolCallStart → toolCallReady {confirmed:"not-needed"} → toolCallReady
   * {invocationMessage, confirmationTitle, options} → session/inputNeededSet
   * {kind:"toolConfirmation"}; the session waits in InputNeeded until the
   * client dispatches `chat/toolCallConfirmed`. Approve resumes the tool
   * (running → completed) and the turn completes with the canned reply;
   * deny completes the tool with `success:false` and the turn ends with a
   * "permission denied" reply.
   */
  toolConfirmation?: {
    toolName: string;
    invocationMessage: string;
    confirmationTitle: string;
    toolInput?: Record<string, unknown>;
    options: Array<{ id: string; label: string; kind: "approve" | "deny"; group: number }>;
  };
}

export class MockAhpHost {
  private transport: AhpTransport | null = null;
  private seq = 0;
  private sessions = new Map<string, MockSession>();
  private agents: MockAgent[];
  private receivedDispatches: Array<{ channel: string; action: any }> = [];

  /** Per-session turnId of the auto-completeable/held turn that has not completed yet. */
  private inFlightTurns = new Map<string, string>();
  /**
   * Scheduled auto-completions, per session. A host that aborted a turn must
   * not go on to produce its reply: cancel kills the timer.
   */
  private pendingCompletions = new Map<string, ReturnType<typeof setTimeout>>();
  /** Params of the most recent createSession request (for assertions). */
  private lastCreateParams: Record<string, unknown> | null = null;
  /** The elicitation paused mid-turn, waiting for chat/inputCompleted. */
  private pendingInput: { session: string; turnId: string; reply: string } | null = null;
  private pendingConfirmation: { session: string; turnId: string; toolCallId: string; reply: string } | null = null;
  /** Responses awaited for server-initiated requests, keyed by request id. */
  private readonly serverRequestWaiters = new Map<number, (result: unknown) => void>();
  /** This connection's pushed root config (PER_CONNECTION keys, per ahpd). */
  private readonly connectionConfig: Record<string, unknown> = {};
  private receiveLoop: Promise<void> | null = null;
  private closed = false;

  /** Channels this connection is subscribed to; root is auto-subscribed. */
  private subscriptions = new Set<string>([ROOT]);

  /** Actions emitted since a given serverSeq, in wire order (for `reconnect` replay). */
  private wireLog: Array<{ serverSeq: number; channel: string; envelope: unknown }> = [];

  /** When set, the next `listSessions` request fails with this message (a real
   * host can error or stall its catalog; tests script that via this toggle). */
  private failListSessionsMessage: string | null = null;

  constructor(private readonly opts: MockAhpHostOptions = {}) {
    this.agents = opts.agents ?? [
      {
        provider: "test-agent",
        displayName: "Test Agent",
        description: "mock",
        models: [{ id: "test-model", name: "Test Model", provider: "test-agent" }],
      },
    ];
    for (const s of opts.sessions ?? []) this.sessions.set(s.resource, s);
  }

  /** The transport half the client connects to (the peer of our half). */
  static async pair(opts?: MockAhpHostOptions): Promise<[AhpTransport, MockAhpHost]> {
    const [clientSide, serverSide] = InMemoryTransport.pair();
    const host = new MockAhpHost(opts);
    host.attach(serverSide);
    return [clientSide, host];
  }

  attach(transport: AhpTransport): void {
    this.transport = transport;
    this.receiveLoop = this.loop();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.transport?.close();
    await this.receiveLoop;
  }

  // ── test-facing state ──────────────────────────────────────────────────────

  /** Create a session the way a host would (e.g. to seed a second session). */
  createSession(
    uri: string,
    params: { provider?: unknown; workingDirectories?: unknown } = {},
  ): MockSession {
    const now = new Date().toISOString();
    const provider = typeof params.provider === "string" ? params.provider : this.agents[0]!.provider;
    const workdirs = Array.isArray(params.workingDirectories)
      ? params.workingDirectories.filter((d): d is string => typeof d === "string")
      : [];
    const session: MockSession = {
      resource: uri,
      provider,
      title: "New session",
      status: SessionStatus.Idle,
      createdAt: now,
      modifiedAt: now,
      workingDirectories: workdirs.length > 0 ? workdirs : ["/work"],
      defaultChat: `ahp-chat:/${uri.replace(/^ahp-session:\//, "")}`,
      turns: [],
    };
    this.sessions.set(uri, session);
    if (this.opts.deferCatalogUntilFirstTurn === true) {
      // rc.3 semantics: the session exists, subscribes, holds a default chat —
      // but the catalog (listSessions, root snapshot, sessionAdded) learns of
      // it only when its first turn runs. See `drivePendingMessage`.
      session.title = "ACP session";
      (session as MockSession & { uncataloged?: boolean }).uncataloged = true;
      return session;
    }
    void this.transport?.send({
      jsonrpc: "2.0",
      method: "root/sessionAdded",
      params: { channel: ROOT, summary: this.summary(session) },
    });
    return session;
  }

  /** Drop a session (host-side disposal) and notify subscribers. */
  removeSession(uri: string): void {
    const s = this.sessions.get(uri);
    if (!s) return;
    this.sessions.delete(uri);
    void this.transport?.send({
      jsonrpc: "2.0",
      method: "root/sessionRemoved",
      params: { channel: ROOT, session: uri },
    });
  }

  listSessions(): MockSession[] {
    return [...this.sessions.values()]
      .filter((one) => (one as MockSession & { uncataloged?: boolean }).uncataloged !== true)
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  /** Catalog a deferred session: rc.3 lists it once its first turn has run. */
  private catalogOnFirstTurn(s: MockSession, text: string): void {
    const anyS = s as MockSession & { uncataloged?: boolean };
    if (anyS.uncataloged !== true) return;
    anyS.uncataloged = false;
    s.modifiedAt = new Date().toISOString();
    s.title = text === "" ? "New session" : text;
    void this.transport?.send({
      jsonrpc: "2.0",
      method: "root/sessionAdded",
      params: { channel: ROOT, summary: this.summary(s) },
    });
    void this.transport?.send({
      jsonrpc: "2.0",
      method: "root/sessionSummaryChanged",
      params: { channel: ROOT, summary: this.summary(s) },
    });
  }

  /**
   * Replace the advertised agent catalog (root state). Simulates a host that
   * fills model lists in AFTER the client's first root snapshot (backends are
   * probed lazily), without emitting `root/agentsChanged` — the next root
   * subscribe must see the new state, per the spec's subscribe contract.
   */
  setAgents(agents: MockAgent[]): void {
    this.agents = agents;
  }

  /** Script a catalog failure: the next `listSessions` request answers a
   * JSON-RPC error with this message (until cleared by passing ""). */
  failListSessions(message: string): void {
    this.failListSessionsMessage = message;
  }

  /** Params of the most recent createSession request (undefined before any). */
  get lastCreateSessionParams(): Record<string, unknown> | null {
    return this.lastCreateParams;
  }

  /** URI the most recent resourceList asked for (null before any). */
  lastListedUri: string | null = null;

  /** Params of the most recent resolveSessionConfig request (null before any). */
  lastResolveSessionConfigParams: Record<string, unknown> | null = null;

  get sessionCount(): number {
    return this.sessions.size;
  }

  get receivedActions(): Array<{ channel: string; action: any }> {
    return this.receivedDispatches;
  }

  /** The turn id currently in flight on `resource` (undefined when idle). */
  inFlightTurnId(resource: string): string | undefined {
    return this.inFlightTurns.get(resource);
  }

  /**
   * Host-side scripting of "another client put the session to work": the
   * session goes InProgress with a turn that never auto-completes — exactly
   * like a turn this bridge started and then detached from. Emits
   * `chat/turnStarted` to current subscribers; later subscribers learn the
   * turn from their snapshot (see chatState).
   */
  startTurn(resource: string, messageText: string): void {
    const s = this.sessions.get(resource);
    if (!s) throw new Error(`no session ${resource}`);
    if (this.inFlightTurns.has(resource)) throw new Error(`turn already in flight on ${resource}`);
    const turnId = `turn-${++this.seq}`;
    this.inFlightTurns.set(resource, turnId);
    this.setStatus(resource, SessionStatus.InProgress);
    this.emitAction(s.defaultChat, {
      type: "chat/turnStarted",
      turnId,
      startedAt: new Date().toISOString(),
      message: { text: messageText, origin: { kind: "user" } },
    });
  }

  /**
   * Host-side scripting of a retitle: ahpd seeds a session's title from its
   * first message (VS Code parity) and broadcasts `root/sessionSummaryChanged`
   * carrying the new title. The wire shape is the protocol's: `changes`
   * (partial), not a full summary.
   */
  setTitle(resource: string, title: string): void {
    const s = this.sessions.get(resource);
    if (!s) throw new Error(`no session ${resource}`);
    s.title = title;
    s.modifiedAt = new Date().toISOString();
    void this.transport?.send({
      jsonrpc: "2.0",
      method: "root/sessionSummaryChanged",
      params: { channel: ROOT, session: s.resource, changes: { title } },
    });
  }

  /** Set the session status bitset (Idle=1, Error=2, InProgress=8, InputNeeded=24…). */
  setStatus(resource: string, status: number): void {
    const s = this.sessions.get(resource);
    if (!s) throw new Error(`no session ${resource}`);
    s.status = status;
    s.modifiedAt = new Date().toISOString();
    this.emitSummaryChanged(s);
  }

  /**
   * Complete the currently in-flight turn on a session with a canned reply.
   * Turns created while auto-complete is disabled (or held via
   * `turnCompleteDelayMs`) never finish on their own; this lets a test
   * complete one on demand, using the turn's real id.
   */
  completeHeldTurn(resource: string, reply: string): void {
    const s = this.sessions.get(resource);
    const turnId = this.inFlightTurns.get(resource);
    if (!s || !(s.status & SessionStatus.InProgress) || turnId === undefined)
      throw new Error(`no in-flight turn on ${resource}`);
    this.inFlightTurns.delete(resource);
    if (reply !== "") {
      this.emitAction(s.defaultChat, {
        type: "chat/responsePart",
        turnId,
        part: { kind: "markdown", content: reply },
      });
    }
    s.turns.push({ id: turnId, text: reply, startedAt: new Date().toISOString() });
    this.setStatus(resource, SessionStatus.Idle);
    this.emitAction(s.defaultChat, { type: "chat/turnComplete", turnId, duration: 0 });  }

  /** Emit a server action on a channel (an `action` notification with an ActionEnvelope). */
  emitAction(channel: string, action: any, extra?: Record<string, unknown>): void {
    // Only subscribers receive actions. The root channel is auto-subscribed
    // (the SDK subscribes it during initialize); chat/session channels must
    // be subscribed explicitly, exactly like the reference host.
    if (!this.subscriptions.has(channel)) return;
    const serverSeq = ++this.seq;
    const envelope = { channel, action, serverSeq, ...extra };
    this.wireLog.push({ serverSeq, channel, envelope });
    void this.transport?.send({ jsonrpc: "2.0", method: "action", params: envelope });
  }

  /**
   * Host-side handling of a dispatched `chat/turnCancelled` (channels-chat:
   * the action is @clientDispatchable, and §Server Validation of Client
   * Actions says a cancel with no active turn MUST be rejected). The HOST
   * decides, two ways:
   *
   * - rejected (no such chat, nothing in flight, or a turn id that is not the
   *   running one): the action is echoed with `rejectionReason`, nothing
   *   changes — no state, no events, the reducer never sees it;
   * - accepted: the turn aborts. Its scheduled completion is killed (no
   *   parts, no `chat/turnComplete` may follow), the applied action is
   *   emitted, and the session returns to Idle.
   */
  private cancelTurn(channel: string, turnId: unknown): void {
    const s = this.sessionForChat(channel);
    const running = s === undefined ? undefined : this.inFlightTurns.get(s.resource);
    const forced = this.opts.cancelRejection;
    if (forced !== undefined || s === undefined || running === undefined || turnId !== running) {
      this.emitAction(
        channel,
        { type: "chat/turnCancelled", turnId, duration: 0 },
        { rejectionReason: forced ?? "chat/turnCancelled requires an active turn" },
      );
      return;
    }
    this.inFlightTurns.delete(s.resource);
    this.clearPendingCompletion(s.resource);
    if (this.pendingInput?.session === s.resource) this.pendingInput = null;
    if (this.pendingConfirmation?.session === s.resource) this.pendingConfirmation = null;
    this.emitAction(channel, { type: "chat/turnCancelled", turnId: running, duration: 0 });
    this.setStatus(s.resource, SessionStatus.Idle);
  }

  /** Kill a session's scheduled auto-completion, if one is waiting. */
  private clearPendingCompletion(resource: string): void {
    const timer = this.pendingCompletions.get(resource);
    if (timer === undefined) return;
    this.pendingCompletions.delete(resource);
    clearTimeout(timer);
  }

  /**
   * Host-side acceptance of a dispatched `session/titleChanged`
   * (@clientDispatchable): the title applies to the session named by the
   * channel, the applied action is echoed to subscribers, and the root
   * catalog learns the retitle via sessionSummaryChanged (the bridge's
   * pinned card follows that event).
   */
  private retitleSession(channel: string, action: any): void {
    const s = this.sessions.get(channel);
    if (!s || typeof action?.title !== "string" || action.title === "") return;
    this.setTitle(s.resource, action.title);
    this.emitAction(channel, { type: "session/titleChanged", title: action.title });
  }

  // ── internals ──────────────────────────────────────────────────────

  /** Chat uri for a resource alias (live-host fact): `ahp-chat://default/<b64(alias)>`. */
  static aliasChatFor(resourceUri: string): string {
    return `ahp-chat://default/${Buffer.from(resourceUri).toString("base64")}`;
  }

  /**
   * The session a chat uri (direct or alias-encoded) belongs to, or undefined.
   * The live host resolves any alias chat back to the session by uuid; the
   * runtime chat (`defaultChat`) wins on exact match.
   */
  private sessionForChat(chatUri: string): MockSession | undefined {
    if (typeof chatUri !== "string") return undefined;
    const direct = [...this.sessions.values()].find((x) => x.defaultChat === chatUri);
    if (direct !== undefined) return direct;
    if (!chatUri.startsWith("ahp-chat://default/")) return undefined;
    let decoded: string;
    try {
      decoded = Buffer.from(chatUri.slice("ahp-chat://default/".length), "base64").toString("utf8");
    } catch {
      return undefined;
    }
    if (!/^[A-Za-z][\w-]*:\//.test(decoded)) return undefined; // not a uri
    const uuid = decoded.slice(decoded.lastIndexOf("/") + 1);
    return [...this.sessions.values()].find(
      (x) => x.resource.slice(x.resource.lastIndexOf("/") + 1) === uuid ||
        x.createdAs?.slice(x.createdAs.lastIndexOf("/") + 1) === uuid,
    );
  }

  private summary(s: MockSession) {
    // Model the REAL root catalog: summaries are compact — `defaultChat` and
    // `chats` are optional UI hints a host may omit (ahpd does). A client
    // resolves a session's chat from the session-channel snapshot
    // (SessionState.defaultChat / chats), never from listSessions.
    return {
      resource: s.resource,
      provider: s.provider,
      title: s.title,
      status: s.status,
      workingDirectories: [...s.workingDirectories],
      createdAt: s.createdAt,
      modifiedAt: s.modifiedAt,
      // The catalog MAY carry a chat (the live host does for pi-acp
      // sessions). The name follows the CANONICAL alias — for a session
      // created under another alias that chat is a phantom.
      ...(s.catalogChat
        ? {
            defaultChat: s.catalogChat,
            chats: [{ resource: s.catalogChat, title: s.title, status: s.status }],
          }
        : {}),
    };
  }

  private chatState(s: MockSession) {
    const running = this.inFlightTurns.get(s.resource);
    return {
      resource: s.defaultChat,
      title: s.title,
      status: s.status,
      modifiedAt: s.modifiedAt,
      // A snapshot answers "what is running NOW": a turn in flight is the
      // activeTurn with its (so far empty) response parts — a subscriber
      // that never saw the turnStarted still learns the turn id.
      ...(running !== undefined
        ? {
            activeTurn: {
              id: running,
              startedAt: new Date().toISOString(),
              message: { text: "user message", origin: { kind: "user" } },
              responseParts: [],
            },
          }
        : {}),
      turns: s.turns.map((t) => ({
        id: t.id,
        startedAt: t.startedAt ?? new Date().toISOString(),
        duration: 0,
        message: { text: "user message", origin: "user" },
        responseParts: t.parts ?? [{ kind: "markdown", content: t.text }],
        state: "complete",
      })),
    };
  }

  private sessionState(s: MockSession) {
    return {
      resource: s.resource,
      provider: s.provider,
      title: s.title,
      status: s.status,
      workingDirectories: [...s.workingDirectories],
      createdAt: s.createdAt,
      modifiedAt: s.modifiedAt,
      lifecycle: "ready",
      config: {
        schema: this.opts.sessionStateConfig?.schema ?? {},
        values: this.opts.sessionStateConfig?.values ?? {},
      },
      chats: [{ resource: s.defaultChat, title: s.title, status: s.status }],
      defaultChat: s.defaultChat,
    };
  }

  private emitSummaryChanged(s: MockSession): void {
    // Wire shape per AHP root notifications: params.changes (partial), NOT a full summary.
    void this.transport?.send({
      jsonrpc: "2.0",
      method: "root/sessionSummaryChanged",
      params: {
        channel: ROOT,
        session: s.resource,
        changes: { status: s.status, modifiedAt: s.modifiedAt },
      },
    });
  }

  private snapshotFor(uri: string): Snapshot | null {
    if (uri === ROOT)
      return {
        resource: ROOT,
        state: {
          agents: this.agents,
          activeSessions: [...this.sessions.values()]
            .filter((one) => (one as MockSession & { uncataloged?: boolean }).uncataloged !== true)
            .length,
          // ahpd pushes this connection's root config back to it; the trust
          // default mirrors the plugin's behavior: refuse unless trusted, but
          // only when the test opts into trust enforcement.
          config: {
            schema: {},
            values: {
              workspaceTrust: this.opts.trustRefuse === true
                ? { enabled: true, trustedUris: [] }
                : { enabled: false },
            },
          },
        },
        fromSeq: ++this.seq,
      };
    const s = this.sessionForChat(uri) ?? [...this.sessions.values()].find(
      (x) => x.resource === uri || x.createdAs === uri ||
        x.resource.slice(x.resource.lastIndexOf("/") + 1) === uri.slice(uri.lastIndexOf("/") + 1),
    );
    if (!s) return null;
    const created = s.createdAs ?? s.resource;
    if (uri === s.defaultChat) {
      return { resource: s.defaultChat, state: this.chatState(s), fromSeq: ++this.seq };
    }
    if (uri === created) {
      // Session channel read via the CREATION alias: the snapshot carries the
      // RUNTIME chat (probed on the live host).
      return { resource: s.resource, state: this.sessionState(s), fromSeq: ++this.seq };
    }
    // Session channel read under ANY other alias — including the canonical
    // resource when it differs from the creation alias (live-probed: reading
    // `pi-acp:/<uuid>` answers a `pi-acp`-named chat while turn events flow
    // on the creation-alias chat): the snapshot's chat names THE ADDRESSED
    // ALIAS (b64 embedding) — a chat that subscribes fine and never emits a
    // turn event (a phantom). The catalog's own chat fields repeat that name.
    const st = this.sessionState(s);
    return {
      resource: uri,
      state: {
        ...st,
        chats: [{ resource: MockAhpHost.aliasChatFor(uri), title: s.title, status: s.status }],
        defaultChat: MockAhpHost.aliasChatFor(uri),
      },
      fromSeq: ++this.seq,
    };
  }

  private async loop(): Promise<void> {
    while (!this.closed) {
      let frame;
      try {
        frame = await this.transport!.recv();
      } catch {
        return;
      }
      if (frame === null) return;
      if (frame.kind !== "text") continue;
      const msg = JSON.parse(frame.text) as JsonRpcMessage;
      if ("id" in msg && "method" in msg) {
        const id = (msg as { id: number }).id;
        try {
          const result = await this.handleRequest(msg.method, msg.params as any);
          await this.transport!.send({ jsonrpc: "2.0", id, result });
        } catch (err) {
          await this.transport!.send({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          });
        }
      } else if ("method" in msg) {
        await this.handleNotification(msg.method, msg.params as any);
      } else if ("id" in msg && ("result" in msg || "error" in msg)) {
        // A response to a server-initiated request (e.g. the folder-trust
        // ask): resolve the waiter, if any.
        const id = (msg as { id: number }).id;
        const waiter = this.serverRequestWaiters.get(id);
        if (waiter) {
          this.serverRequestWaiters.delete(id);
          const err = (msg as { error?: { message?: string } }).error;
          waiter(err !== undefined ? { trusted: false } : (msg as { result?: unknown }).result);
        }
      }
    }
  }

  private async handleRequest(method: string, params: any): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: PROTOCOL_VERSION,
          serverSeq: ++this.seq,
          snapshots: (params.initialSubscriptions as string[] ?? [])
            .map((uri) => this.snapshotFor(uri))
            .filter((x): x is Snapshot => x !== null),
        };
      case "reconnect": {
        // Snapshot variant: re-send snapshots for all prior subscriptions.
        const snapshots = (params.subscriptions as string[] ?? [])
          .map((uri) => this.snapshotFor(uri))
          .filter((x): x is Snapshot => x !== null);
        return { type: "snapshot", snapshots };
      }
      case "subscribe": {
        const snap = this.snapshotFor(params.channel);
        if (!snap) throw new Error(`unknown channel ${params.channel}`);
        // Protocol-faithful: actions are delivered only to subscribed
        // channels (the real host does this; a broadcast mock hides bugs).
        this.subscriptions.add(params.channel as string);
        return { snapshot: snap };
      }
      case "listSessions":
        if (this.failListSessionsMessage !== null) throw new Error(this.failListSessionsMessage);
        return { items: this.listSessions().map((s) => this.summary(s)) };
      case "resourceList": {
        // Protocol: { entries: { name, type }[] } for a `file:` URI. Record
        // the requested URI so tests can assert the scheme is right.
        this.lastListedUri = (params.uri as string) ?? null;
        return { entries: (this.opts.listing ?? []).map((e) => ({ ...e })) };
      }
      case "resolveSessionConfig": {
        // Pre-creation config answer; the schema carries the session-bounded
        // model choices (web-UI parity). Record params for assertions.
        this.lastResolveSessionConfigParams = { ...params };
        return {
          schema: this.opts.sessionConfig?.schema ?? {},
          values: this.opts.sessionConfig?.values ?? {},
        };
      }
      case "sessionConfigCompletions":
        // Dynamic enum completions for a config property.
        return { items: (this.opts.configCompletions ?? []).map((c) => ({ ...c })) };
      case "createSession": {
        const uri = params.channel as string;
        if (this.sessions.has(uri))
          throw new Error(`Session already exists: ${uri}`);
        this.lastCreateParams = { ...params };
        const finish = (): unknown => {
          this.createSession(uri, params);
          return null;
        };
        const delay = this.opts.createSessionDelayMs ?? 0;
        return delay > 0
          ? new Promise((resolve) => setTimeout(() => resolve(finish()), delay))
          : finish();
      }
      case "ping":
        return null;
      default:
        throw new Error(`MockAhpHost: unhandled request ${method}`);
    }
  }

  private async handleNotification(method: string, params: any): Promise<void> {
    if (method === "dispatchAction") {
      this.receivedDispatches.push({ channel: params.channel, action: params.action });
      const a = params.action;
      if (a?.type === "chat/inputCompleted") this.completePendingInput(params.channel, a);
      else if (a?.type === "chat/toolCallConfirmed") this.resolvePendingConfirmation(params.channel, a);
      else if (a?.type === "session/titleChanged") this.retitleSession(params.channel, a);
      else if (a?.type === "chat/turnCancelled") this.cancelTurn(params.channel, a.turnId);
      else if (a?.type === "root/configChanged" && params.channel === "ahp-root://") {
        // A PER_CONNECTION config push (ahpd: workspaceTrust and friends).
        Object.assign(this.connectionConfig, a.config ?? {});
      } else this.drivePendingMessage(params);
    }
    // unsubscribe: accepted; not needed by v0.1.0 tests yet.
  }

  /**
   * Resolve the elicitation: `accept` completes the held turn with its
   * canned reply, `decline` ends it in error (protocol: decline is an
   * outcome, the turn still finalizes).
   */
  private completePendingInput(channel: string, action: any): void {
    const pending = this.pendingInput;
    if (!pending) return;
    this.pendingInput = null;
    const s = this.sessions.get(pending.session);
    if (!s) return;
    this.inFlightTurns.delete(pending.session);
    if (action.response === "decline") {
      this.emitAction(channel, {
        type: "chat/error",
        turnId: pending.turnId,
        duration: 0,
        part: { kind: "error", error: { errorType: "declined", message: "Request declined." } },
      });
      this.setStatus(pending.session, SessionStatus.Idle);
      // chat/error finalizes the turn on its own (reducer endTurn) — no
      // turnComplete follows, matching the reference host.
      return;
    }
    const partId = `${pending.turnId}:m`;
    this.emitAction(channel, {
      type: "chat/responsePart",
      turnId: pending.turnId,
      part: { id: partId, kind: "markdown", content: "" },
    });
    this.emitAction(channel, { type: "chat/delta", turnId: pending.turnId, partId, content: pending.reply });
    s.turns.push({ id: pending.turnId, text: pending.reply, startedAt: new Date().toISOString() });
    this.setStatus(pending.session, SessionStatus.Idle);
    this.emitAction(channel, { type: "chat/turnComplete", turnId: pending.turnId, duration: 0 });
  }

  /**
   * Resolve the parked tool confirmation: approve runs the tool to
   * completion and the turn finishes with the canned reply; deny completes
   * the tool with `success:false` (live-verified shape) and the turn ends
   * with a denial reply.
   */
  private resolvePendingConfirmation(channel: string, action: any): void {
    const pending = this.pendingConfirmation;
    if (!pending) return;
    this.pendingConfirmation = null;
    const s = this.sessions.get(pending.session);
    if (!s) return;
    this.inFlightTurns.delete(pending.session);
    const approved = action.approved === true;
    if (approved) {
      this.emitAction(channel, {
        type: "chat/toolCallReady",
        turnId: pending.turnId,
        toolCallId: pending.toolCallId,
        invocationMessage: "read",
        confirmed: action.confirmed ?? "user-action",
      });
      this.emitAction(channel, {
        type: "chat/toolCallComplete",
        turnId: pending.turnId,
        toolCallId: pending.toolCallId,
        result: { success: true, pastTenseMessage: "read", content: [{ type: "text", text: "ok" }] },
      });
    } else {
      this.emitAction(channel, {
        type: "chat/toolCallComplete",
        turnId: pending.turnId,
        toolCallId: pending.toolCallId,
        result: {
          success: false,
          pastTenseMessage: "read",
          content: [{ type: "text", text: "denied" }],
          error: { message: "The user rejected permission to use this specific tool call." },
        },
      });
    }
    const partId = `${pending.turnId}:m`;
    const finalText = approved ? pending.reply : "permission denied; not proceeding";
    this.emitAction(channel, {
      type: "chat/responsePart",
      turnId: pending.turnId,
      part: { id: partId, kind: "markdown", content: "" },
    });
    this.emitAction(channel, { type: "chat/delta", turnId: pending.turnId, partId, content: finalText });
    s.turns.push({ id: pending.turnId, text: finalText, startedAt: new Date().toISOString() });
    this.setStatus(pending.session, SessionStatus.Idle);
    this.emitAction(channel, { type: "chat/turnComplete", turnId: pending.turnId, duration: 0 });
  }

  /**
   * When a `chat/pendingMessageSet` arrives for an idle chat, the mock
   * consumes it: starts the turn (InProgress) and immediately completes it
   * with a canned response (unless auto-complete is disabled).
   */
  private drivePendingMessage(params: any): void {
    const action = params.action;
    if (action?.type !== "chat/pendingMessageSet") return;
    const s = this.sessionForChat(params.channel);
    if (!s) return;
    if (s.status & SessionStatus.InProgress) return;
    // The live host runs the turn on the session's CREATION-alias chat even
    // when the dispatch landed on another alias chat; all events emit there.
    const turnChat = s.defaultChat;
    const turnId = `turn-${++this.seq}`;
    this.inFlightTurns.set(s.resource, turnId);
    this.setStatus(s.resource, SessionStatus.InProgress);
    this.catalogOnFirstTurn(s, action.message?.text ?? "");
    this.emitAction(turnChat, {
      type: "chat/turnStarted",
      turnId,
      startedAt: new Date().toISOString(),
      message: action.message,
    });
    const failReply = this.opts.turnErrorReply;
    const reply = failReply === undefined && this.opts.turnReply !== undefined
      ? this.opts.turnReply(action.message?.text ?? "")
      : undefined;
    // Auto-complete disabled (turnReply undefined): the turn stays running on
    // the host — this is how tests exercise the busy / in-progress states.
    if (failReply === undefined && reply === undefined && this.opts.inputRequest === undefined) return;
    // Structured elicitation: pause the turn on chat/inputRequested until the
    // client submits chat/inputCompleted (see handleNotification).
    const input = this.opts.inputRequest;
    if (input !== undefined && failReply === undefined) {
      const pendingChannel = s.defaultChat;
    this.pendingInput = { session: s.resource, turnId, reply: reply ?? "answered" };
      this.emitAction(pendingChannel, {
        type: "chat/inputRequested",
        request: {
          id: input.requestId,
          message: input.message,
          questions: [{
            id: input.questionId,
            kind: "boolean",
            message: input.message,
          }],
        },
      });
      // The turn is now waiting on the user: InputNeeded (which still carries
      // the InProgress bit, but is NOT "actively producing").
      this.setStatus(s.resource, SessionStatus.InputNeeded);
      return;
    }
    const confirm = this.opts.toolConfirmation;
    if (confirm !== undefined && failReply === undefined) {
      const toolCallId = `tc-confirm-${++this.seq}`;
      this.emitAction(turnChat, {
        type: "chat/toolCallStart",
        turnId,
        toolCallId,
        toolName: confirm.toolName,
        displayName: confirm.toolName,
      });
      // ahpd dispatches TWO toolCallReady actions: the announcement, then the
      // gated re-dispatch carrying the confirmation payload.
      this.emitAction(turnChat, {
        type: "chat/toolCallReady",
        turnId,
        toolCallId,
        invocationMessage: confirm.toolName,
        confirmed: "not-needed",
        toolInput: JSON.stringify(confirm.toolInput ?? {}),
      });
      this.emitAction(turnChat, {
        type: "chat/toolCallReady",
        turnId,
        toolCallId,
        invocationMessage: confirm.invocationMessage,
        confirmationTitle: confirm.confirmationTitle,
        toolInput: JSON.stringify(confirm.toolInput ?? {}),
        options: confirm.options,
      });
      this.emitAction(s.resource, {
        type: "session/inputNeededSet",
        request: {
          id: `${toolCallId}:permission`,
          chat: turnChat,
          kind: "toolConfirmation",
          turnId,
          toolCall: {
            toolCallId,
            toolName: confirm.toolName,
            displayName: confirm.toolName,
            status: "pending-confirmation",
            invocationMessage: confirm.invocationMessage,
            confirmationTitle: confirm.confirmationTitle,
            options: confirm.options,
          },
        },
      });
      this.pendingConfirmation = { session: s.resource, turnId, toolCallId, reply: reply ?? "tool ran" };
      this.setStatus(s.resource, SessionStatus.InputNeeded);
      return;
    }
    const complete = () => {
      this.pendingCompletions.delete(s.resource);
      if (this.closed) return;
      this.inFlightTurns.delete(s.resource);
      if (failReply !== undefined) {
        // Turn fails: host reports chat/error; the turn still ends.
        this.emitAction(turnChat, {
          type: "chat/error",
          turnId,
          duration: 0,
          part: { kind: "error", error: { errorType: "turnFailed", message: failReply(action.message?.text ?? "") } },
        });
      } else {
        // Intermediate rounds, when scripted: emit each part the way the
        // real host does (markdown streams empty + delta; toolCall/reasoning
        // arrive whole) so the transcript matches a multi-round turn.
        const intermediates = this.opts.turnIntermediateParts?.(action.message?.text ?? "") ?? [];
        for (const p of intermediates) {
          if (p.kind === "toolCall") {
            this.emitAction(turnChat, {
              type: "chat/responsePart",
              turnId,
              part: {
                kind: "toolCall",
                toolCall: {
                  toolCallId: `${turnId}:tc${this.seq}`,
                  toolName: p.toolName,
                  status: "completed",
                },
              },
            });
          } else {
            const partId = `${turnId}:${this.seq}`;
            this.emitAction(turnChat, {
              type: "chat/responsePart",
              turnId,
              part: { id: partId, kind: p.kind, content: "" },
            });
            if (p.content !== "") {
              this.emitAction(turnChat, { type: "chat/delta", turnId, partId, content: p.content });
            }
          }
        }
        // Stream like the real host: the part arrives with EMPTY content and
        // the text follows as chat/delta appends (docs/pitfalls.md).
        const partId = `${turnId}:m`;
        this.emitAction(turnChat, {
          type: "chat/responsePart",
          turnId,
          part: { id: partId, kind: "markdown", content: "" },
        });
        if (reply! !== "") {
          this.emitAction(turnChat, {
            type: "chat/delta",
            turnId,
            partId,
            content: reply!,
          });
        }
        s.turns.push({
          id: turnId,
          text: reply!,
          startedAt: new Date().toISOString(),
          ...(intermediates.length > 0
            ? {
                parts: [
                  ...intermediates.map((p) =>
                    p.kind === "toolCall"
                      ? { kind: "toolCall", toolCall: { toolCallId: "tc", toolName: p.toolName, status: "completed" } }
                      : { kind: p.kind, content: p.content },
                  ),
                  { id: "m", kind: "markdown", content: reply },
                ],
              }
            : {}),
        });
      }
      this.setStatus(s.resource, SessionStatus.Idle);
      this.emitAction(turnChat, { type: "chat/turnComplete", turnId, duration: 0 });
    };
    const delayOpt = this.opts.turnCompleteDelayMs;
    const delay = delayOpt === undefined ? 0 : typeof delayOpt === "function" ? delayOpt(action.message?.text ?? "") : delayOpt;
    // A delayed completion is the "turn still running on the host" state that
    // tests switch session or cancel out of; the timer is kept so a cancel
    // can kill it (see cancelTurn).
    const run = (): void => {
      if (delay > 0) this.pendingCompletions.set(s.resource, setTimeout(() => complete(), delay));
      else complete();
    };
    const cwd = s.workingDirectories[0] ?? "/";
    const refuseTrust = (): void => {
      if (this.closed) return;
      this.inFlightTurns.delete(s.resource);
      this.emitAction(params.channel, {
        type: "chat/error",
        turnId,
        duration: 0,
        part: { kind: "error", error: { errorType: "trustRefused", message: `${cwd} is not a folder this host trusts` } },
      });
      this.setStatus(s.resource, SessionStatus.Idle);
    };
    if (this.opts.trustRefuse === true) {
      // Plugin-style: hard refusal until the connection pushes workspaceTrust.
      if (!this.folderTrusted(cwd)) {
        setTimeout(refuseTrust, 0);
        return;
      }
    }
    if (this.opts.trustAsk === true && !this.folderTrusted(cwd)) {
      // Server→client request, as ahpd does: deferred so the receive loop
      // keeps reading while the client answers.
      setTimeout(() => {
        void this.requestWorkspaceTrust(cwd).then((trusted) => {
          if (trusted) {
            run();
          } else {
            refuseTrust();
          }
        });
      }, 0);
      return;
    }
    run();
  }

  /** Whether this connection's pushed workspaceTrust vouches for `folder`. */
  private folderTrusted(folder: string): boolean {
    const held = this.connectionConfig.workspaceTrust as { enabled?: unknown; trustedUris?: unknown } | undefined;
    if (held?.enabled === false) return true;
    if (held?.enabled !== true || !Array.isArray(held.trustedUris)) return false;
    return held.trustedUris.includes(folder);
  }

  /** Server-initiated request to the client; resolves with its result. */
  private requestWorkspaceTrust(workspace: string): Promise<boolean> {
    return new Promise((resolve) => {
      const id = ++this.seq;
      this.serverRequestWaiters.set(id, (result) => {
        resolve((result as { trusted?: boolean } | null)?.trusted === true);
      });
      void this.transport?.send({
        jsonrpc: "2.0",
        id,
        method: "vscode/requestWorkspaceTrust",
        params: { workspace },
      });
    });
  }
}
