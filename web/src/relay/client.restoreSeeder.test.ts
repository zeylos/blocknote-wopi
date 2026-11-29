import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { FakeSocket, last, make, pushOptions, recordingFetch, updateOf, welcome } from "./testkit";

vi.mock("yjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("yjs")>();
  return { ...actual, encodeStateAsUpdate: vi.fn(actual.encodeStateAsUpdate) };
});

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const text = (d: Y.Doc) => d.getText("t").toString();
const edit = (client: { doc: Y.Doc }, s = "x") => client.doc.getText("t").insert(0, s);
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
  const onSeed = vi.fn((doc: Y.Doc) => void doc.getText("t").insert(0, "seed"));
  const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, onSeed, ...extra });
  kit.client.connect();
  const ws = last();
  ws.open();
  ws.serve(welcome(w));
  for (const f of entries(0, count)) ws.serve(f);
  ws.serve({ type: "synced", next: count });
  return { ...kit, ws, rec, onSeed };
}

// A page that recorded the host version v1 for its entries.
function recorded(count = 3, extra: Parameters<typeof make>[0] = {}) {
  const p = page(count, extra);
  p.ws.serve(hostEvent({ coverPos: count }));
  return p;
}

// The server closes the socket. The page connects again: the new socket is not open yet.
async function reopen(ws: FakeSocket): Promise<FakeSocket> {
  ws.serverClose(1006);
  await vi.advanceTimersByTimeAsync(1000);
  return last();
}

async function drop(ws: FakeSocket): Promise<FakeSocket> {
  const ws2 = await reopen(ws);
  ws2.open();
  return ws2;
}

const join = (ws: FakeSocket) => ws.frames("join")[0]!;

