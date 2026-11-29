import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { FakeSocket, last, make, pushOptions, recordingFetch, syncLive, updateOf, welcome } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const edit = (client: { doc: Y.Doc }, text = "x") => client.doc.getText("t").insert(0, text);
const seedEntry = { type: "entry", index: 0, update: updateOf((d) => d.getText("t").insert(0, "seed"), 999) } as const;
const posOf = (url: string) => Number(new URL(url).searchParams.get("pos"));
const epochOf = (url: string) => new URL(url).searchParams.get("epoch");

// A writer that is not the syncer. The seed is entry 0, so the first edit lands at index 1.
function writer(extra: Parameters<typeof make>[0] = {}) {
  const rec = recordingFetch(() => 204);
  const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, ...extra });
  const ws = syncLive(kit.client, [seedEntry]);
  const states: boolean[] = [];
  kit.client.on("state", (s) => states.push(s.unsaved));
  return { ...kit, ws, rec, states };
}

async function typeAndAck(ws: FakeSocket, client: { doc: Y.Doc }, text: string, next: number) {
  edit(client, text);
  await vi.advanceTimersByTimeAsync(10);
  ws.serve({ type: "ack", seq: ws.frames("update").length, next });
}

async function toNewEpoch(ws: FakeSocket) {
  ws.serverClose(4410);
  await vi.advanceTimersByTimeAsync(1000);
  const ws2 = last();
  ws2.open();
  ws2.serve(welcome({ instance: "inst2", epoch: "e2" }));
  await vi.advanceTimersByTimeAsync(0);
  return ws2;
}

describe("the connection counter", () => {
  test("each socket of the page sends a higher counter, also a socket that never got WELCOME", async () => {
    const { client } = make({ pingIntervalMs: 1e9, joinTimeoutMs: 1000 });
    client.connect();
    last().open();
    await vi.advanceTimersByTimeAsync(1100);
    await vi.advanceTimersByTimeAsync(1000);
    last().open();
    last().serve(welcome());
    last().serve({ type: "synced", next: 1 });
    last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    last().open();
    const counters = FakeSocket.instances.map((ws) => ws.frames("join")[0]?.counter);
    expect(counters).toEqual([1, 2, 3]);
    client.destroy();
  });

  test("a 4411 on an old socket is ignored", async () => {
    const { client } = make({ pingIntervalMs: 1e9, joinTimeoutMs: 1000 });
    client.connect();
    const ws1 = last();
    ws1.open();
    await vi.advanceTimersByTimeAsync(2100);
    const ws2 = last();
    expect(ws2).not.toBe(ws1);
    ws2.open();
    ws2.serve(welcome());
    ws2.serve({ type: "synced", next: 1 });
    ws1.serverClose(4411);
    expect(client.status.state).toBe("synced");
    client.destroy();
  });

  test("a 4411 on the current socket closes the page for good", async () => {
    const { client, seen } = make({ pingIntervalMs: 1e9 });
    const ws = syncLive(client);
    ws.serverClose(4411);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.status.state).toBe("closed");
    expect(seen.closes.at(-1)).toMatchObject({ code: 4411, action: "reopen-from-host" });
    expect(FakeSocket.instances).toHaveLength(1);
    client.destroy();
  });
});

