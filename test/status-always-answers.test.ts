// Integration: /status is ALWAYS actionable while the bot runs (spec §4).
// Unlike every other command it is exempt from the §8 host-offline gate and
// never depends on a healthy catalog: the bridge's own state (the attachment)
// answers first, the host catalog refines the answer second. Every view
// opens with the same status header (the message must read as a /status
// answer whatever the state), which carries the host connection. Unattached,
// the session list is THE /sessions selector — the same sendSessionList
// rendering, never an invented text list.

import { afterAll, describe, expect, test } from "bun:test";
import { lastKeyboardReply, makeRig, untilDisconnected, untilReply } from "./rig";
import type { Rig, RigOptions } from "./rig";

const rigs: Rig[] = [];
async function scenario(opts: RigOptions = {}): Promise<Rig> {
  const rig = await makeRig(opts);
  rigs.push(rig);
  return rig;
}

afterAll(async () => {
  await Promise.all(rigs.map((r) => r.close()));
});

describe("/status always answers", () => {
  test("with no attachment while the host is offline", async () => {
    const rig = await scenario({ turnReply: () => "done" });
    await rig.killHost();
    await untilDisconnected(rig.mhc);
    await rig.owner.sendCommand("status");
    // Still a STATUS: the header (which carries the connection state) plus
    // the bridge's own state — never a bare refusal, never a fake session
    // list (the host is unreachable; there is nothing to list).
    await untilReply(rig.owner, (t) => /no session attached/i.test(t));
    const reply = rig.owner.replies.all.at(-1)!;
    expect(reply.text).toMatch(/^<b>Status<\/b>/);
    expect(reply.text).toMatch(/❌/);
    expect(reply.text).toMatch(/offline/i);
    expect(reply.text).toMatch(/\/sessions/i);
  });

  test("with no attachment while the host is up: THE /sessions selector", async () => {
    const rig = await scenario({
      turnReply: () => "done",
      sessions: [{
        resource: "ahp-session:/busy-1",
        provider: "test-agent",
        title: "Long background job",
        status: 8, // InProgress
        createdAt: "2026-01-01T00:00:00Z",
        modifiedAt: "2026-01-01T00:00:00Z",
        workingDirectories: ["/tmp/job"],
        defaultChat: "ahp-chat:/busy-1",
        turns: [],
      }],
    });
    await rig.owner.sendCommand("status");
    // §4: unattached, the status's session part IS the /sessions selector —
    // same rendering (status glyph, tap-to-attach, ⏹ stop on busy rows),
    // header on top. No invented list.
    const reply = await lastKeyboardReply(rig.owner);
    expect(reply.text).toMatch(/^<b>Status<\/b>/);
    expect(reply.text).toMatch(/host: ✅ <code>connected<\/code>/);
    expect(reply.text).toMatch(/no session attached/i);
    expect(reply.buttons.some((b) => /Long background job/.test(b.text))).toBe(true);
    expect(reply.buttons.some((b) => b.text === "⏹ stop")).toBe(true);
  });

  test("with an attachment while the host is offline: identity survives", async () => {
    const rig = await scenario({ turnReply: () => "done" });
    // First contact creates and attaches a session; then the host dies. The
    // attachment is bridge state and outlives it: /status must still say
    // WHICH session this chat is attached to, not just "offline".
    await rig.owner.sendText("attach please");
    await untilReply(rig.owner, (t) => /New session started/i.test(t));
    const attached = rig.bridge.attachedSession;
    expect(attached).not.toBeNull();

    await rig.killHost();
    await untilDisconnected(rig.mhc);
    await rig.owner.sendCommand("status");
    await untilReply(rig.owner, (t) => /offline/i.test(t));
    const reply = rig.owner.replies.all.at(-1)!;
    expect(reply.text).toMatch(/^<b>Status<\/b>/);
    expect(reply.text).toMatch(/❌/);
    expect(reply.text).toMatch(/session: /);
    expect(reply.text).toContain(attached ?? "never");
  });

  test("with a failing catalog while the host is up: degraded, not crashed", async () => {
    const rig = await scenario({ turnReply: () => "done" });
    await rig.owner.sendText("attach please");
    await untilReply(rig.owner, (t) => /New session started/i.test(t));
    const attached = rig.bridge.attachedSession;

    // The catalog request fails (a real host can error or stall it): /status
    // must still answer with what the bridge knows — the attachment — and
    // say the live state is unavailable, instead of the generic ⚠️ error.
    rig.host.failListSessions("catalog is down");
    await rig.owner.sendCommand("status");
    await untilReply(rig.owner, (t) => /catalog/i.test(t));
    const reply = rig.owner.replies.all.at(-1)!;
    expect(reply.text).toMatch(/^<b>Status<\/b>/);
    expect(reply.text).toMatch(/session: /);
    expect(reply.text).toContain(attached ?? "never");
    expect(reply.text).not.toMatch(/Something went wrong talking to the agent host/i);
  });
});
