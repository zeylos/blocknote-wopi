import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE, notes } from "../helpers/doc";
import { destroyAllClients, flakyWebSocket, forceReseed, makeClient, waitAcked, waitFor, waitSynced, withServer } from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

test("13. a writer that is not the syncer knows when the syncer stored its edit", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("carol")]);
    await server.setHostContent(sa, SEED_FILE);
    const a = makeClient(sa, { pushIntervalMs: 50 });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    const b = makeClient(sb, { pushIntervalMs: 50 });
    await waitSynced(b);
    expect(b.client.status.syncer).toBe(false);

    notes(b.client.doc).insert(0, "FROM-B ");
    expect(b.client.status.unsaved).toBe(true);
    await waitAcked(b);
    await waitFor("b sees its edit as stored", () => !b.client.status.unsaved);
    expect((await server.relayInfo())?.stored).toBeGreaterThan(0);
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
  });
});

test("13b. a new epoch after the syncer stored the edit: the non-syncer reports only the edit that the reload drops", async () => {
  // The default save interval is 60 s. A conflict after a first save needs a short one.
  await withServer({ save: { saveIntervalMs: 200, idleFlushMs: 100, pollMs: 50 } }, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("carol")]);
    await server.setHostContent(sa, SEED_FILE);
    const a = makeClient(sa, { pushIntervalMs: 50 });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    const b = makeClient(sb, { pushIntervalMs: 50 });
    await waitSynced(b);
    const discarded: boolean[] = [];
    b.client.on("doc", (d) => discarded.push(d.discardedChanges));

    notes(b.client.doc).insert(0, "FROM-B ");
    await waitAcked(b);
    await waitFor("b sees its edit as stored", () => !b.client.status.unsaved);
    // The first save must end before the forced conflict: the test then waits for the second save, not for a race.
    await waitFor("the host holds the edit of b", async () => new TextDecoder().decode(await server.hostContent(sa)).includes("FROM-B"));
    await waitFor("a has nothing unsaved", () => !a.client.status.unsaved);
    await forceReseed(server, a);
    await waitFor("b has a new document", () => discarded.length > 0);
    // The edit of b is in the host file. The edit that a made to force the conflict is in the memory of the server only,
    // and the reload drops it, so b holds content that the host file lacks.
    expect(discarded).toEqual([true]);
  });
});

test("14. the push at page close reaches the server before the first UPDATE: the edit still reaches the host", async () => {
  await withServer({ save: { closeGraceMs: 300, pollMs: 50, saveIntervalMs: 100, idleFlushMs: 100 } }, async (server) => {
    const s = await server.launch("alice");
    await server.setHostContent(s, SEED_FILE);
    const flaky = flakyWebSocket();
    // After the page is gone, no later push leaves it.
    let pageGone = false;
    const c = makeClient(s, {
      WebSocket: flaky.WebSocket,
      pushIntervalMs: 60_000,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
        pageGone ? new Promise<Response>(() => undefined) : fetch(input, init)) as typeof fetch,
    });
    await waitSynced(c);
    await waitFor("first push", () => c.pushes.length >= 1);

    flaky.hold = true;
    notes(c.client.doc).insert(0, "LAST-EDIT ");
    expect(c.client.status.unacked).toBeGreaterThan(0);
    expect(await c.client.pushNow("unload")).toBe("not-stored");
    pageGone = true;
    expect((await server.relayInfo())?.edited).toBe(false);

    flaky.release();
    await waitFor("the room stored the file", async () => ((await server.relayInfo())?.stored ?? 0) > 0);
    c.destroy();
    await waitFor("the host holds the edit", async () =>
      new TextDecoder().decode(await server.hostContent(s)).includes("LAST-EDIT"),
    );
  });
});
