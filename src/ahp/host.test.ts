import { afterAll, beforeAll, expect, test } from "bun:test";
import { InMemoryTransport } from "@microsoft/agent-host-protocol/client";
import { MultiHostClient, isConnected } from "@microsoft/agent-host-protocol/hosts";
import { MockAhpHost } from "../../test/mock-ahp-host";
import { TEST_RECONNECT_POLICY } from "../../test/rig";
import {
  createSession,
  dispatch,
  hostConnected,
  listSessions,
  type HostConnection,
} from "./host";

const HOST_ID = "default";

let host: MockAhpHost;
let mhc: MultiHostClient;
let conn: HostConnection;

beforeAll(async () => {
  const [clientSide, serverSide] = InMemoryTransport.pair();
  host = new MockAhpHost();
  host.attach(serverSide);
  mhc = new MultiHostClient();
  await mhc.addHost({
    id: HOST_ID,
    label: "test host",
    transportFactory: async () => clientSide,
    reconnectPolicy: TEST_RECONNECT_POLICY,
  });
  await untilConnected(3000);
  conn = { host: mhc, hostId: HOST_ID };
});

afterAll(async () => {
  await mhc.shutdown();
  await host.close();
});

async function untilConnected(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!isConnected(mhc.host(HOST_ID)!.state)) {
    if (Date.now() > deadline) throw new Error("host never connected");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("hostConnected reports the live state", () => {
  expect(hostConnected(conn)).toBe(true);
});

test("createSession registers a session visible via listSessions", async () => {
  const uri = "ahp-session:/unit-1";
  await createSession(conn, uri);
  const items = await listSessions(conn);
  expect(items.map((s) => s.resource)).toContain(uri);
});

test("dispatch delivers the action to the host on the given channel", async () => {
  const uri = "ahp-session:/unit-2";
  await createSession(conn, uri);
  const chat = (await listSessions(conn)).find((s) => s.resource === uri)!.defaultChat!;
  await dispatch(conn, chat, { type: "chat/pendingMessageSet" } as never);
  const seen = host.receivedActions.find((a) => a.channel === chat);
  expect(seen?.action?.type).toBe("chat/pendingMessageSet");
});

test("listSessions throws when the host is not connected", async () => {
  const gone: HostConnection = { host: new MultiHostClient(), hostId: "nope" };
  await expect(listSessions(gone)).rejects.toThrow("not connected");
});
