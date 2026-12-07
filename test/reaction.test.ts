// Integration: the 🤔 receipt ack. Every update that survives owner-gating
// gets a thinking-face reaction on the *incoming* message, so the owner sees
// "received" without waiting for the turn's reply. Lingering by design: the
// ack is never removed or replaced (docs/pitfalls.md "Receipt ack").

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { makeRig, untilReply, OWNER_ID, type Rig } from "./rig";
import type { Message } from "@grammyjs/types";

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({ turnReply: (text) => `Canned answer to: ${text}` });
});

afterAll(async () => {
  await rig.close();
});

/** setMessageReaction calls captured so far, in call order. */
function reactionCalls(): Array<{ chatId: number; messageId: number; emoji: string }> {
  return rig.chats.outgoing.requests
    .filter((r) => r.method === "setMessageReaction")
    .map((r) => {
      const p = r.payload as { chat_id: number; message_id: number; reaction: Array<{ emoji?: string }> };
      return { chatId: p.chat_id, messageId: p.message_id, emoji: p.reaction[0]?.emoji ?? "" };
    });
}

describe("receipt ack", () => {
  test("a text message gets 🤔 on the incoming message itself", async () => {
    rig.chats.outgoing.clear();
    const sent: Message = await rig.owner.sendText("ack me");
    // Any reply will do: the first turn of a fresh rig answers with
    // session-creation text; we only need the outgoing calls flushed.
    await untilReply(rig.owner, () => true);

    const calls = reactionCalls();
    expect(calls).toContainEqual({
      chatId: sent.chat.id,
      messageId: sent.message_id,
      emoji: "🤔",
    });
  });

  test("a command gets 🤔 too", async () => {
    rig.chats.outgoing.clear();
    const sent: Message = await rig.owner.sendText("/status");

    expect(reactionCalls().some((c) => c.messageId === sent.message_id && c.emoji === "🤔")).toBe(true);
  });

  test("a photo gets 🤔", async () => {
    rig.chats.outgoing.clear();
    const sent: Message = await rig.owner.sendPhoto();

    expect(reactionCalls().some((c) => c.messageId === sent.message_id && c.emoji === "🤔")).toBe(true);
  });

  test("a non-owner's message is dropped without a reaction", async () => {
    const stranger = rig.chats.newUser({ id: 999, first_name: "Stranger" });
    rig.chats.newPrivateChat(stranger);
    rig.chats.outgoing.clear();
    const sent: Message = await stranger.sendText("hello?");

    expect(reactionCalls().some((c) => c.messageId === sent.message_id)).toBe(false);
  });

  test("a chat that forbids reactions still completes the turn", async () => {
    rig.chats.outgoing.failNext("setMessageReaction", {
      code: 400,
      description: "Not enough rights to change reactions",
    });
    await rig.owner.sendText("no reactions here");
    await untilReply(rig.owner, (t) => t.includes("no reactions here"));
  });
});