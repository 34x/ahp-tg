// E2E: the ping/pong round trip, narrated as the user lives it.
//
// Everything between the far ends is real and in-process:
//   [grammy-testing user] → real grammy bot → real Bridge → real AHP client
//     → InMemoryTransport → MockAhpHost (standing in for ahpd)
//
// The host is scripted (any message gets the answer "pong"), everything
// else the test touches is production code. See e2e.md for the philosophy.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, makeRig, untilDispatched, untilReply, type Rig } from "./rig";

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({
    // The "agent": whatever session is asked, it answers "pong".
    turnReply: () => "pong",
  });
});

afterAll(async () => {
  await rig.close();
});

describe("ping/pong: start a session and talk to it", () => {
  test("owner starts a new session, sends 'ping', and sees 'pong' in Telegram", async () => {
    // ── Start a session ────────────────────────────────────────────────
    // INPUT:  the owner asks for a new session.
    await rig.owner.sendCommand("new");

    // OUTPUT: Telegram shows a folder picker; the owner accepts the default.
    await acceptFolderPicker(rig.owner);

    // OUTPUT: the session is up — Telegram confirms it, and the host
    // actually holds one new session.
    await untilReply(rig.owner, (t) => /New session started/.test(t));
    expect(rig.host.listSessions()).toHaveLength(1);

    // ── Talk to it ─────────────────────────────────────────────────────
    // INPUT:  the owner says "ping".
    await rig.owner.sendText("ping");

    // The words crossed the whole bridge: the AHP host received the turn
    // message on the attached session's chat.
    const session = rig.host.listSessions()[0]!;
    await untilDispatched(rig.host, "chat/pendingMessageSet", "ping", session.defaultChat);

    // OUTPUT: the agent's answer came all the way back — the owner sees
    // "pong" as the last message in Telegram.
    await untilReply(rig.owner, (t) => t.includes("pong"));
    const last = rig.owner.replies.lastOrThrow();
    expect(last.text).toContain("pong");
  });
});
