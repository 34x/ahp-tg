// Integration: real grammy bot (driven in-process by grammy-testing) + real
// Bridge + real MultiHostClient against MockAhpHost (the one owned seam).
//
// Spec v0.1.0 §9 scenario "first contact" + owner gating.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, makeRig, OWNER_ID, untilDispatched, untilReply, type Rig } from "./rig";
import type { User } from "grammy-testing";

let rig: Rig;

beforeAll(async () => {
  // No canned turn reply: this file watches what the host *receives*, not what
  // it sends back.
  rig = await makeRig();
});

afterAll(async () => {
  await rig.close();
});

describe("owner gating", () => {
  test("messages from non-owners are ignored", async () => {
    const stranger = rig.chats.newUser({ id: 999, first_name: "Stranger" });
    await stranger.sendText("hello from a stranger");
    expect(stranger.replies.all).toHaveLength(0);
    expect(rig.host.listSessions().length).toBe(0);
  });

  test("non-text messages (other than photos) get the 'text only' notice, nothing to the host", async () => {
    await rig.owner.sendVoice();
    await untilReply(rig.owner, (t) => /text only/i.test(t));
    expect(rig.host.receivedActions).toHaveLength(0);
  });
});

describe("first contact", () => {
  test("plain message from the owner creates a session, attaches it, and sends a note", async () => {
    await rig.owner.sendText("hello there");
    await untilReply(rig.owner, (t) => /session/i.test(t));

    const sessions = rig.host.listSessions();
    expect(sessions.length).toBe(1);
    const created = sessions[0]!;
    expect(created.resource).toMatch(/^ahp-session:\//);

    // Attached now: a follow-up is dispatched to the session's default chat.
    await rig.owner.sendText("second message");
    await untilDispatched(rig.host, "chat/pendingMessageSet", "second message");

    const dispatched = rig.host.receivedActions.find(
      (a) => a.action?.type === "chat/pendingMessageSet",
    )!;
    expect(dispatched.channel).toBe(created.defaultChat);
    expect(dispatched.action?.message?.text).toBe("second message");
  });
});

describe("concurrent first contacts", () => {
  test("two simultaneous /new from different chats attach each to its OWN session", async () => {
    // The core correlation hazard: two creators in flight at once. Each must
    // resolve its own session via its own client-chosen URI (spec §6), never
    // someone else's broadcast. grammy-testing routes replies by user id, so
    // the second creator needs a distinct id.
    const ownerB = rig.chats.newUser({ id: 43, first_name: "Owner-B" });
    rig.bridge.setOwnerIds([OWNER_ID, 43]);
    const before = rig.host.listSessions().length;
    const a = rig.owner.sendCommand("new");
    const b = ownerB.sendCommand("new");
    await Promise.all([a, b]);
    // /new now stops at the folder picker; accept it for both creators.
    await acceptFolderPicker(rig.owner);
    await acceptFolderPicker(ownerB);
    await Promise.all([a, b]);

    const sessions = rig.host.listSessions();
    expect(sessions.length).toBe(before + 2);
    // Both creations produced distinct, attachable sessions…
    const newSessions = sessions.slice(before);
    expect(new Set(newSessions.map((s) => s.resource)).size).toBe(2);
    for (const s of newSessions) expect(s.defaultChat).toBeTruthy();
    // …and each caller saw the session IT created (its own uuid in the note).
    await untilReply(rig.owner, (t) => /New session started/.test(t));
    await untilReply(ownerB, (t) => /New session started/.test(t));
    const aNote = rig.owner.replies.all.findLast((r) => /New session started/.test(r.text ?? ""))!.text!;
    const bNote = ownerB.replies.all.findLast((r) => /New session started/.test(r.text ?? ""))!.text!;
    expect(aNote).not.toBe(bNote);
    // The final attachment is the last-created session, and dispatches land
    // on its chat — not the other one's.
    const attached = rig.host.listSessions().find((s) => s.resource === rig.bridge.attachedSession)!;
    await rig.owner.sendText("ping");
    await untilDispatched(rig.host, "chat/pendingMessageSet", "ping", attached.defaultChat);
  });
});
