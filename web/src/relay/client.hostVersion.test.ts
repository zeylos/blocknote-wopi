import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { FakeSocket, last, make, pushOptions, recordingFetch, updateOf, welcome } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const edit = (client: { doc: Y.Doc }, text = "x") => client.doc.getText("t").insert(0, text);
const entry = (index: number) => ({ type: "entry", index, update: updateOf((d) => d.getText("t").insert(0, `e${index}`), 1000 + index) }) as const;
const entries = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => entry(from + i));

const hostEvent = (o: Record<string, unknown> = {}) => ({
  type: "event" as const,
  name: "host-version",
  payload: JSON.stringify({ version: "v1", epoch: "e1", instance: "inst", coverPos: 3, saved: true, ...o }),
});

// A page with `count` entries applied, in the state synced, in epoch e1 and instance inst.
function page(count = 3, extra: Parameters<typeof make>[0] = {}, w: Parameters<typeof welcome>[0] = {}) {
  const rec = recordingFetch(() => 204);
  const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, ...extra });
  kit.client.connect();
  const ws = last();
  ws.open();
  ws.serve(welcome(w));
  for (const f of entries(0, count)) ws.serve(f);
  ws.serve({ type: "synced", next: count });
  return { ...kit, ws, rec };
}

async function reconnect(ws: FakeSocket, w: Parameters<typeof welcome>[0], replay: ReturnType<typeof entry>[] = []) {
  ws.serverClose(4410);
  await vi.advanceTimersByTimeAsync(1000);
  const ws2 = last();
  ws2.open();
  ws2.serve(welcome(w));
  for (const f of replay) ws2.serve(f);
  await vi.advanceTimersByTimeAsync(0);
  return ws2;
}

const fullOf = (url: string) => new URL(url).searchParams.get("full");

describe("host-version: the record", () => {
  test("a valid event of the epoch and the instance is recorded", () => {
    const { client, ws } = page(3);
    expect(client.hostVersion()).toBe("");
    ws.serve(hostEvent());
    expect(client.hostVersion()).toBe("v1");
    expect(client.hasUnsavedContent()).toBe(false);
    client.destroy();
  });

  test("a later valid event replaces the record", () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent());
    ws.serve(hostEvent({ version: "v2", coverPos: 2 }));
    expect(client.hostVersion()).toBe("v2");
    client.destroy();
  });

  test("an event for another epoch or another instance is ignored", () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent({ epoch: "e9" }));
    expect(client.hostVersion()).toBe("");
    ws.serve(hostEvent({ instance: "other" }));
    expect(client.hostVersion()).toBe("");
    ws.serve(hostEvent());
    ws.serve(hostEvent({ version: "v2", instance: "other" }));
    expect(client.hostVersion()).toBe("v1");
    client.destroy();
  });

  const wrong: Array<[string, unknown]> = [
    ["a missing field", { version: "v1", epoch: "e1", instance: "inst", coverPos: 3 }],
    ["a version that is not a string", { version: 5, epoch: "e1", instance: "inst", coverPos: 3, saved: true }],
    ["an empty version", { version: "", epoch: "e1", instance: "inst", coverPos: 3, saved: true }],
    ["a coverPos that is a string", { version: "v1", epoch: "e1", instance: "inst", coverPos: "3", saved: true }],
    ["a negative coverPos", { version: "v1", epoch: "e1", instance: "inst", coverPos: -1, saved: true }],
    ["a coverPos that is not an integer", { version: "v1", epoch: "e1", instance: "inst", coverPos: 1.5, saved: true }],
    ["a saved that is not a boolean", { version: "v1", epoch: "e1", instance: "inst", coverPos: 3, saved: 1 }],
    ["a payload that is null", null],
    ["a payload that is a list", []],
  ];
  test.each(wrong)("a payload with %s is ignored", (_name, payload) => {
    const { client, ws } = page(3);
    ws.serve({ type: "event", name: "host-version", payload: JSON.stringify(payload) });
    ws.serve({ type: "event", name: "host-version", payload: "not json" });
    expect(client.hostVersion()).toBe("");
    expect(client.hasUnsavedContent()).toBe(true);
    client.destroy();
  });

  test("a page with a pristine document never records", () => {
    const { client, ws } = page(0);
    ws.serve(hostEvent({ coverPos: 0 }));
    expect(client.hostVersion()).toBe("");
    expect(client.hasUnsavedContent()).toBe(true);
    client.destroy();
  });

  test("a seeder with an empty file records the event of the end of the seed", async () => {
    const { client } = make({ ...pushOptions(), pingIntervalMs: 1e9, onSeed: () => undefined });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1 }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    ws.serve({ type: "synced", next: 0 });
    ws.serve(hostEvent({ coverPos: 0 }));
    expect(client.hostVersion()).toBe("v1");
    client.destroy();
  });

  test("an event with coverPos above next is not recorded, a second event after the entries is", () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent({ coverPos: 5 }));
    expect(client.hostVersion()).toBe("");
    ws.serve(entry(3));
    ws.serve(entry(4));
    ws.serve(hostEvent({ version: "v2", coverPos: 5 }));
    expect(client.hostVersion()).toBe("v2");
    expect(client.hasUnsavedContent()).toBe(false);
    client.destroy();
  });

  test("a page with next 25 holds no record for coverPos 40", () => {
    const { client, ws } = page(25);
    ws.serve(hostEvent({ coverPos: 40 }));
    expect(client.hostVersion()).toBe("");
    expect(client.hasUnsavedContent()).toBe(true);
    client.destroy();
  });

  test("the entries of the slow socket come first: the page records after them", () => {
    const { client, ws } = page(25);
    ws.serve(hostEvent({ coverPos: 40 }));
    for (const f of entries(25, 40)) ws.serve(f);
    ws.serve(hostEvent({ coverPos: 40 }));
    expect(client.hostVersion()).toBe("v1");
    client.destroy();
  });

  test("an unknown event reaches the application", () => {
    const { client, ws } = page(3);
    const seen: string[] = [];
    client.on("event", (e) => seen.push(e.name));
    ws.serve({ type: "event", name: "other", payload: "{}" });
    ws.serve({ type: "event", name: "reload-required", payload: "{}" });
    expect(seen).toEqual(["unknown", "reload-required"]);
    client.destroy();
  });
});

