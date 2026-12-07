// Unit predicates for session-id identity correlation (docs/spec.md §6).
// `sameSession` must behave like a Postgres `=` between two values in which
// an id-less resource plays NULL: every comparison that touches NULL —
// including NULL = NULL — resolves to false (the WHERE-clause reading), and
// `hasSessionId` is the IS NOT NULL spelling of the guard.

import { describe, expect, test } from "bun:test";
import { hasSessionId, lastActivityLine, modelLineOf, sameSession, agentsLines } from "./bridge";
import type { AgentInfo } from "@microsoft/agent-host-protocol";

describe("session id predicates", () => {
  test("sameSession correlates resource uris across schemes by exact id", () => {
    expect(sameSession("ahp-session:/u1", "pi-acp:/u1")).toBe(true);
    expect(sameSession("ahp-session:/u1", "ahp-session:/u1")).toBe(true);
    expect(sameSession("ahp-session:/u1", "pi-acp:/u2")).toBe(false);
    expect(sameSession("ahp-session:/u1", "ahp-chat://default/other-id")).toBe(false);
  });

  test("an id-less uri participates like SQL NULL: NULL = NULL is not true", () => {
    expect(sameSession("", "")).toBe(false);
    expect(sameSession("noslash", "noslash")).toBe(false);
    expect(sameSession("ahp-session:/", "ahp-session:/")).toBe(false);
    expect(sameSession("ahp-session:/", "ahp-session:/u")).toBe(false);
    expect(sameSession("ahp-session:/u", "ahp-session:/")).toBe(false);
  });

  test("hasSessionId is the IS-NOT-NULL spelling of the guard", () => {
    expect(hasSessionId("ahp-session:/u1")).toBe(true);
    expect(hasSessionId("pi-acp:/u1")).toBe(true);
    expect(hasSessionId("")).toBe(false);
    expect(hasSessionId("noslash")).toBe(false);
    expect(hasSessionId("ahp-session:/")).toBe(false);
  });
});

// `modelLineOf` resolves the model to show on /status and the attach/new-
// session screens. Data is passed in explicitly: the /model pick (bridge
// side) and the host's chat state, read by structural fields only.

describe("modelLineOf", () => {
  const pick = { id: "claude-sonnet-4", label: "anthropic/claude-sonnet-4" };

  test("an explicit pick wins and is marked as such", () => {
    expect(modelLineOf(pick, undefined)).toBe("model: anthropic/claude-sonnet-4 (picked)");
    expect(modelLineOf(pick, { draft: { model: { id: "other" } }, turns: [{ message: { model: { id: "old" } } }] }))
      .toBe("model: anthropic/claude-sonnet-4 (picked)");
  });

  test("a draft pick from another client is what the next turn will use", () => {
    expect(modelLineOf(undefined, { draft: { model: { id: "openai/gpt-5" } }, turns: [{ message: { model: { id: "stale" } } }] }))
      .toBe("model: openai/gpt-5");
  });

  test("with no draft, the newest turn's model is in force", () => {
    const state = {
      turns: [
        { message: { model: { id: "first" } } },
        { message: { model: { id: "newest" } } },
      ],
    };
    expect(modelLineOf(undefined, state)).toBe("model: newest");
  });

  test("nothing selected, unobserved or model-less turns all mean the agent default", () => {
    expect(modelLineOf(undefined, undefined)).toBe("model: default");
    expect(modelLineOf(undefined, {})).toBe("model: default");
    expect(modelLineOf(undefined, { turns: [] })).toBe("model: default");
    expect(modelLineOf(undefined, { turns: [{ message: {} }] })).toBe("model: default");
    expect(modelLineOf(undefined, { draft: {}, turns: [{ message: { model: { id: "ran" } } }] }))
      .toBe("model: ran");
  });
});

// `agentsLines` renders the /status `agents:` block from the host's root
// catalog: one row per agent, the attached one marked, nothing at all when
// the host published no catalog (offline, or too early).

