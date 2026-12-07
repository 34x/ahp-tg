import { describe, expect, test } from "bun:test";
import { TrimFrom, truncate, truncateObject } from "./text";

describe("truncate", () => {
  test("short strings pass through untouched", () => {
    expect(truncate("short", 30, TrimFrom.End)).toBe("short");
    expect(truncate("", 30, TrimFrom.Start)).toBe("");
  });

  test("exactly max passes through", () => {
    const s = "x".repeat(30);
    expect(truncate(s, 30, TrimFrom.End)).toBe(s);
  });

  test("End keeps the head", () => {
    expect(truncate("abcdefgh", 4, TrimFrom.End)).toBe("abc…");
  });

  test("Start keeps the tail", () => {
    expect(truncate("abcdefgh", 4, TrimFrom.Start)).toBe("…fgh");
  });
});

describe("truncateObject", () => {
  const jsonLen = (o: Record<string, unknown>) => JSON.stringify(o, null, 2).length;

  test("under budget passes through untouched", () => {
    const input = { command: "ls", path: "/etc" };
    expect(truncateObject(input, 1000)).toBe(input);
  });

  test("over budget: result serializes under budget", () => {
    const input = { content: "x".repeat(2000), note: "hello" };
    const out = truncateObject(input, 1000);
    expect(jsonLen(out)).toBeLessThanOrEqual(1000);
  });

  test("trims only the longest value, as little as possible", () => {
    const input = { a: "x".repeat(700), b: "y".repeat(500), c: "short" };
    const out = truncateObject(input, 1000) as Record<string, string>;
    expect(out.a!.length).toBeLessThan(700);
    expect(out.b).toBe("y".repeat(500));
    expect(out.c).toBe("short");
    expect(jsonLen(out)).toBeLessThanOrEqual(1000);
  });

  test("one long value can absorb the whole excess; shorter values stay untouched", () => {
    const input = { a: "x".repeat(200), b: "y".repeat(2000) };
    const out = truncateObject(input, 1000) as Record<string, string>;
    expect(out.a).toBe("x".repeat(200));
    expect(out.b!.length).toBeLessThan(2000);
    expect(jsonLen(out)).toBeLessThanOrEqual(1000);
  });

  test("barely over budget cuts just a few chars from the longest", () => {
    const input = { a: "x".repeat(990), b: "y" };
    const out = truncateObject(input, 1000) as Record<string, string>;
    // Only the longest value is touched, and only by the excess.
    expect(out.a!.length).toBeLessThan(990);
    expect(out.b).toBe("y");
    expect(jsonLen(out)).toBeLessThanOrEqual(1000);
  });

  test("nested objects and arrays are handled", () => {
    const input = { list: ["x".repeat(1500), "tiny"], nested: { deep: "y".repeat(900) }, n: 42 };
    const out = truncateObject(input, 1000) as { list: string[]; nested: { deep: string }; n: number };
    expect(out.list[1]).toBe("tiny");
    expect(out.n).toBe(42);
    expect(out.list[0]!.length).toBeLessThan(1500);
    expect(out.nested.deep).toBe("y".repeat(900));
    expect(jsonLen(out)).toBeLessThanOrEqual(1000);
  });

  test("extreme budget shrinks values down to the ellipsis", () => {
    const input = { a: "x".repeat(50), b: "y".repeat(50) };
    const out = truncateObject(input, 30);
    expect(jsonLen(out)).toBeLessThanOrEqual(30);
  });
});
