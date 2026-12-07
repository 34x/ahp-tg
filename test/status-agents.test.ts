// Integration: /status lists the agents the host's root catalog advertises
// (spec §4) — provider id, display name, model count — and marks the one the
// attached session runs. The list is catalog data, never bridge memory: with
// the host offline the block disappears instead of going stale.

import { afterAll, describe, expect, test } from "bun:test";
import { lastKeyboardReply, makeRig, untilDisconnected, untilReply } from "./rig";
import type { Rig, RigOptions } from "./rig";

const agents = [
  {
    provider: "test-agent",
    displayName: "Test Agent",
    description: "mock",
    models: [{ id: "test-model", name: "Test Model", provider: "test-agent" }],
  },
  {
    provider: "other-agent",
    displayName: "Other Agent",
    description: "mock",
    models: [],
  },
];

const rigs: Rig[] = [];
async function scenario(opts: RigOptions = {}): Promise<Rig> {
  const rig = await makeRig({ turnReply: () => "done", ...opts });
  rigs.push(rig);
  return rig;
}

afterAll(async () => {
  await Promise.all(rigs.map((r) => r.close()));
});

describe("/status lists available agents", () => {
  test("every agent in the catalog, the attached one marked", async () => {
    const rig = await scenario({ agents });
    // INPUT: first contact — the host creates the session with its default
    // agent, the first one its catalog advertises.
    await rig.owner.sendText("hello");
    await untilReply(rig.owner, (t) => /New session started/i.test(t));

    // INPUT: /status. OUTPUT: the session block plus the agents catalog.
    const before = rig.owner.replies.all.length;
    await rig.owner.sendCommand("status");
    await untilReply(rig.owner, (t) => /agents:/i.test(t), 4000, before);
    const reply = rig.owner.replies.all.at(-1)!;
    expect(reply.text).toMatch(/state: <code>idle<\/code>/);
    // Both agents, by provider id (what `agent:` and /new's callbacks carry)
    // and display name; the model count tells an unprobed agent from a
    // loaded one (pitfalls: ACP models appear only after a session has run).
    expect(reply.text).toMatch(/<code>test-agent<\/code> Test Agent · 1 model ← here/);
    expect(reply.text).toMatch(/<code>other-agent<\/code> Other Agent · no models yet/);
  });

  test("unattached: the selector lead still carries the catalog", async () => {
    const rig = await scenario({
      agents,
      sessions: [{
        resource: "ahp-session:/idle-1",
        provider: "test-agent",
        title: "Idle session",
        status: 1, // Idle
        createdAt: "2026-01-01T00:00:00Z",
        modifiedAt: "2026-01-01T00:00:00Z",
        workingDirectories: ["/tmp/idle"],
        defaultChat: "ahp-chat:/idle-1",
        turns: [],
      }],
    });
    await rig.owner.sendCommand("status");
    // The sessions part IS the /sessions selector; the catalog rides above it.
    const reply = await lastKeyboardReply(rig.owner);
    expect(reply.text).toMatch(/no session attached/i);
    expect(reply.text).toMatch(/<code>test-agent<\/code> Test Agent · 1 model/);
    expect(reply.text).not.toMatch(/← here/);
    expect(reply.buttons.some((b) => /Idle session/.test(b.text))).toBe(true);
  });

  test("with the host offline, no agents block (nothing to report)", async () => {
    const rig = await scenario({ agents });
    await rig.owner.sendText("hello");
    await untilReply(rig.owner, (t) => /New session started/i.test(t));

    await rig.killHost();
    await untilDisconnected(rig.mhc);
    const before = rig.owner.replies.all.length;
    await rig.owner.sendCommand("status");
    // The degraded view still answers, from bridge state only.
    await untilReply(rig.owner, (t) => /offline/i.test(t), 4000, before);
    const reply = rig.owner.replies.all.at(-1)!;
    expect(reply.text).toMatch(/session: /);
    expect(reply.text).not.toMatch(/agents:/i);
  });
});
