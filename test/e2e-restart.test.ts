// E2E: the bridge process restarting mid-conversation.
//
// The live failure this covers (2026-11-14, stg journal): a turn was
// dispatched and the service was restarted while the host was still working.
// The new process held no attachment, so the turn's remainder never reached
// Telegram, and the user's next message silently started a brand-new
// session.
//
// Validated design (user decision): the bot cannot know which turn or
// session the user still considers theirs — so it must not re-attach or
// re-show anything silently. It announces what the HOST reports as still
// running, as the same /sessions list, and the user re-attaches explicitly.
// A mid-turn attach lands on a live subscription, so the remainder of the
// interrupted turn arrives through the normal event path.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acceptFolderPicker,
  lastKeyboardReply,
  makeRig,
  untilDispatched,
  untilReply,
  untilTyping,
  type Rig,
} from "./rig";

let rig: Rig;

beforeAll(async () => {
  // No auto-reply: the dispatched turn stays running on the host, exactly
  // like a long task the restart interrupted.
  rig = await makeRig({});
});

afterAll(async () => {
  await rig.close();
});

describe("bridge restart mid-conversation", () => {
  test("active sessions are announced, and re-attaching resumes the interrupted turn", async () => {
    // ── Start a conversation ────────────────────────────────────────────
    // INPUT:  the owner creates a session and sends a message.
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);
    await untilReply(rig.owner, (t) => /New session started/.test(t));
    const session = rig.host.listSessions()[0]!;

    await rig.owner.sendText("ping");
    await untilDispatched(rig.host, "chat/pendingMessageSet", "ping", session.defaultChat);
    expect(rig.host.inFlightTurnId(session.resource)).toBeDefined();

    // ── The bridge restarts ─────────────────────────────────────────────
    // The old process dies with the turn in flight; the host keeps it
    // running (the mock host instance survives the restart, like ahpd).
    rig.owner = await rig.restartBridge();

    // OUTPUT: the bridge does NOT re-attach or re-show anything on its own —
    // it announces ONLY the still-running sessions (same list type as
    // /sessions, filtered to active ones, with a "Show all sessions" escape
    // hatch rather than the full catalog).
    const announce = await lastKeyboardReply(rig.owner);
    expect(announce.text).toContain("The bot restarted");
    const row = announce.buttons.flat().find((b) => b.callbackData === `session:${session.resource}`);
    expect(row).toBeDefined();
    expect(announce.buttons.flat().map((b) => b.callbackData)).toContain("sessions");
    // No other sessions appear in the filtered list, and there is no "new"
    // seed entry — that belongs to the full /sessions list.
    expect(announce.buttons.flat().filter((b) => b.callbackData?.startsWith("session:"))).toHaveLength(1);
    expect(announce.buttons.flat().map((b) => b.text)).not.toContain(expect.stringContaining("new —"));

    // ── The user chooses explicitly ─────────────────────────────────────
    // INPUT:  the owner taps the interrupted session.
    await rig.owner.sendCallbackQuery(row!.callbackData!);
    await untilReply(rig.owner, (t) => t.includes("Attached to:"));

    // OUTPUT: the attachment is live again — the host's activity bit lights
    // the typing indicator, and the remainder of the interrupted turn is
    // delivered through the normal event path.
    await untilTyping(rig);
    await rig.host.completeHeldTurn(session.resource, "pong");
    await untilReply(rig.owner, (t) => t.includes("pong"));

    // And the session was never duplicated: the announcement did not create
    // anything, and the re-attach continued the same session.
    expect(rig.host.sessionCount).toBe(1);
  });
});
