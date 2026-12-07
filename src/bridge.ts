// Bridge: maps Telegram updates to AHP actions and AHP events to Telegram
// messages. Single owner, one attached session at a time (spec §1–§4).
//
// Contract references (AHP spec, verified against node_modules types):
//   - createSession  request { channel: "ahp-session:/<uuid>" } → result null;
//     host then emits root/sessionAdded with the SessionSummary.
//   - listSessions   request { channel: "ahp-root://" } → { items: SessionSummary[] }
//   - SessionSummary has resource, provider, title, status, defaultChat?: URI.
//   - chat/pendingMessageSet action: { type, kind: "steering"|"queued",
//     id: string, message: { text, origin: { kind: "user" } } } — dispatched
//     to the chat channel (the session's defaultChat).
//   - Turn events arrive as `action` envelopes on the chat channel:
//     chat/turnStarted { turnId, startedAt, message },
//     chat/responsePart { turnId, part: { id, kind: "markdown", content } } —
//     ahpd creates the part with EMPTY content and streams the text via
//     chat/delta { turnId, partId, content } appends (see docs/pitfalls.md),
//     chat/turnComplete { turnId, duration }.
//   - chat/turnCancelled is @clientDispatchable: the client forwards it on
//     the turn's own chat channel and the HOST decides. An action it refuses
//     ("no active turn") comes back echoed with `rejectionReason` on the
//     envelope and MUST NOT reach the reducer; an accepted one is echoed as
//     an ordinary action. Nothing about cancellation is bot-side truth.
//   - ChatState is host state (snapshot + reducer): `status` carries the
//     activity bit (Idle/InProgress/InputNeeded/Error) and `activeTurn` the
//     in-flight turn id. Both the typing indicator and /cancel read THIS,
//     never a memory of which events the bot happened to see.

import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { Bot } from "grammy";
import { ActionType, MessageKind, PendingMessageKind } from "@microsoft/agent-host-protocol";
import type { AgentInfo, SessionSummary } from "@microsoft/agent-host-protocol";
import type { ChatState, ResponsePart } from "@microsoft/agent-host-protocol";
import { chatReducer } from "@microsoft/agent-host-protocol";
import type { MultiHostClient } from "@microsoft/agent-host-protocol/hosts";
import { createSession as createSessionOnHost, dispatch as dispatchOnHost, hostConnected, listDirectory as listDirectoryOnHost, listSessions as listSessionsOnHost, resolveSessionConfig as resolveSessionConfigOnHost, sessionConfigCompletions as sessionConfigCompletionsOnHost, subscribeChannel, subscribeSession } from "./ahp/host";
import type { ChannelSnapshot, CreateSessionOptions, HostConnection } from "./ahp/host";
import { formatForTelegram } from "./tg/format";
import { commandListText } from "./tg/commands";
import { TrimFrom, truncate, truncateObject } from "./tg/text";
import { isBusy, needsInput, statusGlyph, statusWord } from "./ahp/status";

// Timeouts keep a stuck host from deadlocking the bot: a hung createSession
// surfaces as an error reply, never a hang (spec §4).
const SESSION_DISCOVERY_TIMEOUT_MS = 5000;
const CREATE_SESSION_TIMEOUT_MS = 10000;
const LIST_SESSIONS_TIMEOUT_MS = 5000;
/** How long a folder-trust ask may sit on the user's screen. */
const TRUST_PROMPT_TIMEOUT_MS = 5 * 60_000;
/**
 * How long a Telegram "typing…" chat action lasts before it must be re-sent.
 * Exported for tests: proving a pulse is OFF means watching a full interval.
 */
export const TYPING_REFRESH_MS = 4000;
/** Model-list buttons per keyboard page (the /sessions cap logic, paginated). */
const MODELS_PER_PAGE = 8;
/** Label width on /sessions-style keyboards: title head, cwd tail. */
const LIST_LABEL_CHARS = 30;
/** Session rows per /sessions keyboard page. */
const SESSIONS_PER_PAGE = 10;
/**
 * How many chat channels keep their subscription + state cache. Bounded so
 * a long-lived bridge on a busy host does not grow forever; dropping one is
 * free — re-subscribing answers a fresh snapshot.
 */
const KNOWN_CHATS_MAX = 32;

export interface BridgeOptions {
  host: MultiHostClient;
  hostId: string;
  ownerId: number;
  /**
   * The Telegram file CDN fetch, keyed by file_id with the getFile result in
   * hand. The CDN is a far end the bridge does not own; the default builds
   * the `https://api.telegram.org/file/bot<token>/<file_path>` URL and fetches
   * it. Absent file_path → error (the download cannot proceed).
   */
  downloadFile?: (fileId: string, file: { file_path?: string }) => Promise<Uint8Array>;
}

interface Attachment {
  session: string;
  chat: string;
  /** The session's agent provider, when the host reports one. */
  provider?: string;
  /**
   * The model picked via /model for this session (per-message `Message.model`
   * on every dispatched turn — the protocol's selection mechanism). Absent
   * means the host's default model applies.
   */
  model?: { id: string; label: string };
  /** The session's working directory (file:// URI), when the host reports one. */
  workdir?: string;
  /** Set while the folder awaits the user's Allow tap. */
  trustPending?: boolean;
  /**
   * Set when the attachment was made from a created URI the catalog had not
   * listed yet (an rc.3 daemon catalogs a session at its first turn, so a
   * just-created one subscribes but does not list): every reverification then
   * proves the session on the host — a snapshot of the session channel —
   * instead of trusting the catalog. The flag drops on the first catalog hit.
   */
  preCatalog?: boolean;
}

/** One tappable answer of an input request or resumable error (spec §5). */
interface PendingChoice {
  requestId?: string;
  questionId?: string;
  /** Prebuilt `chat/inputAnswerChanged` answer, when the tap answers a question. */
  answer?: { kind: string; value: unknown };
  /** `accept` (after answering) or `decline` (outright refusal). */
  response: string;
  chatId: number;
  /**
   * The AHP chat the prompt belongs to. A tap is only honoured while that
   * chat is still attached, so an old session's keyboard can never dispatch
   * into (or light up) whichever session the user switched to.
   */
  chat: string;
}

/** A tap that resumes an errored turn. */
interface PendingResume {
  turnId: string;
  chatId: number;
  /** Owning chat channel — see PendingChoice.chat. */
  chat: string;
}

/**
 * A `⏹ stop` button on a session the user is not attached to. Deliberately
 * nameless beyond the session: no turn id is remembered at render time, so a
 * stale keyboard cannot cancel the wrong turn — the host's current state is
 * re-read when the button is tapped.
 */
interface StopTarget {
  session: string;
  title: string;
  chatId: number;
}

/**
 * One choice of the /new folder picker or browser, behind a short callback
 * key (Telegram caps callback_data at 64 bytes, so paths never ride in the
 * callback itself). Keys are scoped per chat, so two chats can run pickers
 * at the same time.
 */
interface FolderTarget {
  chatId: number;
  provider?: string;
  /** Directory the action applies to (a path or the host's `file:` URI). */
  folder?: string;
  /** Listing offset for the browser's directory pages. */
  offset?: number;
}

