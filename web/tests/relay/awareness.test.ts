import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { destroyAllClients, flakyWebSocket, makeClient, waitFor, waitSynced, withServer } from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

type Peer = { user?: { id: string; name: string }; cursor?: number; tag?: string };

function peerState(c: ReturnType<typeof makeClient>, of: ReturnType<typeof makeClient>): Peer | undefined {
  return c.client.awareness.getStates().get(of.client.awareness.clientID) as Peer | undefined;
}

test("9. awareness: two clients see each other, the server replaces user, a disconnect removes the entry, a reconnect shows it again", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("bob")]);
    const flaky = flakyWebSocket();
    const a = makeClient(sa, { WebSocket: flaky.WebSocket, backoff: { minMs: 60_000, maxMs: 60_000 } });
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);

    // The client sets a false user. The server replaces it with the user of the session.
    a.client.awareness.setLocalState({ cursor: 3, tag: "from-a", user: { id: "mallory", name: "Mallory" } });
    b.client.awareness.setLocalState({ cursor: 9, tag: "from-b" });
    await waitFor("b sees a", () => peerState(b, a)?.tag === "from-a");
    await waitFor("a sees b", () => peerState(a, b)?.tag === "from-b");
    expect(peerState(b, a)).toEqual({ cursor: 3, tag: "from-a", user: { id: "alice", name: "Alice" } });
    expect(peerState(a, b)?.user).toEqual({ id: "bob", name: "Bob" });

    // A client that joins later gets the kept states.
    const sc = await server.launch("alice");
    const c = makeClient(sc);
    await waitSynced(c);
    await waitFor("c sees a and b", () => peerState(c, a)?.tag === "from-a" && peerState(c, b)?.tag === "from-b");

    // A disconnect removes the entry.
    const clockBefore = a.client.awareness.meta.get(a.client.awareness.clientID)!.clock;
    flaky.cut();
    await waitFor("a is offline", () => a.client.status.state === "reconnecting");
    await waitFor("b lost a", () => peerState(b, a) === undefined);
    await waitFor("c lost a", () => peerState(c, a) === undefined);
    // The relay removes the entry with the last clock of the client plus 1.
    expect(b.client.awareness.meta.get(a.client.awareness.clientID)?.clock).toBe(clockBefore + 1);
    expect(peerState(b, b)?.tag).toBe("from-b");

    // The relay removed the entry with the last clock plus 1. After the reconnect the entry must come back.
    a.client.awareness.setLocalStateField("cursor", 4);
    a.client.reconnectNow();
    await waitSynced(a);
    await waitFor("b sees a again", () => peerState(b, a)?.cursor === 4);
    await waitFor("c sees a again", () => peerState(c, a)?.cursor === 4);
    expect(peerState(b, a)?.user).toEqual({ id: "alice", name: "Alice" });
    const clockAfter = a.client.awareness.meta.get(a.client.awareness.clientID)!.clock;
    expect(clockAfter).toBeGreaterThanOrEqual(clockBefore + 2);
    for (const x of [a, b, c]) expect(x.errors).toEqual([]);
  });
});

test("9b. a reader is visible, and it can change its own state", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("bob")]);
    const a = makeClient(sa);
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);
    b.client.awareness.setLocalState({ cursor: 1 });
    await waitFor("a sees the reader", () => peerState(a, b)?.cursor === 1);
    b.client.awareness.setLocalStateField("cursor", 2);
    await waitFor("a sees the new cursor", () => peerState(a, b)?.cursor === 2);
    b.client.awareness.setLocalState(null);
    await waitFor("a sees the removal", () => peerState(a, b) === undefined);
  });
});

test("9c. the awareness survives a new document at an epoch change", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("alice")]);
    const a = makeClient(sa, { pushIntervalMs: 30 });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    const b = makeClient(sb);
    await waitSynced(b);
    const idA = a.client.awareness.clientID;
    const idB = b.client.awareness.clientID;
    a.client.awareness.setLocalStateField("tag", "a");
    b.client.awareness.setLocalStateField("tag", "b");
    await waitFor("b sees a", () => peerState(b, a)?.tag === "a");

    const { forceReseed } = await import("../helpers/relay");
    await forceReseed(server, a);
    await waitSynced(a);
    await waitSynced(b);
    expect(a.client.awareness.clientID).toBe(idA);
    expect(b.client.awareness.clientID).toBe(idB);
    a.client.awareness.setLocalStateField("tag", "a2");
    await waitFor("b sees the new tag of a", () => peerState(b, a)?.tag === "a2");
    await waitFor("a still sees b", () => peerState(a, b)?.tag === "b");
  });
});
