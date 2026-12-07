/** Environment-only configuration (spec §7). No runtime overrides. */
export interface Config {
  tgBotToken: string;
  tgOwnerId: number;
  ahpUrl: string;
  ahpToken: string;
  /** null = retry forever (spec §8 recovery); 0 = no retries; n = retry n times. */
  maxReconnectAttempts: number | null;
  reconnectBaseDelayMs: number;
}

// Empty string counts as unset: blank env vars mean "use the default",
// never an explicit 0/never-retry. Strict decimal only: Number() would
// accept "0x10", "1e3", "1.0", and even " " as 0 (never-retry!).
function parseNonNegativeInt(raw: string, varName: string): number {
  const t = raw.trim();
  if (!/^\d+$/.test(t) || t.length > 15) {
    throw new Error(`${varName} must be a non-negative integer`);
  }
  return Number(t);
}

function parseReconnectAttempts(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const t = raw.trim();
  if (t === "inf" || t === "forever") return null;
  return parseNonNegativeInt(t, "AHP_MAX_RECONNECT_ATTEMPTS");
}

function parseReconnectBaseDelayMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 1000;
  const n = parseNonNegativeInt(raw, "AHP_RECONNECT_BASE_DELAY_MS");
  if (n <= 0) {
    throw new Error("AHP_RECONNECT_BASE_DELAY_MS must be a positive integer");
  }
  return n;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const missing: string[] = [];
  const require = (name: string): string | undefined => {
    const v = env[name];
    if (!v) missing.push(name);
    return v;
  };

  const tgBotToken = require("TG_BOT_TOKEN");
  const tgOwnerIdRaw = require("TG_OWNER_ID");
  const ahpUrl = require("AHP_URL");
  const ahpToken = require("AHP_TOKEN");

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
  const tgOwnerId = Number(tgOwnerIdRaw);
  if (!Number.isInteger(tgOwnerId)) {
    throw new Error("TG_OWNER_ID must be an integer Telegram user id");
  }

  return {
    tgBotToken: tgBotToken!,
    tgOwnerId,
    ahpUrl: ahpUrl!,
    ahpToken: ahpToken!,
    maxReconnectAttempts: parseReconnectAttempts(env["AHP_MAX_RECONNECT_ATTEMPTS"]),
    reconnectBaseDelayMs: parseReconnectBaseDelayMs(env["AHP_RECONNECT_BASE_DELAY_MS"]),
  };
}
