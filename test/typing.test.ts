// Integration: the "typing…" indicator is DERIVED from the host's view of the
// attached session (spec §5) — on while the host reports work in flight on
// that session, off otherwise — across turn starts, completions, and session
// switches. The bridge never infers it from events it merely happened to see.

import { describe, expect, test } from "bun:test";
import { SessionStatus } from "@microsoft/agent-host-protocol";
import type { User } from "grammy-testing";
import {
  acceptFolderPicker,
  lastKeyboardReply,
  makeRig,
  noTypingFor,
  sleep,
  untilHostStatus,
  untilReply,
  untilTyping,
  typingCount,
} from "./rig";
import type { Rig } from "./rig";

// A second, idle session on the host, so /sessions can switch away and back.
const otherSessions = [
  {
    resource: "ahp-session:/other-1",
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

describe("typing indicator", () => {
  test("on while the turn runs, off within a refresh interval after it completes", async () => {
    const rig = await makeRig({
      turnCompleteDelayMs: 200,
      turnReply: (t) => `Canned answer to: ${t}`,
    });
    try {
      await firstSession(rig);
      await rig.owner.sendText("hello typing");
      await untilReply(rig.owner, (t) => t.includes("Canned answer to: hello typing"));
      // The pulse ran during the turn…
      expect(typingCount(rig)).toBeGreaterThan(0);
      // …and the timer is dead once the host finished the turn: a stray
      // pulse would fire within the next refresh interval.
      await noTypingFor(rig);
    } finally {
      await rig.close();
    }
  });

  test("attaching to an idle session shows no typing at all", async () => {
    const rig = await makeRig({ sessions: otherSessions });
    try {
      await pickSession(rig.owner, /Refactor auth middleware/i);
      await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));
      // Idle session: no pulse may ever start.
      await noTypingFor(rig);
    } finally {
      await rig.close();
    }
  });

  test("follows the session in view across switches: away kills it, back relights it", async () => {
    // No turnReply: the turn stays running on the host, so the switch happens
    // with genuine work in flight on the session being left.
    const rig = await makeRig({ sessions: otherSessions });
    try {
      const busy = await firstSession(rig);
      await rig.owner.sendText("work on it");
      await untilHostStatus(rig.host, busy, SessionStatus.InProgress);
      await untilTyping(rig, 0);

      // Switch away: the previous turn keeps running on the host, but the
      // indicator must track the session in view, not the host's total work.
      await pickSession(rig.owner, /Refactor auth middleware/i);
      await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));
      await noTypingFor(rig);
      expect(rig.host.listSessions().find((s) => s.resource === busy)!.status & SessionStatus.InProgress)
        .toBeTruthy();

      // Switch back: the still-running turn is learned from the host's
      // snapshot — no message was sent — and the pulse relights.
      const beforeReturn = typingCount(rig);
      await pickSession(rig.owner, /\bNew session\b/);
      await untilReply(rig.owner, (t) => /Attached to: New session/i.test(t));
      await untilTyping(rig, beforeReturn);
    } finally {
      await rig.close();
    }
  });

  test("a work session another client started lights the indicator on attach", async () => {
    const rig = await makeRig({ sessions: otherSessions });
    try {
      await firstSession(rig);
      // Another client put the pre-existing session to work; this bridge saw
      // none of its events — the indicator must come from host state.
      rig.host.startTurn("ahp-session:/other-1", "someone else's work");
      await pickSession(rig.owner, /Refactor auth middleware/i);
      await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));
      await untilTyping(rig, 0);
    } finally {
      await rig.close();
    }
  });

  test("no stale pulse after /new switches away from a running turn", async () => {
    const rig = await makeRig({
      turnCompleteDelayMs: 60_000, // the turn outlives the whole test
      turnReply: () => "late",
    });
    try {
      const busy = await firstSession(rig);
      await rig.owner.sendText("work on it");
      await untilHostStatus(rig.host, busy, SessionStatus.InProgress);
      await untilTyping(rig, 0);

      await rig.owner.sendCommand("new");
      await acceptFolderPicker(rig.owner);
      await untilReply(rig.owner, (t) => /New session started/i.test(t));
      // The old session is still running on the host (spec §4 — /new never
      // cancels), yet the fresh, idle session must not inherit its pulse.
      expect(rig.host.listSessions().find((s) => s.resource === busy)!.status & SessionStatus.InProgress)
        .toBeTruthy();
      await noTypingFor(rig);
    } finally {
      await rig.close();
    }
  });
});
