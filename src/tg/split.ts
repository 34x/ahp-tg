// Chunking of outbound plain text to Telegram's 4096-char limit (spec §4).
// Split on block/line breaks first, word boundaries second, never mid-word.

export const TG_MAX_LEN = 4096;

/**
 * Split `text` into chunks that, with their `n/m ` numbering prefix, still
 * fit TG_MAX_LEN. The worst-case prefix depends on the chunk count, which
 * depends on the limit, so iterate to a fixed point (converges in ≤2 passes).
 */
export function sizeChunks(text: string): string[] {
  let limit = TG_MAX_LEN;
  let chunks = splitText(text, limit);
  for (let pass = 0; pass < 4; pass++) {
    if (chunks.length < 2) return chunks;
    const digits = String(chunks.length).length;
    const worstPrefix = digits * 2 + 2; // "m/m " with m = chunks.length
    const newLimit = TG_MAX_LEN - worstPrefix;
    if (newLimit === limit) return chunks;
    limit = newLimit;
    chunks = splitText(text, limit);
  }
  return chunks;
}

/** Split `text` into chunks of at most `limit` chars, preferring line breaks. */
export function splitText(text: string, limit: number = TG_MAX_LEN): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  const out: string[] = [];
  let cur = "";

  const push = (): void => {
    if (cur !== "") {
      out.push(cur);
      cur = "";
    }
  };

  for (const line of lines) {
    if (line.length > limit) {
      push();
      for (const piece of splitLine(line, limit)) out.push(piece);
      continue;
    }
    if (cur === "") {
      cur = line;
    } else if (cur.length + 1 + line.length <= limit) {
      cur += "\n" + line;
    } else {
      push();
      cur = line;
    }
  }
  push();
  return out;
}

/** Split one over-long line greedily on word boundaries; fallback hard-cut. */
function splitLine(line: string, limit: number): string[] {
  const words = line.split(" ");
  const out: string[] = [];
  let cur = "";
  for (const w of words) {
    if (w.length > limit) {
      // Pathological: a single "word" longer than the limit — hard cut.
      if (cur) {
        out.push(cur);
        cur = "";
      }
      for (let i = 0; i < w.length; i += limit) out.push(w.slice(i, i + limit));
      continue;
    }
    if (cur === "") {
      cur = w;
    } else if (cur.length + 1 + w.length <= limit) {
      cur += " " + w;
    } else {
      out.push(cur);
      cur = w;
    }
  }
  if (cur !== "") out.push(cur);
  return out;
}