export class Bridge {
  private readonly conn: HostConnection;
  private readonly ownerId: number;
  private ownerIds: number[] = [];
  /**
   * Owner updates are processed strictly in arrival order (spec §4): every
   * user-facing operation runs through this queue, so a later message cannot
   * interleave with an in-flight /new, /cancel, or dispatch.
   */
  private opQueueTail: Promise<void> = Promise.resolve();
  /** Outbound Telegram API; wired by registerHandlers(). */
  private api: Bot["api"] | null = null;
  /** The bot's token, for building file-CDN URLs (bindBot). */
  private botToken: string | null = null;
  private attachment: Attachment | null = null;
  private creating: Promise<void> | null = null;
  /** Workdir of the attachment being replaced, so the new one inherits it. */
  private replacingWorkdir: string | null = null;
  /** The host's home directory: a natural browse start and its ceiling. */
  private readonly homeDir = homedir().replace(/\/$/, "") || "/";
  private turnChatId: number | null = null;
  /** The in-flight turn's initiating message text (for trust-retry). */
  private turnMessage: string | null = null;
  /**
   * Set while something the bot handed the host should produce work but no
   * action for it has arrived yet: a dispatched message before its
   * `chat/turnStarted`, or a resume before the host picks the turn back up.
   * The only turn-id memory the bridge keeps is this boolean — which turn is
   * running, and its id, come from host state (`isRunning`/`activeTurnId`).
   */
  private workHandedOff = false;
  /**
   * Reducer-maintained chat state per subscribed channel: the authoritative
   * transcript. The final text is read from here at turn end — never
   * accumulated from stream events (spec §5).
   */
  private readonly chatStates = new Map<string, ChatState>();
  /** Chats ever subscribed on this host; resubscribed + reseeded on reconnect. */
  private readonly knownChats = new Set<string>();
  /**
   * One arrive-refine hook per in-flight creation: keyed by the created uri's
   * uuid, resolved by any catalog event that carries a summary for it. The
   * `sessionAdded` branch of `consumeEvent` applies the refinement; entries
   * with no arrival stay harmless (the created identity is final for them).
   */
  private readonly pendingIdentities = new Map<string, (summary: SessionSummary) => void>();
  /** Last Telegram chat that talked to the bot; 0 until the first message. */
  private lastChatId = 0;
  /** Chat channels subscribed on the current host connection. */
  private readonly subscribedChats = new Set<string>();
  /** Short callback keys → choices; Telegram caps callback_data at 64 bytes. */
  private readonly choices = new Map<string, PendingChoice>();
  private readonly resumes = new Map<string, PendingResume>();
  /** Short callback keys → `⏹ stop` targets (sessions running off-screen). */
  private readonly stops = new Map<string, StopTarget>();
  /**
   * Cancels forwarded to the host, keyed `<chat>\0<turnId>` → whom to tell.
   * The entry is settled by the host's echo — accepted or rejected — never by
   * the bot assuming its own request worked.
   */
  private readonly cancelRequests = new Map<string, { chatId: number; label: string }>();
  /** Outstanding server trust asks: key → resolver + safety timer. */
  private readonly trustPrompts = new Map<string, {
    workspace: string;
    resolve: (trusted: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
    /** The chat the dialog was sent to and its message id, for the 🤝 reaction. */
    chatId?: number;
    messageId?: number;
  }>();
  /** Trust offers pending a tap: key → folder, chat, and any held message. */
  private readonly trustPushes = new Map<string, {
    folder: string;
    chatId: number;
    /** What flows automatically after the Allow tap: a text, a photo, or both. */
    held?: { text?: string; photo?: { fileId: string; label: string; caption?: string } };    messageId?: number;
  }>();
  /**
   * This connection's root config values (seeded from the root snapshot,
   * merged on `root/configChanged`). `workspaceTrust` here is the trust set
   * the bot compares session folders against — structured, never parsed
   * from error text.
   */
  private rootConfigValues: Record<string, unknown> | undefined;
  /** Resolves once the root config seed completes (bounded). */
  private rootConfigReady: Promise<void> = Promise.resolve();
  private choiceSeq = 0;
  /** Remembered /sessions page per chat (clamped at render time). */
  private readonly sessionPages = new Map<number, number>();

  /**
   * Last reply each session delivered, keyed by session resource — /repeat
   * reposts it. Runtime-only (like every other bridge memory): after a bridge
   * restart there is nothing to repeat, which is fine — the case it serves is
   * a session switch or reconnect where TG never showed the reply.
   */
  private readonly lastSessionReplies = new Map<string, string>();
  /**
   * Parked tool confirmations (permission prompts): short callback key →
   * the turn/tool the answer goes to. Set when a gated `chat/toolCallReady`
   * renders its options as buttons; a tap dispatches `chat/toolCallConfirmed`
   * (docs/pitfalls.md "Tool confirmation").
   */
  private readonly toolConfirms = new Map<string, {
    session: string;
    chat: string;
    chatId: number;
    turnId: string;
    toolCallId: string;
    options: Array<{ id: string; label?: string; kind?: string }>;
    /** The prompt message, for the outcome reaction. */
    messageId?: number;
  }>();
  /**
   * Tool names by toolCallId, from `chat/toolCallStart` and the
   * announcement `toolCallReady` (`confirmed:"not-needed"`): the gated
   * re-dispatch carries no tool name, but the prompt shows `tool:` +
   * `args:` so the user can tell what is being asked.
   */
  private readonly toolNames = new Map<string, string>();
  /** Current directory of the open /new folder browser. */
  private browser: { chatId: number; cwd: string; provider?: string; offset: number } | null = null;
  /** Short callback keys → folder-picker targets (64-byte callback_data cap). */
  private readonly folderTargets = new Map<string, FolderTarget>();
  private pumpStarted = false;
  /**
   * Agent backends and their models, from the root snapshot (seeded with the
   * config) and kept current via `root/agentsChanged` actions. The /model
   * picker reads this instead of a `listModels` command — the protocol has
   * none; models are root state.
   *
   * The boot-time seed is a shape, not a catalog: an ACP agent's `probe`
   * answers `{ models: [] }` without spawning a server (ACP advertises
   * models on `session/new`, so the host cannot ask before a session
   * exists), and no server is ever invoked just to enumerate them. The list
   * is therefore empty at boot and stays empty until some session runs;
   * then the host republishes via `root/agentsChanged` and this fills in.
   */
  private agents: AgentInfo[] = [];
  /** The agent models behind the current /model keyboard, in wire order. */
  private modelPage: AgentInfo["models"] = [];
  /** Short callback keys → model picks (Telegram caps callback_data at 64 bytes). */
  private readonly modelPicks = new Map<string, AgentInfo["models"][number]>();
  /** Repeating "typing…" action for the chat with a running turn. */
  private typingTimer: ReturnType<typeof setInterval> | null = null;
  private typingChatId: number | null = null;
  constructor(opts: BridgeOptions) {
    this.conn = { host: opts.host, hostId: opts.hostId };
    this.ownerId = opts.ownerId;
    this.downloadFile = opts.downloadFile;
  }


  /** The configured (or default) Telegram CDN fetcher. */
  private downloadFile?: BridgeOptions["downloadFile"];

  /** Called by registerHandlers; gives the bridge its outbound path. */
  bindBot(bot: Bot): void {
    this.api = bot.api;
    this.botToken = bot.token;
    this.startPump();
  }

  isOwner(userId: number): boolean {
    return userId === this.ownerId || this.ownerIds.includes(userId);
  }

  /** Extend the owner set at runtime (tests add second creators). */
  setOwnerIds(ids: number[]): void {
    this.ownerIds = ids;
  }

  /**
   * Append an operation to the bridge's FIFO queue (spec §4: arrival order,
   * no dropping — a later update waits for the in-flight one, it is never
   * coalesced away). A failing operation must not break the chain.
   */
  private enqueue(op: () => Promise<void>): Promise<void> {
    const run = this.opQueueTail.then(op);
    // Keep the tail clean: the next operation starts even after a failure,
    // while the caller still sees the original rejection.
    this.opQueueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  get attachedSession(): string | null {
    return this.attachment?.session ?? null;
  }

  /** Whether the attachment still holds a not-yet-cataloged created identity. */
  get attachmentIsPreCatalog(): boolean {
    return this.attachment?.preCatalog === true;
  }

  /**
   * Receipt ack: 🤔 on an incoming message so the owner sees it was picked
   * up before the turn's reply lands. Fire-and-forget, outside the turn
   * queue. Lingering by design — removing or replacing it later needs the
   * incoming message id plumbed into per-turn state (docs/pitfalls.md
   * "Receipt ack").
   */
  ack(chatId: number, messageId: number): void {
    void (async () => {
      try {
        await this.api?.setMessageReaction(chatId, messageId, [{ type: "emoji", emoji: "🤔" }]);
      } catch (err) {
        // A chat that forbids reactions must not fail the turn (trust-flow precedent).
        console.error("[ahp-tg] receipt ack failed:", err);
      }
    })();
  }

  /** Handle a text message. Non-owner: silently ignored (spec §2). */
  handleText(userId: number, chatId: number, text: string): Promise<void> {
    return this.enqueue(() =>
      this.wrapErrors("text message", chatId, () => this.handleTextCore(userId, chatId, text)),
    );
  }

  private async wrapErrors(what: string, chatId: number, op: () => Promise<void>): Promise<void> {
    try {
      await op();
    } catch (err) {
      console.error(`[ahp-tg] error handling ${what}:`, err);
      await this.safeSend(chatId, HOST_ERROR_TEXT);
    }
  }

  private async handleTextCore(userId: number, chatId: number, text: string): Promise<void> {
    if (!this.isOwner(userId)) return;
    if (!this.hostConnected()) {
      await this.send(chatId, HOST_OFFLINE_TEXT);
      return;
    }
    // Re-verify after recovery: if the attached session is gone on the host,
    // fall back to first-contact behavior (spec §8).
    const verified = await this.reverifyAttachment(chatId);
    if (verified === null) {
      // No session to fall back to: /new without a pick (host defaults), and
      // the chosen folder stays remembered for it.
      await this.firstContact(chatId, undefined, this.replacingWorkdir ?? undefined);
      this.replacingWorkdir = null;
      return;
    }
    const status = verified.summary.status;
    if (needsInput(status)) {
      // A parked tool confirmation IS the handled case of input-needed: the
      // prompt is already on screen (or a fresh one renders from the chat
      // state's gated tool call) — not a dead end.
      const waitingOnTool = [...this.toolConfirms.values()].some((c) => c.session === verified.summary.resource);
      if (!waitingOnTool) {
        // Input-needed is not handled in v0.1.0 (spec §5).
        await this.send(chatId, INPUT_NEEDED_TEXT);
      }
      return;
    }
    if (isBusy(status)) {
      // Busy turn: reject, no queueing, no steering (spec §5).
      await this.send(chatId, "Still working on the previous message.");
      return;
    }
    // Structured trust gate (spec §5): compare the session's directory
    // against this connection's pushed workspaceTrust BEFORE dispatching.
    // A held message is sent automatically once the folder is allowed.
    if (this.attachment?.workdir) {
      await this.rootConfigReady;
      if (folderNeedsTrust(this.attachment.workdir, this.rootConfigValues)) {
        await this.offerFolderTrust(this.attachment.workdir, chatId, text);
        return;
      }
    }
    try {
      await this.dispatchToAttached(chatId, text);
    } catch {
      // The handle went stale between the check and the dispatch (spec §8).
      await this.send(chatId, HOST_OFFLINE_TEXT);
    }
  }

  private hostConnected(): boolean {
    return hostConnected(this.conn);
  }

  /**
   * The attached session as the host currently reports it, plus the chat its
   * input goes to — or null when the attachment is cleared / the session has
   * been disposed on the host.
   *
   * A summary does not have to carry `defaultChat` (ahpd's don't): a missing
   * chat field is NOT grounds to clear the attachment. The chat the bridge
   * resolved at attach time stays valid while the session lives; it is
   * re-resolved only when the summary now names a different default, the
   * known chat dropped, or the chat was never learned (never per-message).
   */
  /**
   * The summary of a session the catalog does not list yet (rc.3 semantics),
   * built from the attachment the `firstContact` fallback recorded: enough
   * for trust and the dispatch the next message makes.
   */
  private provisionalSummary(att: Attachment): SessionSummary {
    return {
      resource: att.session,
      provider: att.provider ?? "",
      title: "New session",
      status: 1,
      workingDirectories: att.workdir !== undefined ? [att.workdir] : undefined,
    } as SessionSummary;
  }

  private async reverifyAttachment(chatId: number = this.lastChatId): Promise<{ summary: SessionSummary; chat: string } | null> {
    const att = this.attachment;
    if (!att) return null;
    // Match by id or by chat URI: the catalog may report the session under a
    // host-rewritten resource while the attachment still holds the
    // subscribe-time identity (see firstContact) — only the id survives that.
    const listed = (await this.listSessions()).find(
      (s) =>
        sameSession(s.resource, att.session) ||
        s.defaultChat === att.chat ||
        (s.chats ?? []).some((c) => c.resource === att.chat),
    );
    let summary: SessionSummary | undefined = listed;
    if (summary === undefined && att.preCatalog) {
      // A session still in its pre-catalog state (rc.3: listed at the first
      // turn) keeps its attachment — but only while the host still knows it:
      // a snapshot from the session channel is the proof, however long the
      // idle stretch. A restarted host has no record of it (the subscribe is
      // refused), which clears the attachment and sends the caller to first
      // contact.
      const probe = await withTimeout(
        subscribeSession(this.conn, att.session).catch(() => undefined),
        SESSION_DISCOVERY_TIMEOUT_MS,
        "session subscription timed out",
      );
      if (probe !== undefined) summary = this.provisionalSummary(att);
    }
    if (!summary) {
      this.attachment = null;
      return null;
    }
    if (!this.knownChats.has(att.chat)) {
      // Do NOT follow the catalog's chat on a mismatch: it names the
      // CANONICAL alias, which for a session created under another alias is
      // a phantom (no turn events ever flow on it — the exact "send message,
      // no response" failure). A runtime chat does not migrate; re-resolve
      // only when the known chat has genuinely vanished.
      const chat = await this.resolveChat(att.session, summary);
      if (!chat) {
        this.attachment = null;
        return null;
      }
      att.chat = chat;
      this.knownChats.add(chat);
    }
    if (att.preCatalog && listed !== undefined) att.preCatalog = false;
    // Subscriptions are per connection: a process restart leaves
    // `subscribedChats` empty while the restored attachment survives —
    // without this re-subscribe the next dispatched turn runs with no
    // listener and its answer never reaches Telegram ("attached, then
    // silence").
    if (!this.subscribedChats.has(att.chat)) {
      await this.ensureChatSubscribed(att.chat, chatId);
    }
    // Keep the seed for the next /new in sync with the host's current view.
    att.provider = summary.provider;
    att.workdir = summary.workingDirectories?.[0];
    // The host just restated this session's activity bit: the indicator is
    // re-derived from it, so a turn that finished (or started) while the bot
    // was idle-looking is reflected at the next message either way.
    this.syncIndicator();
    return { summary, chat: att.chat };
  }

  /** Non-text input (voice, sticker, document, …): out of scope (spec §5). */
  handleNonText(chatId: number): Promise<void> {
    return this.enqueue(() =>
      this.wrapErrors("non-text message", chatId, async () => {
        await this.send(chatId, "Text only for now.");
      }),
    );
  }

  // ── photo attachments (docs/image.md) ──────────────────────────────────────

  /** ahpd's inline-image byte cap (packages/sdk/src/resources/attachments.ts:37). */
  private static readonly IMAGE_LIMIT = 5 * 1024 * 1024;

  /**
   * A Telegram photo (the compressed ::photo variants the Bot API reports;
   * always jpeg). Downloaded in memory and dispatched as an
   * `embeddedResource` attachment on the next turn — no text, no files on
   * disk. Oversize → inline reply, nothing dispatched.
   */
  handleImage(userId: number, chatId: number, fileId: string, label: string, caption = ""): Promise<void> {
    return this.enqueue(() =>
      this.wrapErrors("photo message", chatId, () => this.handleImageCore(userId, chatId, fileId, label, caption)),
    );
  }

  private async handleImageCore(userId: number, chatId: number, fileId: string, label: string, caption = ""): Promise<void> {
    if (!this.isOwner(userId)) return;
    this.lastChatId = chatId;
    if (!this.hostConnected()) {
      await this.send(chatId, HOST_OFFLINE_TEXT);
      return;
    }
    const verified = await this.reverifyAttachment(chatId);
    if (verified === null) {
      // No session to fall back to: a photo cannot start the /new flow (the
      // folder picker needs a text-driven turn to attach to).
      await this.send(chatId, "No session attached — /new or /sessions first, then send the photo again.");
      return;
    }
    const status = verified.summary.status;
    if (needsInput(status)) {
      const waitingOnTool = [...this.toolConfirms.values()].some((c) => c.session === verified.summary.resource);
      if (!waitingOnTool) {
        await this.send(chatId, INPUT_NEEDED_TEXT);
      }
      return;
    }
    if (isBusy(status)) {
      await this.send(chatId, "Still working on the previous message.");
      return;
    }
    if (this.attachment?.workdir && folderNeedsTrust(this.attachment.workdir, this.rootConfigValues)) {
      // The photo is held and re-runs the photo path (download after Allow,
      // dispatch once the folder is trusted) — no "send again".
      await this.offerFolderTrust(this.attachment.workdir, chatId, undefined, { fileId, label, caption });
      return;
    }
    const bytes = await this.downloadTelegramFile(fileId);
    if (bytes === null) {
      await this.send(chatId, "Could not download the photo from Telegram.");
      return;
    }
    if (bytes.length > Bridge.IMAGE_LIMIT) {
      await this.send(
        chatId,
        `Image too large to pass to the agent (over 5 MB) — Telegram compressed photos should never hit this; send it as a photo, not a file.`,
      );
      return;
    }
    try {
      await this.dispatchToAttached(chatId, caption, [{
        type: "embeddedResource",
        label,
        displayKind: "image",
        data: Buffer.from(bytes).toString("base64"),
        // Bot API photo variants are always jpeg.
        contentType: "image/jpeg",
      }]);
    } catch {
      await this.send(chatId, HOST_OFFLINE_TEXT);
    }
  }

  /** Fetch a Telegram file's bytes in memory; null when the download fails. */
  private async downloadTelegramFile(fileId: string): Promise<Uint8Array | null> {
    const api = this.api;
    if (api === null) return null;
    try {
      const file = await api.getFile(fileId);
      if (this.downloadFile !== undefined) return this.downloadFile(fileId, file);
      if (!this.botToken || !file.file_path) return null;
      const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`;
      const res = await fetch(url);
      if (!res.ok) return null;
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      log(`photo download failed for ${fileId}: ${err}`);
      return null;
    }
  }

  /** Handle a callback query (inline keyboard). */
  handleCallback(callbackQueryId: string, data: string, callbackChatId?: number): Promise<void> {
    return this.enqueue(() =>
      this.wrapErrors("callback", callbackChatId ?? this.lastChatId, async () => {
        const ack = (text?: string) =>
          this.api?.answerCallbackQuery(callbackQueryId, text === undefined ? {} : { text });
        // The button's own message carries the chat id, so a keyboard sent
        // before a bridge restart still works (lastChatId is runtime-only).
        const chatId = callbackChatId ?? this.lastChatId;
        log(`callback data=${JSON.stringify(data)} chat=${chatId}`);
        if (chatId <= 0) return;
        this.lastChatId = chatId;
        if (!this.hostConnected()) {
          await this.send(chatId, HOST_OFFLINE_TEXT);
          return;
        }
        if (data === "new") {
          await ack();
          await this.beginNew(chatId);
          return;
        }
        if (data === "sessions") {
          // The escape hatch of the boot announcement: the full /sessions
          // list on demand.
          await ack();
          await this.showSessions(chatId);
          return;
        }
        if (data.startsWith("agent:")) {
          await ack();
          const provider = data.slice("agent:".length) || undefined;
          // Agent picked: ask which folder, with the picker's browser behind
          // it. The folder is remembered across the two dialogs, so the
          // browse-first path stays consistent with the pick-last one.
          await this.askFolder(chatId, provider);
          return;
        }
        if (data.startsWith("f")) {
          const at = data.indexOf(":");
          const action = data.slice(1, at === -1 ? undefined : at);
          const target = at === -1 ? "" : data.slice(at + 1);
          await this.handleFolderTap(callbackQueryId, chatId, action, target);
          return;
        }
        if (data.startsWith("session:")) {
          await ack();
          const resource = data.slice("session:".length);
          await this.attachTo(resource, chatId);
          return;
        }
        if (data.startsWith("models:")) {
          await ack();
          await this.sendModelPage(chatId, Number(data.slice("models:".length)) || 0);
          return;
        }
        if (data.startsWith("model:")) {
          await this.chooseModel(callbackQueryId, chatId, data.slice("model:".length));
          return;
        }
        if (data.startsWith("inp:")) {
          await this.answerInputRequest(callbackQueryId, data.slice("inp:".length));
          return;
        }
        if (data.startsWith("sp:")) {
          const dir = data.slice("sp:".length);
          if (dir === "next" || dir === "prev") {
            const cur = this.sessionPages.get(chatId) ?? 0;
            this.sessionPages.set(chatId, dir === "next" ? cur + 1 : Math.max(0, cur - 1));
            await ack();
            await this.showSessions(chatId);
          } else {
            await ack();
          }
          return;
        }
        if (data.startsWith("tca:")) {
          await this.settleToolConfirm(callbackQueryId, data.slice("tca:".length));
          return;
        }
        if (data.startsWith("trust:")) {
          await this.settleFolderTrust(callbackQueryId, data.slice("trust:".length), true);
          return;
        }
        if (data.startsWith("trustp:")) {
          await this.pushFolderTrust(callbackQueryId, data.slice("trustp:".length), true);
          return;
        }
        if (data.startsWith("trustno:")) {
          // Both trust dialogs deny with "trustno:"; the key's owning map
          // decides whether this is a server-ask refusal or a gate denial.
          const key = data.slice("trustno:".length);
          if (this.trustPrompts.has(key)) {
            await this.settleFolderTrust(callbackQueryId, key, false);
          } else {
            await this.pushFolderTrust(callbackQueryId, key, false);
          }
          return;
        }
        if (data.startsWith("res:")) {
          await this.resumeErroredTurn(callbackQueryId, data.slice("res:".length));
          return;
        }
        if (data.startsWith("stop:")) {
          await this.stopBackgroundTurn(callbackQueryId, data.slice("stop:".length));
          return;
        }
        await ack();
      }),
    );
  }

  /** Answer a pending folder-trust ask from the user's tap. */
  private async settleFolderTrust(callbackQueryId: string, key: string, trusted: boolean): Promise<void> {
    const prompt = this.trustPrompts.get(key);
    if (!prompt) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "This prompt has expired." });
      return;
    }
    this.trustPrompts.delete(key);
    clearTimeout(prompt.timer);
    prompt.resolve(trusted);
    if (trusted && prompt.chatId !== undefined && prompt.messageId !== undefined) {
      await this.reactHandshake(prompt.chatId, prompt.messageId);
    }
    await this.api?.answerCallbackQuery(callbackQueryId, { text: trusted ? "Allowed." : "Denied." });
  }

  /** Confirm a trust dialog by reacting 🤝 to it — no extra message. */
  private async reactHandshake(chatId: number, messageId: number): Promise<void> {
    try {
      await this.api?.setMessageReaction(chatId, messageId, [{ type: "emoji", emoji: "🤝" }]);
    } catch (err) {
      // A chat that forbids reactions must not fail the trust flow.
      console.error("[ahp-tg] trust reaction failed:", err);
    }
  }

  /**
   * The web client's trust remedy: push `root/configChanged` with
   * `workspaceTrust` on this connection (a PER_CONNECTION config key), which
   * vouches for the folder on every later turn start. The failed turn stays
   * failed; the user sends their message again.
   */
  private async pushFolderTrust(callbackQueryId: string, key: string, allow: boolean): Promise<void> {
    const offer = this.trustPushes.get(key);
    if (!offer) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "This prompt has expired." });
      return;
    }
    this.trustPushes.delete(key);
    if (!allow) {
      if (this.attachment?.trustPending) this.attachment.trustPending = false;
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "Denied." });
      return;
    }
    // Push the union: keep folders this connection already vouched for.
    const previous = (this.rootConfigValues?.workspaceTrust as { trustedUris?: unknown[] } | undefined)?.trustedUris
      ?.filter((one): one is string => typeof one === "string") ?? [];
    const trustedUris = [...new Set([...previous, offer.folder])];
    await dispatchOnHost(this.conn, "ahp-root://", {
      type: "root/configChanged",
      config: { workspaceTrust: { enabled: true, trustedUris } },
    });
    // Optimistically merge locally; the host echoes the same value.
    this.rootConfigValues = { ...this.rootConfigValues, workspaceTrust: { enabled: true, trustedUris } };
    log(`pushed workspaceTrust for ${short(offer.folder)}`);
    if (offer.messageId !== undefined) await this.reactHandshake(offer.chatId, offer.messageId);
    // A held message flows immediately — no "send again" (spec §5). A held
    // photo re-runs the full photo path (download happens after Allow, so
    // the fetch is fresh).
    if (offer.held?.photo !== undefined) {
      await this.handleImageCore(this.ownerId, offer.chatId, offer.held.photo.fileId, offer.held.photo.label, offer.held.photo.caption ?? "");
      return;
    }
    if (offer.held?.text !== undefined) {
      await this.dispatchToAttached(offer.chatId, offer.held.text);
    }
  }

  /**
   * Proactive trust gate: the session's folder is not covered by this
   * connection's workspaceTrust. Show the Allow/Deny dialog (once per
   * folder) and hold the user's message for automatic dispatch after Allow.
   */
  private async offerFolderTrust(
    folder: string,
    chatId: number,
    text?: string,
    photo?: { fileId: string; label: string; caption?: string },
  ): Promise<void> {
    const existing = [...this.trustPushes.entries()].find(([, o]) => o.folder === folder);
    const held = { ...(text !== undefined ? { text } : {}), ...(photo !== undefined ? { photo } : {}) };
    if (existing === undefined) {
      const key = `p${++this.choiceSeq}`;
      const messageId = await this.send(
        chatId,
        `The agent works in:\n${folder}\n\nTrust this folder for this bot's connection?`,
        {
          reply_markup: {
            inline_keyboard: [[
              { text: "Allow", callback_data: `trustp:${key}` },
              { text: "Deny", callback_data: `trustno:${key}` },
            ]],
          },
        },
      );
      this.trustPushes.set(key, { folder, chatId, held, messageId });
      if (this.attachment) this.attachment.trustPending = true;
      if (text !== undefined || photo !== undefined) {
        log(`held message pending trust for ${short(folder)}`);
      }
    } else {
      existing[1].held = { ...(existing[1].held ?? {}), ...held };
      if (text !== undefined || photo !== undefined) {
        log(`held message pending trust for ${short(folder)}`);
      }
    }
  }

  /** Submit a stored choice: answer the question (if any), then complete. */
  private async answerInputRequest(callbackQueryId: string, key: string): Promise<void> {
    const choice = this.choices.get(key);
    if (!choice || !this.attachment) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "This prompt has expired." });
      return;
    }
    if (!this.sameChat(choice.chat)) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "That prompt is for another session." });
      return;
    }
    this.choices.delete(key);
    const att = this.attachment;
    if (choice.answer) {
      await dispatchOnHost(this.conn, att.chat, {
        type: ActionType.ChatInputAnswerChanged,
        requestId: choice.requestId,
        questionId: choice.questionId,
        answer: { state: "draft", value: choice.answer },
      });
    }
    await dispatchOnHost(this.conn, att.chat, {
      type: ActionType.ChatInputCompleted,
      requestId: choice.requestId,
      response: choice.response,
    });
    // Accepting resumes the turn and the host emits no new turnStarted for
    // it; the elicitation's answer moves the chat's activity bit back to
    // InProgress, and the indicator follows that, not this call site.
    this.syncIndicator();
    await this.api?.answerCallbackQuery(callbackQueryId, {
      text: choice.response === "decline" ? "Denied." : "Answered.",
    });
  }

  /** Resume a turn whose error was reported resumable (protocol §chat). */
  private async resumeErroredTurn(callbackQueryId: string, key: string): Promise<void> {
    const resume = this.resumes.get(key);
    if (!resume || !this.attachment) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "This prompt has expired." });
      return;
    }
    if (!this.sameChat(resume.chat)) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "That prompt is for another session." });
      return;
    }
    this.resumes.delete(key);
    await dispatchOnHost(this.conn, this.attachment.chat, {
      type: ActionType.ChatTurnResume,
      turnId: resume.turnId,
    });
    // The host decides whether it will take the turn back; until it says
    // anything this is work the bridge has handed off.
    this.workHandedOff = true;
    this.syncIndicator();
    await this.api?.answerCallbackQuery(callbackQueryId, { text: "Resuming." });
  }

  /**
   * Handle a registered command (spec §4 table). A host-side failure is an
   * error reply to the user, never an unhandled rejection (spec §8).
   */
  handleCommand(name: string, chatId: number, arg?: string): Promise<void> {
    return this.enqueue(() =>
      this.wrapErrors(`/${name}`, chatId, async () => {
        this.lastChatId = chatId;
        // Everything but /help and /status needs the host; §8 says answer,
        // don't hang. /status is the other exemption (spec §4): it is always
        // actionable and answers from the bridge's own state when the host
        // is gone — showStatus degrades its view instead of gating here.
        // /repeat is the third exemption: it replays bridge memory, so it must
        // work precisely when the host (or the link to it) is down.
        if (name !== "help" && name !== "status" && name !== "repeat" && !this.hostConnected()) {
          await this.send(chatId, HOST_OFFLINE_TEXT);
          return;
        }
        switch (name) {
          case "new":
            await this.beginNew(chatId);
            break;
          case "folder":
            // Documented as the same flow as /new: seed the folder state and
            // ask the agent (when several) followed by the folder picker.
            await this.beginNew(chatId);
            break;
          case "sessions":
            await this.showSessions(chatId);
            break;
          case "cancel":
            await this.cancelTurn(chatId);
            break;
          case "rename":
            await this.renameSession(chatId, arg);
            break;
          case "status":
            await this.showStatus(chatId);
            break;
          case "model":
            await this.showModels(chatId, arg);
            break;
          case "repeat":
            await this.repeatLast(chatId);
            break;
          case "help":
            await this.send(chatId, commandListText());
            break;
        }
      }),
    );
  }
  /**
   * The session switch (spec §4): a pick on the /sessions keyboard moves the
   * attachment. The session being left is exactly as the host has it — detach
   * never cancels — and everything the bridge *derives* from the attachment
   * (output routing, live prompts, the typing indicator) is re-read from the
   * new session's host state, so switching into a running session shows it as
   * running and switching out of one does not leave the bubble lit.
   */
  private async attachTo(resource: string, chatId: number): Promise<void> {
    const summary = (await this.listSessions()).find((s) => s.resource === resource);
    if (!summary) {
      await this.send(chatId, "That session is no longer on the host.");
      return;
    }
    // A summary does not have to name a chat (ahpd doesn't): the chat and the
    // defaultChat routing hint live on the session channel, so picking a
    // session RESOLVES its chat there (spec: session-channel §State).
    const chat = await this.resolveChat(summary.resource);
    if (!chat) {
      await this.send(chatId, "That session has no chats to talk in.");
      return;
    }
    const previous = this.attachment;
    const same = previous?.session === summary.resource;
    // Turn events are only delivered on the chat channel; without this
    // subscription the bot attaches but never hears a turn (deaf after
    // "Attached"). Switching to a different session reseeds: the snapshot is
    // how the bridge learns what that session is doing *right now* — it has
    // heard none of the events that happened while it looked elsewhere.
    await this.ensureChatSubscribed(chat, chatId, !same);
    // Whether the session being left still has work in flight is the host's
    // answer (its chat state), not a memory of a turnStarted we saw.
    const wasRunning = previous !== null && this.isRunning(previous.chat);
    this.attachment = {
      session: summary.resource,
      chat,
      provider: summary.provider,
      workdir: summary.workingDirectories?.[0],
    };
    log(`attached ${short(summary.resource)} chat=${short(chat)} state=${statusWord(summary.status)}`);
    if (!same) {
      // The old session's keyboards and half-started dispatch are history;
      // output from here on is addressed to this Telegram chat.
      this.expirePrompts();
      this.clearTurnState();
      this.turnChatId = chatId;
    }
    await this.send(
      chatId,
      `Attached to: ${summary.title}\n${sessionInfoLines(summary, this.modelLine())}` +
        (wasRunning && !same
          ? "\nPrevious turn keeps running on the host; its result won't appear here. /sessions has ⏹ stop for it."
          : ""),
    );
    // Trust at attach time, same as at folder-pick time.
    await this.maybeOfferTrust(summary, chatId);
    // Last, and derived: the indicator mirrors the session now attached.
    this.syncIndicator();
  }

  /** Proactive trust ask for the just-attached session's folder. */
  private async maybeOfferTrust(summary: SessionSummary, chatId: number): Promise<void> {
    const workdir = summary.workingDirectories?.[0];
    if (workdir === undefined || !folderNeedsTrust(workdir, this.rootConfigValues)) return;
    await this.rootConfigReady;
    if (!folderNeedsTrust(workdir, this.rootConfigValues)) return;
    await this.offerFolderTrust(workdir, chatId);
  }

  /**
   * Resolve which chat of `resource` input is addressed to.
   *
   * Live-host fact (probed): a chat uri is `ahp-chat://default/<b64(<alias>)>`
   * and the chat whose channel turn events flow on is the one named after the
   * alias the session channel was CREATED under. A session addressed by its
   * canonical alias answers snapshots naming a chat after THAT alias — which
   * is a phantom whenever it was created under another alias, and the
   * catalog's chat fields (when present) repeat the same dangerous name.
   * Resolution MUST therefore read the session channel via the uuid-only
   * creation alias `ahp-session:/<uuid>` (the host maps it for every
   * session), with the canonical uri as a fallback for hosts that do not.
   * Returns undefined when the session is gone or chat-less.
   */
  private async resolveChat(resource: string, knownSummary?: SessionSummary): Promise<string | undefined> {
    const summary = knownSummary ?? (await this.listSessions().catch(() => [] as SessionSummary[])).find((s) => s.resource === resource);
    if (!summary) return undefined;
    const uuid = sessionIdOf(resource);
    const read = (s?: { defaultChat?: string; chats?: Array<{ resource?: string }> }): string | undefined =>
      s?.chats?.find((c) => typeof c.resource === "string")?.resource ?? s?.defaultChat;
    // Creation alias first: the runtime chat the host actually emits on.
    for (const uri of [`ahp-session:/${uuid}`, resource]) {
      try {
        const snapshot = await withTimeout(subscribeChannel(this.conn, uri), LIST_SESSIONS_TIMEOUT_MS, "session subscription timed out");
        const chat = read(snapshot.state as { defaultChat?: string; chats?: Array<{ resource?: string }> });
        if (chat !== undefined) return chat;
      } catch (err) {
        if (uri === resource) {
          console.error("[ahp-tg] chat resolution failed:", err);
          return undefined;
        }
        log(`chat resolution via creation alias failed (${err}); falling back to the canonical uri`);
      }
    }
    return undefined;
  }

  /**
   * Subscribe to a chat channel so its turn events reach `consumeEvents`.
   * Idempotent per connection; the SDK replays subscriptions on reconnect.
   * `reseed` re-subscribes even a known channel to take a fresh snapshot
   * (subscriptions.md §Subscribing: subscribing answers current state) — that
   * is how a switched-to session's running/idle answer and in-flight turn id
   * become known without having witnessed its turn start. Failure is fatal
   * for the attachment: without it the user would see "attached" and then
   * silence, which is worse than an error reply.
   */
  private async ensureChatSubscribed(chat: string, chatId: number, reseed = false): Promise<void> {
    if (this.subscribedChats.has(chat) && !reseed) return;
    try {
      const snapshot = await withTimeout(subscribeChannel(this.conn, chat), LIST_SESSIONS_TIMEOUT_MS, "chat subscription timed out");
      this.subscribedChats.add(chat);
      this.rememberChat(chat);
      // Seed the authoritative transcript from the snapshot; actions keep it
      // current via the chat reducer.
      this.chatStates.set(chat, snapshot.state as unknown as ChatState);
      log(
        `subscribed chat ${short(chat)}${reseed ? " (reseeded)" : ""} (turns=${(snapshot.state as { turns?: unknown[] }).turns?.length ?? "?"} state=${statusWord((snapshot.state as { status?: number }).status ?? 0)})`,
      );
    } catch (err) {
      console.error("[ahp-tg] chat subscription failed:", err);
      await this.send(chatId, "Could not subscribe to the session's chat. Try again.");
      throw err;
    }
  }

  /**
   * Keep the chat bookkeeping bounded: iteration order is insertion order,
   * so the oldest chats drop first. Losing one costs nothing — its state is
   * re-read from the host on the next subscribe — but the attached chat is
   * never dropped.
   */
  private rememberChat(chat: string): void {
    this.knownChats.add(chat);
    while (this.knownChats.size > KNOWN_CHATS_MAX) {
      const oldest = this.knownChats.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.knownChats.delete(oldest);
      if (oldest !== this.attachment?.chat) {
        this.subscribedChats.delete(oldest);
        this.chatStates.delete(oldest);
      }
    }
  }

  /**
   * A session disposed on the host: drop its cached channels. The attachment
   * itself is left alone — §8 re-verifies it lazily and falls back to first
   * contact, which is where the user's next message lands.
   */
  private pruneRemovedSession(session: string): void {
    // Nothing to correlate without an id (IS NOT NULL guard); sameSession
    // would fail all comparisons anyway, this just skips the walk.
    if (!hasSessionId(session)) return;
    for (const chat of [...this.knownChats]) {
      if (!sameSession(chat, session)) continue;
      this.knownChats.delete(chat);
      this.subscribedChats.delete(chat);
      this.chatStates.delete(chat);
    }
    for (const key of [...this.stops.keys()]) {
      if (this.stops.get(key)?.session === session) this.stops.delete(key);
    }
    log(`pruned channels of removed session ${short(session)}`);
  }

  private async showSessions(chatId: number, intro?: string): Promise<void> {
    await this.sendSessionList(chatId, await this.listSessions(), intro);
  }

  /** Render a /sessions-style keyboard for exactly the given summaries. */
  private async sendSessionList(
    chatId: number,
    summaries: SessionSummary[],
    intro?: string,
  ): Promise<void> {
    // Pagination: long host lists show 10 rows per page, ◀/▶ walk them; the
    // remembered page is per chat and clamped to the current page count.
    const pages = Math.max(1, Math.ceil(summaries.length / SESSIONS_PER_PAGE));
    const page = Math.min(this.sessionPages.get(chatId) ?? 0, pages - 1);
    this.sessionPages.set(chatId, page);
    const visible = summaries.slice(page * SESSIONS_PER_PAGE, (page + 1) * SESSIONS_PER_PAGE);
    // Attachable sessions get callback buttons. A session row is ALWAYS
    // tappable: a summary does not have to name a chat (ahpd's don't), so
    // attaching resolves the chat from the session channel on the tap (and a
    // genuinely chat-less session answers with an error instead of a dead
    // button). The "(no chat)" placeholder used to swallow whole catalogs.
    // Each row leads with a fixed 2-character status prefix so the status
    // column lines up one row under another.
    const buttons = visible
      .map((s) => {
        const details = sessionDetails(s);
        const row: Array<{ text: string; callback_data: string }> = [
          {
            text: `${statusGlyph(s.status)} ${truncate(s.title ?? "", LIST_LABEL_CHARS, TrimFrom.End)} — ${details}`,
            callback_data: `session:${s.resource}`,
          },
        ];
        // Work the host reports in flight on a session the user is NOT
        // looking at can be stopped from here: the button forwards a cancel
        // to that session's own chat channel (spec §4 — switching left it
        // running, and only the user decides what to do about that). The
        // chat is resolved when the button is tapped, not here.
        if (isBusy(s.status)) {
          row.push({ text: "⏹ stop", callback_data: `stop:${this.storeStop(s.resource, s.title, chatId)}` });
        }
        return row;
      });
    if (pages > 1) {
      const filler = { text: " ", callback_data: "sp:cur" };
      buttons.push([
        page > 0 ? { text: "◀", callback_data: "sp:prev" } : filler,
        { text: `${page + 1}/${pages}`, callback_data: "sp:cur" },
        page < pages - 1 ? { text: "▶", callback_data: "sp:next" } : filler,
      ]);
    }
    if (intro === undefined) {
      // The "new" entry states the seed the bridge will use: the attached
      // session's agent and folder, or host defaults on first contact. With
      // more than one agent registered, tapping it asks which agent to use
      // (beginNew) instead of seeding from the attachment. The boot
      // announcement (intro set) leaves it out: nothing is attached there.
      const seed = this.attachment;
      const seedLabel = seed
        ? `${seed.provider ?? "host default"} · ${folderLabel(seed.workdir)}`
        : "host default agent and folder";
      buttons.push([{ text: `new — ${seedLabel}`, callback_data: "new" }]);
    }
    const lead = intro !== undefined ? intro : "Pick a session:";
    // Same markdown→HTML send path as every other message (the /status
    // header rides on the lead when invoked from /status): agent-supplied
    // titles only live in button labels, which stay plain text.
    await this.send(chatId, summaries.length > 0 ? lead : intro !== undefined ? lead : "No sessions yet.", {
      reply_markup: { inline_keyboard: buttons },
    });
  }

  /**
   * `/rename <title>` — retitle the ATTACHED session via the
   * client-dispatchable `session/titleChanged` action. Without an attachment
   * or an argument it refuses; the host echoes the applied action and
   * `root/sessionSummaryChanged` retitles the catalog.
   */
  private async renameSession(chatId: number, title?: string): Promise<void> {
    if (!this.attachment) {
      await this.send(chatId, "No session attached. Pick one with /sessions.");
      return;
    }
    const name = title?.trim();
    if (!name) {
      await this.send(chatId, "Usage: /rename <new title>");
      return;
    }
    await dispatchOnHost(this.conn, this.attachment.session, { type: "session/titleChanged", title: name });
    await this.send(chatId, `Renamed to: ${name}`);
  }

  /**
   * `/cancel` — forward a cancel for the attached session's running turn.
   * Whether there IS one and which turn it is comes from the host's chat
   * state, so a session switched back into, or a turn another client started,
   * is cancellable too. The bridge does not declare anything cancelled: the
   * host's echo (applied, or rejected with a reason) is what the user hears.
   */
  private async cancelTurn(chatId: number): Promise<void> {
    const att = this.attachment;
    if (!att) {
      await this.send(chatId, "No session attached.");
      return;
    }
    const turnId = this.activeTurnId(att.chat);
    if (turnId === null) {
      await this.send(chatId, "Nothing running.");
      return;
    }
    await this.cancelOnHost(att.chat, turnId, chatId, "");
    await this.send(chatId, "Cancel requested.");
  }

  /**
   * `⏹ stop` on a session the user is not attached to. Nothing is carried
   * from render time: the host is asked again (a session may have finished,
   * or started a newer turn), and the turn id is read from the chat's state —
   * the bot never invents one. An already-over turn and a refused cancel are
   * both the host's answer, delivered as it gave it.
   */
  private async stopBackgroundTurn(callbackQueryId: string, key: string): Promise<void> {
    const target = this.stops.get(key);
    if (!target) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "This prompt has expired." });
      return;
    }
    this.stops.delete(key);
    const summary = (await this.listSessions()).find((s) => s.resource === target.session);
    if (!summary) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "That session is no longer on the host." });
      return;
    }
    if (!isBusy(summary.status)) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "That turn is already over." });
      await this.send(target.chatId, `${target.title}: that turn is already over.`);
      return;
    }
    // The target chat is resolved NOW (not at render time): the host's
    // session channel carries the current chat catalog and routing hint.
    const chat = await this.resolveChat(summary.resource, summary);
    if (!chat) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "That session has no chats." });
      return;
    }
    // The in-flight turn id lives in the chat's state, so that channel has to
    // be subscribed before anything can be forwarded to it.
    await this.ensureChatSubscribed(chat, target.chatId, true);
    const turnId = this.activeTurnId(chat);
    if (turnId === null) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "The host reports no turn to stop there." });
      this.syncIndicator();
      return;
    }
    await this.cancelOnHost(chat, turnId, target.chatId, `${summary.title}: `);
    await this.api?.answerCallbackQuery(callbackQueryId, { text: "Cancel requested." });
    await this.send(target.chatId, `${summary.title}: cancel requested.`);
  }

  /** Hand a cancel to the host and record whom its answer belongs to. */
  private async cancelOnHost(chat: string, turnId: string, chatId: number, label: string): Promise<void> {
    this.cancelRequests.set(cancelKey(chat, turnId), { chatId, label });
    await dispatchOnHost(this.conn, chat, {
      type: ActionType.ChatTurnCancelled,
      turnId,
      // `duration` is a producer-supplied, opaque field the client dispatch
      // must carry; the host's own echo is the one that means anything.
      duration: 0,
    });
  }

  /**
   * Settle a forwarded cancel against the host's echo. `outcome` is what the
   * host said — the applied action, or its rejection reason — and the bot
   * changes no state of its own here: the events that follow do that.
   */
  private async settleCancel(chat: string, turnId: string | undefined, outcome: string): Promise<void> {
    const key = cancelKey(chat, turnId);
    const pending = this.cancelRequests.get(key);
    if (pending === undefined) return;
    this.cancelRequests.delete(key);
    await this.safeSend(pending.chatId, `${pending.label}${outcome}`);
  }

  /** Register a `⏹ stop` target and return its short callback key. */
  private storeStop(session: string, title: string, chatId: number): string {
    const key = `s${++this.choiceSeq}`;
    this.stops.set(key, { session, title, chatId });
    return key;
  }

  /**
   * /status is ALWAYS actionable while the bot runs (spec §4): the bridge's
   * own state (the attachment) answers first, the host catalog refines the
   * answer second. Unlike every other command it is exempt from the §8
   * host-offline gate, and a dead or erroring catalog degrades the view —
   * it never genericizes into "offline" or the ⚠️ error. Every view opens
   * with the same STATUS header carrying the host connection, so the
   * message reads as a /status answer whatever the state; unattached, the
   * session part is THE /sessions selector (sendSessionList, ⏹ stop rows
   * included) — never an invented list.
   */
  private async showStatus(chatId: number): Promise<void> {
    const offline = !hostConnected(this.conn);
    const att = this.attachment;
    // The host's agent catalog rides on EVERY /status view while the host
    // answers — attached or not — because it is what /new picks from and what
    // /model reads. Offline it is dropped, not shown stale.
    const catalog = offline ? [] : this.agents;
    const catalogTail = agentsLines(catalog, att?.provider).join("\n");
    const withCatalog = (text: string): string =>
      catalogTail === "" ? text : `${text}\n\n${catalogTail}`;
    const header = offline
      ? `**Status**\nhost: ❌ \`offline\`; trying to reconnect.`
      : `**Status**\nhost: ✅ \`connected\``;
    if (!att) {
      if (offline) {
        // Host down: there is nothing to list and the selector would lie
        // ("No sessions yet") — the connection state IS the status.
        await this.send(chatId, `${header}\nNo session attached. /sessions works once the host is back.`);
        return;
      }
      // Unattached: the session part of /status IS the /sessions command —
      // the very same path, no separate rendering.
      await this.showSessions(chatId, withCatalog(`${header}\nNo session attached — pick one:`));
      return;
    }
    let summaries: SessionSummary[] = [];
    let catalogFailed = false;
    try {
      summaries = await this.listSessions();
    } catch {
      catalogFailed = true;
    }
    const attached = summaries.find((s) => s.resource === att.session);
    if (attached === undefined) {
      if (!offline && !catalogFailed) {
        // The catalog answered and does not know the session: a real
        // judgment (restart, disposal), not a degradation.
        await this.send(chatId, withCatalog(`${header}\nThe attached session is no longer on the host.`));
        return;
      }
      // Degraded view: the bridge knows WHAT it is attached to even when the
      // host cannot confirm state — show that, plus the host's problem.
      const view = this.statusView(chatId, this.provisionalSummary(att), [], catalog);
      const note = offline ? "" : "\nCould not read the host catalog; the live state above may be stale.";
      await this.send(chatId, `${header}\n\n${view.text}${note}`);
      return;
    }
    const view = this.statusView(chatId, attached, summaries, catalog);
    // The command result is a dedicated message, same as any other command.
    await this.send(chatId, `${header}\n\n${view.text}`, markupFor(view.rows));
  }

  /**
   * Render the /status text (and its stop buttons) without sending it.
   */
  private statusView(
    chatId: number,
    attached: SessionSummary,
    summaries: SessionSummary[],
    agents: AgentInfo[],
  ): { text: string; rows: Array<Array<{ text: string; callback_data: string }>> } {
    const lines = [
      `session: ${attached.title}`,
      sessionInfoLines(attached, this.modelLine()),
    ];
    // The newest activity of the attached session, straight from the chat
    // state the reducer already maintains — no round-trips. `now:` while the
    // host is mid-turn, `last:` once the turn is over (or nothing at all
    // before the first turn ever lands).
    const activity = lastActivityLine(this.chatStates.get(this.attachment?.chat ?? ""));
    if (activity !== undefined) {
      lines.push(`${isBusy(attached.status) ? "now" : "last"}: ${activity}`);
    }
    const others = summaries.filter((s) => s.resource !== attached.resource && isBusy(s.status));
    // Every session the host reports as running — this one or another — gets
    // a stop button: /status is where a busy background session shows up, so
    // it is where it must be stoppable.
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    if (isBusy(attached.status)) {
      rows.push([{ text: `⏹ stop ${attached.title}`, callback_data: `stop:${this.storeStop(attached.resource, attached.title, chatId)}` }]);
    }
    if (others.length > 0) {
      lines.push("", "other active sessions:");
      for (const o of others) {
        lines.push(`- ${o.title} — \`${sessionDetails(o)}\` (\`${o.resource}\`)`);
        rows.push([{ text: `⏹ stop ${o.title}`, callback_data: `stop:${this.storeStop(o.resource, o.title, chatId)}` }]);
      }
    }
    const agentRows = agentsLines(agents, attached.provider);
    if (agentRows.length > 0) {
      lines.push("", ...agentRows);
    }
    return { text: lines.join("\n"), rows };
  }

  // ── /model ─────────────────────────────────────────────────────────────────

  /**
   * The /model picker (spec §4): a paginated inline keyboard of the attached
   * agent's models, labelled `<provider>/<model>`. A selection is carried per
   * message (`Message.model`), so the pick lives on the attachment and rides
   * on every dispatched turn until the session is swapped.
   *
   * Three model sources, in the order the web UI reads them (ahpw). Sources 1
   * and 2 read the SAME field — a config property named exactly `model` — so
   * no other enum control (e.g. reasoning effort) can be mistaken for a model
   * list; the root catalog is the fallback for ACP agents whose configs carry
   * no `model` property:
   *    snapshot (re-subscribe answers a new snapshot, subscriptions.md
   *    §Subscribing), with the boot cache as last resort. For ACP agents this
   *    list exists only after a first `session/new` handshake: `probe`
   *    answers `{ models: [] }` (agent-acp/src/agent.ts), and the host
   *    republishes via `root/agentsChanged` once a session has run.
   */
  /**
   * The model picker. `filter` (the argument after /model, e.g. "qwen")
   * narrows the list case-insensitively by id, name or provider — a
   * convenience for people typing the command manually (the TG menu never
   * carries an argument).
   */
  private async showModels(chatId: number, filter?: string): Promise<void> {
    const verified = await this.reverifyAttachment(chatId);
    if (!verified) {
      await this.send(chatId, "No session attached.");
      return;
    }
    const attached = verified.summary;
    const sessionUri = this.attachment?.session;
    const workdir = this.attachment?.workdir;
    const provider = attached.provider;
    let models: AgentInfo["models"] = [];
    let source = "none";
    // 1. The session state config on the session channel: the running host
    //    exposes model choices as a session-config control property
    //    (SessionState.config.schema), which is where the web UI reads them.
    //    Only the property named exactly `model` is a model list — the same
    //    field and shape the pre-creation schema uses; other enum controls
    //    (reasoning effort, modes) are never model choices.
    try {
      const snap = await withTimeout(
        subscribeChannel(this.conn, sessionUri ?? attached.resource),
        LIST_SESSIONS_TIMEOUT_MS,
        "session state refresh timed out",
      );
      const props = (snap.state as { config?: { schema?: { properties?: Record<string, unknown> }; values?: Record<string, unknown> } }).config?.schema?.properties;
      if (props !== undefined) {
        log(
          `models: session config keys=[${Object.entries(props)
            .map(([k, v]) => `${k}${Array.isArray((v as { enum?: unknown[] }).enum) ? `:enum${(v as { enum: unknown[] }).enum.length}` : ""}`)
            .join(", ")}]`,
        );
        models = await this.modelsFromModelProperty(props["model"], provider);
        if (models.length > 0) source = "session-state:model";
      }
    } catch (err) {
      console.error("[ahp-tg] session-state model lookup failed:", err);
    }
    // 2. The pre-creation session config schema (what the web UI's New form reads).
    if (models.length === 0 && provider !== undefined) {
      try {
        const answer = await withTimeout(
          resolveSessionConfigOnHost(this.conn, provider, workdir),
          LIST_SESSIONS_TIMEOUT_MS,
          "resolveSessionConfig timed out",
        );
        models = await this.modelsFromModelProperty(answer.schema?.properties?.["model"], provider);
        if (models.length > 0) source = "session-config";
      } catch (err) {
        console.error("[ahp-tg] session-config model lookup failed:", err);
      }
    }
    // 3. The root catalog, fresh from a snapshot (cache as last resort).
    if (models.length === 0) {
      try {
        const snapshot = await withTimeout(
          subscribeChannel(this.conn, "ahp-root://"),
          LIST_SESSIONS_TIMEOUT_MS,
          "agent catalog refresh timed out",
        );
        this.agents = (snapshot.state as { agents?: AgentInfo[] }).agents ?? [];
      } catch (err) {
        console.error("[ahp-tg] agent catalog refresh failed; using cached:", err);
      }
      models = this.agents.find((a) => a.provider === provider)?.models ?? [];
      source = "root";
    }
    log(
      `models: attached provider=${provider ?? "-"} source=${source} n=${models.length} catalog=[${this.agents
        .map((a) => `${a.provider}:${a.models?.length ?? 0}`)
        .join(", ")}]`,
    );
    if (models.length === 0) {
      log(`models: none advertised for ${provider ?? "-"}`);
      await this.send(chatId, `No models advertised for ${provider ?? "this agent"}.`);
      return;
    }
    if (filter !== undefined && filter !== "") {
      const needle = filter.toLowerCase();
      models = models.filter(
        (m) =>
          m.id.toLowerCase().includes(needle) ||
          (m.name ?? "").toLowerCase().includes(needle) ||
          m.provider.toLowerCase().includes(needle),
      );
      log(`models: filter "${filter}" -> ${models.length} match(es)`);
      if (models.length === 0) {
        await this.send(chatId, `No models match "${filter}".`);
        return;
      }
      if (models.length === 1) {
        // An unambiguous filter is the answer already: applying it beats
        // making the user tap a one-button keyboard.
        await this.applyModelPick(models[0]!, chatId);
        return;
      }
    }
    log(`models: keyboard with ${models.length} for ${provider ?? "-"}`);
    this.modelPicks.clear();
    this.modelPage = models;
    await this.sendModelPage(chatId, 0);
  }

  /**
   * The model list behind a config property named `model` — the field both
   * config sources read identically: a static `enum`/`enumLabels` list, or
   * (when `enumDynamic`) the host's `sessionConfigCompletions` answer.
   */
  private async modelsFromModelProperty(
    raw: unknown,
    provider: string | undefined,
  ): Promise<AgentInfo["models"]> {
    const prop = raw as { enum?: string[]; enumLabels?: string[]; enumDynamic?: boolean } | undefined;
    if (prop === undefined) return [];
    let items = (prop.enum ?? []).map((value, i) => ({
      value,
      label: prop.enumLabels?.[i] ?? value,
    }));
    if (prop.enumDynamic === true) {
      const comps = await withTimeout(
        sessionConfigCompletionsOnHost(this.conn, provider ?? "", "model"),
        LIST_SESSIONS_TIMEOUT_MS,
        "sessionConfigCompletions timed out",
      );
      if (comps.length > 0) {
        items = comps.map((c) => ({ value: c.value, label: c.label ?? c.value }));
      }
    }
    return items.map((one) => ({ id: one.value, name: one.label, provider: provider ?? "" }));
  }

  /** One page of the model keyboard; `page` is clamped into range. */
  private async sendModelPage(chatId: number, page: number): Promise<void> {
    const models = this.modelPage;
    const pages = Math.max(1, Math.ceil(models.length / MODELS_PER_PAGE));
    const p = Math.min(Math.max(0, page), pages - 1);
    const rows = models
      .slice(p * MODELS_PER_PAGE, (p + 1) * MODELS_PER_PAGE)
      .map((m) => {
        const current = this.attachment?.model?.id === m.id;
        return [
          {
            text: `${modelLabel(m)}${current ? " ✓" : ""}`,
            callback_data: `model:${this.storeModelPick(m)}`,
          },
        ];
      });
    const nav: Array<{ text: string; callback_data: string }> = [];
    if (p > 0) nav.push({ text: "◀ prev", callback_data: `models:${p - 1}` });
    if (p < pages - 1) nav.push({ text: `more ▶ (${p + 2}/${pages})`, callback_data: `models:${p + 1}` });
    if (nav.length > 0) rows.push(nav);
    const current = this.attachment?.model;
    await this.api?.sendMessage(
      chatId,
      `Pick a model for ${this.attachment?.provider ?? "this agent"}:` +
        (current ? `\ncurrent: ${current.label}` : ""),
      { reply_markup: { inline_keyboard: rows } },
    );
  }

  /** Register a tappable model and return its short callback key. */
  private storeModelPick(m: AgentInfo["models"][number]): string {
    const key = `m${++this.choiceSeq}`;
    this.modelPicks.set(key, m);
    return key;
  }

  /** Apply a tapped model pick to the attached session. */
  private async chooseModel(callbackQueryId: string, chatId: number, key: string): Promise<void> {
    const pick = this.modelPicks.get(key);
    if (!pick || !this.attachment) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "This prompt has expired." });
      return;
    }
    await this.applyModelPick(pick, chatId);
    await this.api?.answerCallbackQuery(callbackQueryId, { text: "Model chosen." });
  }

  /** Set the attached session's model and confirm it to the user. */
  private async applyModelPick(m: AgentInfo["models"][number], chatId: number): Promise<void> {
    if (!this.attachment) return;
    this.attachment.model = { id: m.id, label: modelLabel(m) };
    log(`model picked ${m.id} for ${short(this.attachment.session)}`);
    await this.send(chatId, `Model for this session: ${modelLabel(m)}`);
  }

  // ── first contact ──────────────────────────────────────────────────────────

  /**
   * Agent/folder to seed a new session with: an explicitly chosen agent and
   * folder (the /new picker and its browser) win, else the attached
   * session's, otherwise host defaults.
   */
  private sessionSeed(chosen?: string, folder?: string): CreateSessionOptions {
    const att = this.attachment;
    const provider = chosen ?? att?.provider;
    const workdir = folder ?? att?.workdir;
    if (provider === undefined && workdir === undefined) return {};
    return {
      ...(provider !== undefined ? { provider } : {}),
      ...(workdir !== undefined ? { workingDirectories: [workdir] } : {}),
    };
  }

  /**
   * Recent folders for the /new picker, read from the host's session list:
   * every working directory any session uses, deduped, newest session first.
   * The host is the source of truth — no bot-side memory, and the list is
   * the same after a restart.
   */
  private async recentFolders(): Promise<string[]> {
    const sessions = [...(await this.listSessions())].sort((a, b) =>
      (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""),
    );
    const folders: string[] = [];
    for (const s of sessions) {
      for (const wd of s.workingDirectories ?? []) {
        if (wd !== undefined && !folders.includes(wd)) folders.push(wd);
      }
    }
    return folders.slice(0, 6);
  }

  /**
   * Entry to every /new: with more than one agent registered the bridge asks
   * which one to use (inline keyboard); with one agent (or none, for host
   * defaults) it creates immediately with the usual seed.
   */
  private async beginNew(chatId: number): Promise<void> {
    // Remember the folder /new would seed from (the attachment's): the
    // attach clears in firstContact, before the picker is answered.
    this.replacingWorkdir = this.attachment?.workdir ?? null;
    const providers = this.agents
      .map((a) => ({ provider: a.provider, name: a.displayName || a.provider }))
      .filter((a) => a.provider !== undefined) as Array<{ provider: string; name: string }>;
    if (providers.length > 1) {
      const rows = providers.slice(0, 25).map((a) => [
        { text: a.name, callback_data: `agent:${a.provider}` },
      ]);
      await this.api?.sendMessage(chatId, "Pick an agent for the new session:", {
        reply_markup: { inline_keyboard: rows },
      });
      return;
    }
    await this.askFolder(chatId, providers[0]?.provider);
  }

  /**
   * The /new folder picker: recent folders first, then "Browse" for an
   * arbitrary one, then straight ahead with host defaults.
   */
  private async askFolder(chatId: number, provider?: string): Promise<void> {
    this.pruneFolderTargets(chatId);
    const inherited = this.replacingWorkdir ?? this.attachment?.workdir;
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (const folder of await this.recentFolders()) {
      const target = this.storeFolderTarget(chatId, { provider, folder });
      rows.push([{ text: folderLabel(folder), callback_data: `frec:${target}` }]);
    }
    const browse = this.storeFolderTarget(chatId, { provider, folder: inherited });
    const fallback = this.storeFolderTarget(chatId, { provider });
    rows.push([
      { text: "📁 Browse…", callback_data: `fbrowse:${browse}` },
      inherited !== undefined
        ? { text: `Use current (${folderLabel(inherited)})`, callback_data: `fdef:${fallback}` }
        : { text: "Use host default folder", callback_data: `fdef:${fallback}` },
    ]);
    await this.api?.sendMessage(chatId, "Start the new session in which folder?", {
      reply_markup: { inline_keyboard: rows },
    });
  }

  /** Remember a folder-picker choice behind a short callback key. */
  private storeFolderTarget(chatId: number, target: Omit<FolderTarget, "chatId">): string {
    const key = `f${++this.choiceSeq}`;
    this.folderTargets.set(key, { ...target, chatId });
    // Bounded memory: old pickers in other chats are dropped LRU-style.
    while (this.folderTargets.size > 300) {
      const oldest = this.folderTargets.keys().next().value;
      if (oldest === undefined) break;
      this.folderTargets.delete(oldest);
    }
    return key;
  }

  /** Drop this chat's picker keys: a re-render invalidates its old keyboard. */
  private pruneFolderTargets(chatId: number): void {
    for (const [key, target] of this.folderTargets) {
      if (target.chatId === chatId) this.folderTargets.delete(key);
    }
  }

  /** The picker is done (picked, cancelled, or started): drop its state. */
  private finishFolderPicker(chatId: number): void {
    this.browser = null;
    this.pruneFolderTargets(chatId);
  }

  /**
   * The folder browser: one Telegram message per directory, rebuilt on every
   * navigation tap — up, into a directory, or Use here. `resourceList` is the
   * protocol's directory listing (spec overview §client-to-server); the
   * listing comes back unsolicited, so entries are read-only here and the
   * browser sends nothing else. Each render clears the previous keyboard's
   * keys, so a stale picker answers "prompt expired" instead of navigating.
   */
  private async showFolderBrowser(
    chatId: number,
    cwd: string,
    provider?: string,
    offset = 0,
  ): Promise<void> {
    let entries;
    try {
      entries = await withTimeout(listDirectoryOnHost(this.conn, cwd), LIST_SESSIONS_TIMEOUT_MS, "listing timed out");
    } catch (err) {
      console.error("[ahp-tg] folder browser listing failed:", err);
      await this.send(chatId, `Could not list ${folderLabel(cwd)}. Try again.`);
      return;
    }
    const dirs = entries.filter((e) => e.type === "directory");
    const pages = Math.max(1, Math.ceil(dirs.length / 20));
    const start = Math.max(0, Math.min(offset, (pages - 1) * 20));
    // Re-rendering this chat's browser invalidates only its own old keyboard;
    // other chats' pickers keep working.
    this.pruneFolderTargets(chatId);
    this.browser = { chatId, cwd, provider, offset: start };
    log(`folder browser ${cwd} (${dirs.length} dirs, page ${start / 20 + 1}/${pages})`);
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    const parent = dirname(cwd);
    if (parent !== cwd) {
      const up = this.storeFolderTarget(chatId, { provider, folder: cwd });
      rows.push([{ text: "⬆️ Up", callback_data: `fup:${up}` }]);
    }
    for (const d of dirs.slice(start, start + 20)) {
      const target = this.storeFolderTarget(chatId, { provider, folder: joinPath(cwd, d.name) });
      rows.push([{ text: `📁 ${d.name}`, callback_data: `finto:${target}` }]);
    }
    if (pages > 1) {
      const nav: Array<{ text: string; callback_data: string }> = [];
      if (start > 0) {
        const prev = this.storeFolderTarget(chatId, { provider, folder: cwd, offset: start - 20 });
        nav.push({ text: "◀️ Prev", callback_data: `fmore:${prev}` });
      }
      const pageKey = this.storeFolderTarget(chatId, { provider });
      nav.push({ text: `${start / 20 + 1}/${pages}`, callback_data: `fnoop:${pageKey}` });
      if (start + 20 < dirs.length) {
        const next = this.storeFolderTarget(chatId, { provider, folder: cwd, offset: start + 20 });
        nav.push({ text: "Next ▶️", callback_data: `fmore:${next}` });
      }
      rows.push(nav);
    }
    const pick = this.storeFolderTarget(chatId, { provider, folder: cwd });
    const cancel = this.storeFolderTarget(chatId, { provider });
    rows.push([
      { text: `✅ Use ${folderLabel(cwd)}`, callback_data: `fpick:${pick}` },
      { text: "✖️ Cancel", callback_data: `fcancel:${cancel}` },
    ]);
    const notes = [
      entries.length > dirs.length ? "(directories only — files hidden)" : "",
      pages > 1 ? `Page ${start / 20 + 1}/${pages}` : "",
    ].filter(Boolean);
    await this.send(chatId, [`📁 ${cwd}`, ...notes].join("\n"), {
      reply_markup: { inline_keyboard: rows },
    });
  }

  /** A folder browser/picker tap: resolve its short key, then act once. */
  private async handleFolderTap(
    callbackQueryId: string,
    chatId: number,
    action: string,
    key: string,
  ): Promise<void> {
    const target = this.folderTargets.get(key);
    if (target === undefined || target.chatId !== chatId) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "This prompt has expired." });
      return;
    }
    switch (action) {
      case "browse": {
        // A fresh browse starts where the picker's seed (or $HOME) suggests.
        const start = target.folder ?? this.attachment?.workdir ?? this.homeDir;
        await this.api?.answerCallbackQuery(callbackQueryId, {});
        await this.showFolderBrowser(chatId, start, target.provider);
        return;
      }
      case "up": {
        const cwd = target.folder ?? this.browser?.cwd ?? this.attachment?.workdir ?? this.homeDir;
        const parent = dirname(cwd);
        if (parent === cwd) {
          await this.api?.answerCallbackQuery(callbackQueryId, { text: "Already at the root." });
          return;
        }
        await this.api?.answerCallbackQuery(callbackQueryId, {});
        await this.showFolderBrowser(chatId, parent, target.provider);
        return;
      }
      case "into": {
        await this.api?.answerCallbackQuery(callbackQueryId, {});
        if (target.folder !== undefined) await this.showFolderBrowser(chatId, target.folder, target.provider);
        return;
      }
      case "more": {
        await this.api?.answerCallbackQuery(callbackQueryId, {});
        if (target.folder !== undefined) {
          await this.showFolderBrowser(chatId, target.folder, target.provider, target.offset ?? 0);
        }
        return;
      }
      case "pick": {
        await this.api?.answerCallbackQuery(callbackQueryId, {});
        this.finishFolderPicker(chatId);
        if (target.folder !== undefined) await this.startNewSession(chatId, target.provider, target.folder);
        return;
      }
      case "cancel": {
        await this.api?.answerCallbackQuery(callbackQueryId, {});
        this.finishFolderPicker(chatId);
        return;
      }
      case "rec": {
        // A recent-folder tap from the /new folder picker.
        await this.api?.answerCallbackQuery(callbackQueryId, {});
        this.finishFolderPicker(chatId);
        if (target.folder !== undefined) await this.startNewSession(chatId, target.provider, target.folder);
        return;
      }
      case "def": {
        // No folder picked: the attachment's folder when working, else the
        // host decides (previous /new behavior, kept as the picker default).
        await this.api?.answerCallbackQuery(callbackQueryId, {});
        this.finishFolderPicker(chatId);
        await this.startNewSession(chatId, target.provider, undefined);
        return;
      }
      default:
        await this.api?.answerCallbackQuery(callbackQueryId, {});
    }
  }

  /** Start a new session with the picked agent and folder. */
  private async startNewSession(chatId: number, provider?: string, folder?: string): Promise<void> {
    const effective = folder ?? this.replacingWorkdir ?? undefined;
    this.replacingWorkdir = null;
    await this.firstContact(chatId, provider, effective);
  }

  private async firstContact(chatId: number, provider?: string, folder?: string): Promise<void> {
    // Operations are serialized through the queue, so an earlier /new has
    // finished by now. Keep a defensive await so a nested call (if one is
    // ever added) waits its turn instead of creating a second session.
    if (this.creating) await this.creating;
    this.creating = (async () => {
      const uri = `ahp-session:/${randomUUID()}`;
      try {
        // Bound the request itself: a stuck host must surface as an error
        // reply, never a hang (spec §4). A request that wins the race late
        // may still create an orphan session — reachable via /sessions.
        await withTimeout(
          createSessionOnHost(this.conn, uri, this.sessionSeed(provider, folder)),
          CREATE_SESSION_TIMEOUT_MS,
          "session creation timed out",
        );
      } catch (err) {
        // A timeout ("did not answer in time") and an outright failure
        // (e.g. the handle went stale) get different replies; both recover
        // the same way: the user tries again.
        const timedOut = err instanceof Error && err.message === "session creation timed out";
        console.error("[ahp-tg] session creation failed:", err);
        await this.send(
          chatId,
          timedOut
            ? "The agent host did not answer in time. Try again."
            : "Could not create a session on the agent host. Try again.",
        );
        return;
      }
      // Protocol flow (channels-session/commands.ts): createSession returns
      // null; "after creation, the client should subscribe to the session URI
      // to receive state updates". The snapshot confirms the session is up
      // and carries its default chat — no catalog polling, no heuristics.
      let snapshot: ChannelSnapshot;
      try {
        snapshot = await withTimeout(
          subscribeSession(this.conn, uri),
          SESSION_DISCOVERY_TIMEOUT_MS,
          "session subscription timed out",
        );
      } catch (err) {
        console.error("[ahp-tg] session discovery failed:", err);
        await this.send(chatId, "The agent host did not confirm the new session. Try again.");
        return;
      }
      const chatResolved = snapshot.state.defaultChat ??
        ((snapshot.state as { chats?: Array<{ resource?: string }> }).chats ?? [])
          .find((c) => typeof c.resource === "string")?.resource;
      if (!chatResolved) {
        await this.send(chatId, "The agent host did not confirm the new session. Try again.");
        return;
      }
      // Attach from the created identity at once; the canonical identity
      // refines on arrival (see the `sessionAdded` branch in consumeEvent).
      //
      // Why not wait: the host may rename the resource
      // (`ahp-session:/<uuid>` → `opencode-acp:/<uuid>`) and derive chat URIs
      // from the alias, but the uuid is ours by construction and preserved by
      // any rewrite — a summary arriving for this uuid is this session, never
      // a neighbour's, and a session that exists only after its first turn
      // (rc.3) answers nothing here. So the wait is not for an event we can
      // also catch: it only costs latency. Every later re-verification
      // resolves by uuid suffix and by the proof of the session channel.
      const uuid = uri.slice("ahp-session:/".length);
      const state = snapshot.state as { provider?: string; title?: string; workingDirectories?: string[] };
      const summary: SessionSummary = {
        resource: uri,
        provider: state.provider ?? provider ?? "",
        title: state.title ?? "New session",
        // The snapshot carries what the host decided (its default folder when
        // no folder was picked); the trust offer reads the same field.
        workingDirectories:
          folder !== undefined ? [folder]
          : Array.isArray(state.workingDirectories) && state.workingDirectories.length > 0 ? state.workingDirectories
          : this.attachment ? [this.attachment.workdir ?? ""]
          : undefined,
        status: snapshot.state.status,
      } as SessionSummary;
      // The refine-on-arrival hook lives until the summary is seen: a 0.14
      // daemon emits one at once, and an rc.3 daemon's first-turn cataloging
      // emits one the same way. Absent both, the created identity stays —
      // nothing times out, nothing is lost.
      this.pendingIdentities.set(uuid, (arrived: SessionSummary) => {
        const att = this.attachment;
        if (att === null || att.session !== uri || !att.preCatalog) return;
        att.session = arrived.resource;
        att.provider = arrived.provider ?? att.provider;
        att.workdir = arrived.workingDirectories?.[0] ?? att.workdir;
        att.preCatalog = false;
        log(`attachment refined to ${short(arrived.resource)}`);
      });
      // Turn events are only delivered on the chat channel (see attachTo).
      await this.ensureChatSubscribed(chatResolved, chatId);
      // A new session is a switch like any other (spec §4): the previous
      // session's keyboards expire and its running turn stays on the host,
      // unreachable from here and cancelled by nothing. Order matters — the
      // state reset re-derives the indicator, and by then this must be the
      // NEW attachment (a brand-new session is idle: the pulse stops).
      const previous = this.attachment;
      const switching = previous !== null && previous.session !== summary.resource;
      const wasRunning = previous !== null && this.isRunning(previous.chat);
      if (previous !== null) {
        this.expirePrompts();
        if (switching) this.clearTurnState();
      }
      this.attachment = {
        session: summary.resource,
        chat: chatResolved,
        provider: summary.provider,
        workdir: summary.workingDirectories?.[0],
        ...(summary.resource === uri ? { preCatalog: true } : {}),
      };
      if (switching) this.turnChatId = chatId;
      log(`attached (new) ${short(summary.resource)} chat=${short(chatResolved)}`);
      await this.send(
        chatId,
        `New session started: ${summary.title}\n${sessionInfoLines(summary, this.modelLine())}` +
          (wasRunning && switching
            ? "\nPrevious turn keeps running on the host; /sessions has ⏹ stop for it."
            : ""),
      );
      // Trust is asked when the folder is chosen, not at the first message
      // (better UX; the per-message gate stays as the fallback for folders
      // that change or that the host refuses on its own).
      await this.maybeOfferTrust(summary, chatId);
      this.syncIndicator();
    })();
    try {
      await this.creating;
    } finally {
      this.creating = null;
    }
  }

  private async listSessions(): Promise<SessionSummary[]> {
    if (!hostConnected(this.conn)) return [];
    // The polling deadline in firstContact only runs between calls, so a
    // stuck listSessions request must be bounded here (spec §8).
    return withTimeout(listSessionsOnHost(this.conn), LIST_SESSIONS_TIMEOUT_MS, "listSessions timed out");
  }

  // ── message routing ────────────────────────────────────────────────────────

  private async dispatchToAttached(
    chatId: number,
    text: string,
    attachments?: Array<Record<string, unknown>>,
  ): Promise<void> {
    const att = this.attachment;
    if (!att) return;
    log(`dispatch "${text.slice(0, 40)}" -> ${short(att.chat)}${attachments ? ` +${attachments.length} attachment(s)` : ""}`);
    // The indicator is not started from here: it is derived from the chat's
    // host state (spec §5). What this call does contribute is the Telegram
    // chat the answer belongs to, the text a folder-trust retry needs, and
    // `workHandedOff` — the bridge has handed the host work whose first event
    // has not arrived yet. That flag is the only client-side piece, and it
    // covers the submission gap, not the turn.
    this.turnChatId = chatId;
    this.turnMessage = text;
    this.workHandedOff = true;
    this.syncIndicator();
    await dispatchOnHost(this.conn, att.chat, {
      type: ActionType.ChatPendingMessageSet,
      kind: PendingMessageKind.Queued,
      id: randomUUID(),
      message: {
        text,
        origin: { kind: MessageKind.User },
        ...(attachments !== undefined ? { attachments } : {}),
        // The /model pick rides on every dispatched turn (protocol:
        // `Message.model` — "the model this message will be sent with").
        ...(att.model ? { model: { id: att.model.id } } : {}),
      },
    });
  }

  // ── AHP event pump ─────────────────────────────────────────────────────────

  private startPump(): void {
    if (this.pumpStarted) return;
    this.pumpStarted = true;
    this.seedRootConfig();
    void this.announceActiveSessions();
    void this.consumeEvents();
    void this.watchHostState();
  }

  /**
   * A restart orphans whatever was running: the new process holds no
   * attachment and cannot know which session — if any — the user still
   * considers theirs. The bridge does not guess (no silent re-attach, no
   * re-showing a turn's result as if it were ours): it tells the user what
   * the HOST says is still running, as the same /sessions list they already
   * know, and lets them attach explicitly. A mid-turn attach lands on a
   * live subscription, so the remainder of the interrupted turn then
   * arrives through the normal event path; the choice (or a fresh /new)
   * is always theirs.
   */
  private async announceActiveSessions(): Promise<void> {
    try {
      await this.rootConfigReady;
      if (!this.hostConnected()) return;
      const summaries = (await this.listSessions()).filter((s) => isBusy(s.status));
      if (summaries.length === 0) return;
      // The list TYPE of /sessions, filtered to what is actually running —
      // not the full catalog. The escape hatch to everything is a button,
      // not an assumption.
      const buttons = summaries.map((s) => {
        const row: Array<{ text: string; callback_data: string }> = [
          {
            text: `${truncate(s.title ?? "", LIST_LABEL_CHARS, TrimFrom.End)} — ${sessionDetails(s)}`,
            callback_data: `session:${s.resource}`,
          },
        ];
        row.push({ text: "⏹ stop", callback_data: `stop:${this.storeStop(s.resource, s.title, this.ownerId)}` });
        return row;
      });
      buttons.push([{ text: "Show all sessions", callback_data: "sessions" }]);
      await this.safeSend(
        this.lastChatId > 0 ? this.lastChatId : this.ownerId,
        "The bot restarted; these sessions are still running:",
        { reply_markup: { inline_keyboard: buttons } },
      );
    } catch (err) {
      console.error("[ahp-tg] active-sessions announcement failed:", err);
    }
  }

  /** Seed this connection's root config (workspaceTrust et al.). */
  private seedRootConfig(): void {
    this.rootConfigReady = (async () => {
      try {
        const snapshot = await withTimeout(subscribeChannel(this.conn, "ahp-root://"), LIST_SESSIONS_TIMEOUT_MS, "root subscription timed out");
        this.rootConfigValues = (snapshot.state as { config?: { values?: Record<string, unknown> } }).config?.values ?? {};
        this.agents = (snapshot.state as { agents?: AgentInfo[] }).agents ?? [];
        log("root config seeded:", Object.keys(this.rootConfigValues).join(", ") || "(empty)",
          `agents=[${this.agents.map((a) => `${a.provider}:${a.models?.length ?? 0}`).join(", ")}]`);
      } catch (err) {
        // At startup `bindBot()` can beat the supervisor's first connect:
        // that is not a failure — the connected handler seeds again.
        if (this.hostConnected()) {
          console.error("[ahp-tg] root config seed failed:", err);
        } else {
          log("root config seed deferred until connected");
        }
      }
    })();
  }

  /**
   * A turn's events cannot survive a disconnect: on a drop, clear the
   * in-flight turn state so /cancel and the "keeps running" note never
   * describe a turn whose completion we will never see (spec §8).
   */
  private async watchHostState(): Promise<void> {
    // Fresh client per connection: the server→client request handler (folder
    // trust asks) must be installed after every (re)connect (see pitfalls).
    this.installServerRequestHandler();
    try {
      for await (const ev of this.conn.host.hostEvents()) {
        if (ev.hostId !== this.conn.hostId) continue;
        if (ev.type === "connected") {
          this.installServerRequestHandler();
          this.seedRootConfig();
          // Resubscribe every known chat and reseed its state: subscriptions
          // and snapshots are per connection.
          await this.rootConfigReady;
          for (const chat of this.knownChats) {
            // Re-read, not merely re-subscribe: the snapshot is the host's
            // answer about what is running now, including turns that finished
            // or started while this bridge was deaf (spec §8).
            try {
              await this.ensureChatSubscribed(chat, this.lastChatId, true);
              log(`resubscribed chat ${short(chat)} after reconnect`);
            } catch (err) {
              console.error("[ahp-tg] resubscribe failed:", err);
            }
          }
          // State is reseeded: whatever the indicator should be for the
          // session in view, it is now derivable.
          this.syncIndicator();
          continue;
        }
        if (ev.type !== "stateChanged") continue;
        if (ev.state.status !== "connected") {
          // Subscriptions are per connection: they die with the socket and
          // must be re-established after recovery.
          this.subscribedChats.clear();
          this.chatStates.clear();
          // No echo of a forwarded cancel can arrive over a dead socket.
          this.cancelRequests.clear();
          // "typing…" must not keep pulsing for a host we cannot hear:
          // `clearTurnState` re-derives the indicator from now-empty state.
          this.clearTurnState();
          // Nobody will collect the trust answers anymore: refuse them.
          for (const prompt of this.trustPrompts.values()) {
            clearTimeout(prompt.timer);
            prompt.resolve(false);
          }
          this.trustPrompts.clear();
        }
      }
    } catch (err) {
      // The watcher dying must not take the process down; the turn state it
      // maintains is re-derived on the next turn start (spec §8).
      console.error("[ahp-tg] host-state watcher stopped:", err);
    }
  }

  /**
   * ahpd asks the connection for folder trust (`vscode/requestWorkspaceTrust`
   * — ahpd-specific, not in the SDK's ServerCommandMap). Unanswered asks
   * become hard "not a folder this host trusts" refusals, so surface them as
   * Telegram Allow/Deny buttons (spec §5).
   */
  private installServerRequestHandler(): void {
    let handle: ReturnType<MultiHostClient["client"]>;
    try {
      handle = this.conn.host.client(this.conn.hostId);
    } catch {
      return;
    }
    if (!handle) return;
    const handler = async (method: string, params: unknown): Promise<unknown> => {
      if (method !== "vscode/requestWorkspaceTrust") {
        throw new Error(`no handler for server method "${method}"`);
      }
      const workspace = (params as { workspace?: string } | undefined)?.workspace ?? "";
      return await this.askFolderTrust(workspace);
    };
    handle.rawClient().setServerRequestHandler(handler as never);
  }

  /** Render the folder-trust ask as Telegram buttons; default: refuse. */
  private askFolderTrust(workspace: string): Promise<{ trusted: boolean }> {
    return new Promise((resolve) => {
      const settle = (trusted: boolean): void => {
        clearTimeout(prompt.timer);
        this.trustPrompts.delete(key);
        resolve({ trusted });
      };
      const key = `t${++this.choiceSeq}`;
      const prompt: {
        workspace: string;
        resolve: (trusted: boolean) => void;
        timer: ReturnType<typeof setTimeout>;
        chatId?: number;
        messageId?: number;
      } = {
        workspace,
        resolve: settle,
        timer: setTimeout(() => {
          console.error("[ahp-tg] folder-trust ask timed out, refusing:", workspace);
          settle(false);
        }, TRUST_PROMPT_TIMEOUT_MS),
      };
      this.trustPrompts.set(key, prompt);
      const chatId = this.lastChatId;
      if (chatId <= 0) {
        // Nowhere to ask: nobody ever messaged the bot.
        settle(false);
        return;
      }
      void this.safeSend(chatId, `The agent wants to work in:\n${workspace}`, {
        reply_markup: {
          inline_keyboard: [
            [{ text: "Allow", callback_data: `trust:${key}` }, { text: "Deny", callback_data: `trustno:${key}` }],
          ],
        },
      }).then((messageId) => {
        prompt.chatId = chatId;
        prompt.messageId = messageId;
      });
    });
  }

  /**
   * Drop everything tracking the in-flight turn: which Telegram chat the
   * answer belongs to, the text held for a trust retry, and the handed-off
   * flag. Which turn is running is NOT remembered, because it is not the
   * bot's to know — it lives in the host's chat state (`activeTurnId`).
   * The indicator is re-derived here, on every path that gets here: session
   * switch, host loss, errored turn.
   */
  private clearTurnState(): void {
    this.turnChatId = null;
    this.turnMessage = null;
    this.workHandedOff = false;
    this.syncIndicator();
  }

  /** Send one "typing…" action (Telegram expires it after ~5 s). */
  private nudgeTyping(chatId: number): void {
    if (chatId <= 0) return;
    const api = this.api;
    if (!api) return;
    void api.sendChatAction(chatId, "typing").catch((err) => {
      // An outbound failure must not kill the turn; the transcript still lands.
      console.error("[ahp-tg] typing indicator failed:", err);
    });
  }

  /**
   * The single owner of the "typing…" indicator (spec §5). It answers exactly
   * one question — is the session the user is attached to running, per the
   * host? — and every input that can change that answer funnels through it:
   * turn events, chat-state reseeds, session switches, reconnects,
   * elicitation answers, cancels. Nothing is inferred from the events this
   * process happened to witness, so switching sessions can neither leave the
   * bubble on an idle session nor keep it off a running one.
   */
  private syncIndicator(): void {
    if (this.isRunning(this.attachment?.chat)) this.startTyping(this.turnChatId ?? this.lastChatId);
    else this.stopTyping();
  }

  /**
   * Whether the host reports work in flight on `chat`: its activity bit is
   * InProgress (and, per `isBusy`, not waiting on the user). Read from
   * snapshot + reducer output, so it also covers turns another client started
   * and turns that began while this bridge was looking at another session.
   * `workHandedOff` only covers the gap between handing the host a message (or
   * a resume) and its first event; the host's state takes over from there.
   */
  private isRunning(chat: string | undefined): boolean {
    if (chat === undefined) return false;
    if (chat === this.attachment?.chat && this.workHandedOff) return true;
    const status = this.statusOf(chat);
    return status !== undefined && isBusy(status);
  }

  /** The in-flight turn id on `chat`, as the host's chat state reports it. */
  private activeTurnId(chat: string | undefined): string | null {
    if (chat === undefined) return null;
    return this.chatStates.get(chat)?.activeTurn?.id ?? null;
  }

  /** The host's activity bits for a chat, or undefined if unobserved. */
  private statusOf(chat: string | undefined): number | undefined {
    return chat === undefined ? undefined : (this.chatStates.get(chat)?.status as number | undefined);
  }

  /**
   * The `model:` line for the session in view: this bot's /model pick, else
   * the model the host's chat state says is in force, else the agent default
   * (see `modelLineOf`). Reads live state only, so it needs no round-trip
   * and reports another client's selection the same way /status reports its
   * activity bits.
   */
  private modelLine(): string {
    const att = this.attachment;
    if (att === null) return modelLineOf(undefined, undefined);
    return modelLineOf(att.model, this.chatStates.get(att.chat));
  }

  /** Whether a stored prompt still belongs to the session in view. */
  private sameChat(chat: string): boolean {
    return this.attachment !== null && this.attachment.chat === chat;
  }

  /**
   * Keep "typing…" alive for as long as the host works: Telegram drops a chat
   * action after ~5 s, so it is re-sent on a timer — the one timer the bridge
   * keeps, and the reason the indicator is a single slot: a session switch
   * must never strand a pulse on the chat that was left behind.
   */
  private startTyping(chatId: number): void {
    if (chatId <= 0) return;
    if (this.typingTimer !== null && this.typingChatId === chatId) return;
    this.stopTyping();
    this.typingChatId = chatId;
    log(`typing start chat=${chatId}`);
    this.nudgeTyping(chatId);
    this.typingTimer = setInterval(() => this.nudgeTyping(chatId), TYPING_REFRESH_MS);
    this.typingTimer.unref();
  }

  /**
   * Stop the pulse. Telegram has no call to withdraw a chat action: it simply
   * expires (≤5 s), and an incoming message clears it sooner.
   */
  private stopTyping(): void {
    if (this.typingTimer === null) return;
    log(`typing stop chat=${this.typingChatId}`);
    clearInterval(this.typingTimer);
    this.typingTimer = null;
    this.typingChatId = null;
  }

  private async consumeEvents(): Promise<void> {
    for await (const ev of this.conn.host.events()) {
      // One bad event must not kill the pump: a dead pump silently stops
      // relaying all future turn output (spec §8 — answer, don't hang).
      try {
        await this.consumeEvent(ev);
      } catch (err) {
        console.error("[ahp-tg] error consuming event:", err);
      }
    }
  }

  private async consumeEvent(ev: { event: { type: string; params: unknown }; channel?: string }): Promise<void> {
    const actionType = (ev.event.params as { action?: { type?: string } }).action?.type;
    log(`event ${ev.event.type}${actionType ? `/${actionType}` : ""} chan=${short(ev.channel)}`);
    if (ev.event.type === "action" && actionType && !/reasoning$|delta$/.test(actionType)) {
      log(`  payload ${JSON.stringify(ev.event.params)}`);
    }
    // `ev.channel` is the envelope's channel (SDK: HostSubscriptionEvent).
    // Only the attached chat's events drive the bot; everything else —
    // including a detached session's still-running turn — is ignored, so
    // its result is never shown (spec §4).
    if (ev.event.type === "sessionSummaryChanged") {
      if (!this.isAttachedSession(ev)) {
        log("  drop: session not attached");
        // A session the bridge is not looking at changed state; the attached
        // one is unchanged, so this only re-derives the indicator cheaply.
        this.syncIndicator();
        return;
      }
      const p = ev.event.params as { session?: string; changes?: { status?: number; title?: string } };
      if (p.session && p.changes?.status !== undefined && needsInput(p.changes.status)) {
        // A parked tool confirmation is already rendered as its own prompt;
        // the generic fallback would be noise on top of it.
        const waitingOnTool = [...this.toolConfirms.values()].some((c) => c.session === p.session);
        if (!waitingOnTool) await this.safeSend(this.lastChatId, INPUT_NEEDED_TEXT);
      }
      // The summary's activity bit is the host's own verdict on running-or-
      // not, whoever started the work: the indicator follows it.
      this.syncIndicator();
      return;
    }
    if (ev.event.type === "sessionRemoved") {
      // A disposed session's channels are gone: drop their subscriptions and
      // cached state so the bookkeeping cannot outlive the host's view.
      this.pruneRemovedSession((ev.event.params as { session?: string }).session ?? "");
      this.syncIndicator();
      return;
    }
    if (ev.event.type === "sessionAdded") {
      // A cataloging event for a session the bridge created seconds ago in
      // the not-yet-listed state: refine the created identity into the
      // canonical one, keyed by uuid (ours by construction, preserved by any
      // host rewrite — no other summary can answer this key). Summaries for
      // sessions nobody here is waiting on are ignored.
      const summary = (ev.event.params as { summary?: SessionSummary }).summary ?? (ev.event.params as SessionSummary);
      const resource = typeof summary?.resource === "string" ? summary.resource : "";
      if (resource !== "") {
        const refine = this.pendingIdentities.get(resource.slice(resource.lastIndexOf("/") + 1));
        if (refine !== undefined) {
          this.pendingIdentities.delete(resource.slice(resource.lastIndexOf("/") + 1));
          refine(summary);
        }
      }
      return;
    }
    if (ev.event.type !== "action") return;
    const envelope = ev.event.params as {
      action?: { type: string; turnId?: string; partId?: string; content?: string; resumable?: boolean; request?: { id?: string; message?: string; questions?: Array<Record<string, any>> }; part?: { kind?: string; id?: string; content?: string; resumable?: boolean; error?: { message?: string } } };
      rejectionReason?: string;
    };
    const action = envelope.action;
    if (!action) return;
    // Agent/model catalog updates arrive as root actions (the protocol's only
    // model-discovery channel); keep the /model picker's cache current.
    if (action.type === "root/agentsChanged") {
      this.agents = (action as { agents?: AgentInfo[] }).agents ?? [];
      log(`  agents changed (${this.agents.length}) [${this.agents.map((a) => `${a.provider}:${a.models?.length ?? 0}`).join(", ")}]`);
      return;
    }
    // An action the host refused comes back echoed with `rejectionReason`
    // (chat-channel.md §Server Validation of Client Actions) and was NOT
    // applied. Two consequences, both load-bearing: the reducer never sees it
    // (feeding refusals to `chatReducer` is undefined behavior), and the
    // refusal is the host's answer to a cancel we forwarded — told as given.
    if (envelope.rejectionReason !== undefined) {
      log(`  rejected: ${envelope.rejectionReason}`);
      await this.settleCancel(ev.channel ?? "", action.turnId, `⚠️ ${envelope.rejectionReason}`);
      return;
    }
    // Maintain the authoritative chat transcript for every subscribed chat
    // (the reducer applies snapshots + actions; the turn's final text is read
    // from this state at turn end).
    const state = this.chatStates.get(ev.channel ?? "");
    if (state !== undefined) {
      try {
        this.chatStates.set(ev.channel ?? "", chatReducer(state, action as never));
      } catch (err) {
        console.error("[ahp-tg] chat reducer failed:", err);
      }
    }
    // The chat state just moved to the host's freshest answer, so the
    // indicator is re-derived from it — for the attached chat only, and
    // whatever client dispatched the turn. Every event type that moves the
    // activity bit is covered here: `turnStarted`, `inputRequested` and
    // `inputCompleted` (which the reducer turns into InputNeeded/InProgress),
    // `turnComplete`, `error` (never "running", per `isBusy`), `turnCancelled`
    // and `toolCallStart/Update`. Nothing below has to touch the indicator.
    if (this.attachment !== null && ev.channel === this.attachment.chat) this.syncIndicator();
    if (action.type === "chat/turnCancelled") {
      // The host aborted the turn and says so. When the bridge asked for it,
      // this echo is the confirmation; when someone else did, the user learns
      // from the transcript that arrives next.
      await this.settleCancel(ev.channel ?? "", action.turnId, "Cancelled.");
    }
    if (!this.attachment) {
      log("  drop: nothing attached");
      return;
    }
    if (ev.channel !== this.attachment.chat) {
      log(`  drop: channel != attached chat (${short(this.attachment.chat)})`);
      return;
    }
    if (action.type === "chat/turnStarted") {
      // The host has taken the message: its state now carries the turn, and
      // the gap flag that kept the indicator lit retires (spec §4).
      this.workHandedOff = false;
      // Chat ids are Telegram-side; one attached chat at a time (spec §1).
      // A turn started by another client inherits the last chat seen.
      this.turnChatId = this.turnChatId ?? this.lastChatId;
      this.turnMessage = (action as { message?: { text?: string } }).message?.text ?? null;
      log(`  turn started id=${action.turnId}`);
    } else if (action.type === "chat/error") {
      // One ⚠️ message with the host's ErrorInfo message — no embellishment,
      // no retry affordance (spec §8) — plus action buttons when the host
      // offers one: Resume for resumable errors, Trust-folder for ahpd's
      // workspace-trust refusals (see below). chat/error itself finalizes
      // the turn (the reducer ends it in state `error`); no turnComplete
      // follows, so clear here.
      const message = action.part?.error?.message ?? "unknown error";
      const erroredTurnId = action.turnId;
      const t = this.turnChatId ?? this.lastChatId;
      // An error answers a cancel request too (the reducer ends the turn).
      await this.settleCancel(ev.channel ?? "", erroredTurnId, "Cancelled.");
      this.expirePrompts();
      this.clearTurnState();
      if (t > 0) {
        if (action.part?.resumable === true && erroredTurnId !== undefined) {
          const key = `r${++this.choiceSeq}`;
          this.resumes.set(key, { turnId: erroredTurnId, chatId: t, chat: this.attachment.chat });
          await this.safeSend(t, `⚠️ ${message}`, {
            reply_markup: { inline_keyboard: [[{ text: "Resume", callback_data: `res:${key}` }]] },
          });
        } else if (isTrustRefusal(message) && this.attachment?.workdir) {
          // Reactive fallback (the proactive gate normally prevents this):
          // ahpd's agent-acp refused the folder at session start. Offer the
          // same remedy; the failed turn's message is retried after Allow.
          await this.safeSend(t, `⚠️ ${message}`);
          await this.offerFolderTrust(this.attachment.workdir, t, this.turnMessage ?? undefined);
        } else {
          await this.safeSend(t, `⚠️ ${message}`);
        }
      }
    } else if (action.type === "chat/inputRequested") {
      // Structured elicitation (spec §5): render answerable questions as
      // Telegram buttons — the user acts, the host resumes the turn. The
      // reducer marks the turn InputNeeded, so `syncIndicator` above has
      // already stopped the pulse: waiting on the user is not "typing…".
      await this.renderInputRequest(action.request!);
    } else if (action.type === "chat/toolCallReady" && Array.isArray((action as { options?: unknown }).options)) {
      // Tool confirmation (permission prompt): the gated re-dispatch of
      // `chat/toolCallReady` carries the host's options — render them as
      // buttons instead of the "cannot handle yet" fallback (docs/pitfalls.md
      // "Tool confirmation"). The announcement dispatch (`confirmed:
      // "not-needed"`, no options) falls through to nothing here.
      await this.renderToolConfirmation(action as never);
    } else if (
      action.type === "chat/toolCallStart" ||
      (action.type === "chat/toolCallReady" && (action as { confirmed?: string }).confirmed === "not-needed")
    ) {
      // Remember the tool's name for the confirmation prompt: the gated
      // re-dispatch carries no tool name of its own.
      const id = (action as { toolCallId?: string }).toolCallId;
      const name = (action as { toolName?: string }).toolName;
      if (id && name) this.toolNames.set(id, name);
    } else if (action.type === "chat/turnComplete") {
      // The transcript of record is the reducer-maintained chat state: read
      // the finished turn's markdown parts from it (protocol: "derive display
      // text by concatenating markdown parts"), never from stream events.
      const chatId = this.turnChatId;
      // The reducer has just ended the turn, so `activeTurnId` is empty here:
      // the completed turn is the newest in the host's transcript.
      const turnId = action.turnId ?? this.chatStates.get(this.attachment.chat)?.turns.at(-1)?.id;
      this.expirePrompts();
      this.clearTurnState();
      const state = chatId !== null && turnId !== undefined
        ? this.chatStates.get(this.attachment?.chat ?? "")
        : undefined;
      const turn = state?.turns.find((t) => t.id === turnId);
      const text = turn === undefined
        ? undefined
        : finalMessageOf(turn.responseParts);
      log(`  turn complete id=${turnId} parts=${turn?.responseParts.length ?? "?"} text=${text?.length ?? "none"}`);
      if (chatId !== null && text !== undefined) {
        await this.safeSend(chatId, text);
        // Remembered for /repeat, keyed by the session that produced it (one
        // slot per session, overwritten by each finished turn).
        this.lastSessionReplies.set(this.attachment.session, text);
      }
    }
  }

  /**
   * `/repeat` — repost the attached session's latest reply (the recovery path
   * for a session switch or reconnect where TG never showed it). The text is
   * the raw markdown of the delivered turn, so it rides the same
   * markdown→HTML send path as the original.
   *
   * Two sources, in order: bridge memory (what THIS process delivered — the
   * reconnect case), then the host's own transcript (the switch/attach case:
   * the bridge never saw those turns, but the attach snapshot seeded the chat
   * reducer with them). The host is the transcript of record; bridge memory
   * only wins because it is the freshest copy of what was already delivered.
   */
  private async repeatLast(chatId: number): Promise<void> {
    const att = this.attachment;
    let text = att === null ? undefined : this.lastSessionReplies.get(att.session);
    if (text === undefined && att !== null) {
      // Host fallback: the newest completed turn's final message, read from
      // the reducer the attach snapshot seeded (same derivation as
      // chat/turnComplete — concatenate the trailing markdown run).
      const state = this.chatStates.get(att.chat);
      const turn = state?.turns?.at(-1);
      const fromHost = turn === undefined ? undefined : finalMessageOf(turn.responseParts);
      if (fromHost !== undefined && fromHost !== "") text = fromHost;
    }
    if (text === undefined) {
      await this.send(
        chatId,
        att === null
          ? "Nothing to repeat — no session attached. /new or /sessions first."
          : "Nothing to repeat — this session has not answered yet.",
      );
      return;
    }
    await this.safeSend(chatId, text);
  }

  /** True when the event reports on the currently attached session. */
  private isAttachedSession(ev: { event: { type: string; params: unknown } }): boolean {
    if (!this.attachment) return false;
    const p = ev.event.params as { session?: string };
    return p.session === this.attachment.session;
  }

  private async safeSend(chatId: number, text: string, extra?: { reply_markup?: object }): Promise<number | undefined> {
    try {
      return await this.send(chatId, text, extra);
    } catch (err) {
      // Outbound failure (rate limit, API error) must not kill the process.
      console.error("[ahp-tg] failed to send reply:", err);
      return undefined;
    }
  }

  private async send(chatId: number, text: string, extra?: { reply_markup?: object }): Promise<number | undefined> {
    if (chatId > 0) this.lastChatId = chatId;
    // Agent text is markdown; render to Telegram HTML and chunk without
    // breaking markup (src/tg/format.ts). Keyboards ride only on the final
    // chunk — a split message keeps its numbering clean and the buttons land
    // where the text ends.
    const { parts } = formatForTelegram(text);
    let id: number | undefined;
    for (let i = 0; i < parts.length; i++) {
      const body = parts.length > 1 ? `${i + 1}/${parts.length} ${parts[i]!}` : parts[i]!;
      const markup = extra?.reply_markup !== undefined && i === parts.length - 1
        ? extra
        : undefined;
      const parseMode = { parse_mode: "HTML" as const, ...(markup ?? {}) };
      let sent: { message_id?: number } | undefined;
      try {
        sent = await this.api?.sendMessage(chatId, body, parseMode as never);
      } catch (err) {
        if (!isParseEntitiesError(err)) throw err;
        // Rendered HTML the Telegram parser rejected → fall back to plain.
        sent = await this.api?.sendMessage(chatId, body, markup as never);
      }
      if (i === parts.length - 1) id = sent?.message_id;
    }
    return id;
  }

  /**
   * Structured elicitation → Telegram buttons (spec §5). Boolean questions
   * render Allow/Deny, single-select renders its options; each tap stores a
   * short callback key (Telegram caps callback_data at 64 bytes) and submits
   * `chat/inputAnswerChanged` + `chat/inputCompleted` on the host.
   */
  private async renderInputRequest(request: { id?: string; message?: string; questions?: Array<Record<string, any>> }): Promise<void> {
    const t = this.turnChatId ?? this.lastChatId;
    if (t <= 0 || !request?.id || !this.attachment) return;
    const lines: string[] = [];
    if (request.message) lines.push(request.message);
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    let answerable = false;
    for (const q of request.questions ?? []) {
      if (q.message && q.message !== request.message) lines.push(q.message);
      if (q.kind === "boolean") {
        answerable = true;
        rows.push(this.choiceRow(t, request.id, q.id, [
          { label: "Allow", answer: { kind: "boolean", value: true } },
          { label: "Deny", answer: { kind: "boolean", value: false } },
        ]));
      } else if (q.kind === "single-select" && Array.isArray(q.options) && q.options.length > 0 && q.options.length <= 8) {
        answerable = true;
        rows.push(this.choiceRow(
          t,
          request.id,
          q.id,
          q.options.map((o: { id?: string; label?: string }) => ({
            label: o.label ?? "option",
            answer: { kind: "selected", value: o.id },
          })),
        ));
      } else {
        lines.push(`(${q.title ?? q.message ?? "question"}: not answerable here)`);
      }
    }
    if (answerable) {
      rows.push([this.storeChoice(t, { requestId: request.id, response: "decline", label: "Deny request" })]);
    }
    const text = lines.length > 0 ? lines.join("\n") : "The agent asks for input.";
    await this.safeSend(t, text, rows.length > 0 ? { reply_markup: { inline_keyboard: rows } } : undefined);
  }

  /**
   * Tool confirmation → Telegram buttons. Approve-kind options form the
   * first row, deny-kind the second (ahpw's confirm-layout convention);
   * labels render verbatim — the host owns the wording. A tap dispatches
   * `chat/toolCallConfirmed`: approve `{approved:true, confirmed:
   * "user-action", selectedOptionId}`, deny `{approved:false,
   * selectedOptionId}` (live-verified: no reason field when an option is
   * chosen).
   */
  private async renderToolConfirmation(action: {
    turnId?: string;
    toolCallId?: string;
    toolInput?: string | Record<string, unknown>;
    confirmationTitle?: string;
    invocationMessage?: string;
    options?: Array<{ id?: string; label?: string; kind?: string }>;
  }): Promise<void> {
    const t = this.turnChatId ?? this.lastChatId;
    const options = (action.options ?? []).flatMap((o) =>
      typeof o.id === "string" ? [{ id: o.id, label: o.label, kind: o.kind }] : [],
    );
    if (t <= 0 || !this.attachment || !action.toolCallId || !action.turnId || options.length === 0) return;
    const key = `c${++this.choiceSeq}`;
    this.toolConfirms.set(key, {
      session: this.attachment.session,
      chat: this.attachment.chat,
      chatId: t,
      turnId: action.turnId,
      toolCallId: action.toolCallId,
      options,
    });
    // Labeled fields, one per line: the host's own wording first (title and
    // invocation message — ahpd often repeats the title as the message), then
    // the identifiable call: tool name (the gated re-dispatch carries none —
    // it was remembered from toolCallStart / the announcement) and the
    // formatted input, each value truncated to keep the message readable.
    const lines: string[] = [];
    if (action.confirmationTitle) lines.push(`title: ${escHtml(action.confirmationTitle)}`);
    if (action.invocationMessage) lines.push(`message: ${escHtml(action.invocationMessage)}`);
    const toolName = this.toolNames.get(action.toolCallId);
    if (toolName) lines.push(`tool: <b>${escHtml(toolName)}</b>`);
    if (action.toolInput !== undefined) {
      let input: unknown = action.toolInput;
      if (typeof action.toolInput === "string") {
        try {
          input = JSON.parse(action.toolInput);
        } catch {
          input = action.toolInput;
        }
      }
      if (input !== null && typeof input === "object") {
        lines.push(`args: <pre>${escHtml(JSON.stringify(truncateObject(input as Record<string, unknown>, 1000), null, 2))}</pre>`);
      } else {
        lines.push(`args: <pre>${escHtml(String(input).slice(0, 100))}</pre>`);
      }
    }
    const approve = options.filter((o) => o.kind === "approve");
    const deny = options.filter((o) => o.kind !== "approve");
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    const button = (o: { id: string; label?: string }) => ({
      text: o.label ?? o.id,
      callback_data: `tca:${key}:${o.id}`,
    });
    if (approve.length > 0) rows.push(approve.map(button));
    if (deny.length > 0) rows.push(deny.map(button));
    const text = lines.length > 0 ? lines.join("\n") : "The agent asks to run a tool.";
    // HTML markup (bold tool, monospace args): sent as ONE message with an
    // explicit parse mode — the plain `send` path has no formatting.
    let messageId: number | undefined;
    try {
      const sent = await this.api?.sendMessage(t, text, {
        parse_mode: "HTML",
        ...(rows.length > 0 ? { reply_markup: { inline_keyboard: rows } } : {}),
      } as never);
      messageId = sent?.message_id;
    } catch (err) {
      console.error("[ahp-tg] failed to send confirmation prompt:", err);
    }
    const pending = this.toolConfirms.get(key);
    if (pending && messageId !== undefined) {
      pending.messageId = messageId;
    }
  }

  /** Answer a pending tool confirmation from the user's tap. */
  private async settleToolConfirm(callbackQueryId: string, arg: string): Promise<void> {
    const at = arg.indexOf(":");
    const key = arg.slice(0, at);
    const optionId = arg.slice(at + 1);
    const pending = this.toolConfirms.get(key);
    if (!pending) {
      await this.api?.answerCallbackQuery(callbackQueryId, { text: "This prompt has expired." });
      return;
    }
    this.toolConfirms.delete(key);
    const option = pending.options.find((o) => o.id === optionId);
    const approve = option?.kind === "approve";
    await dispatchOnHost(this.conn, pending.chat, approve
      ? {
          type: "chat/toolCallConfirmed",
          turnId: pending.turnId,
          toolCallId: pending.toolCallId,
          approved: true,
          confirmed: "user-action",
          selectedOptionId: optionId,
        }
      : {
          type: "chat/toolCallConfirmed",
          turnId: pending.turnId,
          toolCallId: pending.toolCallId,
          approved: false,
          selectedOptionId: optionId,
        });
    await this.api?.answerCallbackQuery(callbackQueryId, { text: approve ? "Approved" : "Denied" });
    // Mark the prompt itself with the outcome — no extra message, mirroring
    // the trust dialog's 🤝.
    if (pending.messageId !== undefined) {
      try {
        await this.api?.setMessageReaction(pending.chatId, pending.messageId, [
          { type: "emoji", emoji: approve ? "🤝" : "😢" },
        ]);
      } catch (err) {
        console.error("[ahp-tg] tool-confirm reaction failed:", err);
      }
    }
  }

  /** One row of buttons answering a single question. */
  private choiceRow(
    chatId: number,
    requestId: string,
    questionId: string,
    options: Array<{ label: string; answer: { kind: string; value: unknown } }>,
  ): Array<{ text: string; callback_data: string }> {
    return options.map((o) => this.storeChoice(chatId, {
      requestId,
      questionId,
      answer: o.answer,
      response: "accept",
      label: o.label,
    }));
  }

  /** Register a tappable choice and return its button (short key → map). */
  private storeChoice(
    chatId: number,
    choice: Omit<PendingChoice, "chatId" | "chat"> & { label: string },
  ): { text: string; callback_data: string } {
    const key = `i${++this.choiceSeq}`;
    // The chat is recorded with the prompt: a tap is only honoured while that
    // chat is still the attached one (spec §4).
    this.choices.set(key, { ...choice, chatId, chat: this.attachment?.chat ?? "" });
    return { text: choice.label, callback_data: `inp:${key}` };
  }

  /** A finished turn invalidates its prompts' buttons. */
  private expirePrompts(): void {
    this.choices.clear();
    this.resumes.clear();
    this.toolConfirms.clear();
    // A held message belongs to the session it was refused in: letting an old
    // "Allow" dispatch it into whichever session is attached now would be
    // worse than the expired tap it becomes. The trust offer itself stays —
    // allowing a folder twice is harmless.
    for (const target of this.trustPushes.values()) target.held = undefined;
  }
}

