import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE } from "../helpers/doc";
import { destroyAllClients, flakyWebSocket, makeClient, rawConnect, waitFor, waitSynced, withServer } from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

const REPLACED = 4411;

test("a client whose network went away with no close becomes syncer again in less than 2 s", async () => {
  await withServer({}, async (server) => {
    const session = await server.launch("alice");
    await server.setHostContent(session, SEED_FILE);
    const flaky = flakyWebSocket();
    const a = makeClient(session, { WebSocket: flaky.WebSocket });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);

    const start = Date.now();
    flaky.kill();
    await waitFor("a joined again", () => a.joins.length === 2, 2000);
    await waitSynced(a);
    await waitFor("a is the syncer again", () => a.client.status.syncer, 2000);
    expect(Date.now() - start).toBeLessThan(2000);

    // The server closed the dead socket at once, with the code of a replaced session.
    await waitFor("the old socket got the close code", () => flaky.closeCodes.includes(REPLACED), 2000);
    expect((await server.relayInfo())!.conns).toBe(1);
    flaky.closeAll();
  });
});

test("the syncer role moves to another writer when the dead connection of the syncer is replaced", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("carol")]);
    await server.setHostContent(sa, SEED_FILE);
    const flaky = flakyWebSocket();
    const a = makeClient(sa, { WebSocket: flaky.WebSocket });
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);
    await waitFor("a is the syncer", () => a.client.status.syncer && !b.client.status.syncer);

    flaky.kill();
    await waitFor("b is the syncer", () => b.client.status.syncer, 2000);
    await waitSynced(a);
    expect(a.client.status.syncer).toBe(false);
    expect((await server.relayInfo())!.conns).toBe(2);
    flaky.closeAll();
  });
});

test("two launches of one user stay two sessions", async () => {
  await withServer({}, async (server) => {
    const [s1, s2] = await Promise.all([server.launch("alice"), server.launch("alice")]);
    expect(s1.config.sessionToken).not.toBe(s2.config.sessionToken);
    await server.setHostContent(s1, SEED_FILE);
    const a = makeClient(s1);
    await waitSynced(a);
    const b = makeClient(s2);
    await waitSynced(b);
    expect((await server.relayInfo())!.conns).toBe(2);
    expect(a.closes).toEqual([]);
  });
});

test("a late JOIN of an abandoned socket does not replace the live socket of the page", async () => {
  await withServer({}, async (server) => {
    const session = await server.launch("alice");
    await server.setHostContent(session, SEED_FILE);
    const flaky = flakyWebSocket();
    const a = makeClient(session, { WebSocket: flaky.WebSocket });
    await waitSynced(a);
    flaky.kill();
    await waitFor("a joined again", () => a.joins.length === 2, 2000);
    await waitSynced(a);

    // The late JOIN names the counter of an old socket (1), while the live socket has 2.
    const late = await rawConnect(session);
    late.join(session, { counter: 1 });
    expect(await late.waitClose()).toBe(REPLACED);
    expect(a.client.status.state).toBe("synced");
    expect((await server.relayInfo())!.conns).toBe(1);
    flaky.closeAll();
  });
});