describe("the claim in JOIN", () => {
  test("a page with a record, a document, and a write session claims its host version", async () => {
    const { client, ws } = recorded();
    const ws2 = await drop(ws);
    expect(join(ws2)).toMatchObject({ version: 1, epoch: "e1", instance: "inst", next: 3, hostVersion: "v1", unsaved: false });
    client.destroy();
  });

  test("the claim says unsaved when a local update has no ACK", async () => {
    const { client, ws } = recorded();
    edit(client);
    await vi.advanceTimersByTimeAsync(20);
    expect(ws.frames("update")).toHaveLength(1);
    const ws2 = await drop(ws);
    expect(join(ws2)).toMatchObject({ hostVersion: "v1", unsaved: true });
    client.destroy();
  });

  test("the claim says unsaved when the record says that the file lacks entries, or the page is ahead of the record", async () => {
    const a = page(3);
    a.ws.serve(hostEvent({ saved: false }));
    expect(join(await drop(a.ws))).toMatchObject({ hostVersion: "v1", unsaved: true });
    const b = page(3);
    b.ws.serve(hostEvent({ coverPos: 2 }));
    expect(join(await drop(b.ws))).toMatchObject({ hostVersion: "v1", unsaved: true });
    a.client.destroy();
    b.client.destroy();
  });

  test("a page with no epoch claims nothing, and it computes no state", () => {
    const { client } = make();
    vi.mocked(Y.encodeStateAsUpdate).mockClear();
    client.connect();
    last().open();
    expect(join(last())).toMatchObject({ epoch: "", hostVersion: "", unsaved: false });
    expect(Y.encodeStateAsUpdate).not.toHaveBeenCalled();
    client.destroy();
  });

  test("the state is computed once at a JOIN that carries a claim, and never while the user types", async () => {
    const { client, ws } = recorded();
    vi.mocked(Y.encodeStateAsUpdate).mockClear();
    for (let i = 0; i < 5; i++) edit(client, `k${i}`);
    await vi.advanceTimersByTimeAsync(50);
    expect(Y.encodeStateAsUpdate).not.toHaveBeenCalled();
    const ws2 = await reopen(ws);
    vi.mocked(Y.encodeStateAsUpdate).mockClear();
    ws2.open();
    expect(Y.encodeStateAsUpdate).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  test("a page that has no record claims nothing", async () => {
    const { client, ws } = page(3);
    expect(join(await drop(ws))).toMatchObject({ epoch: "e1", hostVersion: "", unsaved: false });
    client.destroy();
  });

  test("a page whose record is for another instance claims nothing", async () => {
    const { client, ws } = page(3);
    ws.serve(hostEvent({ instance: "other" }));
    expect(join(await drop(ws))).toMatchObject({ hostVersion: "" });
    client.destroy();
  });

  test("a page that cannot write claims nothing, and it computes no state", async () => {
    const { client, ws } = page(3, {}, { canWrite: false });
    ws.serve(hostEvent());
    const ws2 = await reopen(ws);
    vi.mocked(Y.encodeStateAsUpdate).mockClear();
    ws2.open();
    expect(join(ws2)).toMatchObject({ hostVersion: "", unsaved: false });
    expect(Y.encodeStateAsUpdate).not.toHaveBeenCalled();
    client.destroy();
  });

  test("a page with a pristine document claims nothing", async () => {
    const { client, ws } = page(0);
    ws.serve(hostEvent({ coverPos: 0 }));
    expect(join(await drop(ws))).toMatchObject({ epoch: "e1", hostVersion: "" });
    client.destroy();
  });

  test("a page whose state is above the frame limit claims nothing", async () => {
    const { client, ws } = page(3, { maxUpdateBytes: 20 });
    expect(Y.encodeStateAsUpdate(client.doc).length).toBeGreaterThan(20);
    ws.serve(hostEvent());
    expect(client.hostVersion()).toBe("v1");
    expect(join(await drop(ws))).toMatchObject({ hostVersion: "", unsaved: false });
    client.destroy();
  });

  test("a page that is reloaded has a new client id and no epoch, so it claims nothing", async () => {
    const first = recorded();
    const second = make();
    second.client.connect();
    last().open();
    expect(join(last())).toMatchObject({ epoch: "", instance: "", next: 0, hostVersion: "", unsaved: false });
    expect(second.client.doc.clientID).not.toBe(first.client.doc.clientID);
    first.client.destroy();
    second.client.destroy();
  });
});

describe("the restore seeder", () => {
  // The page lost its socket after the server crashed. The new server waits for a seeder with a valid claim.
  async function restoreWelcome(p: ReturnType<typeof recorded>, w: Parameters<typeof welcome>[0] = {}) {
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, state: 1, restore: true, ...w }));
    return ws2;
  }

  test("it keeps its document and sends its full state as one UPDATE, then SEEDED", async () => {
    const p = recorded();
    const doc = p.client.doc;
    edit(p.client, "L1");
    await vi.advanceTimersByTimeAsync(20);
    const ws2 = await restoreWelcome(p);
    expect(p.client.status.state).toBe("waiting");
    expect(p.client.status.editable).toBe(false);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws2.frames("update")).toHaveLength(1);
    expect(ws2.frames("update")[0]!.update).toEqual(Y.encodeStateAsUpdate(doc));
    expect(ws2.frames("update")[0]!).toMatchObject({ gen: 1, seq: 1 });
    expect(ws2.frames("seeded")).toEqual([{ type: "seeded", gen: 1 }]);
    const order = ws2.sent.map((f) => f.type).filter((t) => t === "update" || t === "seeded");
    expect(order).toEqual(["update", "seeded"]);
    expect(p.onSeed).not.toHaveBeenCalled();
    expect(p.client.doc).toBe(doc);
    expect(p.seen.docs).toHaveLength(0);
    expect(ws2.closedWith).toBeNull();
    p.client.destroy();
  });

  test("an edit after a JOIN that claims no unsaved content goes again after SEEDED, so the room saves it", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    expect(join(ws2)).toMatchObject({ unsaved: false });
    edit(p.client, "late");
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    const order = ws2.sent.map((f) => f.type).filter((t) => t === "update" || t === "seeded");
    expect(order).toEqual(["update", "seeded", "update"]);
    expect(Y.decodeUpdate(ws2.frames("update")[1]!.update).structs.length).toBeGreaterThan(0);
    ws2.serve({ type: "ack", seq: 2, next: 2 });
    expect(p.client.status.unsaved).toBe(true);
    p.client.destroy();
  });

  test("the join event says restore, and the state goes to synced with no doc event", async () => {
    const p = recorded();
    const joins: string[] = [];
    p.client.on("join", (j) => joins.push(j.mode));
    const doc = p.client.doc;
    const ws2 = await restoreWelcome(p);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    ws2.serve({ type: "synced", next: 1 });
    expect(joins).toEqual(["restore"]);
    expect(p.client.status.state).toBe("synced");
    expect(p.client.status.editable).toBe(true);
    expect(p.client.doc).toBe(doc);
    expect(p.seen.docs).toHaveLength(0);
    p.client.destroy();
  });

  test("the seed update is the only update with no ACK: the older updates do not go again", async () => {
    const p = recorded();
    edit(p.client, "A1");
    await vi.advanceTimersByTimeAsync(20);
    edit(p.client, "A2");
    expect(p.client.status.unacked).toBeGreaterThan(0);
    const ws2 = await restoreWelcome(p);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    expect(p.client.status.unacked).toBe(1);
    ws2.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(200);
    expect(ws2.frames("update")).toHaveLength(1);
    const other = new Y.Doc();
    Y.applyUpdate(other, ws2.frames("update")[0]!.update);
    expect(text(other)).toBe(text(p.client.doc));
    expect(text(other)).toContain("A1");
    expect(text(other)).toContain("A2");
    p.client.destroy();
  });

  test("the ACK of the seed credits the local updates, and a STORED frame covers them", async () => {
    const p = recorded();
    edit(p.client, "L1");
    await vi.advanceTimersByTimeAsync(20);
    expect(p.client.status.unsaved).toBe(true);
    const ws2 = await restoreWelcome(p);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "synced", next: 1 });
    expect(p.client.status.unacked).toBe(1);
    expect(p.client.status.unsaved).toBe(true);
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    expect(p.client.status.unacked).toBe(0);
    expect(p.client.status.unsaved).toBe(true);
    ws2.serve({ type: "stored", gen: 1, pos: 1 });
    expect(p.client.status.unsaved).toBe(false);
    p.client.destroy();
  });

  test("a local edit after the restore goes out as a normal update with the next seq", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    ws2.serve({ type: "synced", next: 1 });
    edit(p.client, "after");
    await vi.advanceTimersByTimeAsync(20);
    const updates = ws2.frames("update");
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({ gen: 1, seq: 2 });
    const other = new Y.Doc();
    Y.applyUpdate(other, updates[0]!.update);
    Y.applyUpdate(other, updates[1]!.update);
    expect(text(other)).toBe(text(p.client.doc));
    p.client.destroy();
  });

  test("a local edit that is made between SYNCED and the ACK of the seed is not credited by that ACK", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "synced", next: 1 });
    edit(p.client, "late");
    await vi.advanceTimersByTimeAsync(20);
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    ws2.serve({ type: "stored", gen: 1, pos: 1 });
    expect(p.client.status.unacked).toBe(1);
    expect(p.client.status.unsaved).toBe(true);
    ws2.serve({ type: "ack", seq: 2, next: 2 });
    ws2.serve({ type: "stored", gen: 1, pos: 2 });
    expect(p.client.status.unsaved).toBe(false);
    p.client.destroy();
  });

  test("a socket that breaks before the ACK: a resume sends the seed update again", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    const seed = ws2.frames("update")[0]!.update;
    const ws3 = await drop(ws2);
    ws3.serve(welcome({ instance: "inst2", gen: 1, state: 2, resume: true }));
    ws3.serve({ type: "synced", next: 1 });
    expect(ws3.frames("update")).toHaveLength(1);
    expect(ws3.frames("update")[0]!.update).toEqual(seed);
    p.client.destroy();
  });

  test("the instance and the position follow the new room", async () => {
    const p = recorded(5);
    const ws2 = await restoreWelcome(p);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    ws2.serve({ type: "synced", next: 1 });
    const ws3 = await drop(ws2);
    expect(join(ws3)).toMatchObject({ epoch: "e1", instance: "inst2", next: 1 });
    p.client.destroy();
  });

  test("a page that restored claims again only after the new host-version event", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    ws2.serve({ type: "synced", next: 1 });
    expect(p.client.hostVersion()).toBe("");
    ws2.serve(hostEvent({ instance: "inst2", version: "v7", coverPos: 1 }));
    expect(p.client.hostVersion()).toBe("v7");
    expect(p.client.hasUnsavedContent()).toBe(false);
    p.client.destroy();
  });

  test("the restore seeder with the room in the state waiting sends no error and no close for 20 s", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws2.closedWith).toBeNull();
    expect(p.seen.errors).toEqual([]);
    p.client.destroy();
  });
});

