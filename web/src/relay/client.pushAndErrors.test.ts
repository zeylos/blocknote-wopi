import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { SeedLoadError } from "./client";
import { FakeSocket, last, make, pushOptions, recordingFetch, syncLive, updateOf, welcome, type PushAnswer, type PushCall } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const edit = (client: { doc: Y.Doc }, text = "x") => client.doc.getText("t").insert(0, text);

// A syncer that finished its first push. `calls` holds the pushes after that.
async function syncer(
  answer?: (call: PushCall, n: number) => PushAnswer | Promise<PushAnswer>,
  extra: Parameters<typeof make>[0] = {},
) {
  let armed = false;
  const rec = recordingFetch((call, n) => (armed && answer ? answer(call, n) : 204));
  // No heartbeat: the scripted socket never answers a PING.
  const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, ...extra });
  const ws = syncLive(kit.client);
  ws.serve({ type: "role", syncer: true });
  await vi.advanceTimersByTimeAsync(0);
  rec.calls.length = 0;
  armed = true;
  // The relay held one entry (the seed) at SYNCED, so the update with seq n lands at index n and its ACK names n + 1.
  const ack = () => {
    const seq = ws.frames("update").length;
    ws.serve({ type: "ack", seq, next: seq + 1 });
  };
  return { ...kit, ws, calls: rec.calls, ack };
}

describe("the last edit before the tab closes", () => {
  test("a clean document sends no request at hidden or at pagehide", async () => {
    const { client, calls, ws } = await syncer();
    expect(await client.pushNow("hidden")).toBe("skipped");
    expect(await client.pushNow("unload")).toBe("skipped");
    expect(calls).toHaveLength(0);
    expect(ws.frames("update")).toHaveLength(0);
    client.destroy();
  });

  test.each(["hidden", "unload"] as const)("an edit with an ACK: %s pushes with keepalive", async (reason) => {
    const { client, calls, ack } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    expect(await client.pushNow(reason)).toBe("stored");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keepalive).toBe(true);
    client.destroy();
  });

  test.each(["hidden", "unload"] as const)("an edit with no ACK: %s pushes at once with keepalive", async (reason) => {
    const { client, calls } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    expect(client.status.unacked).toBe(1);
    expect(await client.pushNow(reason)).toBe("stored");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keepalive).toBe(true);
    client.destroy();
  });

  test.each(["hidden", "unload"] as const)("an edit in the batch window: %s sends the update on the socket, then pushes", async (reason) => {
    const { client, calls, ws } = await syncer();
    edit(client, "typed just before the close");
    expect(ws.frames("update")).toHaveLength(0);
    const pending = client.pushNow(reason);
    expect(ws.frames("update")).toHaveLength(1);
    await pending;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keepalive).toBe(true);
    client.destroy();
  });

  test("pagehide is its own keepalive request while a push is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { client, calls, ack } = await syncer(async (_c, n) => {
      if (n === 1) await gate;
      return 204;
    });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keepalive).toBe(false);
    edit(client, "more");
    await vi.advanceTimersByTimeAsync(10);
    const unload = client.pushNow("unload");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.keepalive).toBe(true);
    release();
    await unload;
    client.destroy();
  });

  test("hidden then pagehide in one task: two requests, the second with keepalive", async () => {
    const { client, calls, ack } = await syncer(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return 204;
    });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    const hidden = client.pushNow("hidden");
    const unload = client.pushNow("unload");
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([hidden, unload]);
    expect(calls.map((c) => c.keepalive)).toEqual([true, true]);
    client.destroy();
  });

  test.each([
    ["hidden", 60_000, true],
    ["hidden", 60_001, false],
    ["unload", 60_000, true],
    ["unload", 60_001, false],
  ] as const)("%s with a body of %i bytes: keepalive %s", async (reason, size, keepalive) => {
    const { client, calls, ack } = await syncer(undefined, { serialise: () => new Uint8Array(size) });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await client.pushNow(reason);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.size).toBe(size);
    expect(calls[0]!.keepalive).toBe(keepalive);
    client.destroy();
  });

  test("hidden waits for a push in flight and pushes again after it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { client, calls, ack } = await syncer(async (_c, n) => {
      if (n === 1) await gate;
      return 204;
    });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(2000);
    edit(client, "more");
    await vi.advanceTimersByTimeAsync(10);
    ack();
    expect(await client.pushNow("hidden")).toBe("skipped");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });

  test("the push comes 2 s after the last change", async () => {
    const { client, calls, ack } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(1980);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(calls).toHaveLength(1);
    client.destroy();
  });

  test("steady typing pushes at the latest 10 s after the first change", async () => {
    const { client, calls, ack } = await syncer();
    const start = Date.now();
    for (let i = 0; i < 7; i++) {
      edit(client, `w${i}`);
      await vi.advanceTimersByTimeAsync(10);
      ack();
      await vi.advanceTimersByTimeAsync(1490);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]!.at - start).toBe(10_000);
    client.destroy();
  });

  test("the two delays are options", async () => {
    const { client, calls, ack } = await syncer(undefined, { pushDebounceMs: 100, pushMaxWaitMs: 300 });
    for (let i = 0; i < 4; i++) {
      edit(client, `w${i}`);
      await vi.advanceTimersByTimeAsync(10);
      ack();
      await vi.advanceTimersByTimeAsync(80);
    }
    expect(calls).toHaveLength(1);
    client.destroy();
  });

  test("a 202 for a push that started with an update with no ACK does not make the document saved", async () => {
    const { client, calls, ack } = await syncer((_c, n) => (n === 1 ? 202 : 204));
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    expect(await client.pushNow("unload")).toBe("not-stored");
    expect(client.status.unsaved).toBe(true);
    ack();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });

  test("a 204 for a push that started with an update with no ACK keeps unsaved until a later push", async () => {
    const { client, calls, ack } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    expect(await client.pushNow("hidden")).toBe("stored");
    expect(client.status.unsaved).toBe(true);
    ack();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });
});

