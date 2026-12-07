// Shared integration-test rig: MockAhpHost + real MultiHostClient + real
// Bridge + a grammy bot driven in-process by grammy-testing (spec §9).
//
// The rig's one deliberate piece of machinery is `swapInNewHost()`: the
// supervisor's `transportFactory` is consulted on every connect attempt, so
// queueing a fresh client half is enough to move the bridge onto a new host
// while the old one stays closed — that's the §8 "host offline → recovery"
// path, driven without touching production code.

import { InMemoryTransport } from "@microsoft/agent-host-protocol/client";
import type { AhpTransport } from "@microsoft/agent-host-protocol/client";
import { MultiHostClient, isConnected } from "@microsoft/agent-host-protocol/hosts";
import { Bot } from "grammy";
import { prepareBot } from "grammy-testing";
import type { Chats, Reply, User } from "grammy-testing";
import { MockAhpHost } from "./mock-ahp-host";
import type { MockAhpHostOptions } from "./mock-ahp-host";
import { Bridge, TYPING_REFRESH_MS } from "../src/bridge";
import { registerHandlers } from "../src/tg/bot";

export const OWNER_ID = 42;
const HOST_ID = "default";

/**
 * The SDK reconnect policy is `{ backoff, jitter, maxAttempts, resetOnSuccess }`
 * with `backoff` a discriminated union (`immediate` | `constant` | `exponential`).
 * A short constant delay keeps recovery fast in tests; `immediate` would spin the
 * retry loop while a host is deliberately down (it starves the test process).
 */
export const TEST_RECONNECT_POLICY = {
  backoff: { kind: "constant", delayMs: 50 },
  jitter: 0,
  maxAttempts: null,
  resetOnSuccess: true,
} as const;

export interface Rig {
  /** The current mock host: updated by swapInNewHost(). */
  readonly host: MockAhpHost;
  mhc: MultiHostClient;
  bridge: Bridge;
  chats: Chats;
  owner: User;
  /** Emojis the bridge set via setMessageReaction, in call order. */
  readonly reactions: readonly string[];
  /** The bridge's answerCallbackQuery texts, in call order. */
  readonly callbackAnswers: readonly string[];
  /** Kill the host and tear its socket down at both ends (spec §8). */
  killHost(): Promise<void>;
  /** Attach a brand-new mock host and let the supervisor reconnect onto it. */
  swapInNewHost(opts?: MockAhpHostOptions): Promise<MockAhpHost>;
  /**
   * Simulate a BRIDGE restart, not a host restart: the same mock host keeps
   * running (its sessions, turns and timers survive) while the process is
   * replaced by a fresh client + bot + Bridge pair. `whileDown` runs in the
   * dead window, with the host already re-attached to the new socket — where
   * a real host would keep working with nobody listening. The new bot's
   * owner fixture replaces rig.owner (the old one keeps working for
   * assertions made before the restart).
   */
  restartBridge(whileDown?: (host: MockAhpHost) => Promise<void> | void): Promise<User>;
  close(): Promise<void>;
}

export interface RigOptions extends MockAhpHostOptions {
  /**
   * Telegram file-CDN bytes by file_id: what `fetch` on the CDN URL built
   * from a getFile result returns. The CDN is a far end the bridge does not
   * own; this is its double. Absent entries → 64-byte default payload.
   */
  photoBytes?: Map<string, Uint8Array>;
}

