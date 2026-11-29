import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { FakeSocket, last, make, pushOptions, recordingFetch, updateOf, welcome } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const edit = (client: { doc: Y.Doc }, s = "x") => client.doc.getText("t").insert(0, s);
const entry = (index: number) => ({ type: "entry", index, update: updateOf((d) => d.getText("t").insert(0, `e${index}`), 1000 + index) }) as const;
const hostEvent = (o: Record<string, unknown> = {}) => ({
  type: "event" as const,
  name: "host-version",
  payload: JSON.stringify({ version: "v1", epoch: "e1", instance: "inst", coverPos: 3, saved: true, ...o }),
});

function recorded(status = 204) {
  const rec = recordingFetch(() => status);
  const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, onSeed: vi.fn() });
  kit.client.connect();
  const ws = last();
  ws.open();
  ws.serve(welcome({}));
  for (let i = 0; i < 3; i++) ws.serve(entry(i));
  ws.serve({ type: "synced", next: 3 });
  ws.serve(hostEvent());
  return { ...kit, ws, rec };
}

async function drop(ws: FakeSocket): Promise<FakeSocket> {
  ws.serverClose(1006);
  await vi.advanceTimersByTimeAsync(1000);
  const ws2 = last();
  ws2.open();
  return ws2;
}

async function restoreWelcome(p: ReturnType<typeof recorded>) {
  const ws2 = await drop(p.ws);
  ws2.serve(welcome({ instance: "inst2", gen: 1, state: 1, restore: true }));
  return ws2;
}

async function dropAfterSeeded(p: ReturnType<typeof recorded>) {
  const ws2 = await restoreWelcome(p);
  edit(p.client, "late");
  ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
  const seed = ws2.frames("update")[0]!.update;
  const ws3 = await drop(ws2);
  ws3.serve(welcome({ instance: "inst2", gen: 1, state: 2, resume: false, restore: false }));
  ws3.serve({ type: "state", k: 1, state: seed });
  return { ws2, ws3, seed };
}