describe("the doc event after an epoch change", () => {
  const newEpoch = (ws: ReturnType<typeof syncLive>) => ws.serverClose(1006);

  async function reconnectToNewEpoch(client: { reconnectNow(): void }) {
    client.reconnectNow();
    last().open();
    last().serve(welcome({ epoch: "e2", gen: 2, state: 1 }));
    await vi.advanceTimersByTimeAsync(0);
  }

  test("acknowledged edits that no stored push covered: discardedChanges and a live previous document", async () => {
    const { client, seen, ws, ack } = await syncer();
    edit(client, "IMPORTANT ");
    await vi.advanceTimersByTimeAsync(10);
    ack();
    expect(client.status.unacked).toBe(0);
    newEpoch(ws);
    await reconnectToNewEpoch(client);
    expect(seen.docs).toHaveLength(1);
    const { previous, discardedChanges } = seen.docs[0]!;
    expect(discardedChanges).toBe(true);
    expect(previous.isDestroyed).toBe(false);
    expect(previous.getText("t").toString()).toBe("IMPORTANT ");
    expect(client.doc.getText("t").toString()).toBe("");
    previous.destroy();
    client.destroy();
  });

  test("edits with no ACK count too", async () => {
    const { client, seen, ws } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    newEpoch(ws);
    await reconnectToNewEpoch(client);
    expect(seen.docs[0]!.discardedChanges).toBe(true);
    client.destroy();
  });

  test("edits that a stored push covered are not discarded, and the client destroys the old document", async () => {
    const { client, seen, ws, ack, calls } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(1);
    ws.serve({ type: "event", name: "host-version", payload: JSON.stringify({ version: "v1", epoch: "e1", instance: "inst", coverPos: 2, saved: true }) });
    const before = client.doc;
    newEpoch(ws);
    await reconnectToNewEpoch(client);
    expect(seen.docs[0]!.discardedChanges).toBe(false);
    expect(before.isDestroyed).toBe(true);
    client.destroy();
  });

  test("an edit after the last stored push counts", async () => {
    const { client, seen, ws, ack } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(2000);
    edit(client, "later");
    await vi.advanceTimersByTimeAsync(10);
    ack();
    newEpoch(ws);
    await reconnectToNewEpoch(client);
    expect(seen.docs[0]!.discardedChanges).toBe(true);
    client.destroy();
  });

  test("a client that never edited and got no entry after its first sync discards nothing", async () => {
    const { client, seen } = make({ ...pushOptions({ fetch: recordingFetch(() => 204).fetch }), pingIntervalMs: 1e9 });
    const ws = syncLive(client, [{ type: "entry", index: 0, update: updateOf((d) => d.getText("o").insert(0, "r")) }]);
    newEpoch(ws);
    await reconnectToNewEpoch(client);
    expect(seen.docs[0]!.discardedChanges).toBe(false);
    client.destroy();
  });

  test("a client that got an entry of another writer and never held a record discards it with a notice", async () => {
    const { client, seen, ws } = await syncer();
    ws.serve({ type: "entry", index: 3, update: updateOf((d) => d.getText("o").insert(0, "r")) });
    newEpoch(ws);
    await reconnectToNewEpoch(client);
    expect(seen.docs[0]!.discardedChanges).toBe(true);
    seen.docs[0]!.previous.destroy();
    client.destroy();
  });

  test("a client that got an entry of another writer and holds a record that covers it discards nothing", async () => {
    const { client, seen, ws } = await syncer();
    ws.serve({ type: "entry", index: 3, update: updateOf((d) => d.getText("o").insert(0, "r")) });
    ws.serve({ type: "event", name: "host-version", payload: JSON.stringify({ version: "v1", epoch: "e1", instance: "inst", coverPos: 4, saved: true }) });
    newEpoch(ws);
    await reconnectToNewEpoch(client);
    expect(seen.docs[0]!.discardedChanges).toBe(false);
    client.destroy();
  });
});