describe("a SEED_REQUEST with mode 1 that the page cannot do", () => {
  test("a page with a pristine document closes with 4000", async () => {
    const { client, seen } = make({ pingIntervalMs: 1e9 });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1 }));
    ws.serve({ type: "seed-request", gen: 1, mode: 1 });
    expect(ws.closedWith).toBe(4000);
    expect(ws.frames("update")).toHaveLength(0);
    expect(ws.frames("seeded")).toHaveLength(0);
    expect(seen.errors.some((e) => e.startsWith("seed:"))).toBe(false);
    client.destroy();
  });

  test("a page that made no claim at this JOIN closes with 4000, and does not send its state", async () => {
    const { client, ws } = page(3);
    const ws2 = await drop(ws);
    ws2.serve(welcome({ instance: "inst2", state: 1 }));
    ws2.serve({ type: "seed-request", gen: 2, mode: 1 });
    expect(ws2.closedWith).toBe(4000);
    expect(ws2.frames("update")).toHaveLength(0);
    client.destroy();
  });

  test("a page whose state is above the frame limit closes with 4000", async () => {
    const { client, ws } = page(3, { maxUpdateBytes: 20 });
    ws.serve(hostEvent());
    const ws2 = await drop(ws);
    ws2.serve(welcome({ instance: "inst2", state: 1, restore: true }));
    ws2.serve({ type: "seed-request", gen: 2, mode: 1 });
    expect(ws2.closedWith).toBe(4000);
    expect(ws2.frames("update")).toHaveLength(0);
    client.destroy();
  });

  test("a page that gets another epoch closes with 4000 and has dropped its document", async () => {
    const { client, ws, onSeed } = recorded();
    const ws2 = await drop(ws);
    ws2.serve(welcome({ epoch: "e2", instance: "inst2", state: 1, restore: true }));
    expect(client.doc.getText("t").toString()).toBe("");
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    expect(ws2.closedWith).toBe(4000);
    expect(onSeed).not.toHaveBeenCalled();
    client.destroy();
  });

  test("the page connects again after the close, with a delay", async () => {
    const { client, ws } = page(3);
    const ws2 = await drop(ws);
    ws2.serve(welcome({ instance: "inst2", state: 1 }));
    ws2.serve({ type: "seed-request", gen: 2, mode: 1 });
    ws2.serverClose(4000);
    expect(client.status.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.instances.length).toBeGreaterThan(2);
    client.destroy();
  });

  test("a SEED_REQUEST with mode 0 still loads the file", async () => {
    const { client, ws, onSeed } = page(0);
    const ws2 = await drop(ws);
    ws2.serve(welcome({ instance: "inst2", state: 1 }));
    ws2.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(onSeed).toHaveBeenCalledTimes(1);
    expect(ws2.frames("seeded")).toHaveLength(1);
    client.destroy();
  });
});