describe("host-version: a new connection", () => {
  test("a resume into the same epoch and the same instance keeps the record", async () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent());
    const ws2 = await reconnect(ws, { resume: true }, [entry(3)]);
    expect(client.hostVersion()).toBe("v1");
    ws2.serve({ type: "synced", next: 4 });
    expect(client.hasUnsavedContent()).toBe(true);
    ws2.serve(hostEvent({ version: "v2", coverPos: 4 }));
    expect(client.hasUnsavedContent()).toBe(false);
    client.destroy();
  });

  test("a WELCOME with the same epoch and a new instance forgets the record and sets next to 0", async () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent());
    const ws2 = await reconnect(ws, { instance: "inst2" });
    expect(client.hostVersion()).toBe("");
    expect(client.hasUnsavedContent()).toBe(true);
    ws2.serverClose(4410);
    await vi.advanceTimersByTimeAsync(1000);
    last().open();
    const join = last().frames("join")[0]!;
    expect(join.epoch).toBe("e1");
    expect(join.instance).toBe("inst2");
    expect(join.next).toBe(0);
    client.destroy();
  });

  test("a new instance with the same epoch keeps the document and the updates with no ACK", async () => {
    const { client, ws } = page(3);
    edit(client, "mine");
    await vi.advanceTimersByTimeAsync(10);
    expect(client.status.unacked).toBe(1);
    const doc = client.doc;
    await reconnect(ws, { instance: "inst2" });
    expect(client.doc).toBe(doc);
    expect(client.doc.getText("t").toString()).toContain("mine");
    expect(client.status.unacked).toBe(1);
    client.destroy();
  });

  test("a new instance clears the acknowledged updates that wait for a stored file", async () => {
    const { client, ws } = page(3);
    edit(client, "mine");
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 4 });
    expect(client.status.unsaved).toBe(true);
    const ws2 = await reconnect(ws, { instance: "inst2", stored: 0 });
    ws2.serve({ type: "synced", next: 2 });
    ws2.serve({ type: "stored", gen: 1, pos: 4 });
    expect(client.status.unsaved).toBe(true);
    client.destroy();
  });

  test("a new epoch forgets the record", async () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent());
    await reconnect(ws, { epoch: "e2", state: 1 });
    expect(client.hostVersion()).toBe("");
    client.destroy();
  });

  test("a RESET to a new epoch forgets the record", () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent());
    ws.serve({ type: "reset", epoch: "e2", gen: 2, state: 1 });
    expect(client.hostVersion()).toBe("");
    client.destroy();
  });

  test("an event for the old epoch after a new epoch is ignored", async () => {
    const { client, ws } = page(3);
    const ws2 = await reconnect(ws, { epoch: "e2", state: 2 }, [entry(0)]);
    ws2.serve(hostEvent({ coverPos: 1 }));
    expect(client.hostVersion()).toBe("");
    client.destroy();
  });
});

describe("hasUnsavedContent", () => {
  test("no record: true", () => {
    const { client } = page(3);
    expect(client.hasUnsavedContent()).toBe(true);
    client.destroy();
  });

  test("a record with saved false: true", () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent({ saved: false }));
    expect(client.hostVersion()).toBe("v1");
    expect(client.hasUnsavedContent()).toBe(true);
    client.destroy();
  });

  test("next above coverPos: true", () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent({ coverPos: 2 }));
    expect(client.hasUnsavedContent()).toBe(true);
    client.destroy();
  });

  test("an update with no ACK: true, and false after the ACK", async () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent());
    expect(client.hasUnsavedContent()).toBe(false);
    edit(client, "mine");
    expect(client.hasUnsavedContent()).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 4 });
    expect(client.hasUnsavedContent()).toBe(true);
    ws.serve(hostEvent({ version: "v2", coverPos: 4 }));
    expect(client.hasUnsavedContent()).toBe(false);
    client.destroy();
  });

  test("a record with saved true, next equal to coverPos, and an empty queue: false", () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent());
    expect(client.hasUnsavedContent()).toBe(false);
    client.destroy();
  });
});

