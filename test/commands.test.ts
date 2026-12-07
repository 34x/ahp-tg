// Integration: command surface (spec v0.1.0 §4) — /new, /sessions, /status,
// /cancel, /help + unknown commands, and the sessions inline keyboard.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, lastKeyboardReply, makeRig, untilDispatched, untilReply } from "./rig";
import type { User } from "grammy-testing";
import type { Rig } from "./rig";

// A second, unrelated session on the host, so /sessions has something to list.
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

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({ sessions: otherSessions, turnReply: () => "done", listing: [{ name: "sub", type: "directory" }, { name: "notes.txt", type: "file" }] });
});

afterAll(async () => {
  await rig.close();
});

describe("/new", () => {
  test("creates a session, attaches, and notes it", async () => {
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);
    await untilReply(rig.owner, (t) => /session/i.test(t));
    // One of the host's sessions is now attached: a plain message dispatches.
    await rig.owner.sendText("after /new");
    await untilDispatched(rig.host, "chat/pendingMessageSet", "after /new");
  });
});

describe("/sessions", () => {
  test("lists sessions with an inline keyboard including a new entry", async () => {
    await rig.owner.sendCommand("sessions");
    const reply = await lastKeyboardReply(rig.owner);
    const labels = reply.buttons.map((b) => b.text);
    expect(labels.some((t) => /new/i.test(t))).toBe(true);
    expect(labels.some((t) => /Refactor auth middleware/i.test(t))).toBe(true);
    // Each session entry carries its working folder; the agent is gone from
    // the row (title + folder only).
    expect(labels.some((t) => /\/tmp\/auth/.test(t))).toBe(true);
    expect(
      labels.filter((t) => /Refactor auth middleware/.test(t)).every((t) => !/test-agent/.test(t)),
    ).toBe(true);
  });

  test("browse opens a directory browser and Use creates the session there", async () => {
    await rig.owner.sendCommand("new");
    const picker = await lastKeyboardReply(rig.owner);
    // Recents come from the host session list, not bot memory: the mock
    // host's /tmp/auth session must appear even though this bot process
    // never opened it. Paths ride behind short callback keys (64-byte cap).
    expect(
      picker.buttons.some((b) => b.text === "/tmp/auth" && b.callbackData?.startsWith("frec:")),
    ).toBe(true);
    const browse = picker.buttons.flat().find((b) => b.callbackData?.startsWith("fbrowse:"))!;
    await picker.clickButton({ callbackData: browse.callbackData! });
    // The browser lists the mock host's directories (files hidden).
    await untilReply(rig.owner, (t) => /📁/.test(t));
    const browser = await lastKeyboardReply(rig.owner);
    expect(browser.buttons.some((b) => b.text === "📁 sub")).toBe(true);
    expect(browser.buttons.some((b) => b.text === "📁 notes.txt")).toBe(false);
    const use = browser.buttons.flat().find((b) => b.callbackData?.startsWith("fpick:"))!;
    expect(use.text).toContain("Use");
    const repliesBefore = rig.owner.replies.all.length;
    await browser.clickButton({ callbackData: use.callbackData! });
    await untilReply(rig.owner, (t) => /New session started/i.test(t), 4000, repliesBefore);
  });

  test("picking a session from the keyboard re-attaches", async () => {
    await rig.owner.sendCommand("sessions");
    const reply = await lastKeyboardReply(rig.owner);
    expect(reply.buttons.some((b) => /Refactor auth middleware/i.test(b.text))).toBe(true);
    await reply.clickButton({ callbackData: "session:ahp-session:/other-1" });
    await untilReply(rig.owner, (t) => /Refactor auth middleware/i.test(t) && !/Pick a session/i.test(t));
    // The attach note names the loaded session fully: agent, folder and id.
    const attached = rig.owner.replies.all.findLast((r: { text?: string }) =>
      /Attached to: Refactor auth middleware/i.test(r.text ?? ""),
    )!;
    expect(attached.text).toContain("agent: <code>test-agent</code>");
    expect(attached.text).toContain("directory: <code>/tmp/auth</code>");
    expect(attached.text).toContain("id: <code>ahp-session:/other-1</code>");
    // Attached to the picked session: messages dispatch to its default chat.
    await rig.owner.sendText("hi from picked");
    await untilDispatched(rig.host, "chat/pendingMessageSet", "hi from picked", "ahp-chat:/other-1");
  });

  test("new uses the attached session's agent and folder", async () => {
    await rig.owner.sendCommand("sessions");
    const reply = await lastKeyboardReply(rig.owner);
    // The "new" entry advertises the seed it will use.
    expect(reply.buttons.some((b) => /^new — test-agent · \/tmp\/auth$/.test(b.text))).toBe(true);
    const repliesBefore = rig.owner.replies.all.length;
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);
    // Scope to fresh replies: an earlier test left a "New session started" note.
    await untilReply(rig.owner, (t) => /New session started/i.test(t), 4000, repliesBefore);
    const started = rig.owner.replies.all.findLast((r: { text?: string }) => /New session started/i.test(r.text ?? ""))!;
    expect(started.text).toContain("agent: <code>test-agent</code>");
    expect(started.text).toContain("directory: <code>/tmp/auth</code>");
    expect(started.text).toMatch(/id: <code>ahp-session:\/[0-9a-f-]+<\/code>/);
    expect(rig.host.lastCreateSessionParams?.provider).toBe("test-agent");
    expect(rig.host.lastCreateSessionParams?.workingDirectories).toEqual(["/tmp/auth"]);
  });
});

describe("/status", () => {
  test("shows the attached session's fields and lists active sessions", async () => {
    await rig.owner.sendCommand("status");
    await untilReply(rig.owner, (t) => /Refactor auth middleware|idle/i.test(t));
  });
});

describe("/cancel", () => {
  test("with no running turn: replies 'nothing running'", async () => {
    await rig.owner.sendCommand("cancel");
    await untilReply(rig.owner, (t) => /nothing running/i.test(t));
  });
});

describe("/help and unknown commands", () => {
  test("both list the dynamically derived command set", async () => {
    await rig.owner.sendCommand("help");
    await untilReply(rig.owner, (t) => /\/new/.test(t) && /\/sessions/.test(t) && /\/cancel/.test(t));

    await rig.owner.sendCommand("frobnicate");
    await untilReply(rig.owner, (t) => /\/new/.test(t) && /\/sessions/.test(t));
  });

  test("a typo of a known command (word-boundary) also gets the command list", async () => {
    // "/newx" must NOT be treated as /new (spec §4 "typos included") and must
    // not be silently swallowed.
    const seen = rig.owner.replies.all.length;
    const before = rig.host.sessionCount;
    await rig.owner.sendText("/newx");
    await untilReply(rig.owner, (t) => /\/new\b/.test(t) && /\/sessions/.test(t), 4000, seen);
    // …and no session was created as a side effect of matching /new.
    expect(rig.host.sessionCount).toBe(before);
  });
});
