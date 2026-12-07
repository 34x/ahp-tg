import { describe, expect, test } from "bun:test";
import { SessionStatus } from "@microsoft/agent-host-protocol";
import { isBusy, needsInput, statusWord } from "./status";

describe("needsInput", () => {
  test("true only when the InputNeeded flag is set", () => {
    expect(needsInput(SessionStatus.Idle)).toBe(false);
    expect(needsInput(SessionStatus.InProgress)).toBe(false);
    expect(needsInput(SessionStatus.InputNeeded)).toBe(true);
    expect(needsInput(SessionStatus.Idle | SessionStatus.InputNeeded)).toBe(true);
    expect(needsInput(0)).toBe(false);
  });
});

describe("isBusy", () => {
  test("true for InProgress, false for Idle / Error / InputNeeded", () => {
    expect(isBusy(SessionStatus.Idle)).toBe(false);
    expect(isBusy(SessionStatus.Error)).toBe(false);
    expect(isBusy(SessionStatus.InProgress)).toBe(true);
    // InputNeeded (24) carries the InProgress bit but means "waiting", not "running".
    expect(isBusy(SessionStatus.InputNeeded)).toBe(false);
    expect(isBusy(SessionStatus.Idle | SessionStatus.InProgress)).toBe(true);
    expect(isBusy(0)).toBe(false);
  });
});

describe("statusWord", () => {
  test("maps each state to its word", () => {
    expect(statusWord(SessionStatus.Idle)).toBe("idle");
    expect(statusWord(SessionStatus.InProgress)).toBe("running");
    expect(statusWord(SessionStatus.InputNeeded)).toBe("waiting for input");
    expect(statusWord(SessionStatus.Error)).toBe("error");
  });
});