describe("the discard value at an epoch change", () => {
  async function discardOf(setup: (c: ReturnType<typeof page>) => void) {
    const p = page(3);
    setup(p);
    await reconnect(p.ws, { epoch: "e2", state: 1 });
    expect(p.seen.docs).toHaveLength(1);
    const { discardedChanges, previous } = p.seen.docs[0]!;
    previous.destroy();
    p.client.destroy();
    return discardedChanges;
  }

  test("a page that never got an event and made no edit discards nothing", async () => {
    expect(await discardOf(() => undefined)).toBe(false);
  });

  test("a record that covers the document: nothing is discarded", async () => {
    expect(await discardOf((p) => p.ws.serve(hostEvent()))).toBe(false);
  });

  test("a record with saved false: discarded", async () => {
    expect(await discardOf((p) => p.ws.serve(hostEvent({ saved: false })))).toBe(true);
  });

  test("a record with saved true and next above coverPos: discarded", async () => {
    expect(
      await discardOf((p) => {
        p.ws.serve(hostEvent());
        p.ws.serve(entry(3));
      }),
    ).toBe(true);
  });

  test("content above coverPos that only the memory of the server stores: discarded, a crash loses it", async () => {
    expect(
      await discardOf((p) => {
        p.ws.serve(hostEvent());
        p.ws.serve(entry(3));
        p.ws.serve({ type: "stored", gen: 1, pos: 4 });
      }),
    ).toBe(true);
  });

  test("a record with saved false, and a stored position that covers the document: discarded, the host file lacks it", async () => {
    expect(
      await discardOf((p) => {
        p.ws.serve(hostEvent({ saved: false }));
        p.ws.serve({ type: "stored", gen: 1, pos: 3 });
      }),
    ).toBe(true);
  });

  test("a local edit with no record: discarded", async () => {
    expect(
      await discardOf((p) => {
        edit(p.client, "mine");
      }),
    ).toBe(true);
  });

  test("a local edit that a stored push covered, with a record that covers the document: nothing is discarded", async () => {
    const p = page(3);
    p.ws.serve({ type: "role", syncer: true });
    edit(p.client, "mine");
    await vi.advanceTimersByTimeAsync(10);
    p.ws.serve({ type: "ack", seq: 1, next: 4 });
    await vi.advanceTimersByTimeAsync(2000);
    p.ws.serve(hostEvent({ coverPos: 4 }));
    await reconnect(p.ws, { epoch: "e2", state: 1 });
    expect(p.seen.docs[0]!.discardedChanges).toBe(false);
    p.client.destroy();
  });
});

describe("the push address: full=1", () => {
  async function syncer(extra: Parameters<typeof make>[0] = {}) {
    const p = page(3, { pushIntervalMs: 1000, ...extra });
    p.ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    p.rec.calls.length = 0;
    return p;
  }
  const ack = (ws: FakeSocket) => ws.serve({ type: "ack", seq: ws.frames("update").length, next: 4 });

  test("the push at the start of a sync has full=1", async () => {
    const rec = recordingFetch(() => 204);
    const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
    kit.client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome());
    ws.serve({ type: "synced", next: 0 });
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(rec.calls.length).toBeGreaterThan(0);
    expect(fullOf(rec.calls[0]!.url)).toBe("1");
    kit.client.destroy();
  });

  test("a push after the ACK has full=1", async () => {
    const { client, ws, rec } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack(ws);
    await vi.advanceTimersByTimeAsync(1000);
    expect(rec.calls).toHaveLength(1);
    expect(fullOf(rec.calls[0]!.url)).toBe("1");
    client.destroy();
  });

  test("a push at page close while an update has no ACK has no full field", async () => {
    const { client, rec } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    expect(client.status.unacked).toBe(1);
    await client.pushNow("unload");
    expect(rec.calls).toHaveLength(1);
    expect(new URL(rec.calls[0]!.url).searchParams.has("full")).toBe(false);
    expect(new URL(rec.calls[0]!.url).searchParams.get("exit")).toBe("1");
    client.destroy();
  });

  test("a push at page close with an empty queue has full=1", async () => {
    const { client, ws, rec } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack(ws);
    await client.pushNow("unload");
    expect(rec.calls).toHaveLength(1);
    expect(fullOf(rec.calls[0]!.url)).toBe("1");
    expect(new URL(rec.calls[0]!.url).searchParams.get("exit")).toBe("1");
    client.destroy();
  });

  test("a push at hidden while an update has no ACK has no full field, and with an empty queue it has", async () => {
    const { client, ws, rec } = await syncer();
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    await client.pushNow("hidden");
    expect(new URL(rec.calls[0]!.url).searchParams.has("full")).toBe(false);
    ack(ws);
    edit(client, "more");
    await vi.advanceTimersByTimeAsync(10);
    ack(ws);
    await client.pushNow("hidden");
    expect(fullOf(rec.calls[1]!.url)).toBe("1");
    client.destroy();
  });
});
