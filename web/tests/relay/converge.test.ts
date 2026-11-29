import { afterEach, beforeAll, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { SEED_FILE, blocks, docsEqual, notes, randomEdit, rng, snapshotOf } from "../helpers/doc";
import {
  RawConn,
  destroyAllClients,
  makeClient,
  rawConnect,
  rawReplay,
  tick,
  waitAcked,
  waitFor,
  waitRelay,
  waitState,
  waitSynced,
  withServer,
} from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

test("2. two writers edit at the same time and converge; a client that joins later gets the same document", async () => {
  await withServer({}, async (server) => {
    const [sa, sb, sbob] = await Promise.all([server.launch("alice"), server.launch("alice"), server.launch("bob")]);
    await server.setHostContent(sa, SEED_FILE);
    const a = makeClient(sa);
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);

    const ra = rng(11);
    const rb = rng(12);
    for (let i = 0; i < 150; i++) {
      randomEdit(a.client.doc, ra, "A");
      randomEdit(b.client.doc, rb, "B");
      if (i % 3 === 0) await tick();
    }
    await waitFor("both documents are equal", () => docsEqual(a.client.doc, b.client.doc));
    await waitAcked(a);
    await waitAcked(b);
    expect(docsEqual(a.client.doc, b.client.doc)).toBe(true);
    expect(blocks(a.client.doc).length).toBeGreaterThan(5);

    const late = makeClient(sbob);
    await waitSynced(late);
    expect(snapshotOf(late.client.doc)).toBe(snapshotOf(a.client.doc));

    // The log holds the updates in an order that applies without a gap.
    const replay = await rawReplay(sbob);
    expect(snapshotOf(replay.doc)).toBe(snapshotOf(a.client.doc));
    expect(replay.entries).toBeGreaterThan(1);
    for (const c of [a, b, late]) expect(c.errors).toEqual([]);
    expect((await server.relayInfo())?.clientErrors).toBe(0);
  });
});

test("3. a reader gets the updates, and its own updates do not reach the others", async () => {
  await withServer({}, async (server) => {
    const [sa, sbob, sbobRaw] = await Promise.all([server.launch("alice"), server.launch("bob"), server.launch("bob")]);
    await server.setHostContent(sa, SEED_FILE);
    const a = makeClient(sa);
    await waitSynced(a);
    const bob = makeClient(sbob);
    await waitSynced(bob);
    expect(bob.client.status).toMatchObject({ canWrite: false, editable: false });

    const r = rng(3);
    for (let i = 0; i < 20; i++) randomEdit(a.client.doc, r, "A");
    await waitFor("the reader follows", () => docsEqual(a.client.doc, bob.client.doc));
    const head = (await server.relayInfo())!.head;

    // The client does not send a local change of a reader.
    notes(bob.client.doc).insert(0, "READER LOCAL ");
    expect(bob.client.status.unacked).toBe(0);

    // A raw reader sends an UPDATE frame. The relay drops it and counts a violation.
    const raw = await rawConnect(sbobRaw);
    raw.join(sbobRaw);
    await raw.next("synced");
    const rogue = new Y.Doc();
    rogue.getText("notes").insert(0, "ROGUE");
    raw.update(Y.encodeStateAsUpdate(rogue));
    raw.send({ type: "ping", nonce: 1 });
    await raw.next("pong");

    expect((await server.relayInfo())!.head).toBe(head);
    expect(notes(a.client.doc).toString()).not.toContain("READER");
    expect(notes(a.client.doc).toString()).not.toContain("ROGUE");
    expect(a.errors).toEqual([]);
    raw.close();
  });
});

test("3b. an editor of one writer reaches many readers in order", async () => {
  await withServer({}, async (server) => {
    const [sa, ...sbobs] = await Promise.all([server.launch("alice"), server.launch("bob"), server.launch("bob"), server.launch("bob")]);
    const a = makeClient(sa);
    await waitSynced(a);
    const readers = sbobs.map((s) => makeClient(s));
    await Promise.all(readers.map(waitSynced));
    for (let i = 0; i < 40; i++) notes(a.client.doc).insert(notes(a.client.doc).length, `${i};`);
    const want = Array.from({ length: 40 }, (_, i) => `${i};`).join("");
    await waitFor("the readers got all text", () => readers.every((r) => notes(r.client.doc).toString() === `notes:${want}`));
  });
});

test("an update that clients cannot apply gives CLIENT_ERROR, and the client leaves the room as a damaged document", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("alice")]);
    const a = makeClient(sa);
    await waitSynced(a);
    const raw: RawConn = await rawConnect(sb);
    raw.join(sb);
    await raw.next("synced");
    raw.update(Uint8Array.of(255, 255, 255, 255, 255));
    await waitFor("the client reports the damaged entry", async () => (await server.relayInfo())!.clientErrors >= 1);
    await waitState(a, "closed");
    expect(a.errors.length).toBeGreaterThanOrEqual(1);
    expect(a.client.status.reason).toMatchObject({ code: 1000, action: "document-damaged" });
    expect(a.client.status.syncer).toBe(false);
    await waitRelay(server, "the damaged client left the room", (i) => i.conns === 1);

    const good = new Y.Doc();
    good.getText("notes").insert(0, "GOOD");
    raw.update(Y.encodeStateAsUpdate(good));
    await waitRelay(server, "still live", (i) => i.state === "live");
    expect(a.closes).toEqual([1000]);
    raw.close();
  });
});
