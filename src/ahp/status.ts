// Session status helpers (AHP `SessionStatus` bitset).
//
// SDK bit values: Idle=1, Error=2, InProgress=8, InputNeeded=24,
// IsRead=32, IsArchived=64. InputNeeded (24 = 0b11000) is NOT a clean
// power-of-two flag — it already carries the InProgress bit (8). These
// helpers give each state a precise, testable meaning.

import { SessionStatus } from "@microsoft/agent-host-protocol";

const INPUT_NEEDED_BIT =
  SessionStatus.InputNeeded & ~SessionStatus.InProgress; // 24 & ~8 = 16

/** True when the session is waiting for user input. */
export function needsInput(status: number): boolean {
  return (status & INPUT_NEEDED_BIT) !== 0;
}

/**
 * True when the session is mid-turn — the InProgress bit is set and it is
 * not merely waiting for input (InputNeeded already carries InProgress,
 * so "busy" here means actively producing a response).
 */
export function isBusy(status: number): boolean {
  return (status & SessionStatus.InProgress) !== 0 && !needsInput(status);
}

/** Plain state word for /status: "running", "waiting for input", or "idle". */
export function statusWord(status: number): string {
  if (needsInput(status)) return "waiting for input";
  if ((status & SessionStatus.InProgress) !== 0) return "running";
  if ((status & SessionStatus.Error) !== 0) return "error";
  return "idle";
}

/**
 * Fixed-width status glyph for list rows: one character + the row's space
 * makes a stable status column (⏸ waiting for input — including parked tool
 * confirmations, ⚙ running, ⚠ errored, · idle).
 */
export function statusGlyph(status: number): string {
  if (needsInput(status)) return "⏸";
  if (isBusy(status)) return "⚙";
  if ((status & SessionStatus.Error) !== 0) return "⚠";
  return "·";
}
