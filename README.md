# ahp-tg — Telegram ⇄ AHP bridge

A standalone Telegram client for an [AHP](https://microsoft.github.io/agent-host-protocol/) host.
It is **only a client**: it speaks AHP over WebSocket to the host and the Telegram Bot API
to the user. The host, agents, sessions and state all stay on the host side — this process
owns no agent runtime and no session truth.

## What it does

**Control your coding agents from Telegram.** Ask questions, give tasks, send photos for
analysis — your agents (pi, opencode, any ACP agent) run on your own ahpd host, and the bot
is just the remote.

## Features

- **Converse & dispatch** — text turns to the attached session; photos inlined for analysis
  (the caption is the question); `/repeat` re-sends the last answer.
- **Steer sessions** — multi-session without losing work: switching never cancels a running
  turn; `/sessions`, `/new`, `/folder`, `/cancel` + ⏹ stop buttons.
- **Configure the run** — agent (harness) picker, `/model` paginated picker with filter,
  working-directory picker with a trust gate.
- **Stay in the loop** — `/status` (session state, active sessions, agent catalog), typing
  indicator, 🤔 receipt ack, tool confirmations and elicitation buttons with Allow/Reject.
- **Boundaries** — owner-only, text + photos only, final answers only (no token streaming);
  sessions live on the host and survive bot restarts.

## Setup

Three pieces, in order:

1. **An [ahpd](https://github.com/ahpio/ahpd) host** running with at least one agent configured
   (e.g. a pi or opencode ACP agent) — ahp-tg is only a client, all sessions and models live there.
2. **A Telegram bot** — create one via [@BotFather](https://t.me/BotFather), keep its token.
3. **This bridge** — copy the env below into `.env` and run:

```sh
cp .env.example .env   # or just create .env
bun install
bun start
```

| Var | Meaning |
| --- | --- |
| `TG_BOT_TOKEN` | Bot API token from BotFather |
| `TG_OWNER_ID` | Your Telegram user id — the only user the bot answers |
| `AHP_URL` | ahpd WebSocket URL, e.g. `ws://127.0.0.1:9187` |
| `AHP_TOKEN` | ahpd connection token |

Then DM your bot: the first message creates a session on the host and attaches to it.

## Status
- [x] Spec — v0.1.0 settled (`docs/spec.md`)
- [x] SDK quick references — `docs/ref-ahp.md`, `docs/ref-grammy.md`
- [x] Implementation (v0.1.0) — owner-gated bridge, `/new` `/folder` `/sessions`
  `/status` `/cancel` `/repeat` `/model` `/help`, new-session agent/folder pickers,
  first contact, busy rejection, rich markdown replies, photo attachments,
  tool confirmations, folder trust, typing indicator, host offline/reconnect
  with re-verify. `bun run test` (mocked AHP host + `grammy-testing`),
  `bun run typecheck`.
- [x] Live run against a real AHP host (`bun start`, env per spec §7)
