// Telegram side: owner-gating middleware, command registry, update routing.

import type { Bot } from "grammy";
import type { Bridge } from "../bridge";

import { COMMANDS, commandListText } from "./commands";

/** Precomputed: "/name " or "/name" at end — "/newx" is not /new. */
const commandPatterns = COMMANDS.map((c) => new RegExp(`^/${c.name}(?:\\s|$)`));

export function registerHandlers(bot: Bot, bridge: Bridge): void {
  bridge.bindBot(bot);

  // Unconditional global log of every incoming update, before any gating —
  // live behavior must be observable; /model left no trace in the journal
  // because nothing on the command path logged.
  bot.use(async (ctx, next) => {
    const u = ctx.update;
    const msg = "message" in u ? u.message : undefined;
    const text = msg && "text" in msg ? msg.text : undefined;
    console.error(
      "[ahp-tg] update",
      `id=${u.update_id}`,
      `from=${ctx.from?.id ?? "-"}`,
      `chat=${ctx.chat?.id ?? "-"}`,
      "callback_query" in u && u.callback_query
        ? `callback=${JSON.stringify(u.callback_query.data ?? "")}`
        : text !== undefined
          ? `text=${JSON.stringify(text)}`
          : `kinds=${Object.keys(u).filter((k) => k !== "update_id").join(",")}`,
    );
    await next();
  });

  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (userId === undefined || !bridge.isOwner(userId)) {
      // Non-owner: drop the update without any reply (spec §2).
      return;
    }
    // Receipt ack (test/reaction.test.ts): after the owner gate, so strangers
    // get nothing; covers text, photos and commands in one place.
    const msg = "message" in ctx.update ? ctx.update.message : undefined;
    if (msg !== undefined && ctx.chat !== undefined) {
      bridge.ack(ctx.chat.id, msg.message_id);
    }
    await next();
  });

  for (const { name } of COMMANDS) {
    bot.command(name, async (ctx) => {
      // Commands may carry arguments (/rename Fresh Title): everything after
      // the command word, verbatim.
      const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
      const arg = text.slice(`/${name}`.length).trimStart();
      await bridge.handleCommand(name, ctx.chat.id, arg);
    });
  }

  // Unknown commands (typos included) get the dynamically derived list (spec §4).
  bot.on("message", async (ctx) => {
    const text = "text" in ctx.message ? ctx.message.text : undefined;
    if (text === undefined) {
      // Photo (the TG-compressed variants): in-memory attachment pass
      // (docs/image.md). Documents / voice / stickers: out of scope.
      if ("photo" in ctx.message && ctx.message.photo !== undefined) {
        const photo = ctx.message.photo.at(-1);
        if (photo !== undefined) {
          // The caption is the turn's text (a photo with a caption is one
          // question attached to one picture); the label is only the
          // attachment's filename.
          const caption = "caption" in ctx.message ? ctx.message.caption ?? "" : "";
          void bridge.handleImage(ctx.from.id, ctx.chat.id, photo.file_id, caption || "photo", caption);
          return;
        }
      }
      void bridge.handleNonText(ctx.chat.id);
      return;
    }
    if (text.startsWith("/")) {
      // Word-boundary match: "/newx" is a typo of /new, not /new.
      if (!commandPatterns.some((re) => re.test(text))) {
        void ctx.reply(commandListText());
      }
      return; // known commands are handled by the filters above
    }
    await bridge.handleText(ctx.from.id, ctx.chat.id, text);
  });

  bot.on("callback_query", (ctx) => {
    // Reply to the button's own chat: a keyboard sent before a restart must
    // still work (the bridge's lastChatId is runtime-only).
    const chatId = ctx.chat?.id ?? ctx.callbackQuery.message?.chat.id;
    void bridge.handleCallback(ctx.callbackQuery.id, ctx.callbackQuery.data ?? "", chatId);
  });
}
