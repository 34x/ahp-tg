// Integration: the /new and /folder pickers — agent choice survives the
// folder keyboard, browse works against a `file:` URI workdir, long listings
// page, and stale keyboards stop acting (spec §4/§5, pitfalls.md:217).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { makeRig, OWNER_ID, sleep, untilReply, type Rig } from "./rig";

const dirs = Array.from({ length: 25 }, (_, i) => ({
  name: `d${String(i + 1).padStart(2, "0")}`,
  type: "directory" as const,
}));

type Btn = { text: string; callbackData?: string };

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({
    agents: [
      { provider: "agent-a", displayName: "Agent A", description: "first", models: [{ id: "m1", name: "M1", provider: "agent-a" }] },
      { provider: "agent-b", displayName: "Agent B", description: "second", models: [{ id: "m2", name: "M2", provider: "agent-b" }] },
    ],
    sessions: [
      {
        resource: "ahp-session:/uri-1",
        provider: "agent-a",
        title: "Uri session",
        status: 1,
        createdAt: "2026-01-01T00:00:00Z",
        modifiedAt: "2026-01-01T00:00:00Z",
        // ahpd reports working directories as file: URIs (catalogue.ts uriOf).
        workingDirectories: ["file:///tmp/uri-dir"],
        defaultChat: "ahp-chat:/uri-1",
        turns: [],
      },
    ],
    listing: [...dirs, { name: "notes.txt", type: "file" }],
  });
});

afterAll(async () => {
  await rig.close();
});

/** The most recent keyboard reply whose text matches, as its button list. */
async function matchingKeyboard(
  user: ReturnType<Rig["chats"]["newUser"]>,
  matches: (t: string) => boolean,
  timeoutMs = 4000,
): Promise<Btn[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const withButtons = user.replies.all.filter(
      (r: { text?: string; buttons: Btn[] }) => r.buttons.length > 0 && matches(r.text ?? ""),
    );
    if (withButtons.length > 0) {
      return withButtons[withButtons.length - 1]!.buttons;
    }
    if (Date.now() > deadline) throw new Error(`no matching keyboard reply for ${matches}`);
    await sleep(5);
  }
}

describe("multi-agent /new", () => {
  test("the picked agent survives the folder picker", async () => {
    await rig.owner.sendCommand("new");
    const agentPicker = await matchingKeyboard(rig.owner, (t) => /Pick an agent/.test(t));
    const agentB = agentPicker.find((b) => b.text === "Agent B")!;
    await rig.owner.sendCallbackQuery(agentB.callbackData!);

    const picker = await matchingKeyboard(rig.owner, (t) => /which folder/.test(t));
    const fallback = picker.find((b) => b.callbackData?.startsWith("fdef:"))!;
    await rig.owner.sendCallbackQuery(fallback.callbackData!);

    await untilReply(rig.owner, (t) => /New session started/.test(t));
    expect(rig.host.lastCreateSessionParams?.provider).toBe("agent-b");
    expect(rig.host.lastCreateSessionParams?.workingDirectories).toBeUndefined();
  });

  test("/folder runs the same flow as /new", async () => {
    await rig.owner.sendCommand("folder");
    const agentPicker = await matchingKeyboard(rig.owner, (t) => /Pick an agent/.test(t));
    const agentA = agentPicker.find((b) => b.text === "Agent A")!;
    await rig.owner.sendCallbackQuery(agentA.callbackData!);

    const picker = await matchingKeyboard(rig.owner, (t) => /which folder/.test(t));
    const fallback = picker.find((b) => b.callbackData?.startsWith("fdef:"))!;
    await rig.owner.sendCallbackQuery(fallback.callbackData!);

    await untilReply(rig.owner, (t) => /New session started/.test(t));
    expect(rig.host.lastCreateSessionParams?.provider).toBe("agent-a");
  });
});

