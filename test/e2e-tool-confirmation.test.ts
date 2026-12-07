// E2E: tool-call confirmation (permission prompts) over Telegram.
//
// Live-verified ahpd behavior (docs/pitfalls.md "Tool confirmation"): a
// gated tool arrives as toolCallStart → toolCallReady {confirmed:
// "not-needed"} → toolCallReady {invocationMessage, confirmationTitle,
// options} + session/inputNeededSet {kind:"toolConfirmation"}. The client
// answers with chat/toolCallConfirmed (approve: {approved:true,
// confirmed:"user-action", selectedOptionId} / deny via option:
// {approved:false, selectedOptionId}, no reason field).
//
// RED phase: the bridge currently answers the permission ask with the
// "waiting for input this bot cannot handle yet" fallback and no buttons.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acceptFolderPicker,
  lastKeyboardReply,
  makeRig,
  untilReply,
  type Rig,
} from "./rig";

const AHpd_OPTIONS = [
  { id: "once", label: "Allow once", kind: "approve", group: 1 },
  { id: "always", label: "Always allow", kind: "approve", group: 1 },
  { id: "reject", label: "Reject", kind: "deny", group: 2 },
] as const;

async function startSession(rig: Rig): Promise<void> {
  await rig.owner.sendCommand("new");
  await acceptFolderPicker(rig.owner);
  await untilReply(rig.owner, (t) => /New session started/.test(t));
}

describe("gated tool call surfaces an approval prompt", () => {
  const rig = { current: undefined as unknown as Rig };
  beforeAll(async () => {
    rig.current = await makeRig({
      turnReply: () => "done after approval",
      toolConfirmation: {
        toolName: "read",
        invocationMessage: "Read /etc/hosts",
        confirmationTitle: "/etc",
        toolInput: { filepath: "/etc/hosts" },
        options: [...AHpd_OPTIONS],
      },
    });
  });
  afterAll(async () => {
    await rig.current.close();
  });

  test("prompt renders the confirmation with the host's options as buttons", async () => {
    const r = rig.current;
    await startSession(r);
    await r.owner.sendText("read /etc/hosts");
    // A keyboard reply appears with the host's options verbatim, and it is
    // NOT the "cannot handle yet" fallback.
    const kb = await lastKeyboardReply(r.owner);
    expect(kb.text).not.toContain("cannot handle yet");
    // The call is identifiable with labeled fields: the host's title and
    // invocation message, the tool name (bold) and formatted arguments
    // (monospace, 2-indent JSON).
    expect(kb.text).toContain("title:");
    expect(kb.text).toContain("message:");
    expect(kb.text).toContain("tool: <b>read</b>");
    expect(kb.text).toContain("args: <pre>");
    expect(kb.text).toContain('\n  "filepath"');
    expect(kb.text).toContain("/etc/hosts");
    const labels = kb.buttons.flat().map((b) => b.text);
    expect(labels).toEqual(["Allow once", "Always allow", "Reject"]);
  });

  test("tapping Allow once approves and the turn completes", async () => {
    const r = rig.current;
    const kb = await lastKeyboardReply(r.owner);
    const once = kb.buttons.flat().find((b) => b.text === "Allow once")!;
    await r.owner.sendCallbackQuery(once.callbackData!);
    await untilReply(r.owner, (t) => t.includes("done after approval"));
    // The prompt message is marked 🤝 so the outcome is visible at a glance.
    expect(r.reactions.includes("🤝")).toBe(true);
    const conf = r.host.receivedActions.find((a) => a.action?.type === "chat/toolCallConfirmed")!.action;
    expect(conf.approved).toBe(true);
    expect(conf.confirmed).toBe("user-action");
    expect(conf.selectedOptionId).toBe("once");
  });
});

describe("denying via the host's option", () => {
  const rig = { current: undefined as unknown as Rig };
  beforeAll(async () => {
    rig.current = await makeRig({
      turnReply: () => "should not be used",
      toolConfirmation: {
        toolName: "read",
        invocationMessage: "Read /etc/hosts",
        confirmationTitle: "/etc",
        toolInput: { filepath: "/etc/hosts" },
        options: [...AHpd_OPTIONS],
      },
    });
  });
  afterAll(async () => {
    await rig.current.close();
  });

  test("tapping Reject denies without a reason field and ends the turn", async () => {
    const r = rig.current;
    await startSession(r);
    await r.owner.sendText("read /etc/hosts");
    const kb = await lastKeyboardReply(r.owner);
    const reject = kb.buttons.flat().find((b) => b.text === "Reject")!;
    await r.owner.sendCallbackQuery(reject.callbackData!);
    await untilReply(r.owner, (t) => t.includes("denied"));
    // The prompt message is marked 😢 so the outcome is visible at a glance.
    expect(r.reactions.includes("😢")).toBe(true);
    const conf = r.host.receivedActions.find((a) => a.action?.type === "chat/toolCallConfirmed")!.action;
    expect(conf.approved).toBe(false);
    expect(conf.selectedOptionId).toBe("reject");
    expect(conf.reason).toBeUndefined();
  });
});

describe("ungated tool call (control): no prompt, straight to the result", () => {
  const rig = { current: undefined as unknown as Rig };
  beforeAll(async () => {
    rig.current = await makeRig({
      turnReply: () => "pong",
      turnIntermediateParts: () => [{ kind: "toolCall", toolName: "read" }],
    });
  });
  afterAll(async () => {
    await rig.current.close();
  });

  test("completed tool call needs no confirmation", async () => {
    const r = rig.current;
    await startSession(r);
    await r.owner.sendText("read /etc/hosts");
    await untilReply(r.owner, (t) => t.includes("pong"));
    expect(r.host.receivedActions.some((a) => a.action?.type === "chat/toolCallConfirmed")).toBe(false);
  });
});