describe("who knows what is stored", () => {
  test("a writer that is not the syncer: its edit is unsaved until a stored file covers it", async () => {
    const { client, ws, states } = writer();
    expect(client.status.unsaved).toBe(false);
    edit(client);
    expect(client.status.unsaved).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 2 });
    expect(client.status.unsaved).toBe(true);
    ws.serve({ type: "stored", gen: 1, pos: 1 });
    expect(client.status.unsaved).toBe(true);
    states.length = 0;
    ws.serve({ type: "stored", gen: 1, pos: 2 });
    expect(client.status.unsaved).toBe(false);
    expect(states).toEqual([false]);
    client.destroy();
  });

  test("the syncer saved the edit: no discarded changes at a new epoch, and the old document is destroyed", async () => {
    const { client, seen, ws } = writer();
    await typeAndAck(ws, client, "B typed this", 2);
    ws.serve({ type: "stored", gen: 1, pos: 2 });
    ws.serve({ type: "event", name: "host-version", payload: JSON.stringify({ version: "v1", epoch: "e1", instance: "inst", coverPos: 2, saved: true }) });
    const before = client.doc;
    await toNewEpoch(ws);
    expect(seen.docs.at(-1)?.discardedChanges).toBe(false);
    expect(before.isDestroyed).toBe(true);
    client.destroy();
  });

  test("no stored file covers the edit: discarded changes, and the old document stays alive", async () => {
    const { client, seen, ws } = writer();
    await typeAndAck(ws, client, "B typed this", 2);
    ws.serve({ type: "stored", gen: 1, pos: 1 });
    await toNewEpoch(ws);
    const { previous, discardedChanges } = seen.docs.at(-1)!;
    expect(discardedChanges).toBe(true);
    expect(previous.isDestroyed).toBe(false);
    client.destroy();
  });

  test("an edit with no ACK is not stored, whatever the stored position", async () => {
    const { client, seen, ws } = writer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "stored", gen: 1, pos: 50 });
    expect(client.status.unsaved).toBe(true);
    await toNewEpoch(ws);
    expect(seen.docs.at(-1)?.discardedChanges).toBe(true);
    client.destroy();
  });

  test("STORED before the ACK: the ACK then finds the edit stored", async () => {
    const { client, ws } = writer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "stored", gen: 1, pos: 2 });
    expect(client.status.unsaved).toBe(true);
    ws.serve({ type: "ack", seq: 1, next: 2 });
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });

  test("a later edit is not covered by an earlier stored position", async () => {
    const { client, ws } = writer();
    await typeAndAck(ws, client, "one", 2);
    ws.serve({ type: "stored", gen: 1, pos: 2 });
    expect(client.status.unsaved).toBe(false);
    await typeAndAck(ws, client, "two", 3);
    expect(client.status.unsaved).toBe(true);
    ws.serve({ type: "stored", gen: 1, pos: 3 });
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });

  test("a STORED frame of another gen is ignored", async () => {
    const { client, ws } = writer();
    await typeAndAck(ws, client, "one", 2);
    ws.serve({ type: "stored", gen: 7, pos: 9 });
    expect(client.status.unsaved).toBe(true);
    client.destroy();
  });

  test("WELCOME names the stored position for a client that joins or returns later", async () => {
    const { client, ws } = writer();
    await typeAndAck(ws, client, "one", 2);
    ws.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ resume: true, stored: 2 }));
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });

  test("a lost ACK: the relay holds the edit after a reconnect with a diff, and the next STORED covers it", async () => {
    const { client, ws } = writer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ws.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ resume: false }));
    ws2.serve(seedEntry);
    ws2.serve({ type: "entry", index: 1, update: updateOf((d) => d.getText("t").insert(0, "x"), client.doc.clientID) });
    ws2.serve({ type: "synced", next: 2 });
    expect(client.status.unacked).toBe(0);
    expect(client.status.unsaved).toBe(true);
    ws2.serve({ type: "stored", gen: 1, pos: 2 });
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });

  test("an ACK moves the position of the document: the next JOIN and the next push name it", async () => {
    const { client, ws, rec } = writer();
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    rec.calls.length = 0;
    await typeAndAck(ws, client, "one", 2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(rec.calls.map((c) => posOf(c.url))).toEqual([2]);
    ws.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    last().open();
    expect(last().frames("join")[0]).toMatchObject({ next: 2, counter: 2 });
    client.destroy();
  });

  test("a new epoch starts with no stored position", async () => {
    const { client, ws } = writer();
    ws.serve({ type: "stored", gen: 1, pos: 5 });
    const ws2 = await toNewEpoch(ws);
    ws2.serve({ type: "synced", next: 1 });
    await typeAndAck(ws2, client, "n", 2);
    expect(client.status.unsaved).toBe(true);
    client.destroy();
  });

  test("a reader is never unsaved", async () => {
    const { client } = make({ ...pushOptions(), pingIntervalMs: 1e9 });
    syncLive(client, [seedEntry], { canWrite: false });
    edit(client);
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });
});

describe("push position", () => {
  test("a push names the position of the document, and a single writer raises it with each edit", async () => {
    const { client, ws, rec } = writer();
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    rec.calls.length = 0;
    await typeAndAck(ws, client, "one", 2);
    await vi.advanceTimersByTimeAsync(2000);
    await typeAndAck(ws, client, "two", 3);
    await vi.advanceTimersByTimeAsync(2000);
    expect(rec.calls.map((c) => posOf(c.url))).toEqual([2, 3]);
    client.destroy();
  });

  test("HTTP 200 (a newer file is stored already): nothing is marked as saved, and the push runs again later", async () => {
    let answer = 200;
    const rec = recordingFetch(() => answer);
    const { client, seen } = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
    const ws = syncLive(client, [seedEntry]);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    rec.calls.length = 0;
    seen.pushes.length = 0;
    await typeAndAck(ws, client, "one", 2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(seen.pushes.map((p) => p.result)).toEqual(["superseded"]);
    expect(client.status.unsaved).toBe(true);
    answer = 204;
    await vi.advanceTimersByTimeAsync(2000);
    expect(seen.pushes.map((p) => p.result)).toEqual(["superseded", "stored"]);
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });

  test("the push at unload runs beside a push in flight and names a position that is not lower", async () => {
    const releases: Array<() => void> = [];
    const rec = recordingFetch(async () => {
      await new Promise<void>((r) => releases.push(r));
      return 204;
    });
    let version = 0;
    const { client } = make({
      ...pushOptions({ fetch: rec.fetch, serialise: () => new TextEncoder().encode(`v${++version}`) }),
      pingIntervalMs: 1e9,
    });
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    releases.splice(0).forEach((r) => r());
    await vi.advanceTimersByTimeAsync(0);
    rec.calls.length = 0;
    edit(client, "a");
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 2 });
    await vi.advanceTimersByTimeAsync(2000);
    ws.serve({ type: "entry", index: 2, update: updateOf((d) => d.getText("o").insert(0, "r")) });
    edit(client, "b");
    const unload = client.pushNow("unload");
    await vi.advanceTimersByTimeAsync(0);
    expect(rec.calls.map((c) => posOf(c.url))).toEqual([2, 3]);
    releases[1]!();
    await vi.advanceTimersByTimeAsync(0);
    releases[0]!();
    await unload;
    client.destroy();
  });
});