describe("a document that failed to apply an update", () => {
  const damaged = Uint8Array.of(255, 255, 255);

  test("an ENTRY that fails: CLIENT_ERROR, a normal close, the state closed, and no push", async () => {
    const { client, seen, calls } = await (async () => {
      const rec = recordingFetch();
      const kit = make(pushOptions({ fetch: rec.fetch }));
      return { ...kit, calls: rec.calls };
    })();
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    calls.length = 0;
    ws.serve({ type: "entry", index: 7, update: damaged });
    expect(ws.frames("client-error")).toHaveLength(1);
    expect(ws.closedWith).toBe(1000);
    expect(client.status.state).toBe("closed");
    expect(client.status.reason).toMatchObject({ code: 1000, action: "document-damaged" });
    expect(client.status.syncer).toBe(false);
    expect(client.status.editable).toBe(false);
    expect(seen.roles).toEqual([true, false]);
    expect(await client.pushNow("unload")).toBe("skipped");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(0);
    expect(FakeSocket.instances).toHaveLength(1);
    client.destroy();
  });

  test("a STATE that fails closes the client at once", () => {
    const { client } = make();
    const ws = syncLive(client, [{ type: "state", k: 2, state: damaged }]);
    expect(ws.frames("client-error")[0]).toMatchObject({ code: 2, index: 2 });
    expect(ws.closedWith).toBe(1000);
    expect(client.status.reason?.action).toBe("document-damaged");
    client.destroy();
  });

  test("a syncer that skipped one entry never pushes a truncated file", async () => {
    const rec = recordingFetch();
    const { client } = make(pushOptions({ fetch: rec.fetch, serialise: () => new TextEncoder().encode(client.doc.getText("t").toString()) }));
    const w9 = new Y.Doc();
    w9.clientID = 9;
    const a = updateOf((d) => d.getText("t").insert(0, "AAA"), 7);
    Y.applyUpdate(w9, a);
    w9.getText("t").insert(3, "BBB");
    const sv1 = Y.encodeStateVector(w9);
    w9.getText("t").insert(6, "CCC");
    const c = Y.encodeStateAsUpdate(w9, sv1);
    const ws = syncLive(client, [
      { type: "entry", index: 0, update: a },
      { type: "entry", index: 1, update: damaged },
      { type: "entry", index: 2, update: c },
    ]);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rec.calls).toHaveLength(0);
    expect(client.status.state).toBe("closed");
    client.destroy();
  });
});