export async function makeRig(opts: RigOptions = {}): Promise<Rig> {
  const { photoBytes, ...hostOpts } = opts;
  const [initialClient, initialServer] = InMemoryTransport.pair();
  let host = new MockAhpHost(hostOpts);
  host.attach(initialServer);

  // The client-side "socket" the supervisor holds, plus a replacement queued for
  // its next connect attempt. `transportFactory` is consulted once per attempt,
  // so queueing a fresh half moves the bridge onto a new host without touching
  // production code — the §8 "host offline → recovery" path.
  let liveClient: AhpTransport = initialClient;
  let pendingClient: AhpTransport | null = null;

  const mhc = new MultiHostClient();
  await mhc.addHost({
    id: HOST_ID,
    label: "test host",
    transportFactory: async () => pendingClient ?? liveClient,
    reconnectPolicy: TEST_RECONNECT_POLICY,
  });
  await untilConnected(mhc);

  const buildSide = async (client: MultiHostClient) => {
    const bot = new Bot("fake-token");
    // Telegram rejects a second answerCallbackQuery for the same id (HTTP 400,
    // "query is too old"); grammy-testing does not, which hides double-ack bugs
    // (docs/pitfalls.md). Mirror the real API here: answering twice throws.
    const answeredQueries = new Set<string>();
    const reactions: string[] = [];
    const callbackAnswers: string[] = [];
    bot.api.config.use((prev, method, payload, signal) => {
      if (method === "answerCallbackQuery") {
        const id = (payload as { callback_query_id?: string }).callback_query_id;
        if (id !== undefined) {
          if (answeredQueries.has(id)) {
            return Promise.reject(new Error(`callback query ${id} answered twice (Telegram would 400)`));
          }
          answeredQueries.add(id);
        }
        callbackAnswers.push((payload as { text?: string }).text ?? "");
      }
      if (method === "setMessageReaction") {
        const emoji = (payload as { reaction?: unknown }).reaction;
        if (Array.isArray(emoji) && typeof emoji[0]?.emoji === "string") reactions.push(emoji[0].emoji);
        else if (typeof emoji === "string") reactions.push(emoji);
      }
      return prev(method, payload, signal);
    });
    const bridge = new Bridge({
      host: client,
      hostId: HOST_ID,
      ownerId: OWNER_ID,
      downloadFile: photoBytes === undefined
        ? undefined
        : async (fileId) => photoBytes.get(fileId) ?? new Uint8Array(64),
    });
    registerHandlers(bot, bridge);
    const { chats } = await prepareBot(bot);
    const owner = chats.newUser({ id: OWNER_ID, first_name: "Owner" });
    // Register the owner's private chat eagerly: a restarted bridge speaks
    // first (it relays turns missed while it was down) — a lazy chat created
    // only on the user's first outbound message would leave that reply
    // address unregistered.
    chats.newPrivateChat(owner);
    return { bot, bridge, chats, owner, reactions, callbackAnswers };
  };

  const initial = await buildSide(mhc);

  // Mutable after restartBridge(): the live client connection and the bot
  // side bound to it.
  let liveMhc: MultiHostClient = mhc;
  let current = initial;

  return {
    // Getter, not a captured value: swapInNewHost() reassigns `host`, and
    // tests assert against rig.host after a swap.
    get host() {
      return host;
    },
    get mhc() {
      return liveMhc;
    },
    bridge: initial.bridge,
    chats: initial.chats,
    owner: initial.owner,
    get reactions() {
      return current.reactions;
    },
    get callbackAnswers() {
      return current.callbackAnswers;
    },
    async killHost() {
      await host.close();
      // A real socket dies at both ends. Left half-open, the supervisor's next
      // attempt would park forever on a request nobody answers.
      liveClient.close();
    },
    async swapInNewHost(nextOpts?: MockAhpHostOptions) {
      const [client, server] = InMemoryTransport.pair();
      const next = new MockAhpHost(nextOpts ?? opts);
      next.attach(server);
      liveClient.close(); // kill any attempt stuck on the previous socket
      pendingClient = client;
      liveClient = client;
      host = next;
      await untilConnected(liveMhc);
      return next;
    },
    async restartBridge(whileDown) {
      // The "dead process" drops its connection; the host keeps running and
      // is re-attached to the replacement socket first, so anything it
      // finishes while nobody listens still lands on the wire log.
      await liveMhc.shutdown();
      const [client, server] = InMemoryTransport.pair();
      host.attach(server);
      if (whileDown !== undefined) await whileDown(host);
      const next = new MultiHostClient();
      await next.addHost({
        id: HOST_ID,
        label: "test host",
        transportFactory: async () => client,
        reconnectPolicy: TEST_RECONNECT_POLICY,
      });
      await untilConnected(next);
      const built = await buildSide(next);
      liveMhc = next;
      current = built;
      return built.owner;
    },
    async close() {
      await liveMhc.shutdown();
      await host.close();
    },
  };
}

// ── waits ────────────────────────────────────────────────────────────────────

export async function untilConnected(mhc: MultiHostClient, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!isConnected(mhc.host(HOST_ID)!.state)) {
    if (Date.now() > deadline) throw new Error("host never connected");
    await sleep(5);
  }
}

export async function untilDisconnected(mhc: MultiHostClient, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isConnected(mhc.host(HOST_ID)!.state)) {
    if (Date.now() > deadline) throw new Error("host never disconnected");
    await sleep(5);
  }
}

/**
 * Wait until the owner has received a reply matching `matches`.
 * `from` ignores the first N replies, so a test can wait for a *new* one.
 */
export async function untilReply(
  user: User,
  matches: (t: string) => boolean,
  timeoutMs = 4000,
  from = 0,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const seen = () => user.replies.all.slice(from);
  while (!seen().some((r) => r.text !== undefined && matches(r.text))) {
    if (Date.now() > deadline)
      throw new Error(
        `no reply matching ${matches}; got: ${JSON.stringify(seen().map((r) => r.text))}`,
      );
    await sleep(5);
  }
}

/**
 * Wait until an outgoing Bot API call of `method` with a payload matching
 * `matches` has been captured (in-place updates — an edited pinned card —
 * produce no new reply, so the wire is the user-visible surface).
 */
