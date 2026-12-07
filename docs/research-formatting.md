# Research: Telegram message formatting + format-safe chunking

Status: implemented — `md-to-telegram` adopted behind the wrapper
`src/tg/format.ts` (`formatForTelegram`), wired into `bridge.send()`
(`parse_mode: HTML`, plain fallback on `can't parse entities`). This doc is
the research record; live findings go to `docs/pitfalls.md`. Current state and options for
rendering agent markdown as Telegram formatting and chunking long messages
without breaking that format.

## Current state

- Agent reply text (concatenated markdown parts, bridge.ts:2345-2351) is sent
  **plain**: `send()` (bridge.ts:2372) calls `sendMessage` with no
  `parse_mode`. Only tool/status cards use `parse_mode: "HTML"` (bridge.ts:2503)
  with `escHtml` on every interpolated value.
- Chunking is plain-text only: `src/tg/split.ts` splits on line/block
  boundaries, word fallback, hard cut for pathological words, `sizeChunks`
  reserves room for the `n/m ` prefix. It is HTML-unaware — a seam can land
  inside a tag.
- Inline keyboards ride the last chunk only (pitfalls.md §"Inline keyboards
  ride on the last chunk only", bridge.ts:2374).

## Telegram facts that constrain the design

1. **4096 limit counts characters after entity parsing** (Bot API docs:
   "1-4096 characters after entities parsing"). So:
   - `<b>hi</b>` is 2 chars, not 8 — HTML source length ≠ visible length.
   - `&lt;` is 1 visible char, 4 source chars.
   Our current `sizeChunks` measures raw string length; for HTML output the
   accounting must be on *visible* text, otherwise we over-split short
   messages and can still under-split long ones (escaped entities).
2. **HTML is the parse mode to use**, not MarkdownV2: HTML needs escaping only
   `<`, `>`, `&` and is additive (tags are dropped if unparseable? no — see 3).
   MarkdownV2 requires escaping ~18 characters in both directions and Telegram
   reports errors for under-escaping; agent output is arbitrary markdown and
   would need a lossy full re-escape pass anyway.
3. **Unbalanced tags fail the whole message**: `400 Bad Request: can't parse
   entities` — the message is not partially rendered. Everything must be
   well-formed per chunk: tags opened in a chunk must be closed in it.
4. Supported HTML subset: `<b> <i> <u> <s> <code> <pre> <a href> <blockquote>
   <tg-spoiler> <tg-emoji>`; `<pre><code class="language-x">` for fenced code
   with language. Telegram silently ignores unsupported tags? No — unsupported
   tags are treated as literal text (rendered as-is), so a converter must not
   emit anything outside the set.
5. No nesting-depth errors in practice; nested inline entities are fine.
   `<pre>` inside `<pre>` is not; a converter flattening fenced blocks is safe.

## Chunking formatted messages — options

A. **Split after rendering, tag-aware.** Render markdown → HTML once, then
   split at *block* boundaries where the tag stack is empty (between `</pre>`,
   `</p>`/`\n\n`, list ends). Inline tags never need splitting; a fenced code
   block longer than a chunk is the hard case — either hard-cut with
   `<pre>...</pre>` closed and reopened at each seam (losing nothing but adding
   seams inside code) or leave code blocks unsplittable until forced.
   Accounting must use visible length (strip tags + unescape entities) when
   sizing, but preserve source when emitting.

B. **Split on markdown blocks, render per chunk.** Chunk the markdown source
   at block boundaries (already what split.ts does structurally), then render
   each chunk to HTML independently. Simpler accounting (visible length is
   computable per chunk after render), and seams always fall between blocks.
   Inline formatting never crosses a block boundary in well-formed markdown,
   so this is safe for our input. Fenced code blocks are blocks; a single
   fence longer than the limit still needs an intra-block fallback.

C. **Escape only, keep markdown rendering to Telegram.** Send MarkdownV2 and
   let Telegram parse agent markdown. Rejected: agent markdown is CommonMark-
   ish, not MarkdownV2; escaping/link syntax mismatches produce either literal
   garbage or 400s.

**Recommendation: B**, with A's tag-aware fallback only for over-long single
blocks. It reuses split.ts's line/block machinery (DRY: keep block-splitting in
one place, add a mode that splits on blank-line-delimited blocks instead of
lines), keeps the seam invariant "no seam inside an inline run" naturally true,
and per-chunk rendering failures can fall back to plain text for that chunk
alone.

