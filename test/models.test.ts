// Integration: /model (spec §4) — the paginated model picker for the attached
// session's agent. The protocol has no listModels command: models are root
// state (`RootState.agents[].models`), and a selection rides on every
// dispatched turn as `Message.model`.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, lastKeyboardReply, makeRig, sleep, untilDisconnected, untilReply, type Rig } from "./rig";

let rig: Rig;

beforeAll(async () => {
  // One agent: /new skips the agent picker and goes straight to the folder
  // picker; "Use host default folder" then creates without a folder.
  rig = await makeRig({ turnReply: (text) => `echo: ${text}` });
});

afterAll(async () => {
  await rig.close();
});

/** model id of the most recent dispatched pendingMessageSet carrying `text`. */
async function dispatchedModel(text: string): Promise<{ id?: string } | undefined> {
  const deadline = Date.now() + 4000;
  for (;;) {
    const hit = rig.host.receivedActions
      .filter((a) => a.action?.type === "chat/pendingMessageSet" && a.action?.message?.text === text)
      .at(-1);
    if (hit) return hit.action?.message?.model;
    if (Date.now() > deadline) throw new Error(`no dispatch for ${text}`);
    await sleep(5);
  }
}

async function attachAndOpenModelPicker(): Promise<void> {
  await rig.owner.sendCommand("new");
  await acceptFolderPicker(rig.owner);
  await untilReply(rig.owner, (t) => /New session started/i.test(t));
  await rig.owner.sendCommand("model");
  await untilReply(rig.owner, (t) => /Pick a model for test-agent/i.test(t));
}