describe("the back-off after an error", () => {
  test("a push that fails while the user types waits for the growing delay", async () => {
    const rec = recordingFetch(async () => {
      await new Promise((r) => setTimeout(r, 3000));
      return 500;
    });
    const { client } = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    for (let i = 0; i < 60; i++) {
      edit(client, `k${i}`);
      await vi.advanceTimersByTimeAsync(10);
      ws.serve({ type: "ack", seq: ws.frames("update").length, next: 2 + i });
      await vi.advanceTimersByTimeAsync(990);
    }
    const ats = rec.calls.map((c) => c.at);
    const gaps = ats.slice(1).map((a, i) => a - ats[i]!);
    // Each gap holds the 3 s of the request and the delay: 2 s, 4 s, 8 s, and so on.
    gaps.forEach((gap, i) => expect(gap).toBeGreaterThanOrEqual(3000 + 2000 * 2 ** i - 20));
    expect(rec.calls.length).toBeLessThanOrEqual(5);
    client.destroy();
  });
});

describe("epoch guards of the push and of the conflict poll", () => {
  const deferred = <T>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  };

  // The syncer of e1 gets a new history e2 and the role again, while an async step of an old push runs.
  async function toE2AsSyncer(ws: FakeSocket) {
    ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 2 });
    ws.serve({ type: "synced", next: 1 });
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
  }

  test("serialise ends after a new epoch: no request goes out with the old epoch", async () => {
    const gate = deferred<Uint8Array>();
    let calls = 0;
    const rec = recordingFetch(() => 204);
    const { client } = make({
      ...pushOptions({ fetch: rec.fetch, serialise: () => (++calls === 1 ? gate.promise : new TextEncoder().encode("b")) }),
      pingIntervalMs: 1e9,
    });
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await toE2AsSyncer(ws);
    gate.resolve(new TextEncoder().encode("old"));
    await vi.advanceTimersByTimeAsync(0);
    expect(rec.calls.map((c) => epochOf(c.url))).toEqual(["e2"]);
    client.destroy();
  });

  test("serialise gives null after a new epoch: the old push does not mark the new document as pushed", async () => {
    const gate = deferred<Uint8Array | null>();
    const second = deferred<Uint8Array | null>();
    let calls = 0;
    const rec = recordingFetch(() => 204);
    const { client } = make({
      ...pushOptions({ fetch: rec.fetch, serialise: () => (++calls === 1 ? gate.promise : second.promise) }),
      pingIntervalMs: 1e9,
    });
    const ws = syncLive(client);
    await typeAndAck(ws, client, "x", 2);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await toE2AsSyncer(ws);
    expect(client.status.unsaved).toBe(true);
    gate.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.status.unsaved).toBe(true);
    client.destroy();
  });

  test("an answer 409 after a new epoch does not block the pushes of the new epoch", async () => {
    const answer = deferred<number>();
    let calls = 0;
    const rec = recordingFetch(() => (++calls === 1 ? answer.promise : 204));
    const { client, seen } = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    await toE2AsSyncer(ws);
    answer.resolve(409);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.pushes[0]?.result).toBe("skipped");
    expect(client.status.pushBlocked).toBe(false);
    client.destroy();
  });

  test("an answer 204 after a new epoch does not move the stored position of the new epoch", async () => {
    const answer = deferred<number>();
    let calls = 0;
    const rec = recordingFetch(() => (++calls === 1 ? answer.promise : 202));
    const { client } = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
    const ws = syncLive(client, [seedEntry]);
    ws.serve({ type: "entry", index: 1, update: updateOf((d) => d.getText("o").insert(0, "r")) });
    ws.serve({ type: "entry", index: 2, update: updateOf((d) => d.getText("o").insert(0, "s")) });
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    await toE2AsSyncer(ws);
    answer.resolve(204);
    await vi.advanceTimersByTimeAsync(0);
    edit(client, "new epoch edit");
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: ws.frames("update").length, next: 2 });
    expect(client.status.unsaved).toBe(true);
    client.destroy();
  });

  test("the conflict poll sends the room of the file in its query", async () => {
    const fetched: string[] = [];
    const fetchFn = (async (url: string) => {
      fetched.push(String(url));
      return new Response('{"inConflict":false,"saveStalled":false}');
    }) as unknown as typeof fetch;
    const { client } = make({ ...pushOptions({ fetch: fetchFn, fileId: "a b/1" }), pingIntervalMs: 1e9 });
    syncLive(client);
    expect(fetched).toEqual(["http://host/api/file/conflict?room=a%20b%2F1"]);
  });

  test("the conflict poll answers after a new epoch: no event for the old answer", async () => {
    const answer = deferred<Response>();
    const fetched: string[] = [];
    const fetchFn = (async (url: string) => {
      fetched.push(String(url));
      return answer.promise;
    }) as unknown as typeof fetch;
    const { client } = make({ ...pushOptions({ fetch: fetchFn }), pingIntervalMs: 1e9 });
    const events: string[] = [];
    client.on("event", (e) => events.push(e.name));
    const ws = syncLive(client);
    expect(fetched).toEqual(["http://host/api/file/conflict?room=f1"]);
    ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 1 });
    answer.resolve(new Response('{"inConflict":true,"saveStalled":false}'));
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([]);
    client.destroy();
  });
});