describe("a seed that fails", () => {
  const seedFailing = (err: () => unknown, extra: Parameters<typeof make>[0] = {}) =>
    make({
      onSeed: () => {
        throw err();
      },
      ...extra,
    });

  async function requestSeed(client: { connect(): void }, gen = 1) {
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen, epoch: `e${gen}` }));
    ws.serve({ type: "seed-request", gen, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    return ws;
  }

  test.each([
    [401, "reopen-from-host"],
    [403, "fatal"],
    [404, "fatal"],
    [415, "fatal"],
  ] as const)("status %i closes the client with the action %s, after the close 4000", async (status, action) => {
    const { client } = seedFailing(() => new SeedLoadError(status));
    const ws = await requestSeed(client);
    expect(ws.closedWith).toBe(4000);
    expect(client.status.state).toBe("closed");
    expect(client.status.reason).toMatchObject({ code: 4000, action });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    client.destroy();
  });

  test("an error with a numeric status counts, so the error class of the application works too", async () => {
    class HttpStatusError extends Error {
      constructor(readonly status: number) {
        super("x");
      }
    }
    const { client } = seedFailing(() => new HttpStatusError(401));
    await requestSeed(client);
    expect(client.status.reason?.action).toBe("reopen-from-host");
    client.destroy();
  });

  test.each([
    ["500", () => new SeedLoadError(500)],
    ["503", () => new SeedLoadError(503)],
    ["a network error", () => new TypeError("fetch failed")],
    ["a timeout", () => new DOMException("timed out", "TimeoutError")],
  ])("%s keeps the reconnect", async (_name, err) => {
    const { client } = seedFailing(err);
    const ws = await requestSeed(client);
    expect(ws.closedWith).toBe(4000);
    expect(client.status.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
    client.destroy();
  });

  test("the back-off grows between attempts: no more than 6 seeds in 4 s", async () => {
    let seeds = 0;
    const { client } = make({
      onSeed: () => {
        seeds++;
        throw new SeedLoadError(503);
      },
      random: () => 0,
    });
    client.connect();
    let served: FakeSocket | null = null;
    for (let t = 0; t < 4000; t += 10) {
      const ws = last();
      if (ws !== served && ws.closedWith === null) {
        served = ws;
        ws.open();
        ws.serve(welcome({ state: 1, gen: seeds + 1, epoch: `e${seeds}` }));
        ws.serve({ type: "seed-request", gen: seeds + 1, mode: 0 });
      }
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(seeds).toBeLessThanOrEqual(6);
    const times = FakeSocket.instances.map((s) => s.createdAt);
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!).toBeGreaterThan(gaps[i - 1]!);
    client.destroy();
  });

  test("a seed that rejects after an abort does not close the socket", async () => {
    const rejects: Array<(e: Error) => void> = [];
    const { client, seen } = make({
      onSeed: () => new Promise<void>((_res, rej) => rejects.push(rej)),
    });
    const ws = await requestSeed(client);
    ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 1 });
    ws.serve({ type: "seed-request", gen: 2, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    rejects[0]!(new SeedLoadError(401));
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.closedWith).toBeNull();
    expect(seen.errors).toEqual([]);
    expect(client.status.state).toBe("seeding");
    client.destroy();
  });
});

describe("the PONG timer", () => {
  test("a PONG that arrives in the turn of the timer keeps the connection", async () => {
    const { client } = make({ pingIntervalMs: 1000, pongTimeoutMs: 500 });
    const ws = syncLive(client);
    await vi.advanceTimersByTimeAsync(1500);
    ws.serve({ type: "pong", nonce: 1 });
    await vi.advanceTimersByTimeAsync(5);
    expect(ws.closedWith).toBeNull();
    expect(client.status.state).toBe("synced");
    client.destroy();
  });
});