describe("the copy of a restore seeder", () => {
  test("the seed ACK before SYNCED, then the copy: saving until the ACK, unsaved until STORED, then saved", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    expect(ws2.frames("join")[0]).toMatchObject({ unsaved: false });
    edit(p.client, "late");
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    expect(p.client.status.unacked).toBe(1);
    ws2.serve(hostEvent({ instance: "inst2", coverPos: 1 }));
    expect(p.client.hasUnsavedContent()).toBe(true);
    ws2.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    const ups = ws2.frames("update");
    expect(ups.map((u) => u.seq)).toEqual([1, 2]);
    expect(ups.every((u) => u.gen === 1)).toBe(true);
    ws2.serve({ type: "stored", gen: 1, pos: 1 });
    expect(p.client.status.unsaved).toBe(true);
    ws2.serve({ type: "ack", seq: 2, next: 2 });
    expect(p.client.status.unacked).toBe(0);
    expect(p.client.status.unsaved).toBe(true);
    expect(p.client.hasUnsavedContent()).toBe(true);
    ws2.serve({ type: "stored", gen: 1, pos: 2 });
    expect(p.client.status.unsaved).toBe(false);
    p.client.destroy();
  });

  test("the socket drops between SEEDED and SYNCED: the diff join sends the copy again and its ACK credits", async () => {
    const p = recorded(202);
    const { ws3 } = await dropAfterSeeded(p);
    expect(ws3.frames("join")[0]).toMatchObject({ instance: "", unsaved: true });
    ws3.serve({ type: "synced", next: 1 });
    ws3.serve(hostEvent({ instance: "inst2", coverPos: 1 }));
    await vi.advanceTimersByTimeAsync(20);
    const ups = ws3.frames("update");
    expect(ups.map((u) => u.seq)).toEqual([1]);
    expect(p.client.status.unacked).toBe(1);
    expect(p.client.status.unsaved).toBe(true);
    const room = new Y.Doc();
    Y.applyUpdate(room, ups[0]!.update);
    ws3.serve({ type: "ack", seq: 1, next: 2 });
    expect(p.client.status.unacked).toBe(0);
    expect(p.client.status.unsaved).toBe(true);
    expect(p.client.hasUnsavedContent()).toBe(true);
    ws3.serve({ type: "stored", gen: 1, pos: 2 });
    expect(p.client.status.unsaved).toBe(false);
    p.client.destroy();
  });

  test("a second drop after the second SYNCED and before the ACK: a resume sends the copy again", async () => {
    const p = recorded();
    const { ws3 } = await dropAfterSeeded(p);
    ws3.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    expect(ws3.frames("update")).toHaveLength(1);
    const ws4 = await drop(ws3);
    expect(ws4.frames("join")[0]).toMatchObject({ instance: "inst2", unsaved: true });
    ws4.serve(welcome({ instance: "inst2", gen: 1, state: 2, resume: true }));
    ws4.serve({ type: "synced", next: 1 });
    expect(ws4.frames("update").map((u) => u.seq)).toEqual([1]);
    ws4.serve({ type: "ack", seq: 1, next: 2 });
    expect(p.client.status.unacked).toBe(0);
    p.client.destroy();
  });

  test("a second drop between the second JOIN and SYNCED: the third join sends the copy", async () => {
    const p = recorded();
    const { ws3, seed } = await dropAfterSeeded(p);
    const ws4 = await drop(ws3);
    expect(ws4.frames("join")[0]).toMatchObject({ unsaved: true });
    ws4.serve(welcome({ instance: "inst2", gen: 1, state: 2, resume: false }));
    ws4.serve({ type: "state", k: 1, state: seed });
    ws4.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    expect(ws4.frames("update").map((u) => u.seq)).toEqual([1]);
    p.client.destroy();
  });

  test("a drop after the ACK of the copy: the next diff join sends nothing and credits", async () => {
    const p = recorded();
    const { ws3, seed } = await dropAfterSeeded(p);
    ws3.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    ws3.serve({ type: "ack", seq: 1, next: 2 });
    const ws4 = await drop(ws3);
    ws4.serve(welcome({ instance: "inst3", gen: 1, state: 2, resume: false }));
    ws4.serve({ type: "state", k: 2, state: seed });
    ws4.serve({ type: "synced", next: 2 });
    await vi.advanceTimersByTimeAsync(20);
    expect(ws4.frames("update")).toHaveLength(0);
    expect(p.client.status.unacked).toBe(0);
    p.client.destroy();
  });

  test("a new edit before the second SYNCED reaches the room after the copy or with it", async () => {
    const p = recorded();
    const { ws3, seed } = await dropAfterSeeded(p);
    edit(p.client, "newer");
    ws3.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    const ups = ws3.frames("update");
    expect(ups.length).toBeGreaterThan(0);
    const room = new Y.Doc();
    Y.applyUpdate(room, seed);
    for (const u of ups) Y.applyUpdate(room, u.update);
    expect(room.getText("t").toString()).toBe(p.client.doc.getText("t").toString());
    ws3.serve({ type: "ack", seq: ups.length, next: 1 + ups.length });
    expect(p.client.status.unacked).toBe(0);
    p.client.destroy();
  });

  test("an edit during the state seeding goes after the copy, in order", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    edit(p.client, "late");
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    edit(p.client, "later");
    ws2.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    const ups = ws2.frames("update");
    expect(ups.map((u) => u.seq)).toEqual([1, 2, 3]);
    const other = new Y.Doc();
    for (const u of ups) Y.applyUpdate(other, u.update);
    expect(other.getText("t").toString()).toBe(p.client.doc.getText("t").toString());
    p.client.destroy();
  });

  test("a drop after SYNCED and before the ACK, with a resume, sends the copy again", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    edit(p.client, "late");
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    ws2.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    expect(ws2.frames("update")).toHaveLength(2);
    const ws3 = await drop(ws2);
    expect(ws3.frames("join")[0]).toMatchObject({ instance: "inst2", unsaved: true });
    ws3.serve(welcome({ instance: "inst2", gen: 1, state: 2, resume: true }));
    ws3.serve({ type: "synced", next: 1 });
    expect(ws3.frames("update").map((u) => u.seq)).toEqual([1]);
    p.client.destroy();
  });

  test("a JOIN with unsaved 1 makes no copy: a drop before SYNCED sends nothing more than the diff", async () => {
    const p = recorded();
    edit(p.client, "before");
    const ws2 = await restoreWelcome(p);
    expect(ws2.frames("join")[0]).toMatchObject({ unsaved: true });
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    const seed = ws2.frames("update")[0]!.update;
    const ws3 = await drop(ws2);
    ws3.serve(welcome({ instance: "inst2", gen: 1, state: 2, resume: false }));
    ws3.serve({ type: "state", k: 1, state: seed });
    ws3.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    expect(ws3.frames("update")).toHaveLength(0);
    p.client.destroy();
  });

  test("a page with no edit after the JOIN keeps no copy", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    const seed = ws2.frames("update")[0]!.update;
    const ws3 = await drop(ws2);
    ws3.serve(welcome({ instance: "inst2", gen: 1, state: 2, resume: false }));
    ws3.serve({ type: "state", k: 1, state: seed });
    ws3.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    expect(ws3.frames("update")).toHaveLength(0);
    expect(p.client.status.unsaved).toBe(false);
    p.client.destroy();
  });

  test("a reader keeps no copy and sends no UPDATE at a seed request", async () => {
    const kit = make({ ...pushOptions(), pingIntervalMs: 1e9, onSeed: vi.fn() });
    kit.client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ canWrite: false, gen: 1, state: 2, restore: true }));
    ws.serve({ type: "entry", index: 0, update: updateOf((d) => d.getText("t").insert(0, "one"), 7) });
    ws.serve({ type: "seed-request", gen: 1, mode: 1 });
    await vi.advanceTimersByTimeAsync(20);
    expect(ws.frames("update")).toHaveLength(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((kit.client as any).seedCopy).toHaveLength(0);
    kit.client.destroy();
  });

  test("a second restore request on one socket copies only the updates that were never sent", async () => {
    const p = recorded();
    const ws2 = await restoreWelcome(p);
    edit(p.client, "late");
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "seed-request", gen: 2, mode: 1 });
    ws2.serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(20);
    expect(ws2.frames("update").map((u) => u.seq)).toEqual([1, 2, 3]);
    p.client.destroy();
  });
});