const INPUT_NEEDED_TEXT = "The agent is waiting for input this bot cannot handle yet.";
const HOST_ERROR_TEXT = "Something went wrong talking to the agent host. Try again.";
/** §8: what every host-needing path answers while the host is unreachable. */
const HOST_OFFLINE_TEXT = "Host is offline; trying to reconnect.";

/**
 * Escape host-provided strings for Telegram's HTML parse mode.
 */
function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Telegram's 400 on markup it cannot parse (unbalanced/unknown entities). */
function isParseEntitiesError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("can't parse entities");
}

/** Inline-keyboard markup for a status view, only when it has buttons. */
function markupFor(rows?: Array<Array<{ text: string; callback_data: string }>>):
  { reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } } | undefined {
  return rows !== undefined && rows.length > 0 ? { reply_markup: { inline_keyboard: rows } } : undefined;
}

/**
 * Display text of a turn: the turn's FINAL message — the trailing run of
 * markdown parts, from the bottom up to the first non-markdown part
 * (reasoning, tool call, earlier rounds' narration). Intermediate rounds are
 * streamed work, not the answer; only the last markdown run is the message
 * worth posting.
 */
function finalMessageOf(parts: ResponsePart[]): string {
  const tail: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]!;
    if (p.kind !== "markdown") break;
    const content = (p as { content?: string }).content ?? "";
    if (content !== "") tail.push(content);
  }
  return tail.reverse().join("\n\n");
}

