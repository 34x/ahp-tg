import { describe, expect, test } from "bun:test";
import { Bot } from "grammy";
import { prepareBot } from "grammy-testing";
import { registerHandlers } from "./bot";
import type { Bridge } from "../bridge";

const OWNER = 42;

/** Recording stand-in for the bridge; only the methods bot.ts calls. */
function makeBridgeStub(ownerId: number) {
  const calls = {
    texts: [] as Array<{ userId: number; chatId: number; text: string }>,
    nonText: [] as number[],
    images: [] as Array<{ userId: number; chatId: number; fileId: string; label: string }>,
    callbacks: [] as Array<{ queryId: string; data: string }>,
    acks: [] as Array<{ chatId: number; messageId: number }>,
  };
  const bridge = {
    bindBot: (_bot: Bot) => {},
    ack: (chatId: number, messageId: number) => {
      calls.acks.push({ chatId, messageId });
    },
    isOwner: (userId: number) => userId === ownerId,
    handleText: async (userId: number, chatId: number, text: string) => {
      calls.texts.push({ userId, chatId, text });
    },
    handleNonText: async (chatId: number) => {
      calls.nonText.push(chatId);
    },
    handleImage: async (userId: number, chatId: number, fileId: string, label: string) => {
      calls.images.push({ userId, chatId, fileId, label });
    },
    handleCallback: async (queryId: string, data: string) => {
      calls.callbacks.push({ queryId, data });
    },
  } as unknown as Bridge;
  return { bridge, calls };
}

function newBotWith(ownerId: number): { bot: Bot; calls: ReturnType<typeof makeBridgeStub>["calls"] } {
  const { bridge, calls } = makeBridgeStub(ownerId);
  const bot = new Bot("test-token");
  registerHandlers(bot, bridge);
  return { bot, calls };
}

describe("tg/bot owner gating", () => {
  test("owner text update reaches bridge.handleText", async () => {
    const { bot, calls } = newBotWith(OWNER);
    const { chats } = await prepareBot(bot);
    const owner = chats.newUser({ id: OWNER, first_name: "Owner" });
    await owner.sendText("hi bridge");
    expect(calls.texts).toEqual([{ userId: OWNER, chatId: owner.id, text: "hi bridge" }]);
  });

  test("non-owner updates are dropped silently", async () => {
    const { bot, calls } = newBotWith(OWNER);
    const { chats } = await prepareBot(bot);
    const stranger = chats.newUser({ id: 999, first_name: "Stranger" });
    await stranger.sendText("intruder");
    expect(calls.texts).toHaveLength(0);
    expect(stranger.replies.all).toHaveLength(0);
  });

  test("photos go to bridge.handleImage; other non-text to handleNonText", async () => {
    const { bot, calls } = newBotWith(OWNER);
    const { chats } = await prepareBot(bot);
    const owner = chats.newUser({ id: OWNER, first_name: "Owner" });
    await owner.sendPhoto("photo-1", { caption: "look" });
    expect(calls.images).toEqual([{ userId: OWNER, chatId: owner.id, fileId: "photo-1", label: "look" }]);
    expect(calls.nonText).toHaveLength(0);

    await owner.sendVoice();
    expect(calls.nonText).toHaveLength(1);
  });
});
