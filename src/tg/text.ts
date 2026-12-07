/** Which end of a string survives a truncation. */
export enum TrimFrom {
  /** Cut at the end, keep the head. */
  End,
  /** Cut at the beginning, keep the tail. */
  Start,
}

/** Clamp `text` to `max` visible characters, marking the cut with an ellipsis. */
export function truncate(text: string, max: number, from: TrimFrom): string {
  if (text.length <= max) return text;
  return from === TrimFrom.End
    ? `${text.slice(0, max - 1)}…`
    : `…${text.slice(text.length - max + 1)}`;
}

/**
 * Trim a tool-input-like object so its indented JSON rendering fits `budget`
 * characters. Trim as little as possible: if the rendering is already within
 * the budget the input is returned as-is; otherwise the longest string leaf is
 * cut first, each cut taking exactly the still-needed characters, then the
 * next longest, and so on (an ellipsis marks every cut). Non-string scalars
 * cannot shrink; if the budget cannot be met even with every string reduced
 * to the ellipsis, the most-trimmed result is returned anyway.
 */
export function truncateObject(input: Record<string, unknown>, budget: number): Record<string, unknown> {
  if (JSON.stringify(input, null, 2).length <= budget) return input;
  const out = structuredClone(input);
  for (;;) {
    const leaves: { path: string[]; value: string }[] = [];
    walk(out, [], (leaf) => leaves.push(leaf));
    if (leaves.length === 0) break;
    const longest = leaves.reduce((a, b) => (b.value.length > a.value.length ? b : a));
    const excess = JSON.stringify(out, null, 2).length - budget;
    if (excess <= 0) break;
    const saving = Math.min(excess, longest.value.length - 1);
    if (saving <= 0) break;
    longest.value = truncate(longest.value, longest.value.length - saving, TrimFrom.End);
    apply(out, longest.path, longest.value);
  }
  return out;
}

/** Depth-first walk emitting each string leaf with its path. */
function walk(node: unknown, path: string[], sink: (leaf: { path: string[]; value: string }) => void): void {
  if (typeof node === "string") {
    sink({ path, value: node });
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((v, i) => walk(v, [...path, String(i)], sink));
    return;
  }
  if (node !== null && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) walk(v, [...path, k], sink);
  }
}

/** Replace the value at `path` inside the tree, so the next walk sees it. */
function apply(root: Record<string, unknown>, path: string[], value: string): void {
  let target: unknown = root;
  for (const key of path.slice(0, -1)) target = (target as Record<string, unknown>)[key];
  const last = path[path.length - 1];
  if (last === undefined) return;
  (target as Record<string, unknown>)[last] = value;
}
