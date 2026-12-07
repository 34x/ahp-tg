import { describe, expect, test } from "bun:test";
import { formatForTelegram } from "./format.ts";
import { TG_MAX_LEN } from "./split.ts";

describe("formatForTelegram", () => {
  test("empty input yields no parts", () => {
    expect(formatForTelegram("")).toEqual({ parts: [], dropped: [] });
  });

  test("short plain markdown is a single unprefixed chunk", () => {
    const r = formatForTelegram("**bold** and `code`");
    expect(r.parts).toEqual(["<b>bold</b> and <code>code</code>"]);
    expect(r.dropped).toEqual([]);
  });

  test("a mixed html snippet inside a fence is escaped, not dropped", () => {
    const md = "before\n\n```html\n<div>x</div>\n```\n\nafter";
    const r = formatForTelegram(md);
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]).toContain("&lt;div&gt;x&lt;/div&gt;");
    expect(r.dropped).toEqual([]);
  });

  test("raw html outside fences without a Telegram equivalent is reported", () => {
    const r = formatForTelegram("plain\n\n<div>x</div>\n\nplain");
    expect(r.parts[0]).not.toContain("<div>");
    expect(r.dropped.map((d) => d.kind)).toContain("html" as never);
  });

  test("long text is chunked within the limit, prefix included, markup intact", () => {
    const md = "para\n\n```js\n" + "console.log('x');\n".repeat(300) + "```\n\ntail";
    const r = formatForTelegram(md);
    expect(r.parts.length).toBeGreaterThan(1);
    for (let i = 0; i < r.parts.length; i++) {
      const prefixed = `${i + 1}/${r.parts.length} ${r.parts[i]}`;
      expect(prefixed.length).toBeLessThanOrEqual(TG_MAX_LEN);
      // No unclosed pre at a seam: every chunk's tags are balanced.
      expect(balancedTags(r.parts[i]!)).toBe(true);
    }
    expect(r.parts[r.parts.length - 1]!.endsWith("tail")).toBe(true);
  });

  test("single paragraph long markdown is chunked too (not one huge part)", () => {
    const md = ("word ".repeat(2000)).trim();
    const r = formatForTelegram(md);
    expect(r.parts.length).toBeGreaterThan(1);
    for (const p of r.parts) expect(p.length).toBeLessThanOrEqual(TG_MAX_LEN);
  });

  test("markup is not broken at seams: pre blocks stay closed per chunk", () => {
    const md = "# Title\n\n" + "```js\n" + "let x = 1;\n".repeat(250) + "```\n\n" + "- a\n- b\n- c";
    const r = formatForTelegram(md);
    for (const p of r.parts) {
      expect(balancedTags(p)).toBe(true);
    }
  });
});

/** Naive tag-balance check for the Telegram HTML subset (no void tags used). */
function balancedTags(html: string): boolean {
  const stack: string[] = [];
  for (const m of html.matchAll(/<\/?([a-z-]+)[^>]*>/g)) {
    const tag = m[1]!;
    if (tag === "br") continue;
    if (m[0].startsWith("</")) {
      expect(stack.pop()).toBe(tag);
    } else {
      stack.push(tag);
    }
  }
  return stack.length === 0;
}
