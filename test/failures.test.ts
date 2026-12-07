// Integration: failure modes (spec v0.1.0 §5 busy, §8 failures + recovery).

import { describe, expect, test } from "bun:test";
import { SessionStatus } from "@microsoft/agent-host-protocol";
import {
  hostStatus,
  lastKeyboardReply,
  makeRig,
  sleep,
  untilDispatched,
  untilDisconnected,
  untilHostStatus,
  untilReply,
} from "./rig";

describe("busy turn", () => {
  test("a message during a running turn is rejected with 'still working'", async () => {
    // turnReply undefined => the mock consumes the message, starts the turn and
    // leaves the session InProgress (no auto-complete), i.e. a turn in flight.
    const rig = await makeRig();
    try {
      await rig.owner.sendText("kick off"); // first contact → session created
      await untilReply(rig.owner, (t) => /session/i.test(t));
      const session = rig.host.listSessions()[0]!.resource;

      await rig.owner.sendText("start a turn");
      await untilDispatched(rig.host, "chat/pendingMessageSet", "start a turn");
      await untilHostStatus(rig.host, session, SessionStatus.InProgress);

      await rig.owner.sendText("while busy");
      await untilReply(rig.owner, (t) => /still working/i.test(t));

      // Rejected, not queued: the busy message never reaches the host.
      expect(
        rig.host.receivedActions.filter((a) => a.action?.type === "chat/pendingMessageSet").length,
      ).toBe(1);
    } finally {
      await rig.close();
    }
  });
});

describe("input-needed state", () => {
  test("the bot says it cannot handle it, once on entry and on each message", async () => {
    const rig = await makeRig({ turnReply: () => "done" });
    try {
      await rig.owner.sendText("hello");
      await untilReply(rig.owner, (t) => /session/i.test(t));
      const session = rig.host.listSessions()[0]!.resource;

      rig.host.setStatus(session, SessionStatus.InputNeeded);
      await untilReply(rig.owner, (t) => /waiting for input.*cannot handle/i.test(t));

      const before = rig.host.receivedActions.filter((a) => a.action?.type === "chat/pendingMessageSet").length;
      await rig.owner.sendText("try to reply");
      await untilReply(rig.owner, (t) => /cannot handle/i.test(t));
      expect(rig.host.receivedActions.filter((a) => a.action?.type === "chat/pendingMessageSet").length).toBe(
        before,
      );
    } finally {
      await rig.close();
    }
  });
});

describe("switch while busy", () => {
  test("attaching to another session leaves the running turn alone (spec §4)", async () => {
    const other = [{
      resource: "ahp-session:/other-1",
      provider: "test-agent",
      title: "Refactor auth middleware",
      status: SessionStatus.Idle,
      createdAt: "2026-01-01T00:00:00Z",
      modifiedAt: "2026-01-01T00:00:00Z",
      workingDirectories: ["/tmp/auth"],
      defaultChat: "ahp-chat:/other-1",
      turns: [],
    },
  ] as any[];
    const rig = await makeRig({ sessions: other }); // no turnReply → turns stay running

    try {
      await rig.owner.sendText("kick off");
      await untilReply(rig.owner, (t) => /New session/i.test(t));
      const busy = rig.host.listSessions().find((s) => s.title === "New session")!.resource;

      await rig.owner.sendText("work on it");
      await untilHostStatus(rig.host, busy, SessionStatus.InProgress);

      await rig.owner.sendCommand("sessions");
      const keyboard = await lastKeyboardReply(rig.owner);
      const target = keyboard.buttons.find((b) => /Refactor auth middleware/i.test(b.text))!;
      await keyboard.clickButton(target.text);

      await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));
      await untilReply(rig.owner, (t) => /keeps running on the host/i.test(t));
      // Detach never cancels: the old turn is still InProgress and no
      // chat/turnCancelled was ever dispatched.
      expect(hostStatus(rig.host, busy) & SessionStatus.InProgress).toBeTruthy();
      expect(rig.host.receivedActions.some((a) => a.action?.type === "chat/turnCancelled")).toBe(false);
    } finally {
      await rig.close();
    }
  });

  test("the detached session's result is never shown after a switch (spec §4)", async () => {
    // Old session auto-completes: after we detach, its responsePart and
    // turnComplete still arrive on its chat channel. The bot must ignore
    // both — the result is not shown in Telegram.
    const other = [{
      resource: "ahp-session:/other-2",
      provider: "test-agent",
      title: "Other session",
      status: SessionStatus.Idle,
      createdAt: "2026-01-01T00:00:00Z",
      modifiedAt: "2026-01-01T00:00:00Z",
      workingDirectories: ["/tmp/x"],
      defaultChat: "ahp-chat:/other-2",
      turns: [],
    }] as any[];
    // Hold the old session's turn: "work" stays InProgress until the test
    // completes it; every other turn auto-completes immediately.
    const rig = await makeRig({
      sessions: other,
      turnReply: (t) => `answer: ${t}`,
      turnCompleteDelayMs: (t) => (t === "work" ? 60_000 : 0),
    });
    try {
      await rig.owner.sendText("kick off");
      await untilReply(rig.owner, (t) => /New session/i.test(t));

      await rig.owner.sendText("work");
      await untilHostStatus(rig.host, rig.host.listSessions().find((s) => s.title === "New session")!.resource, SessionStatus.InProgress);

      // Queue a second message on the OLD session: it will ride on a later
      // turn, so its "queued" wording must also never surface here.
      await rig.owner.sendText("more work");

      await rig.owner.sendCommand("sessions");
      const keyboard = await lastKeyboardReply(rig.owner);
      await keyboard.clickButton({ callbackData: "session:ahp-session:/other-2" });
      const repliesAtSwitch = rig.owner.replies.all.length;
      await untilReply(rig.owner, (t) => /Attached to: Other session/i.test(t), 4000, repliesAtSwitch - 1);

      // The held old turn completes on the host while detached (events still
      // emitted on its channel — but the bot is attached elsewhere now).
      const old = rig.host.listSessions().find((s) => s.title === "New session")!;
      rig.host.completeHeldTurn(old.resource, "answer: work");
      await untilHostStatus(rig.host, old.resource, SessionStatus.Idle);
      await sleep(100); // let any (incorrectly) forwarded replies land

      const after = rig.owner.replies.all.slice(repliesAtSwitch - 1);
      expect(after.some((r) => (r.text ?? "").includes("answer: work"))).toBe(false);
      expect(after.some((r) => (r.text ?? "").includes("more work"))).toBe(false);

      // A fresh turn on the new session round-trips cleanly — nothing from
      // the old session interleaves into its buffer.
      await rig.owner.sendText("fresh");
      await untilReply(rig.owner, (t) => t === "answer: fresh", 4000, repliesAtSwitch);
      expect(rig.owner.replies.all.filter((r) => (r.text ?? "").includes("answer: fresh")).length).toBe(1);
    } finally {
      await rig.close();
    }
  });

  test("a turn in flight when the host drops is not reported as running after recovery", async () => {
    // The old turn's turnComplete was lost in the disconnect; its state must
    // be cleared, so /cancel says "nothing running" and a new message
    // dispatches (spec §8 recovery).
    const rig = await makeRig();
    try {
      await rig.owner.sendText("kick off");
      await untilReply(rig.owner, (t) => /session/i.test(t));

      await rig.owner.sendText("start a turn");
      await untilDispatched(rig.host, "chat/pendingMessageSet", "start a turn");
      await untilHostStatus(rig.host, rig.host.listSessions()[0]!.resource, SessionStatus.InProgress);

      await rig.killHost();
      await untilDisconnected(rig.mhc);
      await rig.swapInNewHost();

      await rig.owner.sendCommand("cancel");
      await untilReply(rig.owner, (t) => /nothing running/i.test(t), 4000);

      // First contact on the fresh host, then a dispatchable message.
      await rig.owner.sendText("back?");
      await untilReply(rig.owner, (t) => /New session started/i.test(t));
      await rig.owner.sendText("hello");
      await untilDispatched(rig.host, "chat/pendingMessageSet", "hello");
    } finally {
      await rig.close();
    }
  });
});