describe("the diff page", () => {
  // The room that another page restored: its state is the replay of the page.
  const roomOf = (...updates: Uint8Array[]): Y.Doc => {
    const room = new Y.Doc();
    for (const u of updates) Y.applyUpdate(room, u);
    return room;
  };
  const base = () => entries(0, 3).map((e) => e.update);

  async function rejoin(ws: FakeSocket, room: Y.Doc, w: Parameters<typeof welcome>[0] = {}): Promise<FakeSocket> {
    const ws2 = await drop(ws);
    ws2.serve(welcome({ instance: "inst2", gen: 2, state: 2, resume: false, restore: false, ...w }));
    ws2.serve({ type: "state", k: 1, state: Y.encodeStateAsUpdate(room) });
    ws2.serve({ type: "synced", next: 1 });
    return ws2;
  }

  test("a stale page keeps its document, sends nothing, and holds the content of the room", async () => {
    const p = recorded();
    const doc = p.client.doc;
    const room = roomOf(...base(), updateOf((d) => d.getText("t").insert(0, "S"), 2000));
    const ws2 = await rejoin(p.ws, room);
    await vi.advanceTimersByTimeAsync(100);
    expect(ws2.frames("update")).toHaveLength(0);
    expect(p.client.status.state).toBe("synced");
    expect(p.client.doc).toBe(doc);
    expect(p.seen.docs).toHaveLength(0);
    expect(text(doc)).toBe(text(room));
    expect(text(doc)).toContain("S");
    p.client.destroy();
  });

  test("a page that is ahead sends one update, and the room and the page converge with no doubled text", async () => {
    const p = recorded();
    edit(p.client, "mine");
    await vi.advanceTimersByTimeAsync(20);
    const room = roomOf(...base());
    const ws2 = await rejoin(p.ws, room);
    expect(ws2.frames("update")).toHaveLength(1);
    Y.applyUpdate(room, ws2.frames("update")[0]!.update);
    expect(text(room)).toBe(text(p.client.doc));
    expect(text(room).split("mine")).toHaveLength(2);
    expect(p.seen.docs).toHaveLength(0);
    p.client.destroy();
  });

  test("a page with a delete that the replay already has sends nothing", async () => {
    const p = recorded();
    p.client.doc.getText("t").delete(0, 2);
    await vi.advanceTimersByTimeAsync(20);
    p.ws.serve({ type: "ack", seq: 1, next: 3 });
    const room = roomOf(Y.encodeStateAsUpdate(p.client.doc));
    const probe = roomOf(Y.encodeStateAsUpdate(room));
    const diff = Y.encodeStateAsUpdate(p.client.doc, Y.encodeStateVector(probe));
    expect(diff.length).toBeGreaterThan(2);
    const ws2 = await rejoin(p.ws, room);
    await vi.advanceTimersByTimeAsync(100);
    expect(ws2.frames("update")).toHaveLength(0);
    expect(p.client.status.unacked).toBe(0);
    p.client.destroy();
  });

  test("a page with only a delete that the replay lacks sends it", async () => {
    const p = recorded();
    p.client.doc.getText("t").delete(0, 2);
    await vi.advanceTimersByTimeAsync(20);
    const room = roomOf(...base());
    const ws2 = await rejoin(p.ws, room);
    expect(ws2.frames("update")).toHaveLength(1);
    Y.applyUpdate(room, ws2.frames("update")[0]!.update);
    expect(text(room)).toBe(text(p.client.doc));
    p.client.destroy();
  });

  test("the position follows the new instance", async () => {
    const p = recorded(5);
    const ws2 = await rejoin(p.ws, roomOf(...base()));
    expect(join(ws2)).toMatchObject({ instance: "inst", next: 5 });
    const ws3 = await drop(ws2);
    expect(join(ws3)).toMatchObject({ instance: "inst2", next: 1 });
    p.client.destroy();
  });

  test("a page that joins while the room is waiting keeps its document, waits for RESET live, then merges", async () => {
    const p = recorded();
    const doc = p.client.doc;
    edit(p.client, "mine");
    await vi.advanceTimersByTimeAsync(20);
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, state: 1 }));
    expect(p.client.status.state).toBe("waiting");
    expect(p.client.doc).toBe(doc);
    expect(text(doc)).toContain("mine");
    const room = roomOf(...base());
    ws2.serve({ type: "reset", gen: 2, epoch: "e1", state: 2 });
    expect(p.client.doc).toBe(doc);
    expect(p.client.status.state).toBe("replay");
    ws2.serve({ type: "state", k: 1, state: Y.encodeStateAsUpdate(room) });
    ws2.serve({ type: "synced", next: 1 });
    expect(p.client.status.state).toBe("synced");
    expect(ws2.frames("update")).toHaveLength(1);
    Y.applyUpdate(room, ws2.frames("update")[0]!.update);
    expect(text(room)).toBe(text(doc));
    expect(p.seen.docs).toHaveLength(0);
    p.client.destroy();
  });

  test("a stale page in the state waiting sends nothing after RESET live", async () => {
    const p = recorded();
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, state: 1 }));
    ws2.serve({ type: "reset", gen: 2, epoch: "e1", state: 2 });
    ws2.serve({ type: "state", k: 1, state: Y.encodeStateAsUpdate(roomOf(...base())) });
    ws2.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(100);
    expect(ws2.frames("update")).toHaveLength(0);
    expect(p.client.status.state).toBe("synced");
    p.client.destroy();
  });

  test("a waiting page that made a claim becomes the restore seeder when the first seeder leaves", async () => {
    const p = recorded();
    const doc = p.client.doc;
    edit(p.client, "mine");
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, state: 1, restore: false }));
    ws2.serve({ type: "reset", gen: 2, epoch: "e1", state: 1 });
    ws2.serve({ type: "seed-request", gen: 2, mode: 1 });
    expect(ws2.closedWith).toBeNull();
    expect(ws2.frames("update")).toHaveLength(1);
    expect(ws2.frames("update")[0]!.update).toEqual(Y.encodeStateAsUpdate(doc));
    expect(ws2.frames("seeded")).toEqual([{ type: "seeded", gen: 2 }]);
    expect(p.client.doc).toBe(doc);
    expect(p.onSeed).not.toHaveBeenCalled();
    p.client.destroy();
  });
});

