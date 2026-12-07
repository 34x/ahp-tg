// Integration: update ordering (spec v0.1.0 §9).
//
// grammy-testing gives each user their own inbox but the bot receives updates
// in submission order. We dispatch two texts back-to-back and require the host
// to see them in the same order; the FIFO invariant (ticket 002) makes that a
// real end-to-end guarantee.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { makeRig, untilDispatched, untilReply, OWNER_ID, type Rig } from "./rig";

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({ turnReply: () => "ok" });
});

afterAll(async () => {
  await rig.close();
});

describe("update ordering", () => {
  test("two rapid owner updates are processed in arrival order", async () => {
    // Two "client instances": distinct chats behind the same owner id.
    // Pre-attach a session so both rapid messages hit the same chat.
    const clientA = rig.chats.newUser({ id: OWNER_ID, first_name: "A" });
    await clientA.sendText("setup");
    await untilReply(clientA, (t) => /session/i.test(t));
    const clientB = rig.chats.newUser({ id: OWNER_ID, first_name: "B" });

    // Fire both without awaiting; dispatch order = arrival order.
    const a = clientA.sendText("first");
    const b = clientB.sendText("second");
    await Promise.all([a, b]);

    const dispatched = rig.host.receivedActions
      .filter((x) => x.action?.type === "chat/pendingMessageSet")
      .map((x) => x.action?.message?.text);
    expect(dispatched).toEqual(["first", "second"]);
  });
});

describe("ordering under an in-flight operation", () => {
  test("a message sent while /new is creating is queued, not dropped (spec §4)", async () => {
    // First contact is slow (createSession takes 150 ms). The second text
    // must wait its turn and then be dispatched to the attached session.
    const rig = await makeRig({ turnReply: (t) => `echo: ${t}`, createSessionDelayMs: 150 });
    try {
      const a = rig.owner.sendText("kick off");
      const b = rig.owner.sendText("hello");
      await Promise.all([a, b]);

      await untilReply(rig.owner, (t) => /New session started/i.test(t));
      await untilDispatched(rig.host, "chat/pendingMessageSet", "hello");
    } finally {
      await rig.close();
    }
  });
});
