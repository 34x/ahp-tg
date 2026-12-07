// Bridge between agent markdown and Telegram's message API, built on
// `md-to-telegram` (see docs/research-formatting.md). Own helper on purpose:
// swap the library behind it without touching callers.
import { toTelegramHTML, splitMessage, type RemovedItem } from "md-to-telegram";
import { TG_MAX_LEN } from "./split.ts";

export interface TelegramFormatted {
  parts: string[];
  dropped: readonly RemovedItem[];
}

/**
 * Render agent markdown (arbitrary length, mixed markdown/raw-HTML blocks)
 * into Telegram-HTML chunks that fit TG_MAX_LEN including a `n/m ` prefix,
 * without breaking markup at seams. Raw HTML inside fences is escaped as
 * literal text; HTML outside fences without a Telegram tag equivalent is
 * reported in `dropped`.
 */
export function formatForTelegram(markdown: string): TelegramFormatted {
  if (markdown.length === 0) return { parts: [], dropped: [] };
  const { text, removed } = toTelegramHTML(markdown);
  let parts = splitMessage(text, { format: "html" });
  if (parts.length < 2) return { parts, dropped: removed };
  // Reserve room for the `n/m ` prefix: the worst case grows with the chunk
  // count, which grows as the limit shrinks — iterate to a fixed point.
  let limit = TG_MAX_LEN;
  for (let pass = 0; pass < 4; pass++) {
    const digits = String(parts.length).length;
    const worstPrefix = digits * 2 + 2;
    const newLimit = TG_MAX_LEN - worstPrefix;
    if (newLimit === limit) break;
    limit = newLimit;
    parts = splitMessage(text, { format: "html", maxLength: limit });
  }
  return { parts, dropped: removed };
}