describe("turn failure", () => {
  test("one ⚠️ message with the host's text; a new message recovers", async () => {
    const rig = await makeRig({ turnErrorReply: (t) => `boom: ${t}` });
    try {
      await rig.owner.sendText("hello there");
      await untilReply(rig.owner, (t) => /session/i.test(t));

      await rig.owner.sendText("fail me");
      await untilReply(rig.owner, (t) => t.includes("⚠️") && t.includes("boom: fail me"));
      expect(rig.owner.replies.all.filter((r) => (r.text ?? "").includes("⚠️")).length).toBe(1);

      // Recovery = send a new message; this turn also fails (mock always fails),
      // producing exactly one more ⚠️ — no retry, no embellishment (spec §8).
      await rig.owner.sendText("again");
      await untilReply(rig.owner, (t) => t.includes("boom: again"));
      expect(rig.owner.replies.all.filter((r) => (r.text ?? "").includes("⚠️")).length).toBe(2);
    } finally {
      await rig.close();
    }
  });
});

describe("host offline and recovery", () => {
  test("offline: 'host offline' replies; recovery falls back to first contact", async () => {
    const rig = await makeRig({ turnReply: (t) => `reply to ${t}` });
    try {
      await rig.owner.sendText("attach please");
      await untilReply(rig.owner, (t) => /session/i.test(t));

      // Kill the host (and its socket): the supervisor drops to reconnecting
      // and retries with backoff; messages in the meantime are answered, never
      // dropped.
      await rig.killHost();
      await untilDisconnected(rig.mhc);

      await rig.owner.sendText("are you there?");
      await untilReply(rig.owner, (t) => /host is offline/i.test(t));

      // Commands needing the host answer the same way instead of throwing.
      const seen = rig.owner.replies.all.length;
      await rig.owner.sendCommand("status");
      await rig.owner.sendCommand("sessions");
      await untilReply(rig.owner, (t) => /host is offline/i.test(t), 4000, seen);

      // Recovery: a brand-new host on a fresh transport. The attached session
      // is gone there, so the next message falls back to first contact (§8).
      await rig.swapInNewHost();
      const attachedBefore = rig.bridge.attachedSession;
      await rig.owner.sendText("back?");
      await untilReply(rig.owner, (t) => /New session started/i.test(t));
      expect(rig.bridge.attachedSession).not.toBe(attachedBefore);
      expect(rig.host.listSessions().length).toBe(1);
    } finally {
      await rig.close();
    }
  });
});