## Library survey (do not reimplement)

Assumption corrected: agent output is arbitrary-length and may contain **mixed
markdown and raw HTML blocks** (e.g. an LLM showing an HTML snippet). Any
converter must treat raw HTML in fenced code as literal text (escape it), not
as markup.

- **`md-to-telegram`** (npm, TypeScript, Node ≥ 22.18, 0.1.1, 2026) — the
  strongest fit. Converts LLM-style Markdown (GFM + LaTeX) → Telegram HTML or
  MarkdownV2, **escapes unsupported raw HTML**, returns a typed `removed`
  report of constructs without a Telegram equivalent, and ships
  **`splitMessage(html, { format: "html" })`**: splits rendered output on
  block boundaries, re-wraps oversized code blocks, and closes/reopens open
  tags at seams. Also understands spoiler/expandable-quote directives.
  Covers converter + chunker, i.e. both halves of this task.
- **`telegramify-markdown`** (npm, remark/unified-based; also a richer Python
  sibling) — Markdown → MarkdownV2 string, or `(text, entities)` in Python.
  Handles unsupported-tag strategies (escape/remove/keep). No 4096 splitting
  in the JS version. MarkdownV2 target means re-escaping pitfalls; we chose
  HTML anyway.
- **n8n node wrappers** (`n8n-nodes-telegram-better-markdown`,
  `n8n-nodes-telegram-markdown-sender`, markdown-to-telegram-html node) —
  conversion + 4096 splitting logic exists but is buried in n8n-node glue;
  only useful as code to crib from, not as a dependency.
- **`telegramtableside`** — Markdown → safe HTML (isolates `<pre>` before
  substitution), plus pipe-tables → PNG via sendPhoto. PNG tables are beyond
  what we need, but its `<pre>`-isolation approach validates the mixed-HTML
  concern.

**Recommendation: adopt `md-to-telegram`** for conversion + `splitMessage`,
keeping only the `n/m ` prefix accounting and keyboard-on-last-chunk logic in
our `send()`/split.ts. Verify: bun compat, dependency size, behavior when an
LLM shows raw HTML inside and outside fences, and whether `splitMessage`
accounts the visible-length limit (4096 after entities parsing) vs source
length — record findings in pitfalls.md.

## Error handling / fallback

- On `can't parse entities` (or any 400 with that text), retry the chunk
  without `parse_mode` inside `safeSend`. Agent output is untrusted-ish
  (converter bugs, exotic markdown), so a per-chunk plain fallback keeps the
  turn unblocked; log the failure (learning → pitfalls.md).
- Keep the existing invariant: prefix `n/m ` counts against the limit and
  keyboards ride the final chunk — prefix must also be accounted in *visible*
  chars (it is plain text, so unchanged).

## Open questions / pitfalls to verify live

- Does `sendMessage` reject HTML source > 4096 bytes even if visible length is
  smaller? Docs imply no ("after entities parsing"), verify against ahpd/real
  host before trusting it (record in pitfalls.md).
- `<blockquote>` needs a trailing newline handling? Verify rendering.
- grammy `sendMessage` typing: parse_mode via `Other<"message", "text">` style
  extras, same as the existing `markup as never` cast.
- Whether AHP `markdown` parts ever contain raw HTML mixed in (would double-
  escape or break out of the converter) — check thirdparty spec + live probes.
