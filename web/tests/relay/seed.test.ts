import { afterEach, beforeAll, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { SEED_FILE, blocks, docsEqual, notes } from "../helpers/doc";
import {
  applyEntries,
  destroyAllClients,
  makeClient,
  rawConnect,
  waitFor,
  waitRelay,
  waitState,
  waitSynced,
  withServer,
} from "../helpers/relay";
import { RequestTimeoutError, buildServer } from "../helpers/server";
import type { RelayState } from "../../src/relay";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

// The expected top-level blocks of SEED_FILE: 3 paragraphs, 1 list, 1 paragraph.
const SEED_BLOCKS = 5;

function expectInOrder(history: RelayState[], wanted: RelayState[]): void {
  let at = 0;
  for (const s of history) if (s === wanted[at]) at++;
  expect(at, `states ${history.join(",")} must contain ${wanted.join(",")} in order`).toBe(wanted.length);
}

test("1. one writer joins an empty room, seeds from the file, and reaches synced", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    await server.setHostContent(s, SEED_FILE);
    const putsBefore = (await server.fakeState()).putCount;
    const c = makeClient(s);
    expect(c.client.status.state).toBe("connecting");
    expect(c.client.status.editable).toBe(false);
    await waitSynced(c);

    expectInOrder(c.states, ["connecting", "waiting", "seeding", "synced"]);
    expect(c.seeds).toBe(1);
    expect(c.client.status.editable).toBe(true);
    expect(blocks(c.client.doc).length).toBe(SEED_BLOCKS);
    expect(blocks(c.client.doc).toString()).toContain("plain paragraph");

    await waitFor("the syncer role", () => c.client.status.syncer);
    const info = await server.relayInfo();
    expect(info).toMatchObject({ state: "live", editor: "md", schema: 1, edited: false, syncer: "alice" });
    expect(info?.epoch).toBe(c.client.status.epoch);
    expect(c.errors).toEqual([]);
    expect((await server.fakeState()).putCount).toBe(putsBefore);
  });
});

test("1b. a reader of an empty room shows the file solo, then follows the first writer", async () => {
  await withServer({}, async (server) => {
    const alice = await server.launch("alice");
    const bob = await server.launch("bob");
    await server.setHostContent(alice, SEED_FILE);

    const r = makeClient(bob);
    await waitState(r, "solo");
    expect(r.client.status).toMatchObject({ canWrite: false, editable: false });

    const w = makeClient(alice);
    await waitSynced(w);
    await waitSynced(r);
    expectInOrder(r.states, ["solo", "waiting", "replay", "synced"]);
    expect(docsEqual(r.client.doc, w.client.doc)).toBe(true);
    expect(r.client.status.editable).toBe(false);
    expect(r.seeds).toBe(0);
  });
});

test("5. the seeder dies before SEEDED: the next writer seeds and no content appears twice", async () => {
  await withServer({}, async (server) => {
    const s1 = await server.launch("alice");
    const s2 = await server.launch("alice");
    await server.setHostContent(s1, SEED_FILE);

    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const a = makeClient(s1, {
      onSeed: async (doc) => {
        a.seeds++;
        doc.getText("notes").insert(0, "PARTIAL SEED OF A");
        await gate;
      },
    });
    await waitState(a, "seeding");
    const b = makeClient(s2);
    await waitState(b, "waiting");
    await waitRelay(server, "two connections", (i) => i.conns === 2);

    a.destroy();
    await waitSynced(b);
    release();

    expect(b.seeds).toBe(1);
    expect(a.states).not.toContain("synced");
    expect(blocks(b.client.doc).length).toBe(SEED_BLOCKS);
    expect(notes(b.client.doc).toString()).toBe("notes:");
    expect((await server.relayInfo())?.seeder).toBe("");
  });
});

test("5b. the seeder dies after some UPDATE frames and before SEEDED: the partial seed is discarded", async () => {
  await withServer({}, async (server) => {
    const s1 = await server.launch("alice");
    const s2 = await server.launch("alice");
    await server.setHostContent(s1, SEED_FILE);

    const raw = await rawConnect(s1);
    raw.join(s1);
    await raw.next("welcome");
    await raw.next("seed-request");
    const junk = new Y.Doc();
    junk.getText("notes").insert(0, "RAW PARTIAL SEED");
    raw.update(Y.encodeStateAsUpdate(junk));
    raw.update(Y.encodeStateAsUpdate(junk));
    await waitRelay(server, "partial seed in the log", (i) => i.head === 2 && i.state === "waiting");

    const b = makeClient(s2);
    await waitState(b, "waiting");
    raw.close();
    await waitSynced(b);

    expect(b.seeds).toBe(1);
    expect(notes(b.client.doc).toString()).toBe("notes:");
    expect(blocks(b.client.doc).length).toBe(SEED_BLOCKS);

    const s3 = await server.launch("alice");
    const probe = await rawConnect(s3);
    probe.join(s3);
    await probe.next("welcome");
    const entries: Uint8Array[] = [];
    for (;;) {
      await waitFor("replay", () => probe.frames.some((f) => f.type === "synced"));
      break;
    }
    for (const f of probe.frames) if (f.type === "state") entries.push(f.state);
    for (const f of probe.frames) if (f.type === "entry") entries.push(f.update);
    expect(notes(applyEntries(entries)).toString()).toBe("notes:");
    probe.close();
  });
});

test("2c. writers that join at the same moment: exactly one seeds, nobody duplicates the content", async () => {
  await withServer({ relay: { emptyRoomTTLMs: 30 } }, async (server) => {
    const sessions = await Promise.all([1, 2, 3, 4, 5].map(() => server.launch("alice")));
    await server.setHostContent(sessions[0]!, SEED_FILE);
    for (let round = 0; round < 4; round++) {
      const clients = sessions.map((s) => makeClient(s, { autoConnect: false }));
      for (const c of clients) c.client.connect();
      await Promise.all(clients.map(waitSynced));

      // A slow request can make a seeder fail, so a second call of onSeed is not a duplicate. Completed seeds count.
      expect(clients.reduce((n, c) => n + c.seedsDone, 0), `round ${round}: completed seeds`).toBe(1);
      for (const c of clients) {
        expect(blocks(c.client.doc).length, `round ${round}: blocks`).toBe(SEED_BLOCKS);
        expect(docsEqual(c.client.doc, clients[0]!.client.doc)).toBe(true);
        // Under load a file load can time out. The next writer seeds then, and the timeout is the only error allowed.
        expect(c.errors.filter((e) => !(e instanceof RequestTimeoutError))).toEqual([]);
      }
      for (const c of clients) c.destroy();
      await waitFor("the room expires", async () => (await server.relayInfo()) === null);
    }
  });
});
