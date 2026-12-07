// Integration: /sessions list UX — status column, pagination.
//
// Every session row leads with a fixed 2-character status prefix (status
// sits in the same column, one row under another), and long host lists
// paginate (10 rows per page with ◀/▶).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { lastKeyboardReply, makeRig, sleep, type Rig } from "./rig";
import type { Reply } from "grammy-testing";

const bootSessions = Array.from({ length: 12 }, (_, i) => ({
  resource: `ahp-session:/s${i}`,
  provider: "test-agent",
  title: `Session ${String(i).padStart(2, "0")}`,
  status: i % 3 === 0 ? 24 : i % 3 === 1 ? 8 : 1, // input-needed / running / idle
  createdAt: "2026-01-01T00:00:00Z",
  modifiedAt: "2026-01-01T00:00:00Z",
  workingDirectories: [`/tmp/s${i}`],
  defaultChat: `ahp-chat:/s${i}`,
  turns: [],
}));

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({ sessions: bootSessions, turnReply: () => "done" });
});

afterAll(async () => {
  await rig.close();
});

function sessionRows(reply: Reply): string[] {
  // Session rows: anything that is not the "new" entry or a pagination row.
  return reply.buttons
    .flat()
    .map((b) => b.text)
    .filter((t) => /Session \d\d/.test(t));
}

describe("/sessions status column", () => {
  test("every row starts with a fixed-width status prefix", async () => {
    await rig.owner.sendCommand("sessions");
    const reply = await lastKeyboardReply(rig.owner);
    const rows = sessionRows(reply);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      // 2 characters: one status glyph + one space, then the title.
      expect(row.slice(0, 2)).toMatch(/^[·⏸⚙] $/);
    }
    // The states differ: the list must show at least two glyphs.
    expect(new Set(rows.map((r) => r.slice(0, 1))).size).toBeGreaterThanOrEqual(2);
  });
});

describe("/sessions pagination", () => {
  test("10 rows per page, next shows the rest, back returns", async () => {
    await rig.owner.sendCommand("sessions");
    const page1 = await lastKeyboardReply(rig.owner);
    expect(sessionRows(page1)).toHaveLength(10);
    // A pager row is present and names the page.
    const next = page1.buttons.flat().find((b) => b.callbackData?.startsWith("sp:next"));
    expect(next).toBeDefined();
    expect(page1.buttons.flat().some((b) => /1\/2/.test(b.text))).toBe(true);
    await sleep(50);
    await rig.owner.sendCallbackQuery(next!.callbackData!);
    const page2 = await lastKeyboardReply(rig.owner);
    expect(sessionRows(page2)).toHaveLength(2);
    expect(page2.buttons.flat().some((b) => /2\/2/.test(b.text))).toBe(true);
    const prev = page2.buttons.flat().find((b) => b.callbackData?.startsWith("sp:prev"));
    expect(prev).toBeDefined();
    await sleep(50);
    await rig.owner.sendCallbackQuery(prev!.callbackData!);
    const back = await lastKeyboardReply(rig.owner);
    expect(sessionRows(back)).toHaveLength(10);
  });
});
