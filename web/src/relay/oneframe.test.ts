import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { packUpdates } from "./pack";
import { FakeSocket, last, make, pushOptions, recordingFetch, syncLive, updateOf, welcome } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const seedEntry = { type: "entry", index: 0, update: updateOf((d) => d.getXmlFragment("f"), 999) } as const;

// One edit adds an element with two children, in one transaction. A receiver that sees one child only has a partial edit.
function addPair(doc: Y.Doc, i: number, pad = 0): void {
  doc.transact(() => {
    const p = new Y.XmlElement("p");
    const a = new Y.XmlElement("i");
    a.setAttribute("n", `${i}${"x".repeat(pad)}`);
    p.insert(0, [a, new Y.XmlElement("i")]);
    doc.getXmlFragment("f").push([p]);
  });
}

const pairs = (doc: Y.Doc): number[] =>
  doc
    .getXmlFragment("f")
    .toArray()
    .map((p) => (p as Y.XmlElement).length);

describe("one edit is one frame", () => {
  test("the update of one edit goes in one frame, also when it is large", async () => {
    const { client } = make({ maxUpdateBytes: 100_000 });
    const ws = syncLive(client, [seedEntry]);
    const updates: Uint8Array[] = [];
    client.doc.on("update", (u: Uint8Array) => updates.push(u));
    client.doc.transact(() => {
      for (let i = 0; i < 300; i++) addPair(client.doc, i, 100);
    });
    expect(updates[0]!.length).toBeGreaterThan(30_000);
    await vi.advanceTimersByTimeAsync(20);
    const frames = ws.frames("update");
    expect(frames).toHaveLength(1);
    expect(frames[0]!.update).toEqual(updates[0]);
    client.destroy();
  });

  test("edits of a short time merge into one frame when the merge fits the limit", async () => {
    const { client } = make({ maxUpdateBytes: 100_000 });
    const ws = syncLive(client, [seedEntry]);
    for (let i = 0; i < 20; i++) addPair(client.doc, i);
    await vi.advanceTimersByTimeAsync(20);
    expect(ws.frames("update")).toHaveLength(1);
    client.destroy();
  });

  test("edits that do not merge into one frame go in several frames, each with whole edits", async () => {
    const { client } = make({ maxUpdateBytes: 3000 });
    const ws = syncLive(client, [seedEntry]);
    for (let i = 0; i < 40; i++) addPair(client.doc, i, 200);
    await vi.advanceTimersByTimeAsync(20);
    const frames = ws.frames("update");
    expect(frames.length).toBeGreaterThan(2);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, seedEntry.update);
    for (const f of frames) {
      expect(f.update.length).toBeLessThanOrEqual(3000);
      Y.applyUpdate(peer, f.update);
      expect(new Set(pairs(peer))).toEqual(new Set([2]));
    }
    expect(pairs(peer)).toHaveLength(40);
    client.destroy();
  });

  test("an edit above the limit sends nothing of it and stops the client; earlier edits are sent", async () => {
    const { client, seen: events } = make({ maxUpdateBytes: 2000, ...pushOptions({ fetch: recordingFetch().fetch }) });
    const ws = syncLive(client, [seedEntry]);
    addPair(client.doc, 1);
    client.doc.transact(() => {
      for (let i = 0; i < 100; i++) addPair(client.doc, i, 100);
    });
    const text = pairs(client.doc).length;
    await vi.advanceTimersByTimeAsync(5000);
    const frames = ws.frames("update");
    expect(frames).toHaveLength(1);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, seedEntry.update);
    Y.applyUpdate(peer, frames[0]!.update);
    expect(pairs(peer)).toEqual([2]);
    expect(client.status.state).toBe("closed");
    expect(client.status.reason).toMatchObject({ action: "update-too-large", code: 1000 });
    expect(events.closes.at(-1)).toMatchObject({ action: "update-too-large" });
    expect(ws.closedWith).toBe(1000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(client.status.unsaved).toBe(true);
    expect(client.status.editable).toBe(false);
    expect(pairs(client.doc)).toHaveLength(text);
    expect(events.errors.some((e) => e.includes("above the limit"))).toBe(true);
    client.destroy();
  });

  test("an edit above the limit while the client waits to reconnect also stops it", async () => {
    const { client, seen: events } = make({ maxUpdateBytes: 2000, pingIntervalMs: 1e9 });
    const ws = syncLive(client, [seedEntry]);
    ws.serverClose(1006);
    expect(client.status.state).toBe("reconnecting");
    client.doc.transact(() => {
      for (let i = 0; i < 100; i++) addPair(client.doc, i, 100);
    });
    expect(client.status.state).toBe("closed");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(events.closes.at(-1)).toMatchObject({ action: "update-too-large" });
    client.destroy();
  });

  test("a resume with a long queue sends whole edits: each frame holds a union of the original edits", async () => {
    const { client } = make({ maxUpdateBytes: 2500, pingIntervalMs: 1e9 });
    const ws = syncLive(client, [seedEntry]);
    ws.serverClose(1006);
    for (let i = 0; i < 100; i++) addPair(client.doc, i, 20);
    await vi.advanceTimersByTimeAsync(1000);
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ resume: true }));
    ws2.serve({ type: "synced", next: 1 });
    const frames = ws2.frames("update");
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.length).toBeLessThanOrEqual(64);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, seedEntry.update);
    for (const f of frames) {
      expect(f.update.length).toBeLessThanOrEqual(2500);
      Y.applyUpdate(peer, f.update);
      expect(new Set(pairs(peer))).toEqual(new Set([2]));
    }
    expect(pairs(peer)).toHaveLength(100);
    client.destroy();
  });

  test("a diff after a join without resume above the limit stops the client", async () => {
    const { client } = make({ maxUpdateBytes: 2500, pingIntervalMs: 1e9 });
    const ws = syncLive(client, [seedEntry]);
    for (let i = 0; i < 3; i++) addPair(client.doc, i, 20);
    await vi.advanceTimersByTimeAsync(20);
    ws.serverClose(1006);
    for (let i = 0; i < 100; i++) addPair(client.doc, i, 20);
    await vi.advanceTimersByTimeAsync(1000);
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ resume: false }));
    ws2.serve({ type: "entry", index: 0, update: seedEntry.update });
    ws2.serve({ type: "synced", next: 1 });
    expect(client.status.state).toBe("closed");
    expect(ws2.frames("update")).toHaveLength(0);
    client.destroy();
  });
});