describe("agentsLines", () => {
  const agent = (provider: string, displayName = provider, models = 0): AgentInfo =>
    ({ provider, displayName, description: "", models: Array.from({ length: models }, (_, i) => ({ id: `${provider}-m${i}`, provider, name: `m${i}`, policyState: "enabled" })) }) as AgentInfo;

  test("an empty catalog is no block at all — /status never invents a list", () => {
    expect(agentsLines([])).toEqual([]);
    expect(agentsLines([], "test-agent")).toEqual([]);
  });

  test("rows lead with the provider, name only when it differs, then the model count", () => {
    expect(agentsLines([agent("copilot", "GitHub Copilot", 3)])).toEqual([
      "agents:",
      "- `copilot` GitHub Copilot · 3 models",
    ]);
    expect(agentsLines([agent("pi", "", 1)])).toEqual(["agents:", "- `pi` · 1 model"]);
    expect(agentsLines([agent("pi", "pi")])).toEqual(["agents:", "- `pi` · no models yet"]);
  });

  test("the attached agent is marked, and only it", () => {
    const rows = agentsLines([agent("a"), agent("b")], "b");
    expect(rows[1]).toBe("- `a` · no models yet");
    expect(rows[2]).toBe("- `b` · no models yet ← here");
  });

  test("a long catalog is capped with an explicit remainder", () => {
    const many = Array.from({ length: 20 }, (_, i) => agent(`a${i}`));
    const rows = agentsLines(many);
    expect(rows.length).toBe(1 + 15 + 1);
    expect(rows.at(-1)).toBe("- +5 more");
  });
});

// `lastActivityLine` renders the newest activity of a chat for /status: the
// active turn's (or last completed turn's) latest renderable response part.
// Data is passed in explicitly and typed structurally, like `modelLineOf`.

describe("lastActivityLine", () => {
  const md = (content: string) => ({ kind: "markdown", id: "p1", content });
  const tool = (status: string, displayName = "Read file") => ({
    kind: "toolCall",
    toolCall: { toolCallId: "t1", toolName: "read", displayName, status },
  });

  test("an active turn's last markdown part is shown, flattened and tail-truncated", () => {
    const state = { activeTurn: { responseParts: [md("first"), md("done\nwith **markdown**")] } };
    expect(lastActivityLine(state)).toBe("done with **markdown**");
  });

  test("a tool call part renders with its display name and status word", () => {
    expect(lastActivityLine({ activeTurn: { responseParts: [tool("running")] } }))
      .toBe("⚒ Read file (running)");
    expect(lastActivityLine({ turns: [{ responseParts: [tool("completed")] }] }))
      .toBe("⚒ Read file (done)");
    expect(lastActivityLine({ turns: [{ responseParts: [tool("running", "")] }] }))
      .toBe("⚒ read (running)");
  });

  test("a reasoning part renders as thinking", () => {
    expect(lastActivityLine({ activeTurn: { responseParts: [{ kind: "reasoning", id: "r1", content: "pondering" }] } }))
      .toBe("thinking…");
  });

  test("an error part renders its message tail", () => {
    expect(lastActivityLine({ turns: [{ responseParts: [{ kind: "error", error: { message: "boom: " + "x".repeat(200) } }] }] }))
      .toBe("…" + "x".repeat(199));
  });

  test("non-renderable or empty parts are skipped in favor of the previous part", () => {
    expect(lastActivityLine({ activeTurn: { responseParts: [md("answer"), { kind: "contentRef" }, md("")] } }))
      .toBe("answer");
  });

  test("an input request without a response means waiting for an answer", () => {
    expect(lastActivityLine({ activeTurn: { responseParts: [{ kind: "inputRequest", request: {} }] } }))
      .toBe("waiting for answer");
  });

  test("no turns, no parts, or no renderable part yields no line", () => {
    expect(lastActivityLine(undefined)).toBeUndefined();
    expect(lastActivityLine({})).toBeUndefined();
    expect(lastActivityLine({ turns: [] })).toBeUndefined();
    expect(lastActivityLine({ activeTurn: { responseParts: [] } })).toBeUndefined();
    expect(lastActivityLine({ turns: [{ responseParts: [{ kind: "contentRef" }] }] })).toBeUndefined();
  });
});
