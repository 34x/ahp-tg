// Integration: session switching and host-authoritative cancellation
// (spec §4). Switching never cancels — a turn left running stays running on
// the host. Stopping it is a REQUEST the host decides: chat/turnCancelled is
// dispatched on that session's own chat channel, and only the host's echo —
// applied, or rejected with a reason — settles what the user is told.

import { describe, expect, test } from "bun:test";
import { SessionStatus } from "@microsoft/agent-host-protocol";
import type { User } from "grammy-testing";
import { MockAhpHost, type MockSession } from "./mock-ahp-host";
import {
  lastKeyboardReply,
  makeRig,
  hostStatus,
  untilAction,
  untilCallbackAnswer,
  untilDispatched,
  untilHostStatus,
  untilReply,
} from "./rig";
import type { Rig } from "./rig";

const OTHER = "ahp-session:/other-1";
const otherSessions = [
  {
    resource: OTHER,
    provider: "test-agent",
    title: "Refactor auth middleware",
    status: 1, // idle
    createdAt: "2026-01-01T00:00:00Z",
    modifiedAt: "2026-01-01T00:00:00Z",
    workingDirectories: ["/tmp/auth"],
    defaultChat: "ahp-chat:/other-1",
    turns: [],
  },
];

// A session whose canonical (catalog) identity differs from the alias it was
// created under — the shape every bridge-created pi-acp session has live.
const ALIAS_ID = "aaaabbbb-cccc-dddd-eeee-ffff00001111";
const CREATED_AS = `ahp-session:/${ALIAS_ID}`;
const RUNTIME_CHAT = MockAhpHost.aliasChatFor(CREATED_AS);
const PHANTOM_CHAT = MockAhpHost.aliasChatFor(`fake-acp:/${ALIAS_ID}`);
const aliasedSession: MockSession = {
  resource: `fake-acp:/${ALIAS_ID}`,
  createdAs: CREATED_AS,
  provider: "pi-acp",
  title: "Aliased session",
  status: 1, // idle
  createdAt: "2026-01-01T00:00:00Z",
  modifiedAt: "2026-01-01T00:00:00Z",
  workingDirectories: ["/work"],
  defaultChat: RUNTIME_CHAT,
  catalogChat: PHANTOM_CHAT,
  turns: [],
};

/** First contact: one message creates and attaches the bot's own session. */
async function firstSession(rig: Rig): Promise<string> {
  await rig.owner.sendText("kick off");
  await untilReply(rig.owner, (t) => /New session started/i.test(t));
  return rig.host.listSessions().find((s) => s.title === "New session")!.resource;
}

/** Pick `title`'s row on the freshest /sessions keyboard. */
async function pickSession(user: User, title: RegExp): Promise<void> {
  await user.sendCommand("sessions");
  const keyboard = await lastKeyboardReply(user);
  const row = keyboard.buttons.find((b) => title.test(b.text))!;
  await keyboard.clickButton({ callbackData: row.callbackData! });
}

/** The turn id the host currently has in flight on `resource`. */
function runningTurn(rig: Rig, resource: string): string {
  const id = rig.host.inFlightTurnId(resource);
  if (id === undefined) throw new Error(`no in-flight turn on ${resource}`);
  return id;
}

