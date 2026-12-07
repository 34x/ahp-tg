import { test, expect } from "bun:test";
import { loadConfig } from "./config";

const base = {
  TG_BOT_TOKEN: "tok",
  TG_OWNER_ID: "42",
  AHP_URL: "http://localhost:1234",
  AHP_TOKEN: "ahp-tok",
};

test("parses all required vars", () => {
  const cfg = loadConfig(base);
  expect(cfg.tgBotToken).toBe("tok");
  expect(cfg.tgOwnerId).toBe(42);
  expect(cfg.ahpUrl).toBe("http://localhost:1234");
  expect(cfg.ahpToken).toBe("ahp-tok");
});

test("defaults: unlimited reconnect, 1000ms base delay", () => {
  const cfg = loadConfig(base);
  expect(cfg.maxReconnectAttempts).toBeNull();
  expect(cfg.reconnectBaseDelayMs).toBe(1000);
});

test("optional overrides", () => {
  const cfg = loadConfig({
    ...base,
    AHP_MAX_RECONNECT_ATTEMPTS: "3",
    AHP_RECONNECT_BASE_DELAY_MS: "500",
  });
  expect(cfg.maxReconnectAttempts).toBe(3);
  expect(cfg.reconnectBaseDelayMs).toBe(500);
});

test("reconnect attempts: 'inf'/'forever' = unlimited, 0 = none, junk rejected", () => {
  expect(loadConfig({ ...base, AHP_MAX_RECONNECT_ATTEMPTS: "" }).maxReconnectAttempts).toBeNull();
  expect(loadConfig({ ...base, AHP_MAX_RECONNECT_ATTEMPTS: "inf" }).maxReconnectAttempts).toBeNull();
  expect(loadConfig({ ...base, AHP_MAX_RECONNECT_ATTEMPTS: "forever" }).maxReconnectAttempts).toBeNull();
  expect(loadConfig({ ...base, AHP_MAX_RECONNECT_ATTEMPTS: "0" }).maxReconnectAttempts).toBe(0);
  expect(() => loadConfig({ ...base, AHP_MAX_RECONNECT_ATTEMPTS: "loud" })).toThrow("AHP_MAX_RECONNECT_ATTEMPTS");
  expect(() => loadConfig({ ...base, AHP_MAX_RECONNECT_ATTEMPTS: "-1" })).toThrow("AHP_MAX_RECONNECT_ATTEMPTS");
});

test("reconnect base delay: junk rejected", () => {
  expect(loadConfig({ ...base, AHP_RECONNECT_BASE_DELAY_MS: "250" }).reconnectBaseDelayMs).toBe(250);
  expect(() => loadConfig({ ...base, AHP_RECONNECT_BASE_DELAY_MS: "-5" })).toThrow("AHP_RECONNECT_BASE_DELAY_MS");
  expect(() => loadConfig({ ...base, AHP_RECONNECT_BASE_DELAY_MS: "0" })).toThrow("AHP_RECONNECT_BASE_DELAY_MS");
  expect(() => loadConfig({ ...base, AHP_RECONNECT_BASE_DELAY_MS: "1.5" })).toThrow("AHP_RECONNECT_BASE_DELAY_MS");
});

test("throws listing every missing required var", () => {
  expect(() => loadConfig({})).toThrow("TG_BOT_TOKEN");
  expect(() => loadConfig({})).toThrow("TG_OWNER_ID");
  expect(() => loadConfig({})).toThrow("AHP_URL");
  expect(() => loadConfig({})).toThrow("AHP_TOKEN");
});

test("rejects invalid owner id", () => {
  expect(() => loadConfig({ ...base, TG_OWNER_ID: "42.5" })).toThrow("integer");
  expect(() => loadConfig({ ...base, TG_OWNER_ID: "abc" })).toThrow("integer");
});