export async function untilOutgoing(
  rig: Rig,
  method: string,
  matches: (payload: unknown) => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const hit = () => rig.chats.outgoing.requests.some((r) => r.method === method && matches(r.payload));
  while (!hit()) {
    if (Date.now() > deadline)
      throw new Error(`no outgoing ${method} matching; methods: ${JSON.stringify(rig.chats.outgoing.getMethods())}`);
    await sleep(5);
  }
}

/** Status bitset the host reports for `resource` (0 when unknown). */
export function hostStatus(host: MockAhpHost, resource: string): number {
  return host.listSessions().find((s) => s.resource === resource)?.status ?? 0;
}

/** Wait until the host reports `resource` with all of `bits` set. */
export async function untilHostStatus(
  host: MockAhpHost,
  resource: string,
  bits: number,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((hostStatus(host, resource) & bits) === 0) {
    if (Date.now() > deadline)
      throw new Error(`session ${resource} never reached status ${bits}; got ${hostStatus(host, resource)}`);
    await sleep(5);
  }
}

/** Wait until the host receives a dispatched action of `type` carrying `text`. */
export async function untilDispatched(
  host: MockAhpHost,
  type: string,
  text: string,
  channel?: string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const hit = () =>
    host.receivedActions.some(
      (a) =>
        a.action?.type === type &&
        a.action?.message?.text === text &&
        (channel === undefined || a.channel === channel),
    );
  while (!hit()) {
    if (Date.now() > deadline) throw new Error(`no ${type} with text=${text} channel=${channel}`);
    await sleep(5);
  }
}

/**
 * Wait until the host receives a dispatched action of `type` on `channel` —
 * for actions that carry no message text (chat/turnCancelled, …).
 */
export async function untilAction(
  host: MockAhpHost,
  type: string,
  channel?: string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const hit = () =>
    host.receivedActions.some(
      (a) => a.action?.type === type && (channel === undefined || a.channel === channel),
    );
  while (!hit()) {
    if (Date.now() > deadline) throw new Error(`no ${type} on channel=${channel}`);
    await sleep(5);
  }
}

/**
 * Accept the /new folder picker with the host-default folder (the "fdef:"
 * button). Shared by every test that drives the /new flow.
 */
export async function acceptFolderPicker(user: User, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const withButtons = user.replies.all.filter((r) => r.buttons.some((b) => b.callbackData?.startsWith("fdef:")));
    const kb = withButtons[withButtons.length - 1];
    if (kb) {
      const done = kb.buttons.flat().find((b) => b.callbackData?.startsWith("fdef:"))!;
      await user.sendCallbackQuery(done.callbackData!);
      return;
    }
    if (Date.now() > deadline) throw new Error("no folder picker");
    await sleep(5);
  }
}

/** The most recent reply that carries an inline keyboard. */
export async function lastKeyboardReply(user: User, timeoutMs = 4000): Promise<Reply> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const withButtons = user.replies.all.filter((r) => r.buttons.length > 0);
    if (withButtons.length > 0) return withButtons[withButtons.length - 1]!;
    if (Date.now() > deadline) throw new Error("no keyboard reply");
    await sleep(5);
  }
}

// ── typing indicator ─────────────────────────────────────────────────────────

/** How many "typing" chat actions the user has seen so far. */
export function typingCount(rig: Rig): number {
  return rig.chats.actionsFor(rig.owner).all.filter((a) => a === "typing").length;
}

/**
 * Wait until another "typing" action is sent to the owner. `from` is the
 * baseline count (typingCount before the act under test), so the helper
 * catches both a first pulse and a resumed one.
 */
export async function untilTyping(rig: Rig, from = 0, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (typingCount(rig) <= from) {
    if (Date.now() > deadline)
      throw new Error(`no typing action beyond ${from}; got ${typingCount(rig)}`);
    await sleep(5);
  }
}

/**
 * Assert the indicator is OFF: no further "typing" action arrives within a
 * full refresh interval plus margin — a stray timer would have fired by then.
 */
export async function noTypingFor(rig: Rig, windowMs = TYPING_REFRESH_MS + 400): Promise<void> {
  const before = typingCount(rig);
  await sleep(windowMs);
  const after = typingCount(rig);
  if (after !== before)
    throw new Error(`typing pulse survived: ${before} → ${after} actions over ${windowMs}ms`);
}

/** Wait until the bridge answered a callback query with a matching text. */
export async function untilCallbackAnswer(
  rig: Rig,
  matches: (t: string) => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!rig.callbackAnswers.some(matches)) {
    if (Date.now() > deadline)
      throw new Error(
        `no callback answer matching; got: ${JSON.stringify(rig.callbackAnswers)}`,
      );
    await sleep(5);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Wait until `probe` turns true (bounded), as `untilReply` waits for text. */
export async function untilCondition(probe: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error("condition never true");
    await sleep(5);
  }
}
