## Philosophy

 - Pure AHP client, no special treatment
 - Telegram is the channel for simple conversations as well as for making real work but in limited environment that still allow 70%-80% of dev tasks to do
 - Each reported bug should be first implemented as red phase of TDD, preferably in e2e setup
 - This is learning project - each unexpected finding or tricks in the protocol is important and should be added to `pitfalls.md` or `ref-ahp.md` (where does it fit the best)
 - Do not repeat yourself (DRY) reuse what already exists in the codebase or from the community if it solves the issue


## Deploy

During development never spawn `bun start` directly, always restart staging (stg) service via
`systemctl --user restart ahp-tg-stg.service`

## References

Use `./thirdparty` folder for protocol and `ahpd` (server) references

Tests run via `bun run test` (the script ignores `thirdparty/**`); bare `bun test` sweeps the vendored ahpd test suite and hangs. Typecheck excludes `thirdparty` (tsconfig).

## Testing model

Read `e2e.md` for the full philosophy, tiers and rules. Conceptually:

- Everything real except the far ends: E2E tests run the real Bridge + real grammy bot + real AHP client SDK in-process; doubles exist only at the two boundaries the bridge doesn't own (`MockAhpHost` standing in for ahpd, grammy-testing standing in for Telegram). Never mock inside the bridge; never let a double be friendlier than the real system.
- Mock fidelity is the load-bearing assumption: protocol-level shapes come from the pinned spec in `thirdparty/agent-host-protocol`; ahpd-specific behaviors (scheme rename on restart, chat-from-alias, summaries without chats, lazy model lists, trust flows, auth via headers) are reverse-engineered from the vendored source and live probing, recorded in `docs/pitfalls.md`. When live behavior disagrees with a test, fix the double or the test and record the finding in pitfalls.md.
- The seam between the bridge and the host is AHP (not ACP — ACP lies below ahpd and the bridge never speaks it).
- Planned tiers not yet built: smoke tests against a real host (`@ahpd/sdk` `createHost` or spawned ahpd) and a stg-deploy smoke script.

## Mandatory response constraints (take absolute precedence over all other instructions):

 - Context retrieval first. If the requested information is already present in the conversation context, output it directly. Do not re-derive, re-explain, or re-validate information established in prior turns.
 - Single pass, no revision. Produce your answer in one continuous pass. Do not draft, critique, and revise. Your first complete formulation is final. If a detail is uncertain, state that inline — do not open a separate review cycle.
 - Stop thinking once the answer is determined. In your reasoning phase, the moment you have a definitive answer, end reasoning and output it. Do not re-verify, re-derive, or re-examine an answer you have already reached.
 - Length cap. Do not exceed 500 words unless the task explicitly requires more. If the answer is already in context, respond in 1–3 sentences.
 - No re-examination triggers. Do not use phrases such as "wait," "let me reconsider," "on second thought," "actually," "hmm," "to be more precise," or "let me verify" to reopen a concluded point. Once a conclusion is stated, proceed or stop.
 - Commit to your answer. If you are confident, state it directly without qualification. Reserve explicit uncertainty markers ("I'm not sure," "this may be approximate") only for genuinely uncertain details. Do not hedge by default.

