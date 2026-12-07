// Regression: the pinned status card was REMOVED (it caused stale pins and
// tracking complexity out of proportion to its value — getChat only shows the
// latest pin and deleted pins push no update, so the bot flew blind). No path
// may pin or silently edit a status message again: /status is the answer.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, lastKeyboardReply, makeRig, untilReply } from "./rig";
import type { Rig } from "./rig";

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

/** The removal is absolute: pin and silent status edits must never appear. */
function expectNoPinsOrEdits(): void {
  const pins = rig.chats.outgoing.requests.filter((r) => r.method === "pinChatMessage");
  const edits = rig.chats.outgoing.requests.filter((r) => r.method === "editMessageText");
  expect(pins).toEqual([]);
  expect(edits).toEqual([]);
}

beforeAll(async () => {
  rig = await makeRig({ sessions: otherSessions, turnReply: () => "done" });
});

afterAll(async () => {
  await rig.close();
});

describe("no pinned status card", () => {
  test("/new replies without pinning or editing anything", async () => {
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);
    await untilReply(rig.owner, (t) => /New session started/i.test(t));
    await untilReply(rig.owner, (t) => /state: <code>idle<\/code>/i.test(t));
    expectNoPinsOrEdits();
  });

  test("/status is a plain dedicated reply", async () => {
    const repliesBefore = rig.owner.replies.all.length;
    await rig.owner.sendCommand("status");
    await untilReply(rig.owner, (t) => /state: <code>idle<\/code>/i.test(t), 4000, repliesBefore);
    expectNoPinsOrEdits();
  });

  test("attaching another session does not rewrite anything", async () => {
    await rig.owner.sendCommand("sessions");
    const reply = await lastKeyboardReply(rig.owner);
    await reply.clickButton({ callbackData: "session:ahp-session:/other-1" });
    await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));
    expectNoPinsOrEdits();
  });

  test("a host retitle sends nothing on its own", async () => {
    rig.host.setTitle("ahp-session:/other-1", "Run `pnpm test`");
    // No card to sync anymore: give the (now absent) handler a beat to
    // misbehave, then assert the title never reached Telegram.
    await new Promise((r) => setTimeout(r, 500));
    expect(rig.owner.replies.all.some((r: { text?: string }) => /Run `pnpm test`/.test(r.text ?? ""))).toBe(false);
    expectNoPinsOrEdits();
  });
});