/** Compact stderr logging: live behavior must be observable (docs/pitfalls.md). */
function log(...parts: unknown[]): void {
  console.error("[ahp-tg]", ...parts);
}

/** Shorten a URI for log lines. */
/** Key of a cancel the host still owes an answer to. */
function cancelKey(chat: string, turnId: string | undefined): string {
  return `${chat}\u0000${turnId ?? ""}`;
}

function short(s: string | undefined): string {
  return s === undefined ? "-" : s.length <= 48 ? s : `${s.slice(0, 48)}…`;
}

/**
 * ahpd's agent-acp trust refusal, by its message text (the host offers no
 * structured marker; ACP has no trust field — docs/pitfalls.md). Used only
 * as the reactive fallback; the proactive check is `folderNeedsTrust`.
 */
function isTrustRefusal(message: string): boolean {
  return message.includes("not a folder this host trusts");
}

/**
 * Whether `workdir` is NOT covered by this connection's pushed
 * `workspaceTrust` — same semantics as ahpd's own check (trust.ts):
 * `enabled: false` trusts everything; `enabled: true` trusts only
 * `trustedUris` prefixes.
 */
function folderNeedsTrust(workdir: string, values: Record<string, unknown> | undefined): boolean {
  const held = values?.workspaceTrust as { enabled?: unknown; trustedUris?: unknown } | undefined;
  if (held?.enabled === false) return false;
  if (held?.enabled !== true || !Array.isArray(held.trustedUris)) return true;
  const folder = pathOf(workdir);
  if (folder === undefined) return true;
  return !held.trustedUris.some((one) => {
    if (typeof one !== "string") return false;
    const parent = pathOf(one);
    return parent !== undefined && (folder === parent || folder.startsWith(parent.endsWith("/") ? parent : `${parent}/`));
  });
}