describe("another epoch", () => {
  test("the page drops its document with the discard flag, forgets the record, and seeds from the file", async () => {
    const p = recorded();
    const old = p.client.doc;
    edit(p.client, "mine");
    await vi.advanceTimersByTimeAsync(20);
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ epoch: "e2", instance: "inst2", gen: 1, state: 1 }));
    expect(p.seen.docs).toHaveLength(1);
    expect(p.seen.docs[0]).toMatchObject({ previous: old, discardedChanges: true });
    expect(p.client.doc).not.toBe(old);
    expect(p.client.hostVersion()).toBe("");
    ws2.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.onSeed).toHaveBeenCalledTimes(1);
    expect(ws2.frames("seeded")).toHaveLength(1);
    p.client.destroy();
  });

  test("the join event says fresh", async () => {
    const p = recorded();
    const joins: Array<{ mode: string; epochChanged: boolean }> = [];
    p.client.on("join", (j) => joins.push(j));
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ epoch: "e2", instance: "inst2", state: 1 }));
    expect(joins).toHaveLength(1);
    expect(joins[0]).toMatchObject({ mode: "fresh", epochChanged: true });
    p.client.destroy();
  });
});

describe("the restore window", () => {
  test("a page in the state waiting with no SEED_REQUEST for 20 s stays quiet", async () => {
    const p = recorded(3, { pingIntervalMs: 15_000 });
    const ws2 = await drop(p.ws);
    ws2.serve(welcome({ instance: "inst2", gen: 1, state: 1 }));
    const closes = p.seen.closes.length;
    let served = 0;
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      const pings = ws2.frames("ping");
      for (; served < pings.length; served++) ws2.serve({ type: "pong", nonce: pings[served]!.nonce });
    }
    expect(ws2.frames("ping").length).toBeGreaterThan(0);
    expect(ws2.closedWith).toBeNull();
    expect(p.seen.closes).toHaveLength(closes);
    expect(p.seen.errors).toEqual([]);
    expect(p.client.status.state).toBe("waiting");
    expect(p.client.status.editable).toBe(false);
    expect(FakeSocket.instances.at(-1)).toBe(ws2);
    p.client.destroy();
  });

  test("a new page in the state waiting stays quiet, and the join timer is cleared by WELCOME", async () => {
    const { client, seen } = make({ pingIntervalMs: 1e9 });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1 }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.closedWith).toBeNull();
    expect(seen.closes).toEqual([]);
    expect(seen.errors).toEqual([]);
    expect(client.status.state).toBe("waiting");
    client.destroy();
  });
});

