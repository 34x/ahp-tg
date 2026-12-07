// Integration: a host that lists a session in the catalog only after its
// first turn (rc.3 daemon semantics) — the /new flow must still attach,
// greet, and dispatch, with the catalog self-healing at the first message.
//
// The installed 0.14 daemon lists a created session immediately; rc.3 keeps
// it lifecycle "creating" — subscribing fine, carrying a default chat — until
// a turn runs. The bridge may not stall waiting for a catalog identity that
// cannot exist yet: the fallback is the created URI itself.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, makeRig, sleep, untilCondition, untilDispatched, untilReply, type Rig } from "./rig";

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({ deferCatalogUntilFirstTurn: true, turnReply: () => "ok" });
});

afterAll(async () => {
  await rig.close();
});

describe("deferred catalog (rc.3 semantics)", () => {
  test("/new attaches from the fallback identity, before any catalog entry", async () => {
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);
    await untilReply(rig.owner, (t) => /New session started/.test(t));
    // No turn has run yet: the rc.3-style host has not cataloged anything —
    // and the bridge attached anyway instead of stalling.
    expect(rig.host.listSessions()).toHaveLength(0);
    expect(rig.bridge.attachedSession).toMatch(/^ahp-session:\//);
  });

  test("the first message catalogs the session and lands on the attachment", async () => {
    const before = rig.bridge.attachedSession!;
    // Attached pre-catalog (rc.3 semantics), and the refine-on-arrival hook
    // still holds: no catalog event for this uuid yet.
    expect(rig.bridge.attachmentIsPreCatalog).toBe(true);
    await rig.owner.sendText("hello there");
    await untilDispatched(rig.host, "chat/pendingMessageSet", "hello there");
    // The greeting turn is what the rc.3 host cataloged the session from.
    await untilCatalogHas(rig, 1);
    const only = rig.host.listSessions()[0]!;
    expect(only.title).toBe("hello there");
    expect(only.resource).toBe(before);
    // The cataloging `sessionAdded` arrived for our uuid: the refinement has
    // applied and the created identity is no longer authoritative.
    await untilCondition(() => rig.bridge.attachmentIsPreCatalog === false);
  });

  test("the attachment survives: a follow-up lands on the same session", async () => {
    await rig.owner.sendText("follow up");
    await untilDispatched(rig.host, "chat/pendingMessageSet", "follow up");
    expect(rig.bridge.attachedSession).toBe(rig.host.listSessions()[0]!.resource);
  });
});

describe("deferred catalog: the attachment survives any idle stretch", () => {
  // The /new attach happens from a created URI the catalog does not list yet;
  // nothing catalogs the session until a turn runs. No reverify may clear the
  // attachment while the host still knows the session, however long the idle
  // stretch before the first message — the proof is the host answering the
  // session channel, not any wall clock.
  test("an idle stretch before the first message keeps the attachment alive", async () => {
    const idle = await makeRig({ deferCatalogUntilFirstTurn: true, turnReply: () => "ok" });
    try {
      await idle.owner.sendCommand("new");
      await acceptFolderPicker(idle.owner);
      await untilReply(idle.owner, (t) => /New session started/.test(t));
      const attached = idle.bridge.attachedSession!;
      // Far past the 300 ms window, with no turn in between (this is the
      // /model-or-gaps gap that dropped an image in the field).
      await sleep(400);
      await idle.owner.sendText("after the gap");
      await untilDispatched(idle.host, "chat/pendingMessageSet", "after the gap");
      expect(idle.bridge.attachedSession).toBe(attached);
    } finally {
      await idle.close();
    }
  });
});

async function untilCatalogHas(rig: Rig, minCount: number): Promise<void> {
  const deadline = Date.now() + 4000;
  for (;;) {
    if (rig.host.listSessions().length >= minCount) return;
    if (Date.now() > deadline) throw new Error(`catalog never reached ${minCount}`);
    await sleep(20);
  }
}

describe("deferred catalog: a message inside the canonical window", () => {
  // /new lands while the catalog is silent; a message sent DURING the creating
  // window must wait for the flow it belongs to, not spawn a second session.
  test("a late-window message dispatches to the created session, not a new one", async () => {
    const racing = await makeRig({ deferCatalogUntilFirstTurn: true, turnReply: () => "ok" });
    try {
      const before = racing.host.listSessions().length;
      const flow = racing.owner.sendCommand("new");
      await acceptFolderPicker(racing.owner);
      await racing.owner.sendText("mid-window message");
      // The note says the flow finished without a reply gap.
      await untilReply(racing.owner, (t) => /New session started/.test(t));
      const after = racing.host.listSessions();
      expect(after.length).toBe(before + 1);
      const only = after[0]!;
      expect(racing.bridge.attachedSession).toBe(only.resource);
      // The message rode the created session as its cataloging turn.
      await untilDispatched(racing.host, "chat/pendingMessageSet", "mid-window message", only.defaultChat);
    } finally {
      await racing.close();
    }
  });
});