/** Folder line shown in the /sessions keyboard (agent is in the title's context). */function sessionDetails(s: SessionSummary): string {
  return truncate(folderLabel(s.workingDirectories?.[0]), LIST_LABEL_CHARS, TrimFrom.Start);
}

/**
 * The `model:` line of the status/attach screens, from explicit data only.
 *
 * Precedence is the web UI's (ahpw `Composer.tsx`: `draft?.model?.id ??
 * lastModel`, "default" when neither): a selection the user made here is
 * shown first, then what the host's chat state says is in force, then the
 * agent's own default. `state` is snapshot + reducer output, so a model
 * picked in another client (the web UI) is reported too — the bridge owns no
 * model beyond the /model pick that rides on the next dispatched message.
 * Typed structurally (not as `ChatState`) so callers pass a whole chat state
 * and tests pass the two fields they care about.
 */
export function modelLineOf(
  pick: { id: string; label: string } | undefined,
  state: {
    draft?: { model?: { id?: string } };
    turns?: Array<{ message?: { model?: { id?: string } } }>;
  } | undefined,
): string {
  if (pick !== undefined) return `model: ${pick.label} (picked)`;
  const id = state?.draft?.model?.id ?? state?.turns?.at(-1)?.message?.model?.id;
  return `model: ${id ?? "default"}`;
}