describe("/model", () => {
  test("without a session attached: refused", async () => {
    await rig.owner.sendCommand("model");
    await untilReply(rig.owner, (t) => /No session attached/i.test(t));
  });

  test("lists the agent's models as <provider>/<model> buttons", async () => {
    await attachAndOpenModelPicker();
    const reply = await lastKeyboardReply(rig.owner);
    expect(reply.buttons.some((b) => b.text === "test-agent/Test Model")).toBe(true);
  });

  test("picking a model applies it to this session's turns", async () => {
    const reply = await lastKeyboardReply(rig.owner);
    const pick = reply.buttons.find((b) => b.text === "test-agent/Test Model")!;
    await reply.clickButton({ callbackData: pick.callbackData! });
    await untilReply(rig.owner, (t) => /Model for this session: test-agent\/Test Model/i.test(t));
    await rig.owner.sendText("hello model");
    await untilReply(rig.owner, (t) => t.includes("echo: hello model"));
    expect(await dispatchedModel("hello model")).toEqual({ id: "test-model" });
  });

  test("the chosen model is marked and shown in /status", async () => {
    await rig.owner.sendCommand("model");
    await untilReply(rig.owner, (t) => /Pick a model for test-agent/i.test(t));
    const reply = await lastKeyboardReply(rig.owner);
    expect(reply.buttons.some((b) => b.text === "test-agent/Test Model ✓")).toBe(true);
    await rig.owner.sendCommand("status");
    // /status is a dedicated reply now (the pinned card was removed): the
    // model line lands in the reply text itself.
    await untilReply(rig.owner, (t) => /model: <code>test-agent\/Test Model<\/code> \(picked\)/i.test(t));
  });

  test("paginates: eight per page with more/prev navigation", async () => {
    const tenModels = Array.from({ length: 10 }, (_, i) => ({
      id: `m${i + 1}`,
      name: `Model ${i + 1}`,
      provider: "page-agent",
    }));
    await rig.killHost();
    await untilDisconnected(rig.mhc);
    await rig.swapInNewHost({
      agents: [{
        provider: "page-agent",
        displayName: "Page Agent",
        description: "mock",
        models: tenModels,
      }],
      turnReply: (text) => `echo: ${text}`,
    });
    // The stale attachment points at a session on the dead host; a plain
    // message re-verifies, detaches, and starts fresh on the new host — whose
    // default agent is page-agent.
    await rig.owner.sendText("reset");
    await untilReply(rig.owner, (t) => /New session started/i.test(t));
    await rig.owner.sendCommand("model");
    await untilReply(rig.owner, (t) => /Pick a model for page-agent/i.test(t));
    const page1 = await lastKeyboardReply(rig.owner);
    const labels1 = page1.buttons.map((b) => b.text);
    // Eight model buttons on page one, plus the navigation row.
    expect(labels1.filter((t) => /^page-agent\//.test(t)).length).toBe(8);
    expect(labels1.some((t) => /more ▶ \(2\/2\)/.test(t))).toBe(true);
    const more = page1.buttons.find((b) => /more ▶/.test(b.text))!;
    await page1.clickButton({ callbackData: more.callbackData! });
    await untilReply(rig.owner, (t) => /Pick a model for page-agent/i.test(t));
    const page2 = await lastKeyboardReply(rig.owner);
    const labels2 = page2.buttons.map((b) => b.text);
    expect(labels2.some((t) => t === "page-agent/Model 9")).toBe(true);
    expect(labels2.some((t) => t === "page-agent/Model 10")).toBe(true);
    expect(labels2.some((t) => /◀ prev/.test(t))).toBe(true);
    // A pick from page two applies like any other.
    const pick = page2.buttons.find((b) => b.text === "page-agent/Model 10")!;
    await page2.clickButton({ callbackData: pick.callbackData! });
    await untilReply(rig.owner, (t) => /Model for this session: page-agent\/Model 10/i.test(t));
    await rig.owner.sendText("hello page");
    await untilReply(rig.owner, (t) => t.includes("echo: hello page"));
    expect(await dispatchedModel("hello page")).toEqual({ id: "m10" });
  });

  test("an agent with no models says so", async () => {
    await rig.killHost();
    await untilDisconnected(rig.mhc);
    await rig.swapInNewHost({
      agents: [{ provider: "bare-agent", displayName: "Bare", description: "mock", models: [] }],
      turnReply: (text) => `echo: ${text}`,
    });
    await rig.owner.sendText("reset");
    await untilReply(rig.owner, (t) => /New session started/i.test(t));
    await rig.owner.sendCommand("model");
    await untilReply(rig.owner, (t) => /No models advertised for bare-agent/i.test(t));
  });

  test("models filled in after the first snapshot are picked up on the next /model", async () => {
    // Boot with the host's model list still empty (backends probed lazily).
    await rig.killHost();
    await untilDisconnected(rig.mhc);
    await rig.swapInNewHost({
      agents: [{ provider: "late-agent", displayName: "Late", description: "mock", models: [] }],
      turnReply: (text) => `echo: ${text}`,
    });
    await rig.owner.sendText("reset");
    await untilReply(rig.owner, (t) => /New session started/i.test(t));
    await rig.owner.sendCommand("model");
    await untilReply(rig.owner, (t) => /No models advertised for late-agent/i.test(t));
    // The host's probe answers: root state now carries models. No
    // agentsChanged push — a fresh subscribe must still see them.
    rig.host.setAgents([{
      provider: "late-agent",
      displayName: "Late",
      description: "mock",
      models: [{ id: "late-model", name: "Late Model", provider: "late-agent" }],
    }]);
    await rig.owner.sendCommand("model");
    await untilReply(rig.owner, (t) => /Pick a model for late-agent/i.test(t));
    const reply = await lastKeyboardReply(rig.owner);
    expect(reply.buttons.some((b) => b.text === "late-agent/Late Model")).toBe(true);
  });
});

describe("/model <filter>", () => {
  /** Attach on a rig whose agent advertises a known-mix of models. */
  async function makeMixedRig(): Promise<Rig> {
    return makeRig({
      turnReply: (t) => `echo: ${t}`,
      agents: [{
        provider: "test-agent",
        displayName: "Test Agent",
        description: "mock",
        models: [
          { id: "qwen3-30b", name: "Qwen3 30B", provider: "test-agent" },
          { id: "qwen2.5-coder", name: "qwen2.5-coder-7b", provider: "test-agent" },
          { id: "llama-3", name: "Llama 3", provider: "test-agent" },
        ],
      }],
    });
  }

  async function attach(local: Rig): Promise<void> {
    await local.owner.sendCommand("new");
    await acceptFolderPicker(local.owner);
    await untilReply(local.owner, (t) => /New session started/i.test(t));
  }

  test("an argument filters the list case-insensitively", async () => {
    const local = await makeMixedRig();
    try {
      await attach(local);
      await local.owner.sendCommand("model", "QWEN");
      await untilReply(local.owner, (t) => /Pick a model for test-agent/i.test(t));
      const reply = await lastKeyboardReply(local.owner);
      const labels = reply.buttons.map((b) => b.text);
      expect(labels).toContain("test-agent/Qwen3 30B");
      expect(labels).toContain("test-agent/qwen2.5-coder-7b");
      expect(labels.some((t) => /llama/i.test(t))).toBe(false);
    } finally {
      await local.close();
    }
  });

  test("a filter with a single match applies it immediately, no keyboard", async () => {
    const local = await makeMixedRig();
    try {
      await attach(local);
      await local.owner.sendCommand("model", "llama-3");
      await untilReply(local.owner, (t) => /Model for this session: test-agent\/Llama 3/i.test(t));
      // And it rides the next turn like a tapped pick would.
      await local.owner.sendText("hello single");
      await untilReply(local.owner, (t) => t.includes("echo: hello single"));
      const dispatched = local.host.receivedActions
        .filter((a) => a.action?.type === "chat/pendingMessageSet" && a.action?.message?.text === "hello single")
        .at(-1);
      expect(dispatched?.action?.message?.model).toEqual({ id: "llama-3" });
    } finally {
      await local.close();
    }
  });

  test("a filter with no matches says so instead of showing an empty keyboard", async () => {
    const local = await makeMixedRig();
    try {
      await attach(local);
      await local.owner.sendCommand("model", "mistral");
      await untilReply(local.owner, (t) => /No models match "mistral"/i.test(t));
    } finally {
      await local.close();
    }
  });
});

describe("/model session-config sources", () => {
  /** Attach via /new's folder picker, then open the /model keyboard. */
  async function attachAndPick(local: Rig): Promise<void> {
    await local.owner.sendCommand("new");
    const keyboard = await lastKeyboardReply(local.owner, 2000);
    const done = keyboard.buttons.flat().find((b) => b.callbackData?.startsWith("fdef:"))!;
    await local.owner.sendCallbackQuery(done.callbackData!);
    await untilReply(local.owner, (t) => /New session started/i.test(t));
    await local.owner.sendCommand("model");
    await untilReply(local.owner, (t) => /Pick a model/.test(t));
  }

  test("the pre-creation config schema supplies models (resolveSessionConfig)", async () => {
    const local = await makeRig({
      turnReply: (t) => `echo: ${t}`,
      sessionConfig: {
        schema: { properties: { model: { enum: ["cfg-model"], enumLabels: ["Cfg Model"] } } },
      },
    });
    try {
      await attachAndPick(local);
      const reply = await lastKeyboardReply(local.owner);
      expect(reply.buttons.some((b) => b.text === "test-agent/Cfg Model")).toBe(true);
    } finally {
      await local.close();
    }
  });

  test("a session-state config WITHOUT a model property never leaks other enum controls (reasoning effort)", async () => {
    // Live bug: the first source's "modelish" fallback grabbed any string-enum
    // config property, so a second /model showed reasoning-effort options
    // instead of models. The session-state source must read exactly the
    // `model` property, like the pre-creation source.
    const local = await makeRig({
      turnReply: (t) => `echo: ${t}`,
      sessionStateConfig: {
        schema: {
          properties: {
            reasoningEffort: { type: "string", enum: ["low", "medium", "high"] },
          },
        },
      },
      // The catalog carries the real model list.
      agents: [{ provider: "test-agent", displayName: "Test Agent", description: "mock", models: [{ id: "test-model", name: "Test Model", provider: "test-agent" }] }],
    });
    try {
      await attachAndPick(local);
      const reply = await lastKeyboardReply(local.owner);
      expect(reply.buttons.some((b) => b.text === "test-agent/Test Model")).toBe(true);
      expect(reply.buttons.some((b) => /^(test-agent\/)?(low|medium|high)$/i.test(b.text))).toBe(false);
    } finally {
      await local.close();
    }
  });

  test("a session-state config WITH a model property supplies models", async () => {
    const local = await makeRig({
      turnReply: (t) => `echo: ${t}`,
      sessionStateConfig: {
        schema: {
          properties: {
            model: { type: "string", enum: ["ss-model"], enumLabels: ["SS Model"] },
          },
        },
      },
    });
    try {
      await attachAndPick(local);
      const reply = await lastKeyboardReply(local.owner);
      expect(reply.buttons.some((b) => b.text === "test-agent/SS Model")).toBe(true);
    } finally {
      await local.close();
    }
  });

  test("enumDynamic models come from sessionConfigCompletions", async () => {
    const local = await makeRig({
      turnReply: (t) => `echo: ${t}`,
      sessionConfig: { schema: { properties: { model: { enumDynamic: true } } } },
      configCompletions: [{ value: "dyn-1", label: "Dyn 1" }],
    });
    try {
      await attachAndPick(local);
      const reply = await lastKeyboardReply(local.owner);
      expect(reply.buttons.some((b) => b.text === "test-agent/Dyn 1")).toBe(true);
    } finally {
      await local.close();
    }
  });
});