describe("packUpdates", () => {
  const edits = (n: number, pad: number) => {
    const doc = new Y.Doc();
    const out: Array<{ update: Uint8Array; local: number }> = [];
    doc.on("update", (u: Uint8Array) => out.push({ update: u, local: out.length + 1 }));
    for (let i = 0; i < n; i++) addPair(doc, i, pad);
    return out;
  };

  test("it merges edits that fit and keeps their order and the highest local count", () => {
    const items = edits(10, 0);
    const packed = packUpdates(items, 1_000_000);
    expect(packed).toHaveLength(1);
    expect(packed[0]!.local).toBe(10);
  });

  test("an update above the limit stays alone and whole", () => {
    const items = edits(3, 500);
    const packed = packUpdates(items, 100);
    expect(packed.map((p) => p.update)).toEqual(items.map((i) => i.update));
  });

  test("a group never goes above the limit", () => {
    const items = edits(50, 100);
    const limit = items[0]!.update.length * 4;
    const packed = packUpdates(items, limit);
    expect(packed.length).toBeGreaterThan(8);
    for (const p of packed) expect(p.update.length).toBeLessThanOrEqual(limit);
    const doc = new Y.Doc();
    for (const p of packed) Y.applyUpdate(doc, p.update);
    expect(pairs(doc)).toHaveLength(50);
  });
});
