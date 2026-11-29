import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { FakeSocket, last, make, pushOptions, recordingFetch, updateOf, welcome, type FakeSocket as Socket } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const text = (d: Y.Doc) => d.getText("t").toString();
const entry = (index: number) => ({ type: "entry", index, update: updateOf((d) => d.getText("t").insert(0, `e${index}`), 1000 + index) }) as const;
const hostEvent = (o: Record<string, unknown> = {}) => ({
  type: "event" as const,
  name: "host-version",
  payload: JSON.stringify({ version: "v1", epoch: "e1", instance: "inst", coverPos: 3, saved: true, ...o }),
});

function recorded(w: Parameters<typeof welcome>[0] = {}, event: Record<string, unknown> = {}) {
  const rec = recordingFetch(() => 204);
  const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
  kit.client.connect();
  const ws = last();
  ws.open();
  ws.serve(welcome(w));
  for (let i = 0; i < 3; i++) ws.serve(entry(i));
  ws.serve({ type: "synced", next: 3 });
  ws.serve(hostEvent(event));
  return { ...kit, ws };
}

async function drop(ws: Socket): Promise<Socket> {
  ws.serverClose(1006);
  await vi.advanceTimersByTimeAsync(1000);
  const next = last();
  next.open();
  return next;
}

const join = (ws: Socket) => ws.frames("join")[0]!;

describe("a room that has no epoch yet", () => {
  test("a writer keeps its document, its epoch, and its state: no doc event", async () => {
    const p = recorded();
    const doc = p.client.doc;
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, epoch: "", state: 1 }));
    expect(p.client.doc).toBe(doc);
    expect(text(doc)).toContain("e0");
    expect(p.client.status.epoch).toBe("e1");
    expect(p.client.status.state).toBe("waiting");
    expect(p.seen.docs).toEqual([]);
    p.client.destroy();
  });

  test("a RESET with no epoch keeps the document of a writer too", async () => {
    const p = recorded();
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, epoch: "", state: 1 }));
    ws2.serve({ type: "reset", gen: 2, epoch: "", state: 1 });
    expect(p.seen.docs).toEqual([]);
    expect(p.client.status.epoch).toBe("e1");
    p.client.destroy();
  });

  test("the same epoch later, in the state live: the document stays and the diff mode merges", async () => {
    const p = recorded();
    const doc = p.client.doc;
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, epoch: "", state: 1 }));
    ws2.serve({ type: "reset", gen: 2, epoch: "e1", state: 2 });
    ws2.serve({ type: "synced", next: 0 });
    expect(p.client.doc).toBe(doc);
    expect(p.seen.docs).toEqual([]);
    expect(p.client.status.state).toBe("synced");
    p.client.destroy();
  });

  test("another epoch later: the document goes, and the discard value counts the content that the dropped record said was unsaved", async () => {
    const p = recorded({}, { coverPos: 2 });
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, epoch: "", state: 1 }));
    ws2.serve({ type: "reset", gen: 2, epoch: "e2", state: 1 });
    expect(p.seen.docs).toHaveLength(1);
    expect(p.seen.docs[0]!.discardedChanges).toBe(true);
    expect(p.client.status.epoch).toBe("e2");
    p.client.destroy();
  });

  test("another epoch later, and a record that covered the document: nothing is discarded", async () => {
    const p = recorded();
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, epoch: "", state: 1 }));
    ws2.serve({ type: "reset", gen: 2, epoch: "e2", state: 1 });
    expect(p.seen.docs).toHaveLength(1);
    expect(p.seen.docs[0]!.discardedChanges).toBe(false);
    p.client.destroy();
  });

  test("a reader has no content of its own: it takes the empty room", async () => {
    const { client, seen } = make({ pingIntervalMs: 1e9 });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ canWrite: false }));
    ws.serve(entry(0));
    ws.serve({ type: "synced", next: 1 });
    const ws2 = await drop(ws);
    ws2.serve(welcome({ canWrite: false, instance: "inst2", epoch: "", state: 0 }));
    expect(seen.docs).toHaveLength(1);
    expect(seen.docs[0]!.discardedChanges).toBe(false);
    expect(client.status.epoch).toBe("");
    client.destroy();
  });

  test("a first load with no document keeps the state waiting and gives no doc event", () => {
    const { client, seen } = make({ pingIntervalMs: 1e9 });
    client.connect();
    last().open();
    last().serve(welcome({ epoch: "", state: 1 }));
    expect(client.status.state).toBe("waiting");
    expect(seen.docs).toEqual([]);
    last().serve({ type: "reset", gen: 2, epoch: "e9", state: 1 });
    expect(client.status.epoch).toBe("e9");
    expect(seen.docs).toEqual([]);
    client.destroy();
  });
});

describe("the claim after a new instance", () => {
  test("the page still claims the host version that its document covers, as unsaved, when it left the room before a restore", async () => {
    const p = recorded();
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, epoch: "", state: 1 }));
    const ws3 = await drop(ws2);
    expect(join(ws3)).toMatchObject({ epoch: "e1", instance: "inst2", next: 0, hostVersion: "v1", unsaved: true });
    p.client.destroy();
  });
});

describe("a restore seed that does not end", () => {
  test("the next JOIN names no instance, so that the room never resumes by a position of the dropped seed", async () => {
    const p = recorded();
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, state: 1, restore: true }));
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    expect(p.client.status.state).toBe("seeding");
    const ws3 = await drop(ws2);
    expect(join(ws3)).toMatchObject({ epoch: "e1", instance: "", hostVersion: "v1", unsaved: true });
    p.client.destroy();
  });

  test("a restore seed that ended keeps the instance", async () => {
    const p = recorded();
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, state: 1, restore: true }));
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    ws2.serve({ type: "synced", next: 1 });
    const ws3 = await drop(ws2);
    expect(join(ws3)).toMatchObject({ instance: "inst2", next: 1 });
    p.client.destroy();
  });
});

describe("the claim and the position of the record", () => {
  test("an event above the position of the page is not recorded, so no claim names a version that the document does not cover", async () => {
    const p = recorded({}, { coverPos: 5 });
    expect(p.client.hostVersion()).toBe("");
    const ws2 = await drop(p.ws);
    expect(join(ws2)).toMatchObject({ epoch: "e1", hostVersion: "", unsaved: false });
    p.client.destroy();
  });
});