describe("SEED_REQUEST gen", () => {
  test("a SEED_REQUEST that is not above the last seeded gen is ignored", async () => {
    let seeds = 0;
    const { client } = make({ onSeed: () => void seeds++ });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen: 3 }));
    ws.serve({ type: "seed-request", gen: 3, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    ws.serve({ type: "seed-request", gen: 3, mode: 0 });
    ws.serve({ type: "seed-request", gen: 2, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(seeds).toBe(1);
    ws.serve({ type: "seed-request", gen: 4, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(seeds).toBe(2);
    client.destroy();
  });

  test("a new relay instance counts gens from the start", async () => {
    let seeds = 0;
    const { client } = make({ onSeed: () => void seeds++ });
    client.connect();
    let ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen: 5, instance: "a" }));
    ws.serve({ type: "seed-request", gen: 5, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    ws.serverClose(1006);
    client.reconnectNow();
    ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen: 1, instance: "b", epoch: "e9" }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(seeds).toBe(2);
    client.destroy();
  });
});

describe("push errors", () => {
  test("a 5xx or a network error retries with a growing back-off, capped at 60 s", async () => {
    const { client, calls } = await syncer(() => 500, { pushIntervalMs: 1000 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    client.pushNow("manual");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(0);
    // The first push waits for the ACK of the edit.
    last().serve({ type: "ack", seq: 1, next: 1 });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(400_000);
    const gaps = calls.slice(1).map((c, i) => c.at - calls[i]!.at);
    expect(gaps.slice(0, 7)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000]);
    expect(gaps.at(-1)).toBe(60_000);
    client.destroy();
  });

  test("a network error retries too, and a success resets the back-off", async () => {
    let n = 0;
    const { client, calls } = await syncer(
      () => {
        n++;
        if (n <= 2) throw new TypeError("fetch failed");
        return 204;
      },
      { pushIntervalMs: 1000 },
    );
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    last().serve({ type: "ack", seq: 1, next: 1 });
    await vi.advanceTimersByTimeAsync(7000);
    expect(calls).toHaveLength(3);
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });

  test("a 401 stops the pushes, and a change of the document does not restart them", async () => {
    const { client, calls, ack } = await syncer(() => 401, { pushIntervalMs: 100 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toHaveLength(1);
    expect(client.status.pushStopped).toBe("reopen-from-host");
    edit(client, "more");
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    expect(await client.pushNow("unload")).toBe("skipped");
    expect(client.status.pushStopped).toBe("reopen-from-host");
    expect(client.status.unsaved).toBe(true);
    client.destroy();
  });

  test("a 413 stops the pushes and reports a file too large, and a change of the document tries again", async () => {
    const { client, calls, ack } = await syncer((_c, n) => (n === 1 ? 413 : 204), { pushIntervalMs: 100 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);
    expect(client.status.pushStopped).toBe("file-too-large");
    edit(client, "smaller");
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toHaveLength(2);
    expect(client.status.pushStopped).toBeNull();
    client.destroy();
  });
});

describe("the JSON code of a refused push", () => {
  test("a 409 with the code editor-mismatch stops the pushes and is not a stale epoch", async () => {
    const { client, calls, ack } = await syncer(() => ({ status: 409, code: "editor-mismatch" }), { pushIntervalMs: 100 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(1);
    expect(client.status.pushStopped).toBe("editor-mismatch");
    expect(client.status.pushBlocked).toBe(false);
    client.destroy();
  });

  test("a code in an error body above 4 KiB is not read", async () => {
    const { client, calls, ack } = await syncer(() => ({ status: 409, code: "editor-mismatch", pad: 5000 }), { pushIntervalMs: 100 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);
    expect(client.status.pushStopped).toBeNull();
    expect(client.status.pushBlocked).toBe(true);
    client.destroy();
  });

  test("a 409 with no code, or with another code, keeps the stale epoch behaviour", async () => {
    for (const answer of [409, { status: 409, code: "stale" }] as const) {
      const { client, calls, ack } = await syncer(() => answer, { pushIntervalMs: 100 });
      edit(client);
      await vi.advanceTimersByTimeAsync(10);
      ack();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toHaveLength(1);
      expect(client.status.pushBlocked).toBe(true);
      expect(client.status.pushStopped).toBeNull();
      client.destroy();
    }
  });

  test("a 422 stops the pushes for good: a change of the document does not restart them", async () => {
    const { client, calls, ack } = await syncer(() => ({ status: 422, code: "docs-invalid" }), { pushIntervalMs: 100 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);
    expect(client.status.pushStopped).toBe("invalid-document");
    edit(client, "other");
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    expect(client.status.pushStopped).toBe("invalid-document");
    client.destroy();
  });

  test("a 413 with the code file-too-large stops the pushes", async () => {
    const { client, calls, ack } = await syncer(() => ({ status: 413, code: "file-too-large" }), { pushIntervalMs: 100 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);
    expect(client.status.pushStopped).toBe("file-too-large");
    client.destroy();
  });
});