describe("folder browser", () => {
  test("browse lists a file: URI workdir once (no double scheme)", async () => {
    // Attach to the session whose workdir is a file: URI.
    await rig.owner.sendCommand("sessions");
    const sessions = await matchingKeyboard(rig.owner, (t) => /Pick a session/.test(t));
    const entry = sessions.find((b) => /Uri session/.test(b.text))!;
    await rig.owner.sendCallbackQuery(entry.callbackData!);
    await untilReply(rig.owner, (t) => /Uri session/.test(t) && !/Pick a session/.test(t));

    await rig.owner.sendCommand("new");
    const agentPicker = await matchingKeyboard(rig.owner, (t) => /Pick an agent/.test(t));
    const agentA = agentPicker.find((b) => b.text === "Agent A")!;
    await rig.owner.sendCallbackQuery(agentA.callbackData!);

    const picker = await matchingKeyboard(rig.owner, (t) => /which folder/.test(t));
    expect(picker.some((b) => /Use current/.test(b.text))).toBe(true);
    const browse = picker.find((b) => b.callbackData?.startsWith("fbrowse:"))!;
    await rig.owner.sendCallbackQuery(browse.callbackData!);

    await untilReply(rig.owner, (t) => /📁/.test(t));
    expect(rig.host.lastListedUri).toBe("file:///tmp/uri-dir");
  });

  test("Up navigates to the parent and every callback_data stays under 64 bytes", async () => {
    const browser = await matchingKeyboard(rig.owner, (t) => /uri-dir/.test(t));
    for (const b of browser) {
      expect(b.callbackData!.length).toBeLessThan(64);
    }
    const up = browser.find((b) => b.callbackData?.startsWith("fup:"))!;
    await rig.owner.sendCallbackQuery(up.callbackData!);
    await untilReply(rig.owner, (t) => /file:\/\/\/tmp\n/.test(t));
    expect(rig.host.lastListedUri).toBe("file:///tmp");
  });

  test("listings longer than 20 directories page with Next/Prev", async () => {
    const browser = await matchingKeyboard(rig.owner, (t) => /file:\/\/\/tmp\n/.test(t));
    const d01 = browser.find((b) => b.text === "📁 d01")!;
    await rig.owner.sendCallbackQuery(d01.callbackData!);
    const page1 = await matchingKeyboard(rig.owner, (t) => /Page 1\/2/.test(t));
    expect(page1.some((b) => b.text === "📁 d01")).toBe(true);
    expect(page1.some((b) => b.text === "📁 d21")).toBe(false);
    const next = page1.find((b) => b.text.includes("Next"))!;
    await rig.owner.sendCallbackQuery(next.callbackData!);
    const page2 = await matchingKeyboard(rig.owner, (t) => /Page 2\/2/.test(t));
    expect(page2.some((b) => b.text === "📁 d21")).toBe(true);
    expect(page2.some((b) => b.text === "📁 d01")).toBe(false);
    const prev = page2.find((b) => b.text.includes("Prev"))!;
    await rig.owner.sendCallbackQuery(prev.callbackData!);
    await matchingKeyboard(rig.owner, (t) => /Page 1\/2/.test(t));
  });

  test("a re-rendered browser invalidates this chat's old keyboard", async () => {
    // Start a fresh picker flow, render a browser, then navigate: the first
    // browser's keys are pruned on the re-render.
    await rig.owner.sendCommand("new");
    const agentPicker = await matchingKeyboard(rig.owner, (t) => /Pick an agent/.test(t));
    const agentA = agentPicker.find((b) => b.text === "Agent A")!;
    await rig.owner.sendCallbackQuery(agentA.callbackData!);
    const picker = await matchingKeyboard(rig.owner, (t) => /which folder/.test(t));
    const browse = picker.find((b) => b.callbackData?.startsWith("fbrowse:"))!;
    await rig.owner.sendCallbackQuery(browse.callbackData!);
    const first = await matchingKeyboard(rig.owner, (t) => /uri-dir/.test(t));
    const oldPick = first.find((b) => b.callbackData?.startsWith("fpick:"))!;
    const sessionsBefore = rig.host.sessionCount;

    const second = await matchingKeyboard(rig.owner, (t) => /uri-dir/.test(t));
    const up = second.find((b) => b.callbackData?.startsWith("fup:"))!;
    await rig.owner.sendCallbackQuery(up.callbackData!);
    await untilReply(rig.owner, (t) => /file:\/\/\/tmp\n/.test(t));
    const repliesBefore = rig.owner.replies.all.length;

    // The old "Use here" key no longer resolves: nothing is created, nothing sent.
    await rig.owner.sendCallbackQuery(oldPick.callbackData!);
    await sleep(100);
    expect(rig.host.sessionCount).toBe(sessionsBefore);
    expect(rig.owner.replies.all.length).toBe(repliesBefore);
    expect(OWNER_ID).toBe(42);
  });
});