describe("the retry timer after a failed push", () => {
  async function failedThenReady(answerAfter: number) {
    const reasons: string[] = [];
    const answers: number[] = [];
    const rec = recordingFetch(() => answers.shift() ?? answerAfter);
    const { client } = make({
      ...pushOptions({ fetch: rec.fetch, serialise: () => new TextEncoder().encode(client.doc.getText("t").toString()) }),
      pingIntervalMs: 1e9,
      pushIntervalMs: 100,
    });
    client.on("push", (e) => reasons.push(`${e.reason}:${e.result}`));
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    rec.calls.length = 0;
    reasons.length = 0;
    answers.push(500);
    await typeAndAck(ws, client, "good", 1);
    await vi.advanceTimersByTimeAsync(100);
    return { client, rec, reasons };
  }

  test.each([
    ["stored", 204],
    ["not-stored", 202],
  ])("runs no retry with no edit after a push with another reason that ends %s", async (result, status) => {
    const { client, rec, reasons } = await failedThenReady(status);
    expect(reasons).toEqual(["interval:error"]);
    await expect(client.pushNow("shrunk")).resolves.toBe(result);
    expect(rec.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rec.calls).toHaveLength(2);
    expect(reasons).toEqual(["interval:error", `shrunk:${result}`]);
    client.destroy();
  });

  test("keeps the retry with back-off when each push fails", async () => {
    const rec = recordingFetch(() => 500);
    const { client } = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, pushIntervalMs: 100 });
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    rec.calls.length = 0;
    await typeAndAck(ws, client, "x", 1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(rec.calls.length).toBeGreaterThanOrEqual(3);
    const gaps = rec.calls.slice(1).map((c, i) => c.at - rec.calls[i]!.at);
    expect(gaps[1]!).toBeGreaterThan(gaps[0]!);
    client.destroy();
  });

  test("still pushes a change that arrives during the push, and ends with no unsaved change", async () => {
    const release: Array<() => void> = [];
    let failNext = false;
    const rec = recordingFetch(async () => {
      if (failNext) {
        failNext = false;
        return 500;
      }
      await new Promise<void>((r) => release.push(r));
      return 204;
    });
    const { client } = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, pushIntervalMs: 100 });
    const reasons: string[] = [];
    client.on("push", (e) => reasons.push(`${e.reason}:${e.result}`));
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    release.splice(0).forEach((r) => r());
    await vi.advanceTimersByTimeAsync(0);
    rec.calls.length = 0;
    reasons.length = 0;
    failNext = true;
    await typeAndAck(ws, client, "a", 1);
    await vi.advanceTimersByTimeAsync(100);
    const push = client.pushNow("shrunk");
    await vi.advanceTimersByTimeAsync(0);
    await typeAndAck(ws, client, "b", 2);
    release.splice(0).forEach((r) => r());
    await push;
    await vi.advanceTimersByTimeAsync(500);
    release.splice(0).forEach((r) => r());
    await vi.advanceTimersByTimeAsync(500);
    expect(reasons).toEqual(["interval:error", "shrunk:stored", "retry:stored"]);
    expect(rec.calls).toHaveLength(3);
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });
});
