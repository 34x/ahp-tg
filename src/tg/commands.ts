// The v0.1.0 command surface (spec §4). Single source of truth: /help and
// the unknown-command reply both derive from this registration, never from a
// hardcoded string.

export interface CommandSpec {
  name: string;
  description: string;
}

const COMMAND_SPECS: CommandSpec[] = [
  { name: "new", description: "Create a new session and attach to it" },
  { name: "folder", description: "Pick the folder for a new session (same as /new)" },
  { name: "sessions", description: "List host sessions; pick one to attach" },
  { name: "cancel", description: "Cancel the current turn of the attached session" },
  { name: "rename", description: "Rename the attached session" },
  { name: "repeat", description: "Repost the latest reply of the attached session" },
  { name: "status", description: "Show the attached session's state and active sessions" },
  { name: "model", description: "Pick the model for the attached session's turns; /model <filter> narrows the list" },
  { name: "help", description: "List available commands" },
];

/**
 * Sorted alphabetically: Telegram shows commands in this order in its
 * command palette, and alphabetical is what makes them easy to find there.
 * The sort is enforced here (not by hand in the literal) so the palette and
 * /help — both derived from this export — stay ordered by construction.
 */
export const COMMANDS: CommandSpec[] = [...COMMAND_SPECS].sort((a, b) =>
  a.name.localeCompare(b.name),
);

/** Telegram wire form (setMyCommands), derived from the registration. */
export function botCommands(commands: CommandSpec[] = COMMANDS): { command: string; description: string }[] {
  return commands.map((c) => ({ command: c.name, description: c.description }));
}

/** One line per command, derived from the registration. */
export function commandListText(commands: CommandSpec[] = COMMANDS): string {
  return commands.map((c) => `/${c.name} — ${c.description}`).join("\n");
}
