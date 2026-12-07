// Integration: structured elicitations (spec §5 input handling).
// The host pauses a turn on chat/inputRequested; the bot renders Telegram
// buttons; a tap submits chat/inputAnswerChanged + chat/inputCompleted.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { lastKeyboardReply, makeRig, sleep, untilDispatched, untilHostStatus, untilReply, type Rig } from "./rig";
import { SessionStatus } from "@microsoft/agent-host-protocol";

const REQUEST_ID = "req-allow-deny";
const QUESTION_ID = "q-trust";

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({
    turnReply: (t) => `ok: ${t}`,
    inputRequest: { requestId: REQUEST_ID, questionId: QUESTION_ID, message: "Trust this folder?" },
  });
});

afterAll(async () => {
  await rig.close();
});

describe("input requests", () => {
  test("an elicitation renders Allow/Deny buttons and Accept continues the turn", async () => {
    await rig.owner.sendText("kick off");
    await untilReply(rig.owner, (t) => /session/i.test(t));
    await rig.owner.sendText("hello");
    await untilHostStatus(rig.host, rig.host.listSessions()[0]!.resource, SessionStatus.InProgress);
    await untilReply(rig.owner, (t) => /Trust this folder\?/.test(t));

    const keyboard = await lastKeyboardReply(rig.owner);
    const labels = keyboard.buttons.flat().map((b) => b.text);
    expect(labels).toContain("Allow");
    expect(labels).toContain("Deny");
    expect(labels).toContain("Deny request");

    await keyboard.clickButton("Allow");
    await untilDispatched(rig.host, "chat/inputCompleted", undefined as never).catch(() => {});
    const completed = rig.host.receivedActions.find((d) => d.action?.type === "chat/inputCompleted")!;
    expect(completed.action.response).toBe("accept");
    expect(completed.action.requestId).toBe(REQUEST_ID);
    const answered = rig.host.receivedActions.find((d) => d.action?.type === "chat/inputAnswerChanged")!;
    expect(answered.action.answer.value).toEqual({ kind: "boolean", value: true });
    await untilReply(rig.owner, (t) => t === "ok: hello");
  });

  test("a fresh turn's Deny request declines: the host ends the turn in error", async () => {
    await rig.owner.sendText("again");
    await untilReply(rig.owner, (t) => /Trust this folder\?/.test(t), 4000, 1);
    const keyboard = await lastKeyboardReply(rig.owner);
    await keyboard.clickButton("Deny request");
    const completed = rig.host.receivedActions.filter(
      (d) => d.action?.type === "chat/inputCompleted",
    ).at(-1)!;
    expect(completed.action.response).toBe("decline");
    await untilReply(rig.owner, (t) => /⚠️.*[Dd]eclined/.test(t));
  });
});

describe("folder-trust asks (server→client request)", () => {
  test("vscode/requestWorkspaceTrust renders Allow/Deny and Allow continues the turn", async () => {
    const rig = await makeRig({ turnReply: (t) => `ok: ${t}`, trustAsk: true });
    try {
      await rig.owner.sendText("kick off");
      await untilReply(rig.owner, (t) => /session/i.test(t));
      await rig.owner.sendText("hello");
      await untilReply(rig.owner, (t) => /wants to work in/.test(t));
      const keyboard = await lastKeyboardReply(rig.owner);
      expect(keyboard.buttons.flat().map((b) => b.text)).toContain("Allow");

      await keyboard.clickButton("Allow");
      await untilReply(rig.owner, (t) => t === "ok: hello");
      // The trust dialog is confirmed with a handshake reaction, no message.
      expect(rig.reactions).toContain("🤝");
    } finally {
      await rig.close();
    }
  });

  test("Deny refuses the turn with the host's error text", async () => {
    const rig = await makeRig({ turnReply: (t) => `ok: ${t}`, trustAsk: true });
    try {
      await rig.owner.sendText("kick off");
      await untilReply(rig.owner, (t) => /session/i.test(t));
      await rig.owner.sendText("hello");
      await untilReply(rig.owner, (t) => /wants to work in/.test(t));
      const keyboard = await lastKeyboardReply(rig.owner);
      await keyboard.clickButton("Deny");
      await untilReply(rig.owner, (t) => /⚠️.*not a folder this host trusts/.test(t));
    } finally {
      await rig.close();
    }
  });
});

describe("folder-trust refusals (client pushes workspaceTrust)", () => {
  test("untrusted folder: dialog before dispatch, held message auto-sent after Allow", async () => {
    const rig = await makeRig({ turnReply: (t) => `ok: ${t}`, trustRefuse: true });
    try {
      await rig.owner.sendText("kick off");
      await untilReply(rig.owner, (t) => /session/i.test(t));
      // First message is held and the dialog appears — nothing dispatched.
      await rig.owner.sendText("hello");
      await untilReply(rig.owner, (t) => /Trust this folder/.test(t));
      expect(rig.host.receivedActions.some((d) => d.action?.type === "chat/pendingMessageSet" && d.action?.message?.text === "hello")).toBe(false);
      expect(rig.host.receivedActions.some((d) => d.action?.type === "root/configChanged")).toBe(false);

      // Allow: workspaceTrust pushed, held message flows without "send again".
      const keyboard = await lastKeyboardReply(rig.owner);
      await keyboard.clickButton("Allow");
      await untilDispatched(rig.host, "root/configChanged", undefined as never).catch(() => {});
      const push = rig.host.receivedActions.find((d) => d.action?.type === "root/configChanged")!;
      expect(push.action.config.workspaceTrust.trustedUris).toContain(rig.host.listSessions()[0]!.workingDirectories[0]);
      // Success is confirmed by a 🤝 reaction on the dialog message, not a
      // new chat message; the held message still flows.
      await untilReply(rig.owner, (t) => t === "ok: hello");
      expect(rig.host.receivedActions.some((d) => d.action?.type === "chat/pendingMessageSet" && d.action?.message?.text === "hello")).toBe(true);
    } finally {
      await rig.close();
    }
  });

  test("Deny on the gate refuses without pushing trust; the message stays held", async () => {
    const rig = await makeRig({ turnReply: (t) => `ok: ${t}`, trustRefuse: true });
    try {
      await rig.owner.sendText("kick off");
      await untilReply(rig.owner, (t) => /session/i.test(t));
      await rig.owner.sendText("hello");
      await untilReply(rig.owner, (t) => /Trust this folder/.test(t));
      const keyboard = await lastKeyboardReply(rig.owner);
      await keyboard.clickButton("Deny");
      // Deny is answered via the callback query (no chat message); the
      // observable outcome: no trust push, no dispatch, gate still up.
      await sleep(50);
      // No trust push, no dispatch: the held message is dropped (Deny ends
      // this offer), and the gate stays up for the next message.
      expect(rig.host.receivedActions.some((d) => d.action?.type === "root/configChanged")).toBe(false);
      expect(rig.host.receivedActions.some((d) => d.action?.type === "chat/pendingMessageSet" && d.action?.message?.text === "hello")).toBe(false);
      // The gate stays up: another message is held again, not dispatched.
      await rig.owner.sendText("again");
      await untilReply(rig.owner, (t) => /Trust this folder/.test(t));
      expect(rig.host.receivedActions.some((d) => d.action?.type === "chat/pendingMessageSet" && d.action?.message?.text === "again")).toBe(false);
    } finally {
      await rig.close();
    }
  });
});
