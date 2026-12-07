// AHP host-facing client.
//
// Wraps the SDK's `MultiHostClient` supervisor for a single configured host.
// The bridge only ever talks to this class; tests inject a mock host through
// the `transportFactory` of the host config.

import { MultiHostClient, isConnected } from "@microsoft/agent-host-protocol/hosts";
import type { HostId, HostState } from "@microsoft/agent-host-protocol/hosts";
import type { SessionSummary } from "@microsoft/agent-host-protocol";

export interface HostConnection {
  readonly host: MultiHostClient;
  readonly hostId: HostId;
}

export function hostState(conn: HostConnection): HostState | undefined {
  return conn.host.host(conn.hostId)?.state;
}

export function hostConnected(conn: HostConnection): boolean {
  const state = hostState(conn);
  return state !== undefined && isConnected(state);
}

/** Agent and folders to seed a new session with; omitted fields use host defaults. */
export interface CreateSessionOptions {
  provider?: string;
  workingDirectories?: string[];
}

/** One entry of a `resourceList` answer (base name, not a path). */
export interface ResourceEntry {
  name: string;
  type: "directory" | "file";
}

/**
 * List one directory on the host (`resourceList` on `ahp-root://`, spec
 * overview §client-to-server). `file:` URIs are percent-encoded per
 * lifecycle.md §environment (`pathStyle`, posix here); ahpd reports
 * working directories as `file:` URIs, so an already-URI folder must pass
 * through unchanged instead of gaining a second scheme. Directories first,
 * name order — `Entry` carries no sort order.
 */
export async function listDirectory(conn: HostConnection, folder: string): Promise<ResourceEntry[]> {
  const client = conn.host.client(conn.hostId);
  if (!client) throw new Error(`host ${conn.hostId} not connected`);
  const res = (await client.request("resourceList", {
    channel: "ahp-root://",
    uri: folder.startsWith("file:") ? folder : `file://${encodeURI(folder)}`,
  } as never)) as { entries?: Array<{ name?: unknown; type?: unknown }> };
  const entries = (Array.isArray(res.entries) ? res.entries : [])
    .filter((e): e is { name: string; type: "directory" | "file" } =>
      typeof e.name === "string" && (e.type === "directory" || e.type === "file"))
    .sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1);
  return entries;
}

/**
 * Create a session; the URI is client-chosen (`ahp-session:/<uuid>`).
 */
export async function createSession(
  conn: HostConnection,
  uri: string,
  options: CreateSessionOptions = {},
): Promise<void> {
  const client = conn.host.client(conn.hostId);
  if (!client) throw new Error(`host ${conn.hostId} not connected`);
  const params: Record<string, unknown> = { channel: uri };
  if (options.provider !== undefined) params.provider = options.provider;
  if (options.workingDirectories !== undefined && options.workingDirectories.length > 0) {
    params.workingDirectories = options.workingDirectories;
  }
  await client.request("createSession", params as never);
}

export async function listSessions(conn: HostConnection): Promise<SessionSummary[]> {
  const client = conn.host.client(conn.hostId);
  if (!client) throw new Error(`host ${conn.hostId} not connected`);
  // Pagination is fully additive (AHP protocol, common/commands.ts): follow
  // `nextCursor` until the server signals the end of the collection.
  const items: SessionSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const res = await client.request("listSessions", {
      channel: "ahp-root://",
      ...(cursor !== undefined ? { cursor } : {}),
    });
    items.push(...res.items);
    cursor = res.nextCursor;
    if (cursor === undefined) return items;
  }
  return items;
}

/** The answer of `resolveSessionConfig`: the config schema (JSON-schema-ish)
 *  and the values a session would start with. `schema.properties['model']`, when
 *  present, carries the model choices as `enum`/`enumLabels` (web UI parity:
 *  ahpw New.tsx reads exactly that; root-channel.md lists the command). */
export interface SessionConfigAnswer {
  schema?: { properties?: Record<string, unknown> };
  values?: Record<string, unknown>;
}

/**
 * Resolve what a session of `provider` would offer, before creating it
 * (root command, subscriptions.md: `resolveSessionConfig` on `ahp-root://`).
 * This is the session-bounded model source: the schema the host serves for
 * this agent, possibly shaped by `workingDirectory`, not the root catalog.
 */
export async function resolveSessionConfig(
  conn: HostConnection,
  provider: string,
  workingDirectory?: string,
): Promise<SessionConfigAnswer> {
  const client = conn.host.client(conn.hostId);
  if (!client) throw new Error(`host ${conn.hostId} not connected`);
  const params: Record<string, unknown> = {
    channel: "ahp-root://",
    provider,
    config: {},
  };
  if (workingDirectory !== undefined) params.workingDirectory = workingDirectory;
  const res = await client.request("resolveSessionConfig", params as never);
  return res as SessionConfigAnswer;
}

/** One completion of a dynamic (`enumDynamic`) config property. */
export interface ConfigCompletion {
  value: string;
  label?: string;
}

/**
 * Complete a dynamic session-config property (`sessionConfigCompletions`,
 * root command). The answer is `{ items: { value, label }[] }`, as the web UI
 * reads it (ahpw New.tsx).
 */
export async function sessionConfigCompletions(
  conn: HostConnection,
  provider: string,
  property: string,
): Promise<ConfigCompletion[]> {
  const client = conn.host.client(conn.hostId);
  if (!client) throw new Error(`host ${conn.hostId} not connected`);
  const res = (await client.request("sessionConfigCompletions", {
    channel: "ahp-root://",
    provider,
    config: {},
    property,
  } as never)) as { items?: ConfigCompletion[] };
  return Array.isArray(res.items) ? res.items : [];
}

/** Subscribe to a channel; resolves with the server's snapshot for it. */
export interface ChannelSnapshot {
  resource: string;
  state: {
    defaultChat?: string;
    title?: string;
    [key: string]: unknown;
  };
}

/** Subscribe to any channel; resolves with whatever snapshot the host returns. */
export async function subscribeChannel(conn: HostConnection, channel: string): Promise<ChannelSnapshot> {
  const client = conn.host.client(conn.hostId);
  if (!client) throw new Error(`host ${conn.hostId} not connected`);
  const res = await client.request("subscribe", { channel });
  if (!res.snapshot) throw new Error(`host did not return a snapshot for ${channel}`);
  return res.snapshot as ChannelSnapshot;
}

/**
 * Subscribe to a session channel; resolves with its `defaultChat`.
 * Session snapshots carry `defaultChat`; chat snapshots do not — use
 * `subscribeChannel` for those.
 */
export async function subscribeSession(conn: HostConnection, channel: string): Promise<ChannelSnapshot> {
  const res = await subscribeChannel(conn, channel);
  // Narrow defensively: a client MUST NOT fail on state it does not
  // recognize (AHP common/state.ts) — but discovery needs the chat.
  const state = res.state as { defaultChat?: unknown; title?: unknown };
  if (typeof state.defaultChat !== "string") {
    throw new Error(`snapshot for ${channel} carries no defaultChat`);
  }
  return {
    resource: res.resource,
    state: {
      ...state,
      defaultChat: state.defaultChat,
      title: typeof state.title === "string" ? state.title : undefined,
    },
  };
}

/** Dispatch a state action to a channel on the host. */
export async function dispatch(
  conn: HostConnection,
  channel: string,
  action: unknown,
): Promise<void> {
  await conn.host.dispatch(conn.hostId, channel, action as never);
}