/** Width budget for the /status last-activity line: enough to read the
 * message, small enough to stay a short block in the chat. */
const LAST_ACTIVITY_CHARS = 200;

/** Short words for `ToolCallStatus` in the last-activity line. */
const TOOL_STATUS_WORDS: Record<string, string> = {
  streaming: "streaming",
  "pending-confirmation": "awaiting confirmation",
  running: "running",
  "auth-required": "needs auth",
  "pending-result-confirmation": "awaiting confirmation",
  completed: "done",
  cancelled: "cancelled",
};

/**
 * One-character-prefixed activity summary of a chat's newest work for /status:
 * the active turn's (or, idle, last completed turn's) latest renderable
 * response part — text tail, tool call, thinking, input request or error.
 * Parts the summary cannot render (`contentRef`, notifications) and empty
 * markdown are skipped so an earlier text part still shows. Data is passed
 * in explicitly and typed structurally (like `modelLineOf`), so the reducer
 * state's richer shapes flow straight through and tests pass bare fields.
 * Returns `undefined` when there is nothing worth showing (no state, no
 * turns, no renderable part).
 */
export function lastActivityLine(
  state: {
    activeTurn?: { responseParts?: unknown[] } | undefined;
    turns?: Array<{ responseParts?: unknown[] }> | undefined;
  } | undefined,
): string | undefined {
  type Part = { kind?: unknown; content?: unknown; toolCall?: { displayName?: unknown; toolName?: unknown; status?: unknown }; error?: { message?: unknown } };
  const turn = state?.activeTurn ?? state?.turns?.at(-1);
  const parts = Array.isArray(turn?.responseParts) ? turn.responseParts : [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = (parts[i] ?? {}) as Part;
    switch (p.kind) {
      case "markdown": {
        const content = typeof p.content === "string" ? p.content.trim() : "";
        if (content === "") break;
        return truncate(content.replace(/\s+/g, " "), LAST_ACTIVITY_CHARS, TrimFrom.End);
      }
      case "toolCall": {
        const name = typeof p.toolCall?.displayName === "string" && p.toolCall.displayName !== ""
          ? p.toolCall.displayName
          : p.toolCall?.toolName;
        if (typeof name !== "string" || name === "") break;
        const word = TOOL_STATUS_WORDS[String(p.toolCall?.status)] ?? String(p.toolCall?.status ?? "unknown");
        return truncate(`⚒ ${name} (${word})`, LAST_ACTIVITY_CHARS, TrimFrom.End);
      }
      case "reasoning": {
        const content = typeof p.content === "string" ? p.content.trim() : "";
        if (content === "") break;
        return "thinking…";
      }
      case "inputRequest": {
        return "waiting for answer";
      }
      case "error": {
        const message = typeof p.error?.message === "string" ? p.error.message.trim() : "";
        if (message === "") break;
        // Keep the tail: the end of an error message is usually the point.
        return truncate(message.replace(/\s+/g, " "), LAST_ACTIVITY_CHARS, TrimFrom.Start);
      }
      default:
        break;
    }
  }
  return undefined;
}

