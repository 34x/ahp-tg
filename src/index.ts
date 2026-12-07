// Process entrypoint: config → host connection → bridge → bot → lifecycle.

import { Bot } from "grammy";
import { MultiHostClient } from "@microsoft/agent-host-protocol/hosts";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";import { loadConfig } from "./config";
import { Bridge } from "./bridge";
import { registerHandlers } from "./tg/bot";
import { botCommands } from "./tg/commands";

async function main(): Promise<void> {
  const config = loadConfig();
  console.log("[ahp-tg] starting");

  const host = new MultiHostClient();
  // ahpd (the reference host) reads the credential from HTTP headers on the
  // WebSocket handshake (`Authorization: Bearer <token>` or `x-api-key`);
  // a `?token=` query param is not accepted (ahpd proxy/caller.js). The SDK's
  // WebSocketTransport cannot send headers (global WebSocket API), so open
  // the socket directly — Bun's WebSocket accepts handshake `headers` — and
  // hand the open socket to the transport.
  const wsUrl = new URL(config.ahpUrl);
  const bearer = `Bearer ${config.ahpToken}`;
  const transportFactory = async () => {
    const socket = new WebSocket(wsUrl.href, { headers: { authorization: bearer } });
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("websocket failed to open")), { once: true });
      socket.addEventListener("close", () => reject(new Error("websocket closed before open")), { once: true });
    });
    return WebSocketTransport.fromSocket(socket);
  };
  await host.addHost({
    id: "default",
    label: "ahp host",
    transportFactory,
    // Exponential backoff within the SDK's policy shape:
    // { backoff: { kind, initialMs, maxMs, multiplier }, jitter, maxAttempts, resetOnSuccess }
    reconnectPolicy: {
      backoff: {
        kind: "exponential",
        initialMs: config.reconnectBaseDelayMs,
        maxMs: 30000,
        multiplier: 2,
      },
      jitter: 0.25,
      maxAttempts: config.maxReconnectAttempts,
      resetOnSuccess: true,
    },
  });

  const bridge = new Bridge({ host, hostId: "default", ownerId: config.tgOwnerId });
  const bot = new Bot(config.tgBotToken);
  registerHandlers(bot, bridge);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[ahp-tg] ${signal} received, shutting down`);
    if (bot.isRunning()) await bot.stop();
    await host.shutdown();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  // The bridge catches its own failures; anything else still must not kill
  // the process — the bot keeps running and answers (spec §8).
  process.on("unhandledRejection", (reason) => {
    console.error("[ahp-tg] unhandled rejection:", reason);
  });

  // Register the command list so Telegram's client-side menu button and
  // slash-autosuggestions render the same surface the handlers implement
  // (src/tg/commands.ts is the single source of truth). Not fatal on failure:
  // the bot keeps running and answers (spec §8); /help still works.
  try {
    await bot.api.setMyCommands(botCommands());
    console.log("[ahp-tg] command list registered");
  } catch (err) {
    console.error("[ahp-tg] setMyCommands failed:", err);
  }

  await bot.start({ drop_pending_updates: true });
  if (!shuttingDown) console.log("[ahp-tg] bot started");
}

main().catch((err) => {
  console.error("[ahp-tg] fatal:", err);
  process.exit(1);
});
