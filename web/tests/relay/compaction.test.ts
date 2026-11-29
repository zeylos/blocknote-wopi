import { afterEach, beforeAll, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { SEED_FILE, blocks, docsEqual, notes, seedFromFile, snapshotOf } from "../helpers/doc";
import {
  destroyAllClients,
  makeClient,
  rawReplay,
  waitAcked,
  waitFor,
  waitRelay,
  waitState,
  waitSynced,
  withServer,
} from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

function appendText(doc: Y.Doc, s: string): void {
  const t = notes(doc);
  t.insert(t.length, s);
}

test("6. after more than CompactEntries updates the syncer answers the snapshot request and a new client joins from STATE", async () => {
  await withServer({ relay: { compactEntries: 20 } }, async (server) => {
    const [sa, sb, sbob] = await Promise.all([server.launch("alice"), server.launch("alice"), server.launch("bob")]);
    await server.setHostContent(sa, SEED_FILE);
    const a = makeClient(sa);
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    const b = makeClient(sb);
    await waitSynced(b);
    expect(b.client.status.syncer).toBe(false);

    for (let i = 0; i < 60; i++) {
      appendText(b.client.doc, `${i};`);
      await waitAcked(b);
    }
    await waitRelay(server, "the log is compacted", (i) => i.floor >= 21 && !i.snapshotting);
    const info = (await server.relayInfo())!;
    expect(info.entries).toBeLessThanOrEqual(info.head - info.floor);

    const late = makeClient(sbob);
    await waitSynced(late);
    expect(late.joins[0]).toMatchObject({ mode: "fresh" });
    const replay = await rawReplay(sbob);
    const state = replay.frames.find((f) => f.type === "state");
    expect(state, "a new client gets STATE").toBeDefined();
    expect(state && state.type === "state" ? state.k : 0).toBe(info.floor);
    await waitFor("late converges", () => docsEqual(late.client.doc, b.client.doc));
    expect(snapshotOf(replay.doc)).toBe(snapshotOf(a.client.doc));
    for (const c of [a, b, late]) expect(c.errors).toEqual([]);
  });
});

test("6b. the next syncer answers when the first one leaves", async () => {
  await withServer({ relay: { compactEntries: 10 } }, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("alice")]);
    const a = makeClient(sa);
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);
    await waitFor("a is the syncer", () => a.client.status.syncer);

    for (let i = 0; i < 15; i++) {
      appendText(b.client.doc, `x${i};`);
      await waitAcked(b);
    }
    await waitRelay(server, "first compaction", (i) => i.floor >= 11);
    const first = (await server.relayInfo())!.floor;

    a.destroy();
    await waitFor("b is the syncer", () => b.client.status.syncer);
    for (let i = 0; i < 15; i++) {
      appendText(b.client.doc, `y${i};`);
      await waitAcked(b);
    }
    await waitRelay(server, "second compaction by the new syncer", (i) => i.floor > first && !i.snapshotting);
  });
});

test("6c. compaction by bytes", async () => {
  await withServer({ relay: { compactBytes: 4096 } }, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("bob")]);
    const a = makeClient(sa);
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    for (let i = 0; i < 6; i++) {
      appendText(a.client.doc, "z".repeat(1500));
      await waitAcked(a);
    }
    await waitRelay(server, "compaction by bytes", (i) => i.floor > 0);
    const late = makeClient(sb);
    await waitSynced(late);
    expect(docsEqual(late.client.doc, a.client.doc)).toBe(true);
  });
});

// The client builds bigSeed in plain JavaScript: about 7 s alone, 13 s on a loaded 4-core machine. The relay needs under 2 s.
const BIG_SEED_TIMEOUT = 60_000;

// A document of several MB: many paragraphs and one long text.
function bigSeed(doc: Y.Doc): void {
  const lines: string[] = [];
  for (let i = 0; i < 16000; i++) lines.push(`line ${i} ${"lorem ipsum dolor sit amet ".repeat(8)}`);
  seedFromFile(doc, lines.join("\n"));
  notes(doc).insert(0, "é😀".repeat(500_000));
}

test("11. a seed of several MB goes in one frame and a join replays it", async () => {
  await withServer({ relay: { compactBytes: 1 << 30, compactEntries: 100_000 } }, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("bob")]);
    const a = makeClient(sa, { onSeed: (doc) => bigSeed(doc) });
    await waitState(a, "synced", BIG_SEED_TIMEOUT);
    const info = (await server.relayInfo())!;
    expect(info.bytes).toBeGreaterThan(4_000_000);
    expect(info.head).toBe(1);
    expect(a.errors).toEqual([]);

    const replay = await rawReplay(sb);
    expect(replay.entries).toBe(1);
    expect(notes(replay.doc).toString()).toBe(notes(a.client.doc).toString());
    expect(blocks(replay.doc).length).toBe(blocks(a.client.doc).length);

    const b = makeClient(sb);
    await waitState(b, "synced", BIG_SEED_TIMEOUT);
    expect(b.client.doc.getXmlFragment("blocks").length).toBe(blocks(a.client.doc).length);
    expect(notes(b.client.doc).length).toBe(1_500_006);
    expect(notes(b.client.doc).toString()).toBe(notes(a.client.doc).toString());
    expect(snapshotOf(b.client.doc)).toBe(snapshotOf(a.client.doc));
  });
});

test("11b. a snapshot of several MB compacts the log and a join gets one STATE", async () => {
  await withServer({ relay: { compactEntries: 5 } }, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("bob")]);
    const a = makeClient(sa, { onSeed: (doc) => bigSeed(doc) });
    await waitState(a, "synced", BIG_SEED_TIMEOUT);
    for (let i = 0; i < 6; i++) {
      appendText(a.client.doc, `${i};`);
      await waitAcked(a);
    }
    await waitRelay(server, "the log is compacted to the head", (i) => i.floor === i.head && i.floor > 5 && !i.snapshotting);

    const replay = await rawReplay(sb);
    const states = replay.frames.filter((f) => f.type === "state");
    expect(states).toHaveLength(1);
    expect(replay.entries).toBe(0);
    const b = makeClient(sb);
    await waitState(b, "synced", BIG_SEED_TIMEOUT);
    expect(snapshotOf(b.client.doc)).toBe(snapshotOf(a.client.doc));
  });
});