/** Full identity shown after attaching/creating a session and in /status.
 * Values render as inline code (the send path is markdown → Telegram HTML). */
function sessionInfoLines(s: {
  provider: string;
  status: number;
  resource: string;
  workingDirectories?: string[];
}, model?: string): string {
  // `model` arrives as modelLineOf's whole line ("model: X" / "model: X
  // (picked)"); only the value is code, the picked marker stays outside.
  const modelValue = model?.replace(/^model: /, "") ?? undefined;
  const picked = modelValue?.endsWith(" (picked)") ?? false;
  const bareModel = picked ? modelValue!.slice(0, -" (picked)".length) : modelValue;
  return [
    `agent: \`${s.provider}\``,
    `directory: \`${folderLabel(s.workingDirectories?.[0])}\``,
    ...(bareModel !== undefined ? [`model: \`${bareModel}\`${picked ? " (picked)" : ""}`] : []),
    `state: \`${statusWord(s.status)}\``,
    `id: \`${s.resource}\``,
  ].join("\n");
}

/** Rows the /status `agents:` block lists before collapsing the remainder. */
const AGENT_ROWS_MAX = 15;

/**
 * The `agents:` block of /status: one row per agent the host's root catalog
 * advertises, the attached session's agent marked `← here`. A row is the
 * provider id (the same value the `agent:` line above and /new's callbacks
 * carry), the display name when it differs, and the model count — the count
 * is what separates a loaded agent from an unprobed one, since ACP models
 * appear only after a session has run (docs/pitfalls.md, "The model list is
 * empty until a session has run"). An empty catalog yields NO block: /status
 * never invents a list (spec §4) — nothing is published while the host is
 * offline, and stale bridge memory is not the host's catalog.
 */
