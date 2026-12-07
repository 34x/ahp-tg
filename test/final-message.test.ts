// E2E: at turn end the bot posts the turn's FINAL message, not the full
// transcript. A multi-round turn looks like: intermediate markdown narration,
// tool-call part, then the final markdown answer (protocol: "derive display
// text by concatenating markdown parts" — but only the trailing run, from the
// bottom up to the first non-markdown part, is the turn's answer).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, makeRig, untilDispatched, untilReply, type Rig } from "./rig";

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({
    turnReply: () => "final answer",
    turnIntermediateParts: () => [
      { kind: "markdown", content: "Let me check the repo state first." },
      { kind: "toolCall", toolName: "run_command" },
      { kind: "reasoning", content: "thinking hard" },
    ],
  });
});

afterAll(async () => {
  await rig.close();
});

describe("final message at turn end", () => {
  test("only the trailing markdown run is posted, intermediate rounds are not", async () => {
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);
    await untilReply(rig.owner, (t) => /New session started/.test(t));

    await rig.owner.sendText("what changed?");
    const session = rig.host.listSessions()[0]!;
    await untilDispatched(rig.host, "chat/pendingMessageSet", "what changed?", session.defaultChat);

    // The final answer arrives.
    await untilReply(rig.owner, (t) => t.includes("final answer"));

    // And NOTHING else does: the intermediate narration and the reasoning
    // never reach Telegram — every reply is either the session confirmation
    // or the final answer itself.
    const texts = rig.owner.replies.all.map((m) => m.text ?? "");
    expect(texts.some((t) => t.includes("Let me check the repo state first."))).toBe(false);
    expect(texts.some((t) => t.includes("thinking hard"))).toBe(false);
  });
});
