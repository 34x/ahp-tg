# Image attachments (plan)

Bare-minimum pass of images to the agent: TG **photos only**, entirely
in-memory, dispatched as AHP `embeddedResource` message attachments.
Documents, HEIC, downscaling, text files, PDF — parked (see Non-goals).

## Why this shape

- The server side already exists: ahpd converts `Message.attachments` into
  ACP content blocks (`thirdparty/ahpd/packages/sdk/src/resources/attachments.ts`,
  `partsOf`) — images become `image` blocks when the agent's
  `promptCapabilities.image` says it accepts them. The bridge only has to
  produce the attachment.
- `embeddedResource` carries base64 + contentType inline; no files on disk,
  nothing to clean up, workdir/worktree untouched.

## Design

1. **Routing (src/tg/bot.ts)**
   - `bot.on("::photo")`: take the largest size → `file_id` →
     `bridge.handleImage(chatId, label, fileId)`.
   - Documents and every other non-text update keep today's
     `handleNonText` behavior.
2. **Download in memory**
   - `ctx.api.getFile(fileId)` → `file.url` (grammy helper) → `fetch` →
     `Buffer`. No fs anywhere.
3. **Constraint check**
   - TG pre-compresses photo variants server-side, so the buffer is expected
     ≤5 MB and well under 1568 px. The Bot API does not guarantee it: if the
     buffer exceeds **5 MB** (ahpd `IMAGE_LIMIT`), reject with an inline TG
     reply. No normalization, no fallback, no silent reference downgrade.
4. **Dispatch (src/bridge.ts)**
   - `chat/pendingMessageSet` with
     `message: { attachments: [{ type: "embeddedResource", data: base64,
     contentType, label, displayKind: "image" }] }`. Photo-only: no text.
   - One turn per photo. No attachment state on the bridge `attachment`
     object; nothing new to persist or restore.
5. **Failure surface**
   - Oversize at check → inline TG reply, nothing dispatched.
   - ACP/provider rejection of a well-formed image → the existing error-turn
     rendering (src/bridge.ts:2295). No extra bridge handling.

## Testing (e2e-first)

- Red phase: grammy-testing photo update → MockAhpHost asserts the dispatched
  `pendingMessageSet` carries the `embeddedResource` (base64, contentType,
  label); turn completes.
- Oversize photo (synthetic >5 MB) → inline reply, no dispatch.
- Provider-rejection e2e → the error turn is visible to the user (no hang).
- Live probe on stg from an iPhone: send a photo; first real check that
  TG-compressed photos flow end to end. Record findings in pitfalls.md.

## Live result (2026-11-15, iPhone photo via stg)

Worked end to end: TG-compressed photo (~243 KB) downloaded in memory,
dispatched as `embeddedResource`, ahpd persisted it as a snapshot resource
attachment and inlined it as an ACP image block — the agent saw the picture.
The trust gate intercepted the first attempt (Allow tap, then resend), as
designed. Details in pitfalls.md, "Image attachments".

## Effort

~0.5–1 day: routing + download (1–2 h), dispatch threading (2–3 h),
e2e red→green (2–3 h), pitfalls/docs (30 min).

## Non-goals (parked)

- `::document` originals and HEIC (iPhone document sends) — need a decode
  path (heic2any) before they can be inlined at all.
- On-the-fly downscale (jimp) for oversized documents.
- Text files, PDF (ahpd never inlines PDF; it only becomes a reference line),
  tmp-dir/resource path, bridge-side caps beyond the 5 MB check.
