// E2E: resuming a conversation after the host daemon restarts.
//
// The live-host fact under test (docs/pitfalls.md §Session identity, verified
// against ahpd 0.14.0; thirdparty/ahpd sdk/src/host/routing.ts `nameOf`,
// catalogue.ts kept-row): a session is HELD under the URI the client named
// (`ahp-session:/<uuid>`, reference-host behavior), but after a daemon
// restart the store LISTS it under its recorded provider name —
// `opencode-acp:/<uuid>`. Catalog summaries carry no chat fields (ahpd's
// don't), so correlating the renamed row back to the attached session is
// only possible by session id. This is exactly what sameSession() exists
// for; if the correlation breaks, the bridge silently abandons the
// conversation and starts a brand-new session on the next message.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptFolderPicker, makeRig, untilDispatched, untilReply, type Rig } from "./rig";
import type { MockSession } from "./mock-ahp-host";

let rig: Rig;

beforeAll(async () => {
  rig = await makeRig({ turnReply: () => "pong" });
});

afterAll(async () => {
  await rig.close();
});

describe("resume after host restart", () => {
  test("a session renamed by the restarted host is still the attached conversation", async () => {
    // ── Start a conversation ────────────────────────────────────────────
    // INPUT:  the owner asks for a new session and accepts the default folder.
    await rig.owner.sendCommand("new");
    await acceptFolderPicker(rig.owner);

    // OUTPUT: the session is up. At creation the catalog holds the
    // client-minted name, `ahp-session:/<uuid>`.
    await untilReply(rig.owner, (t) => /New session started/.test(t));
    const created = rig.host.listSessions()[0]!;
    expect(created.resource).toMatch(/^ahp-session:\//);
    const chat = created.defaultChat;

    // ── The daemon restarts ─────────────────────────────────────────────
    // The host dies and comes back. Its store now lists the same session
    // under the recorded provider name (`opencode-acp:/<uuid>` — the
    // live-verified rename), with no chat fields in the catalog row, and
    // keeps answering the session channel under the creation alias.
    const uuid = created.resource.replace(/^ahp-session:\//, "");
    const renamed: MockSession = {
      ...created,
      resource: `opencode-acp:/${uuid}`,
      createdAs: created.resource,
    };
    await rig.killHost();
    await rig.swapInNewHost({ turnReply: () => "pong", sessions: [renamed] });

    // ── The conversation continues ──────────────────────────────────────
    // INPUT:  the owner says "ping" — same conversation, no /new, no notice.
    await rig.owner.sendText("ping");

    // OUTPUT: the answer arrives in Telegram...
    await untilReply(rig.owner, (t) => t.includes("pong"));

    // ...and it came from the SAME conversation: the ping was dispatched to
    // the original session's chat, and the host still holds exactly one
    // session. A broken correlation would have silently created a second
    // one (first contact) — the user's context would be gone.
    await untilDispatched(rig.host, "chat/pendingMessageSet", "ping", chat);
    expect(rig.host.listSessions()).toHaveLength(1);
    expect(rig.host.listSessions()[0]!.resource).toBe(`opencode-acp:/${uuid}`);
  });
});
