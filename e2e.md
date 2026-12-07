# End-to-end testing

How we prove the bridge works — the philosophy, the concepts, and the rules
that keep the tests honest. Companion reading: `docs/spec.md` (what the bridge
must do), `docs/pitfalls.md` (what only breaks against the real host).

## Why this layer exists

The bridge's core features have historically broken "after a few changes"
because unit tests alone cannot see the seams. The bridge is a translator
between two protocols it does not own — AHP (upward, to the host) and the
Telegram Bot API (downward, to the user) — and every regression of this kind
lives at one of those two boundaries, where the shape of a message changes
underneath us. End-to-end tests exercise the *whole bridge, in the middle*,
and only replace the two far ends it talks to.

## The stack and its two seams

```
Telegram user  ──Bot API──  grammy bot  ──Bridge (ours, all real)──  AHP client SDK
                                        (all real, in-process)          │
                                                                    InMemoryTransport
                                                                           │
                                                                       ahpd (host)
```

- **AHP vs ACP** (`thirdparty/.../guide/ahp-and-acp.md`): ACP is the
  point-to-point agent protocol *below* the host. The bridge never speaks
  ACP; its upward seam is **AHP** (state sync, actions, serverSeq). So tests
  mock an AHP host, never an "ACP agent".
- The seam under test upward is the AHP wire; downward it is the Bot API.

## Philosophy

1. **Everything real except the far ends.** The rig runs the real grammy
   bot, the real Bridge, and the real `MultiHostClient`/SDK state machines.
   Doubles exist only where the outside world begins: `MockAhpHost` behind
   an `InMemoryTransport` pair (the SDK's supported test transport), and
   the grammy-testing user standing in for Telegram. A test that mocks
   anything *inside* the bridge is a unit test wearing an E2E costume.
2. **Doubles speak the real protocols.** `MockAhpHost` is protocol-faithful:
   subscriptions gate action delivery, snapshots answer "what is running
   now", turn events stream `responsePart` empty + `delta` appends, the
   catalog omits what ahpd omits (see `test/mock-ahp-host.ts` comments).
   The Telegram side mirrors real API behavior that matters (e.g. a second
   `answerCallbackQuery` for the same id rejects, as the live API would).
   A double that is friendlier than reality hides exactly the bugs this
   layer exists to catch.
3. **The user is the test language.** Tests read as conversations: every
   step is an INPUT (what the Telegram user does — a command, a text, a
   button press) or an OUTPUT (what the user sees — asserted on the
   grammy-testing side: `owner.replies`, keyboards, callback answers,
   reactions). The host mock is inspected only to prove a message *crossed*
   the seam, not as the primary assertion surface. If a reader cannot
   follow the test as "user does X, user sees Y", rewrite it.
4. **Determinism.** No real network, no sleeps-as-sync. All waits are
   event-driven (`untilReply`, `untilDispatched`, … poll 5ms against a
   deadline, and the failure message includes what was actually received).
   Reconnect policy is a fast constant backoff; timers under test (typing
   pulses) are asserted with the bridge's own constants.
5. **One rig, many scenarios.** `test/rig.ts` owns all machinery
   (host swapping for offline/recovery, reaction capture, waits). Tests own
   only the conversation. New test files import the rig and narrate.

## Core concepts

- **Rig** (`test/rig.ts`): assembles bot + bridge + client + mock host and
  hands the test an owner user, the host handle, and wait helpers.
- **MockAhpHost** (`test/mock-ahp-host.ts`): a hand-rolled AHP host —
  initialize/reconnect/subscribe/createSession/dispatchAction, scripted
  turns (`turnReply`, delays, errors, elicitation, trust) for scenario
  control without a model.
- **grammy-testing**: drives the real bot in-process — `chats.newUser()`,
  `sendText`/`sendCommand`/`sendCallbackQuery` dispatch synthetic updates
  through the real middleware chain; replies and raw API calls are captured
  for assertion.
- **Seam assertions**: `rig.host.receivedActions` proves the bridge
  dispatched the right AHP action to the right channel; `owner.replies` /
  `chats.outgoing.requests` prove the right Bot API calls went out.
- **Owner gating**: only the configured owner(s) can drive the bridge;
  tests include a stranger to prove messages are ignored.

## Approaches (tiers)

1. **Unit tests** (colocated `src/*.test.ts`): pure logic — the chunker,
  status bits, config. No rig, no sockets. Run with everything else under
  `bun run test` (which ignores `thirdparty/**`).
2. **E2E scenarios** (`test/*.test.ts`): the layer described here. Covers:
   first contact & concurrent session creation, turn round-trips and
   chunking, commands and keyboards, folder picker, session switching,
   failure modes (host offline → recovery), typing indicator, input
   elicitation, model picking, ordering.
3. **Planned: real-host smoke tier.** The in-memory tier proves the bridge
   against our *model* of ahpd. A small suite against a real host — either
   `createHost` from `@ahpd/sdk` with a scripted agent (see
   `thirdparty/ahpd/examples/echo`) or a spawned `ahpd` daemon — keeps the
   model honest: handshake/auth, session create, one turn round-trip,
   reconnect replay. Slow, few tests, run before releases or when the
   vendored protocol/ahpd references move.
4. **Planned: stg smoke.** A script that restarts `ahp-tg-stg.service` and
   runs one scripted conversation, catching deploy/env regressions
   (missing vars, wrong paths) in-process tests cannot see.

## Rules for writing E2E tests

- Narrate: `// INPUT:` / `// OUTPUT:` (or given/when/then) so the scenario
  is legible without reading helpers.
- Assert user-visible outcomes first (`replies`, keyboards, buttons);
  assert on the host only to pin seam crossings (dispatched action type,
  channel, text).
- Prefer `untilReply(owner, matches)` over reaching into bridge internals.
  If a test needs a bridge getter, ask whether the user can't see the same
  thing.
- Never sleep. Every wait waits *for something* with a deadline and a
  useful failure message.
- One scenario per `test`, one theme per file, a fresh rig in `beforeAll`
  with only the scripted host behavior the theme needs.
- When a bug passes in-memory but fails live: fix the *double's* fidelity
  (or the test), then record it in `docs/pitfalls.md` with its layer.
