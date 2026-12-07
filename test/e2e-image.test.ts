// E2E: a Telegram photo reaches the agent as an AHP message attachment.
//
// The photo update flows grammy-testing → real bot → real Bridge → real AHP
// client → MockAhpHost, which asserts the dispatched `chat/pendingMessageSet`
// carries an `embeddedResource` attachment with the downloaded bytes. The
// Telegram file CDN is the only far-end double: `downloadFile` maps file_id
// to bytes (docs/image.md).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, lastKeyboardReply, makeRig, untilReply, type Rig } from "./rig";
import type { MockAhpHost } from "./mock-ahp-host";

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({
    turnReply: () => "seen",
    photoBytes: new Map([
      ["photo-small", new Uint8Array(1024).fill(1)],
      ["photo-huge", new Uint8Array(5 * 1024 * 1024 + 1)],
    ]),
  });
});

afterAll(async () => {
  await rig.close();
});

function dispatchedImages(host: MockAhpHost): Array<Record<string, any>> {
  return host.receivedActions
    .filter((a) => a.action?.type === "chat/pendingMessageSet")
    .map((a) => a.action?.message?.attachments?.[0])
    .filter(Boolean);
}

function dispatchedTexts(host: MockAhpHost): Array<string> {
  return host.receivedActions
    .filter((a) => a.action?.type === "chat/pendingMessageSet")
    .map((a) => a.action?.message?.text ?? "");
}

/** The latest trust dialog the bot rendered for this user. */
function trustDialog(user: ReturnType<Rig["chats"]["newUser"]>) {
  const dialog = [...user.replies.all].reverse().find((r) => (r.text ?? "").includes("Trust this folder"));
  if (dialog === undefined) throw new Error("no trust dialog rendered");
  return dialog;
}

