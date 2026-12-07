// Integration: /rename — retitles the ATTACHED session via the
// client-dispatchable `session/titleChanged` action; needs an attachment.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, makeRig, sleep, untilReply, type Rig } from "./rig";

const other = [
  {
    resource: "ahp-session:/other-1",
    provider: "test-agent",
    title: "Refactor auth middleware",
    status: 1,
    createdAt: "2026-01-01T00:00:00Z",
    modifiedAt: "2026-01-01T00:00:00Z",
    workingDirectories: ["/tmp/auth"],
    defaultChat: "ahp-chat:/other-1",
    turns: [],
  },
];

describe("/rename", () => {
  const rig = { current: undefined as unknown as Rig };
  beforeAll(async () => {
    rig.current = await makeRig({ sessions: other, turnReply: () => "done" });
  });
  afterAll(async () => {
    await rig.current.close();
  });

  test("renames the attached session on the host", async () => {
    const r = rig.current;
    await r.owner.sendCommand("new");
    await acceptFolderPicker(r.owner);
    await untilReply(r.owner, (t) => /New session started/.test(t));
    await r.owner.sendCommand("rename", "Fresh Title");
    await untilReply(r.owner, (t) => t.includes("Fresh Title"));
    const hit = r.host.receivedActions.find((a) => a.action?.type === "session/titleChanged");
    expect(hit).toBeDefined();
    expect(hit!.channel).toMatch(/ahp-session:\//);
    expect(hit!.action.title).toBe("Fresh Title");
    // The host's catalog reflects the new title (title sticks).
    await sleep(50);
    expect(r.host.listSessions().some((s) => s.title === "Fresh Title")).toBe(true);
  });

  test("without a title asks for usage", async () => {
    const r = rig.current;
    await r.owner.sendCommand("rename");
    await untilReply(r.owner, (t) => /Usage: \/rename/.test(t));
    expect(r.host.receivedActions.filter((a) => a.action?.type === "session/titleChanged")).toHaveLength(1);
  });

  test("without an attached session refuses", async () => {
    const r = await makeRig({ sessions: other, turnReply: () => "done" });
    try {
      await r.owner.sendCommand("rename", "Some Title");
      await untilReply(r.owner, (t) => /No session attached/.test(t));
      expect(r.host.receivedActions.some((a) => a.action?.type === "session/titleChanged")).toBe(false);
    } finally {
      await r.close();
    }
  });
});