describe("chat resolution", () => {
  test("attaching resolves the session's chat from the session channel (summary omits it)", async () => {
    // Model the real host: listSessions summaries carry no defaultChat — the
    // chat catalog + routing hint live on the session channel. The pick must
    // still attach and dispatch, resolving the chat via subscribeSession.
    const rig = await makeRig({ sessions: otherSessions });
    try {
      await pickSession(rig.owner, /Refactor auth middleware/i);
      await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));
      await rig.owner.sendText("hi from resolved");
      await untilDispatched(rig.host, "chat/pendingMessageSet", "hi from resolved", "ahp-chat:/other-1");
    } finally {
      await rig.close();
    }
  });

  test("⏹ stop forwards the cancel even though the summary names no chat", async () => {
    const rig = await makeRig({ sessions: otherSessions, turnReply: undefined });
    try {
      // Another client put /other-1 to work; the summary still names no chat.
      rig.host.startTurn(OTHER, "someone else's work");
      await untilHostStatus(rig.host, OTHER, SessionStatus.InProgress);
      const turnId = runningTurn(rig, OTHER);

      await rig.owner.sendCommand("sessions");
      const keyboard = await lastKeyboardReply(rig.owner);
      const stop = keyboard.buttons.find((b) => b.callbackData?.startsWith("stop:"))!;
      expect(stop.text).toBe("⏹ stop");
      await keyboard.clickButton({ callbackData: stop.callbackData! });

      // Resolved at tap time from the session channel: the cancel lands on
      // the right chat with the host's own turn id.
      await untilAction(rig.host, "chat/turnCancelled", "ahp-chat:/other-1");
      const sent = rig.host.receivedActions.find(
        (a) => a.action?.type === "chat/turnCancelled" && a.channel === "ahp-chat:/other-1",
      )!;
      expect(sent.action.turnId).toBe(turnId);
      await untilHostStatus(rig.host, OTHER, SessionStatus.Idle);
    } finally {
      await rig.close();
    }
  });

  test("reattaching resolves the creation-alias chat (the catalog names a phantom)", async () => {
    // Live-host fact (probed): a chat uri embeds the b64 of the RESOURCE ALIAS
    // its session channel was addressed under. This session was created as
    // `ahp-session:/<uuid>` (its turn chat), while the catalog carries the
    // canonical `fake-acp:/<uuid>` identity and — like the real host does for
    // pi-acp sessions — names a chat after THAT alias in the summary. That
    // catalog chat is a phantom: it subscribes fine but no turn event ever
    // flows on it. After a bridge restart (/sessions reattach) the picked
    // session must therefore be resolved via `ahp-session:/<uuid>` — the
    // failure mode of trusting the catalog was "send message, no response".
    const rig = await makeRig({ sessions: [aliasedSession], turnReply: (t) => `Canned answer to: ${t}` });
    try {
      await pickSession(rig.owner, /Aliased session/i);
      await untilReply(rig.owner, (t) => /Attached to: Aliased session/i.test(t));

      await rig.owner.sendText("ping");
      await untilDispatched(rig.host, "chat/pendingMessageSet", "ping", RUNTIME_CHAT);
      await untilReply(rig.owner, (t) => /Canned answer to: ping/i.test(t));

      // Ping pong: the second message must also round-trip.
      await rig.owner.sendText("pong");
      await untilDispatched(rig.host, "chat/pendingMessageSet", "pong", RUNTIME_CHAT);
      await untilReply(rig.owner, (t) => /Canned answer to: pong/i.test(t));
    } finally {
      await rig.close();
    }
  });
});

describe("stopping a session the user switched away from", () => {
  test("⏹ stop forwards chat/turnCancelled on that session's chat; the host's echo settles it", async () => {
    // No turnReply: the turn stays running, so the switch leaves real work
    // in flight behind.
    const rig = await makeRig({ sessions: otherSessions });
    try {
      const busy = await firstSession(rig);
      const busyChat = rig.host.listSessions().find((s) => s.resource === busy)!.defaultChat;
      await rig.owner.sendText("work on it");
      await untilHostStatus(rig.host, busy, SessionStatus.InProgress);
      const turnId = runningTurn(rig, busy);

      // Switch away: the busy session's keyboard row gains a ⏹ stop button.
      await pickSession(rig.owner, /Refactor auth middleware/i);
      await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));

      await rig.owner.sendCommand("sessions");
      const keyboard = await lastKeyboardReply(rig.owner);
      const stop = keyboard.buttons.find((b) => b.callbackData?.startsWith("stop:"))!;
      expect(stop.text).toBe("⏹ stop");
      await keyboard.clickButton({ callbackData: stop.callbackData! });

      // The cancel is forwarded on the BUSY session's chat channel, carrying
      // the turn id the host itself reports — nothing invented client-side.
      await untilAction(rig.host, "chat/turnCancelled", busyChat);
      const sent = rig.host.receivedActions.find(
        (a) => a.action?.type === "chat/turnCancelled" && a.channel === busyChat,
      )!;
      expect(sent.action.turnId).toBe(turnId);

      // The host accepted and aborted the turn; the user hears its echo.
      await untilReply(rig.owner, (t) => /Cancelled\./.test(t));
      await untilHostStatus(rig.host, busy, SessionStatus.Idle);
      expect(hostStatus(rig.host, OTHER) & SessionStatus.InProgress).toBeFalsy();
    } finally {
      await rig.close();
    }
  });

  test("a stop tap for a turn that already ended dispatches nothing and says so", async () => {
    const rig = await makeRig({ turnCompleteDelayMs: 60_000, turnReply: () => "late" });
    try {
      const busy = await firstSession(rig);
      await rig.owner.sendText("work on it");
      await untilHostStatus(rig.host, busy, SessionStatus.InProgress);

      // Render the keyboard while busy, then let the turn finish behind it:
      // the keyboard is stale by the time it is tapped.
      await rig.owner.sendCommand("sessions");
      const keyboard = await lastKeyboardReply(rig.owner);
      const stop = keyboard.buttons.find((b) => b.callbackData?.startsWith("stop:"))!;
      rig.host.completeHeldTurn(busy, "late answer");
      await untilHostStatus(rig.host, busy, SessionStatus.Idle);

      await keyboard.clickButton({ callbackData: stop.callbackData! });
      await untilCallbackAnswer(rig, (t) => /already over/i.test(t));
      expect(rig.host.receivedActions.some((a) => a.action?.type === "chat/turnCancelled")).toBe(false);
    } finally {
      await rig.close();
    }
  });
});