describe("photo → agent", () => {
  test("a TG photo is dispatched as an embeddedResource image attachment", async () => {
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);
    await untilReply(rig.owner, (t) => /New session started/.test(t));

    await rig.owner.sendPhoto("photo-small", { caption: "look" });

    // The image crossed the bridge: one dispatched message, photo-only text,
    // the attachment inline in it.
    const deadline = Date.now() + 4000;
    while (dispatchedImages(rig.host).length === 0) {
      if (Date.now() > deadline) throw new Error("no pendingMessageSet with an attachment");
      await new Promise((r) => setTimeout(r, 5));
    }
    const att = dispatchedImages(rig.host)[0]!;
    expect(att.type).toBe("embeddedResource");
    expect(att.contentType).toBe("image/jpeg");
    expect(att.displayKind).toBe("image");
    expect(att.data).toBe(Buffer.from(new Uint8Array(1024).fill(1)).toString("base64"));
    // The caption is the turn's text, not just the attachment's filename: a
    // photo with a caption is a question attached to a picture, and a turn
    // whose text is empty leaves the model holding an image with no ask.
    expect(dispatchedTexts(rig.host)[0]).toBe("look");

    // The mock answers; the reply is visible in Telegram.
    await untilReply(rig.owner, (t) => t.includes("seen"));
  });

  test("an oversized photo is rejected inline, nothing dispatched", async () => {
    const before = dispatchedImages(rig.host).length;
    await rig.owner.sendPhoto("photo-huge");

    // Telegram-side rejection, not a dispatch: the reply names the limit and
    // the host saw no further pendingMessageSet.
    await untilReply(rig.owner, (t) => /5 MB/.test(t));
    expect(dispatchedImages(rig.host).length).toBe(before);
    expect(dispatchedImages(rig.host).length).toBeGreaterThan(0); // from test 1
  });

  test("a photo caught by the trust gate is held and auto-sent after Allow", async () => {
    const gated = await makeRig({
      turnReply: () => "seen",
      trustRefuse: true,
      photoBytes: new Map([["photo-held", new Uint8Array(1024).fill(2)]]),
    });
    try {
      await gated.owner.sendText("kick off");
      await untilReply(gated.owner, (t) => /session/i.test(t));

      // Photo arrives first: the trust dialog appears, nothing is dispatched.
      await gated.owner.sendPhoto("photo-held", { caption: "later" });
      await untilReply(gated.owner, (t) => /Trust this folder/.test(t));
      expect(gated.host.receivedActions.some((d) => d.action?.type === "chat/pendingMessageSet")).toBe(false);

      // Allow: the held photo flows without "send again" — like a held text.
      const keyboard = await lastKeyboardReply(gated.owner);
      await keyboard.clickButton("Allow");
      const deadline = Date.now() + 4000;
      while (dispatchedImages(gated.host).length === 0) {
        if (Date.now() > deadline) throw new Error("held photo was not dispatched after Allow");
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(dispatchedImages(gated.host)[0]!.data).toBe(Buffer.from(new Uint8Array(1024).fill(2)).toString("base64"));
      // The held photo rides with its caption as the turn's text.
      expect(dispatchedTexts(gated.host)).toContain("later");
      await untilReply(gated.owner, (t) => t.includes("seen"));
    } finally {
      await gated.close();
    }
  });

  test("trust is asked when the folder is picked, not at the first message", async () => {
    const gated = await makeRig({ turnReply: (t) => `ok: ${t}`, trustRefuse: true });
    try {
      await gated.owner.sendCommand("new");
      await acceptFolderPicker(gated.owner);

      // The dialog appears together with the session-started confirmation —
      // no user message needed.
      await untilReply(gated.owner, (t) => /New session started/.test(t));
      await untilReply(gated.owner, (t) => /Trust this folder/.test(t));
      expect(gated.host.receivedActions.some((d) => d.action?.type === "root/configChanged")).toBe(false);

      // Allow once; afterwards text just flows — no per-message gate.
      await trustDialog(gated.owner).clickButton("Allow");
      await gated.owner.sendText("hello");
      await untilReply(gated.owner, (t) => t === "ok: hello");
      expect(gated.owner.replies.all.filter((r) => (r.text ?? "").includes("Trust this folder")).length).toBe(1);
    } finally {
      await gated.close();
    }
  });

  test("trust is asked when a session is attached, not at the first message", async () => {
    const gated = await makeRig({ turnReply: (t) => `ok: ${t}`, trustRefuse: true });
    try {
      // A session exists from a first contact whose dialog was denied: the
      // folder stays untrusted.
      await gated.owner.sendText("kick off");
      await untilReply(gated.owner, (t) => /Trust this folder/.test(t));
      await (await lastKeyboardReply(gated.owner)).clickButton("Deny");

      // Re-attach via /sessions: the dialog appears AT the attach, before
      // any message is sent.
      await gated.owner.sendCommand("sessions");
      await untilReply(gated.owner, (t) => /Pick a session/.test(t));
      const btn = (await lastKeyboardReply(gated.owner)).buttons
        .flat()
        .find((b) => b.callbackData?.startsWith("session:"));
      expect(btn).toBeDefined();
      await (await lastKeyboardReply(gated.owner)).clickButton({ callbackData: btn!.callbackData! });

      await untilReply(gated.owner, (t) => /Attached to:/.test(t));
      // The attach dialog is a SECOND rendering; untilReply alone would race
      // onto the first one's text, so wait for two.
      const deadline = Date.now() + 4000;
      while (gated.owner.replies.all.filter((r) => (r.text ?? "").includes("Trust this folder")).length < 2) {
        if (Date.now() > deadline) throw new Error("attach did not render its own trust dialog");
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(gated.host.receivedActions.some((d) => d.action?.type === "root/configChanged")).toBe(false);

      await trustDialog(gated.owner).clickButton("Allow");
      await gated.owner.sendText("hello");
      await untilReply(gated.owner, (t) => t === "ok: hello");
    } finally {
      await gated.close();
    }
  });

  test("a provider rejection surfaces as the normal error turn", async () => {
    const failing = await makeRig({
      turnErrorReply: () => "provider rejected the image",
      photoBytes: new Map([["photo-ok", new Uint8Array(1024)]]),
    });
    try {
      await failing.owner.sendCommand("new");
      await acceptFolderPicker(failing.owner);
      await untilReply(failing.owner, (t) => /New session started/.test(t));

      await failing.owner.sendPhoto("photo-ok");

      // No special-casing: the same ⚠️ error surface a failing text turn gets.
      await untilReply(failing.owner, (t) => t.includes("⚠️") && t.includes("provider rejected the image"));
      expect(failing.host.receivedActions.filter((a) => a.action?.type === "chat/pendingMessageSet").length).toBe(1);
    } finally {
      await failing.close();
    }
  });
});
