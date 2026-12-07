// /repeat: repost the latest session message of the attached session — the
// recovery path for a session switch or reconnect where Telegram never showed
// the reply (so the user does not have to ask the agent the same thing again).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, lastKeyboardReply, makeRig, untilReply, type Rig } from "./rig";
import type { Reply, User } from "grammy-testing";

/** The newest keyboard reply whose buttons match `pattern`. */
async function lastKeyboardFor(user: User, pattern: RegExp): Promise<Reply> {
  for (;;) {
    const kb = [...user.replies.all].reverse().find((r) => r.buttons.some((b) => pattern.test(b.text)));
    if (kb) return kb;
    await new Promise((r) => setTimeout(r, 5));
  }
}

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
  {
    // A session with HISTORY on the host that this bridge never witnessed:
    // attaching to it and pressing /repeat must read the transcript from the
    // host snapshot, not from bridge memory (the reconnect/switch case).
    resource: "ahp-session:/prior-1",
    provider: "test-agent",
    title: "Prior work",
    status: 1, // idle
    createdAt: "2026-01-01T00:00:00Z",
    modifiedAt: "2026-01-01T00:00:00Z",
    workingDirectories: ["/tmp/prior"],
    defaultChat: "ahp-chat:/prior-1",
    turns: [{ id: "t-prior-1", text: "prior answer" }],
  },
];

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({ sessions: otherSessions, turnReply: (t) => `reply to ${t}` });
});

afterAll(async () => {
  await rig.close();
});

describe("/repeat", () => {
  test("reposts the latest reply of the attached session", async () => {
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);
    await untilReply(rig.owner, (t) => /New session started/i.test(t));

    await rig.owner.sendText("hello");
    await untilReply(rig.owner, (t) => t.includes("reply to hello"));

    const seen = rig.owner.replies.all.length;
    await rig.owner.sendCommand("repeat");
    // A fresh copy of the last reply — the same text, a new message.
    await untilReply(rig.owner, (t) => t.includes("reply to hello"), 4000, seen);
  });

  test("repeats the CURRENT session's latest, not the previous session's", async () => {
    // A turn on the pre-attached session.
    await rig.owner.sendText("first session");
    await untilReply(rig.owner, (t) => t.includes("reply to first session"));

    // Switch to the other session and run a turn there.
    await rig.owner.sendCommand("sessions");
    const kb = await (async () => {
      for (;;) {
        const withButtons = rig.owner.replies.all.filter((r) => r.buttons.length > 0);
        if (withButtons.at(-1)?.buttons.some((b) => /Refactor auth middleware/.test(b.text))) return withButtons.at(-1)!;
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    await kb.clickButton({ callbackData: "session:ahp-session:/other-1" });
    await untilReply(rig.owner, (t) => /Attached to: Refactor auth middleware/i.test(t));

    await rig.owner.sendText("second session");
    await untilReply(rig.owner, (t) => t.includes("reply to second session"));

    const seen = rig.owner.replies.all.length;
    await rig.owner.sendCommand("repeat");
    // The repeated text is the attached (second) session's reply.
    await untilReply(rig.owner, (t) => t.includes("reply to second session"), 4000, seen);
  });

  test("with nothing remembered: says so instead of failing", async () => {
    const seen = rig.owner.replies.all.length;
    // A fresh session that never answered.
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);
    await untilReply(rig.owner, (t) => /New session started/i.test(t), 4000, seen);
    const mark = rig.owner.replies.all.length;
    await rig.owner.sendCommand("repeat");
    await untilReply(rig.owner, (t) => /nothing to repeat/i.test(t), 4000, mark);
  });

  test("with no bridge memory: repeats the host transcript's last reply", async () => {
    // Attaching re-seeds the chat state from the host snapshot, so a session
    // whose history the bridge never saw still has something to repeat.
    await rig.owner.sendCommand("sessions");
    const kb = await lastKeyboardFor(rig.owner, /Prior work/);
    await kb.clickButton({ callbackData: "session:ahp-session:/prior-1" });
    await untilReply(rig.owner, (t) => /Attached to: Prior work/i.test(t));

    const seen = rig.owner.replies.all.length;
    await rig.owner.sendCommand("repeat");
    await untilReply(rig.owner, (t) => t.includes("prior answer"), 4000, seen);
  });

  test("appears in the palette and the list, alphabetically", async () => {
    await rig.owner.sendCommand("help");
    await untilReply(rig.owner, (t) => t.includes("/repeat"));
    const help = rig.owner.replies.all.findLast((r) => (r.text ?? "").includes("/repeat"))!;
    const names = (help.text ?? "").split("\n").map((l) => l.match(/^\/(\S+)/)?.[1] ?? "").filter((n) => n !== "");
    expect(names).toContain("repeat");
    expect(names).toEqual([...names].sort());
  });
});