test("a live entry that adds nothing starts one push of the syncer; a real entry and a replay entry count once or not at all", async () => {
  const rec = recordingFetch(() => 204);
  const { client } = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, pushIntervalMs: 100 });
  const seq = () => (client as unknown as { changeSeq: number }).changeSeq;
  client.connect();
  const ws = last();
  ws.open();
  ws.serve(welcome({}));
  const e0 = updateOf((d) => d.getText("t").insert(0, "e0"), 1000);
  ws.serve({ type: "entry", index: 0, update: e0 });
  const beforeReplayCopy = seq();
  ws.serve({ type: "entry", index: 1, update: e0 });
  expect(seq()).toBe(beforeReplayCopy);
  ws.serve({ type: "synced", next: 2 });
  ws.serve({ type: "role", syncer: true });
  await vi.advanceTimersByTimeAsync(1000);
  const beforeReal = seq();
  ws.serve({ type: "entry", index: 2, update: updateOf((d) => d.getText("t").insert(0, "r"), 1001) });
  expect(seq()).toBe(beforeReal + 1);
  await vi.advanceTimersByTimeAsync(1000);
  const pushes = rec.calls.length;
  ws.serve({ type: "entry", index: 3, update: e0 });
  expect(client.status.unsaved).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(rec.calls.length).toBe(pushes + 1);
  expect(rec.calls.at(-1)!.url).toContain("pos=4");
  expect(client.status.unsaved).toBe(false);
});
