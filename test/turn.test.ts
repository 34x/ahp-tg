// Integration: plain-text turn round-trip (spec v0.1.0 §3, §9 "turn with tool
// calls" happy path).
//
// Reuses the shared rig. The long canned reply exercises the Telegram-side
// chunker end to end: the tail (and its "n/total" label) must arrive.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { makeRig, untilReply, type Rig } from "./rig";

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({
    turnReply: (text) => `Canned answer to: ${text}\n` + "x".repeat(9000),
  });
});

afterAll(async () => {
  await rig.close();
});

describe("plain-text turn", () => {
  test("owner's follow-up arrives back as the host's reply, chunked", async () => {
    await rig.owner.sendText("hello there");
    await untilReply(rig.owner, (t) => /session/i.test(t));

    await rig.owner.sendText("what is AHP?");
    await untilReply(rig.owner, (t) => t.startsWith("1/"));
    // The last chunk carries the tail and its closing number.
    await untilReply(rig.owner, (t) => t.includes("/") && t.includes("x".repeat(200)) && /^\d+\/\d+/.test(t));
  });

  test("a second turn on the same session also round-trips", async () => {
    await rig.owner.sendText("and again?");
    await untilReply(rig.owner, (t) => t.includes("Canned answer to: and again?"));
  });
});
