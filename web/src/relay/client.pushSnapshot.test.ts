import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import type { RelayClient, RelayEvent } from "./client";
import { FakeSocket, last, make, pushOptions, recordingFetch, syncLive, updateOf, welcome } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const text = (d: Y.Doc) => d.getText("t").toString();
const edit = (client: { doc: Y.Doc }, value = "x") => client.doc.getText("t").insert(0, value);
const entry = (index: number, value: string) => ({ type: "entry", index, update: updateOf((d) => d.getText("o").insert(0, value), 5000 + index) }) as const;
const hostEvent = (o: Record<string, unknown> = {}) => ({
  type: "event" as const,
  name: "host-version",
  payload: JSON.stringify({ version: "v1", epoch: "e1", instance: "inst", coverPos: 1, saved: true, ...o }),
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("the position and the file are one snapshot", () => {
  async function waiting() {
    const gate = deferred();
    let wait: Promise<void> | null = null;
    const ref: { client?: RelayClient } = {};
    const rec = recordingFetch(() => 204);
    const kit = make({
      ...pushOptions({ fetch: rec.fetch, serialise: () => new TextEncoder().encode(text(ref.client!.doc)) }),
      beforePush: () => wait,
      pingIntervalMs: 1e9,
    });
    ref.client = kit.client;
    const ws = syncLive(kit.client, [entry(0, "")]);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    rec.calls.length = 0;
    wait = gate.promise;
    return { ...kit, ws, gate, calls: rec.calls, setWait: (w: Promise<void> | null) => (wait = w) };
  }

  test("an entry that arrives during the wait is in the position of the push and in the file", async () => {
    const p = await waiting();
    edit(p.client, "A");
    await vi.advanceTimersByTimeAsync(10);
    p.ws.serve({ type: "ack", seq: 1, next: 2 });
    await vi.advanceTimersByTimeAsync(2500);
    expect(p.calls).toHaveLength(0);
    p.ws.serve(entry(2, "X"));
    p.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(1);
    const url = new URL(p.calls[0]!.url);
    expect(url.searchParams.get("pos")).toBe("3");
    expect(url.searchParams.get("full")).toBe("1");
    expect(p.client.doc.getText("o").toString()).toBe("X");
    p.client.destroy();
  });

  test("an update with no ACK after the wait makes the push not full", async () => {
    const p = await waiting();
    edit(p.client, "A");
    await vi.advanceTimersByTimeAsync(10);
    p.ws.serve({ type: "ack", seq: 1, next: 2 });
    await vi.advanceTimersByTimeAsync(2500);
    edit(p.client, "B");
    p.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(1);
    expect(new URL(p.calls[0]!.url).searchParams.get("full")).toBeNull();
    p.client.destroy();
  });

  test("a push at page close does not wait", async () => {
    const p = await waiting();
    edit(p.client, "A");
    await vi.advanceTimersByTimeAsync(10);
    p.ws.serve({ type: "ack", seq: 1, next: 2 });
    void p.client.pushNow("unload");
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(1);
    expect(new URL(p.calls[0]!.url).searchParams.get("exit")).toBe("1");
    p.client.destroy();
  });

  test("a page that is not a syncer any more after the wait pushes nothing", async () => {
    const p = await waiting();
    edit(p.client, "A");
    await vi.advanceTimersByTimeAsync(10);
    p.ws.serve({ type: "ack", seq: 1, next: 2 });
    await vi.advanceTimersByTimeAsync(2500);
    p.ws.serve({ type: "role", syncer: false });
    p.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(0);
    p.client.destroy();
  });
});

describe("a page that never held a record in its epoch", () => {
  function page() {
    const rec = recordingFetch(() => 204);
    const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
    const ws = syncLive(kit.client, [entry(0, "seed")]);
    return { ...kit, ws };
  }

  async function toNewEpoch(ws: FakeSocket) {
    ws.serverClose(4410);
    await vi.advanceTimersByTimeAsync(1000);
    last().open();
    last().serve(welcome({ instance: "inst2", epoch: "e2" }));
    await vi.advanceTimersByTimeAsync(0);
  }

  test("a local edit with no record is reported, also when a stored push covered it", async () => {
    const p = page();
    edit(p.client);
    await vi.advanceTimersByTimeAsync(10);
    p.ws.serve({ type: "ack", seq: 1, next: 2 });
    p.ws.serve({ type: "stored", gen: 1, pos: 2 });
    expect(p.client.status.unsaved).toBe(false);
    await toNewEpoch(p.ws);
    expect(p.seen.docs).toHaveLength(1);
    expect(p.seen.docs[0]!.discardedChanges).toBe(true);
    p.seen.docs[0]!.previous.destroy();
    p.client.destroy();
  });

  test("a live entry of another writer with no record is reported", async () => {
    const p = page();
    p.ws.serve(entry(1, "live"));
    await toNewEpoch(p.ws);
    expect(p.seen.docs[0]!.discardedChanges).toBe(true);
    p.seen.docs[0]!.previous.destroy();
    p.client.destroy();
  });

  test("a first open with no edit is not reported", async () => {
    const p = page();
    await toNewEpoch(p.ws);
    expect(p.seen.docs[0]!.discardedChanges).toBe(false);
    p.client.destroy();
  });

  test("a reader is not reported", async () => {
    const { client, seen } = make({ pingIntervalMs: 1e9 });
    const ws = syncLive(client, [entry(0, "seed")], { canWrite: false });
    ws.serve(entry(1, "live"));
    ws.serverClose(4410);
    await vi.advanceTimersByTimeAsync(1000);
    last().open();
    last().serve(welcome({ canWrite: false, instance: "inst2", epoch: "e2" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.docs[0]!.discardedChanges).toBe(false);
    client.destroy();
  });

  test("a page whose content covers a record is not reported", async () => {
    const p = page();
    p.ws.serve(entry(1, "live"));
    p.ws.serve(hostEvent({ coverPos: 2 }));
    edit(p.client);
    await vi.advanceTimersByTimeAsync(10);
    p.ws.serve({ type: "ack", seq: 1, next: 3 });
    p.ws.serve(hostEvent({ coverPos: 3 }));
    await toNewEpoch(p.ws);
    expect(p.seen.docs[0]!.discardedChanges).toBe(false);
    p.client.destroy();
  });

  test("a new epoch makes the count start again", async () => {
    const p = page();
    p.ws.serve(entry(1, "live"));
    await toNewEpoch(p.ws);
    p.seen.docs[0]!.previous.destroy();
    last().serve(entry(0, "seed2"));
    last().serve({ type: "synced", next: 1 });
    last().serverClose(4410);
    await vi.advanceTimersByTimeAsync(1000);
    last().open();
    last().serve(welcome({ instance: "inst3", epoch: "e3" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(p.seen.docs[1]!.discardedChanges).toBe(false);
    p.client.destroy();
  });
});

describe("the epoch in the address of a push", () => {
  test("the page encodes the epoch", async () => {
    const rec = recordingFetch(() => 204);
    const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
    const ws = syncLive(kit.client, [entry(0, "seed")], { epoch: "a b&full=1" });
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    rec.calls.length = 0;
    edit(kit.client);
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 2 });
    await vi.advanceTimersByTimeAsync(2500);
    expect(rec.calls).toHaveLength(1);
    const url = new URL(rec.calls[0]!.url);
    expect(url.searchParams.get("epoch")).toBe("a b&full=1");
    expect(url.searchParams.getAll("full")).toEqual(["1"]);
    kit.client.destroy();
  });
});

describe("a late answer of the conflict poll", () => {
  const conflict = (inConflict: boolean) => ({ type: "event" as const, name: "conflict-state", payload: JSON.stringify({ inConflict, saveStalled: false }) });

  test("the poll answer that started before an event does not replace the event", async () => {
    const gate = deferred();
    const base = recordingFetch(() => 204);
    const fetchLate = (async (url: string, init?: RequestInit) => {
      if (String(url).includes("/conflict")) {
        await gate.promise;
        return new Response('{"inConflict":false,"saveStalled":false}');
      }
      return base.fetch(url, init);
    }) as unknown as typeof fetch;
    const kit = make({ ...pushOptions({ fetch: fetchLate }), pingIntervalMs: 1e9 });
    const events: RelayEvent[] = [];
    kit.client.on("event", (e) => events.push(e));
    const ws = syncLive(kit.client, [entry(0, "seed")]);
    ws.serve(conflict(true));
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.filter((e) => e.name === "conflict-state").map((e) => (e.payload as { inConflict: boolean }).inConflict)).toEqual([true]);
    kit.client.destroy();
  });

  test("a poll answer with no event before it still gives the state", async () => {
    const kit = make({
      ...pushOptions({
        fetch: (async () => new Response('{"inConflict":true,"saveStalled":false}')) as unknown as typeof fetch,
      }),
      pingIntervalMs: 1e9,
    });
    const events: RelayEvent[] = [];
    kit.client.on("event", (e) => events.push(e));
    syncLive(kit.client, [entry(0, "seed")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: "conflict-state", payload: { inConflict: true } });
    kit.client.destroy();
  });
});