// A small deterministic generator, so that a failure can be repeated with its seed.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("pages of one epoch that lose a tail of the log: one restores, the others merge", () => {
  type Page = ReturnType<typeof make> & { sockets: FakeSocket[] };
  interface Phase1 {
    r: () => number;
    everything: Uint8Array[];
    log: Array<{ from: number; update: Uint8Array }>;
    got: number[];
    lost: boolean[];
    counter: { n: number };
  }

  function makePage(everything: Uint8Array[]): Page {
    const sockets: FakeSocket[] = [];
    class S extends FakeSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    const kit = make({ WebSocket: S as unknown as typeof WebSocket, pingIntervalMs: 1e9 });
    kit.client.doc.on("update", (u: Uint8Array) => everything.push(u));
    return { ...kit, sockets };
  }

  function bootPage(p: Page, base: Uint8Array): void {
    p.client.connect();
    const ws = p.sockets[0]!;
    ws.open();
    ws.serve(welcome());
    ws.serve({ type: "state", k: 1, state: base });
    ws.serve({ type: "synced", next: 1 });
    ws.serve(hostEvent({ coverPos: 1 }));
  }

  function editPage(p: Page, i: number, st: Phase1): void {
    const { r, everything, log, lost, counter } = st;
    const ytext = p.client.doc.getText("t");
    const before = everything.length;
    if (ytext.length > 3 && r() < 0.2) ytext.delete(Math.floor(r() * (ytext.length - 2)), 1 + Math.floor(r() * 2));
    else ytext.insert(Math.floor(r() * (ytext.length + 1)), `<${i}.${counter.n++}>`);
    const made = everything.slice(before);
    if (!lost[i] && r() < 0.8) for (const update of made) log.push({ from: i, update });
    else lost[i] = true;
  }

  function deliverEntry(p: Page, i: number, st: Phase1): void {
    const { log, got } = st;
    while (got[i]! < log.length) {
      const index = got[i]!++;
      if (log[index]!.from === i) continue;
      p.sockets[0]!.serve({ type: "entry", index: 1 + index, update: log[index]!.update });
      break;
    }
  }

  async function runEdits(pages: Page[], everything: Uint8Array[], r: () => number): Promise<void> {
    const st: Phase1 = { r, everything, log: [], got: pages.map(() => 0), lost: pages.map(() => false), counter: { n: 0 } };
    const steps = 10 + Math.floor(r() * 30);
    for (let step = 0; step < steps; step++) {
      const i = Math.floor(r() * pages.length);
      const p = pages[i]!;
      if (r() < 0.55) editPage(p, i, st);
      else deliverEntry(p, i, st);
      await vi.advanceTimersByTimeAsync(10);
    }
  }

  async function restoreRoom(pages: Page[], r: () => number): Promise<Y.Doc> {
    const count = pages.length;
    for (const p of pages) p.sockets[0]!.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const joined = pages.map((p) => p.sockets[1]!);
    for (const ws of joined) ws.open();
    for (const ws of joined) expect(join(ws).hostVersion).toBe("v1");
    const seeder = Math.floor(r() * count);
    const room = new Y.Doc();
    let seeded = false;
    const synced: number[] = [];
    let index = 1;
    const takeUpdates = (i: number, from: number) => {
      const frames = joined[i]!.frames("update").slice(from);
      for (const f of frames) {
        Y.applyUpdate(room, f.update);
        for (const j of synced) if (j !== i) joined[j]!.serve({ type: "entry", index, update: f.update });
        joined[i]!.serve({ type: "ack", seq: f.seq, next: ++index });
      }
    };
    const replay = (i: number, resetFirst: boolean) => {
      const ws = joined[i]!;
      if (resetFirst) ws.serve({ type: "reset", gen: 2, epoch: "e1", state: 2 });
      ws.serve({ type: "state", k: 1, state: Y.encodeStateAsUpdate(room) });
      ws.serve({ type: "synced", next: index });
      synced.push(i);
      takeUpdates(i, 0);
    };
    const waiting: number[] = [];
    const order = [...Array(count).keys()].sort(() => r() - 0.5);
    for (const i of order) {
      if (i === seeder) {
        const ws = joined[i]!;
        ws.serve(welcome({ instance: "inst2", gen: 1, state: 1, restore: true }));
        ws.serve({ type: "seed-request", gen: 1, mode: 1 });
        expect(ws.frames("update")).toHaveLength(1);
        Y.applyUpdate(room, ws.frames("update")[0]!.update);
        ws.serve({ type: "ack", seq: 1, next: 1 });
        ws.serve({ type: "synced", next: 1 });
        synced.push(i);
        seeded = true;
        for (const w of waiting) replay(w, true);
        waiting.length = 0;
      } else if (seeded) {
        joined[i]!.serve(welcome({ instance: "inst2", gen: 2, state: 2 }));
        replay(i, false);
      } else {
        joined[i]!.serve(welcome({ instance: "inst2", gen: 1, state: 1 }));
        waiting.push(i);
      }
    }
    return room;
  }

  function expectConverged(pages: Page[], room: Y.Doc, everything: Uint8Array[], seed: number): void {
    const reference = new Y.Doc();
    for (const u of everything) Y.applyUpdate(reference, u);
    for (let i = 0; i < pages.length; i++) {
      const doc = pages[i]!.client.doc;
      expect(text(doc), `seed ${seed} page ${i}`).toBe(text(room));
      expect(pages[i]!.client.status.state).toBe("synced");
      expect(pages[i]!.seen.docs).toHaveLength(0);
    }
    expect(text(room), `seed ${seed} reference`).toBe(text(reference));
    const tokens = text(room).match(/<\d+\.\d+>/g) ?? [];
    expect(new Set(tokens).size, `seed ${seed} doubled token`).toBe(tokens.length);
  }

  async function scenario(seed: number): Promise<void> {
    const r = rng(seed);
    const count = 2 + Math.floor(r() * 3);
    const base = updateOf((d) => d.getText("t").insert(0, "base"), 999);
    const everything: Uint8Array[] = [base];
    const pages = Array.from({ length: count }, () => makePage(everything));
    for (const p of pages) bootPage(p, base);
    // Phase 1: edits, a log that all pages follow in order, and tails that the server never got.
    await runEdits(pages, everything, r);
    // Phase 2: the server crashes. The new room waits for a restore seeder, and the pages come in a random order.
    const room = await restoreRoom(pages, r);
    await vi.advanceTimersByTimeAsync(100);
    expectConverged(pages, room, everything, seed);
    for (const p of pages) p.client.destroy();
  }

  test("all documents are equal and no text is doubled, for 60 random runs", async () => {
    for (let seed = 1; seed <= 60; seed++) await scenario(seed);
  });
});