export function agentsLines(agents: AgentInfo[], attachedProvider?: string): string[] {
  if (agents.length === 0) return [];
  const shown = agents.slice(0, AGENT_ROWS_MAX).map((a) => {
    const models = a.models?.length ?? 0;
    const label = a.displayName === "" || a.displayName === a.provider ? "" : ` ${a.displayName}`;
    const count = models === 0 ? "no models yet" : `${models} model${models === 1 ? "" : "s"}`;
    return `- \`${a.provider}\`${label} · ${count}${a.provider === attachedProvider ? " ← here" : ""}`;
  });
  if (agents.length > shown.length) shown.push(`- +${agents.length - shown.length} more`);
  return ["agents:", ...shown];
}

/** Human-readable folder for a working-directory URI, home collapsed to `~`. */
function folderLabel(uri: string | undefined): string {
  if (uri === undefined) return "no folder";
  const full = pathOf(uri) ?? uri;
  const home = homedir().replace(/\/$/, "");
  return home === "" || home === "/"
    ? full
    : full === home
      ? "~"
      : full.startsWith(`${home}/`)
        ? `~${full.slice(home.length)}`
        : full;
}

/**
 * Local filesystem helpers for the /new folder browser, on posix grammar
 * (lifecycle.md §environment: `pathStyle` is host-wide; this bot runs beside
 * its host, so the browser shows the host's own tree).
 */
/**
 * The session or chat id of a resource-like uri: everything after the last
 * '/'. This is the only identity component hosts preserve when they
 * republish a session under their own scheme (docs/spec.md §6 — ahpd lists an
 * `ahp-session:/<uuid>` we created as `pi-acp:/<uuid>`); the id is
 * server-unique (session-channel spec: "typically a UUID"), so id equality —
 * NOT uri equality — is what correlates the two forms. A value WITHOUT a
 * final segment — empty string, no slash at all, or a trailing-slash
 * resource — yields "", which plays the role of SQL NULL in the predicates
 * below. Never a fuzzy match: exact equality on an extracted token only.
 */
function sessionIdOf(uri: string): string {
  const at = uri.lastIndexOf("/");
  return at === -1 ? "" : uri.slice(at + 1);
}

/**
 * The IS NOT NULL spelling: does `uri` carry an id to correlate at all?
 * False for "", uri-less values ("noslash"), and trailing-slash resources.
 */
export function hasSessionId(uri: string): boolean {
  return sessionIdOf(uri) !== "";
}

/**
 * Session identity comparison with Postgres comparison semantics for the
 * degenerate case: an id-less resource participates like SQL NULL, so
 *   NULL = NULL → UNKNOWN → false   — sameSession("noslash", "noslash")
 *   NULL = <id> → UNKNOWN → false
 * Predictable failure: any comparison that touches a value WITHOUT an id is
 * FALSE — the helper never matches "anything" against id-less input, not
 * even two id-less values against each other. Cross-scheme identity (a
 * client-minted `ahp-session:/<uuid>` vs the catalog's `pi-acp:/<uuid>`)
 * does correlate, because the id is the server-unique component hosts
 * preserve. To branch on the unknown case explicitly, ask `hasSessionId`
 * first (the IS NOT NULL spelling).
 */
export function sameSession(a: string, b: string): boolean {
  const aId = sessionIdOf(a);
  return aId !== "" && aId === sessionIdOf(b);
}

function dirname(p: string): string {
  if (p === "/") return p;
  const at = p.lastIndexOf("/");
  return at <= 0 ? "/" : p.slice(0, at);
}

/** Append a directory name, respecting a trailing slash on the base. */
function joinPath(base: string, name: string): string {
  return base.endsWith("/") ? `${base}${name}` : `${base}/${name}`;
}

/** `<provider>/<model>` button label (spec §4); falls back to the raw id. */
function modelLabel(m: { id: string; name?: string; provider: string }): string {
  const name = m.name !== undefined && m.name !== "" ? m.name : m.id;
  return `${m.provider}/${name}`;
}

/** Restored-state shape guard for the persisted /model pick. */
function isModel(v: unknown): v is { id: string; label: string } {
  const m = v as { id?: unknown; label?: unknown } | null;
  return m !== null && typeof m === "object" && typeof m.id === "string" && typeof m.label === "string";
}

/** file:// URI → filesystem path (best effort; non-file URIs → undefined). */
function pathOf(uri: string): string | undefined {
  // Working directories arrive as file:// URIs from ahpd, but the protocol
  // types them as plain strings and a path without scheme is legal too.
  if (uri.startsWith("/")) return decodeURIComponent(uri);
  try {
    const u = new URL(uri);
    if (u.protocol !== "file:") return undefined;
    return decodeURIComponent(u.pathname);
  } catch {
    return undefined;
  }
}

/** Race `p` against a timeout; on expiry reject with the given reason. */
function withTimeout<T>(p: Promise<T>, ms: number, reason: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(reason)), ms);
    p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
