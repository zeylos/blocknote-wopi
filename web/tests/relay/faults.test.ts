import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SeedLoadError } from "../../src/relay";
import { SEED_FILE, notes } from "../helpers/doc";
import { destroyAllClients, makeClient, waitAcked, waitFor, waitState, waitSynced, withServer } from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

test("a writer that is offline longer than the close grace restores the room from its document", async () => {
  await withServer({ save: { closeGraceMs: 300, pollMs: 50, saveIntervalMs: 100, idleFlushMs: 100 } }, async (server) => {
    const s = await server.launch("alice");
    await server.setHostContent(s, SEED_FILE);
    let offline = false;
    class Net extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(offline ? "ws://127.0.0.1:9/" : url, protocols);
      }
    }
    const seen: Array<{ discarded: boolean; text: string; destroyed: boolean }> = [];
    const c = makeClient(s, { WebSocket: Net, pushIntervalMs: 60_000 });
    c.client.on("doc", (d) =>
      seen.push({ discarded: d.discardedChanges, text: notes(d.previous).toString(), destroyed: d.previous.isDestroyed }),
    );
    await waitSynced(c);
    await waitFor("first push", () => c.pushes.length >= 1);
    notes(c.client.doc).insert(0, "IMPORTANT ");
    await waitAcked(c);
    expect((await server.relayInfo())?.edited).toBe(true);

    offline = true;
    (c.client as unknown as { conn: { ws: WebSocket } }).conn.ws.close();
    await new Promise((res) => setTimeout(res, 2000));
    offline = false;
    c.client.reconnectNow();
    await waitSynced(c);

    // The room is gone and the host never got the edit: the page restores the room from its document.
    expect(notes(c.client.doc).toString()).toContain("IMPORTANT");
    expect(seen).toHaveLength(0);
    await waitFor("the edit reaches the host", async () => new TextDecoder().decode(await server.hostContent(s)).includes("IMPORTANT"));
  });
});

test("a seed whose file load answers 403 closes the client once, with a fatal reason, and does not seed again", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    await server.setHostContent(s, SEED_FILE);
    // The restart keeps the session secret, so the relay accepts the token, but the fake host
    // forgets the WOPI access token: GET /api/file answers 403.
    await server.restart();
    const c = makeClient(s);
    await waitState(c, "closed");
    expect(c.client.status.reason).toMatchObject({ code: 4000, action: "fatal" });
    expect(c.closes).toEqual([4000]);
    await new Promise((res) => setTimeout(res, 1000));
    expect(c.seeds).toBe(1);
  });
});

test("a seed that fails with 503 keeps the reconnect with a back-off that grows", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    let seeds = 0;
    const c = makeClient(s, {
      backoff: { minMs: 250, maxMs: 10_000 },
      onSeed: async () => {
        seeds++;
        throw new SeedLoadError(503);
      },
    });
    await new Promise((res) => setTimeout(res, 4000));
    expect(seeds).toBeGreaterThan(1);
    expect(seeds).toBeLessThanOrEqual(7);
    expect(c.client.status.state).not.toBe("closed");
  });
});

test("a long task that holds back the PONG timer does not drop a healthy socket", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    await server.setHostContent(s, SEED_FILE);
    let armed = false;
    class Spy extends WebSocket {
      override send(data: Parameters<WebSocket["send"]>[0]): void {
        super.send(data);
        if (armed && data instanceof Uint8Array && data[0] === 6) {
          armed = false;
          // The task starts after the PING. The PONG arrives during it, and the PONG timer is due after it.
          setImmediate(() => {
            const end = Date.now() + 800;
            while (Date.now() < end) {
              // Hold the event loop.
            }
          });
        }
      }
    }
    const c = makeClient(s, { WebSocket: Spy, pingIntervalMs: 300, pongTimeoutMs: 500 });
    await waitSynced(c);
    armed = true;
    await waitFor("the long task ran", () => !armed);
    await new Promise((res) => setTimeout(res, 1000));
    expect(c.closes).not.toContain(1006);
    expect(c.client.status.state).toBe("synced");
  });
});