describe("/cancel on the attached session", () => {
  test("forwarded with the host's turn id and settled by its echo", async () => {
    const rig = await makeRig({ turnCompleteDelayMs: 60_000, turnReply: () => "late" });
    try {
      const busy = await firstSession(rig);
      const busyChat = rig.host.listSessions().find((s) => s.resource === busy)!.defaultChat;
      await rig.owner.sendText("work on it");
      await untilHostStatus(rig.host, busy, SessionStatus.InProgress);
      const turnId = runningTurn(rig, busy);

      await rig.owner.sendCommand("cancel");
      await untilAction(rig.host, "chat/turnCancelled", busyChat);
      const sent = rig.host.receivedActions.find(
        (a) => a.action?.type === "chat/turnCancelled" && a.channel === busyChat,
      )!;
      expect(sent.action.turnId).toBe(turnId);

      await untilReply(rig.owner, (t) => /Cancelled\./.test(t));
      await untilHostStatus(rig.host, busy, SessionStatus.Idle);
    } finally {
      await rig.close();
    }
  });

  test("works after switching away and back (state is re-read from the host)", async () => {
    const rig = await makeRig({ sessions: otherSessions });
    try {
      const busy = await firstSession(rig);
      const busyChat = rig.host.listSessions().find((s) => s.resource === busy)!.defaultChat;
      await rig.owner.sendText("work on it");
      await untilHostStatus(rig.host, busy, SessionStatus.InProgress);

      await pickSession(rig.owner, /Refactor auth middleware/i);
      await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));
      await pickSession(rig.owner, /\bNew session\b/);
      await untilReply(rig.owner, (t) => /Attached to: New session/i.test(t));

      await rig.owner.sendCommand("cancel");
      await untilAction(rig.host, "chat/turnCancelled", busyChat);
      await untilReply(rig.owner, (t) => /Cancelled\./.test(t));
      await untilHostStatus(rig.host, busy, SessionStatus.Idle);
    } finally {
      await rig.close();
    }
  });

  test("a host that rejects the cancel: refusal surfaced, nothing optimistically cleared", async () => {
    const rig = await makeRig({
      turnCompleteDelayMs: 60_000,
      turnReply: () => "late",
      // Force the spec's "server MUST reject when there is no active turn"
      // branch: the host refuses this client's cancel outright.
      cancelRejection: "chat/turnCancelled requires an active turn",
    });
    try {
      const busy = await firstSession(rig);
      await rig.owner.sendText("work on it");
      await untilHostStatus(rig.host, busy, SessionStatus.InProgress);

      await rig.owner.sendCommand("cancel");
      // The host's refusal is delivered as given — verbatim, with ⚠️.
      await untilReply(rig.owner, (t) => /⚠️.*requires an active turn/.test(t));
      // The client cleared nothing on its own say-so: the host still reports
      // the turn in flight.
      expect(hostStatus(rig.host, busy) & SessionStatus.InProgress).toBeTruthy();
    } finally {
      await rig.close();
    }
  });
});

describe("prompts left behind by a switch", () => {
  test("an old session's input buttons are inert after the switch", async () => {
    const rig = await makeRig({
      sessions: otherSessions,
      inputRequest: { requestId: "req-1", questionId: "q-1", message: "Allow the tool?" },
    });
    try {
      const busy = await firstSession(rig);
      await rig.owner.sendText("hello");
      await untilReply(rig.owner, (t) => /Allow the tool\?/.test(t));
      const prompt = (await lastKeyboardReply(rig.owner)).buttons.find((b) => b.text === "Allow")!;

      const before = rig.host.receivedActions.length;
      await pickSession(rig.owner, /Refactor auth middleware/i);
      await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));

      // Tap the OLD session's Allow: the stored prompt is gone with the
      // switch, so nothing is dispatched into the new session.
      await rig.owner.sendCallbackQuery(prompt.callbackData!);
      await untilCallbackAnswer(rig, (t) => /expired/i.test(t));
      const dispatched = rig.host.receivedActions.slice(before);
      expect(dispatched.some((a) => a.action?.type === "chat/inputAnswerChanged")).toBe(false);
      expect(dispatched.some((a) => a.action?.type === "chat/inputCompleted")).toBe(false);
      // The elicitation is still open on the host, untouched.
      expect(hostStatus(rig.host, busy) & SessionStatus.InputNeeded).toBeTruthy();
    } finally {
      await rig.close();
    }
  });
});
