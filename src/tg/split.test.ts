import { expect, test } from "bun:test";
import { sizeChunks, splitText } from "./split";

test("short text is a single chunk", () => {
  expect(splitText("hi")).toEqual(["hi"]);
});

test("empty text yields no chunks", () => {
  expect(splitText("")).toEqual([]);
});

test("respects the 4096 limit on block-boundary text", () => {
  const text = "para one\n\npara two " + "w".repeat(9000);
  for (const chunk of splitText(text)) expect(chunk.length).toBeLessThanOrEqual(4096);
});

test("whole lines stay together when they fit", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i} ` + "x".repeat(300));
  const text = lines.join("\n");
  const chunks = splitText(text);
  for (const c of chunks) {
    expect(c.length).toBeLessThanOrEqual(4096);
    // No chunk seam lands inside a line: each line lives whole in exactly one chunk.
    for (const line of text.split("\n")) {
      const hits = chunks.filter((c) => c.includes(line));
      expect(hits.length).toBe(1);
    }
  }
});

test("over-long single line splits on word boundaries, never mid-word", () => {
  const words = Array.from({ length: 4000 }, (_, i) => `w${i}`);
  const text = words.join(" ");
  const chunks = splitText(text);
  for (const c of chunks) {
    expect(c.length).toBeLessThanOrEqual(4096);
  }
  // All words present, in order, each exactly once.
  const reassembled = chunks.join(" ").split(" ");
  expect(reassembled).toEqual(words);
});

test("sizeChunks: prefix + chunk stays within 4096 for every chunk", () => {
  for (const text of [
    "w".repeat(20000),
    Array.from({ length: 50 }, (_, i) => `line ${i} ` + "y".repeat(200)).join("\n"),
    Array.from({ length: 3000 }, (_, i) => `w${i}`).join(" "),
  ]) {
    const chunks = sizeChunks(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (let i = 0; i < chunks.length; i++) {
      expect(`${i + 1}/${chunks.length} ${chunks[i]}`.length).toBeLessThanOrEqual(4096);
    }
  }
});

test("sizeChunks: a single chunk under the limit is returned unprefixed", () => {
  expect(sizeChunks("w".repeat(4096))).toEqual(["w".repeat(4096)]);
  expect(sizeChunks("hello")).toEqual(["hello"]);
  expect(sizeChunks("")).toEqual([]);
});
