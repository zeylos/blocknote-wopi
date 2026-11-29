import { afterEach, beforeAll, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { SEED_FILE, docsEqual, notes, randomEdit, snapshotOf } from "../helpers/doc";
import {
  destroyAllClients,
  forceReseed,
  makeClient,
  rawConnect,
  waitFor,
  waitRelay,
  waitSynced,
  withServer,
} from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

test("7. a new epoch during a session: clients discard the old document, bind the new one, and converge", async () => {
  await withServer({}, async (server) => {
    const [sa, sb, sbob, sbRaw] = await Promise.all([server.launch("alice"), server.launch("alice"), server.launch("bob"), server.launch("alice")]);
    await server.setHostContent(sa, SEED_FILE);
    const a = makeClient(sa, { pushIntervalMs: 50 });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    const b = makeClient(sb);
    await waitSynced(b);
    const bob = makeClient(sbob);
    await waitSynced(bob);

    const oldEpoch = a.client.status.epoch;
    const oldDocs = { a: a.client.doc, b: b.client.doc, bob: bob.client.doc };
    const raw = await rawConnect(sbRaw);
    raw.join(sbRaw);
    await raw.next("synced");
    const oldGen = raw.gen;

    await forceReseed(server, a);
    await waitSynced(a);
    await waitSynced(b);
    await waitSynced(bob);

    for (const c of [a, b, bob]) {
      expect(c.client.status.epoch).not.toBe(oldEpoch);
      expect(c.client.status.epoch).toBe(a.client.status.epoch);
      expect(c.docs.length, "one new document").toBe(1);
      expect(c.client.doc).toBe(c.docs[0]);
    }
    expect(a.client.doc).not.toBe(oldDocs.a);
    expect(b.client.doc).not.toBe(oldDocs.b);
    expect(bob.client.doc).not.toBe(oldDocs.bob);
    // The new history comes from the host file, which the failed save left as it was.
    expect(notes(a.client.doc).toString()).toBe("notes:");
    expect(docsEqual(a.client.doc, b.client.doc)).toBe(true);
    expect(docsEqual(a.client.doc, bob.client.doc)).toBe(true);
    expect(a.seeds).toBe(2);
    expect(b.seeds + bob.seeds).toBe(0);

    // The old document does not live on in the new one.
    for (const c of [a, b, bob]) expect(notes(c.client.doc).toString()).not.toContain("reseed");

    // A frame of the old gen is dropped.
    const headBefore = (await server.relayInfo())!.head;
    const stale = new Y.Doc();
    stale.getText("notes").insert(0, "STALE-GEN");
    raw.update(Y.encodeStateAsUpdate(stale), oldGen);
    raw.send({ type: "ping", nonce: 5 });
    await raw.next("pong");
    expect((await server.relayInfo())!.head).toBe(headBefore);
    for (const c of [a, b, bob]) expect(notes(c.client.doc).toString()).not.toContain("STALE-GEN");

    // Edits of the new history work in both directions.
    notes(b.client.doc).insert(6, "after;");
    await waitFor("the new document gets edits", () => notes(a.client.doc).toString() === "notes:after;");
    await waitFor("the reader too", () => docsEqual(a.client.doc, bob.client.doc));
    raw.close();
    for (const c of [a, b, bob]) expect(c.errors).toEqual([]);
    expect(snapshotOf(a.client.doc)).toBe(snapshotOf(b.client.doc));
  });
});

test("7b. the events of the conflict path reach every client in order", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("alice")]);
    const a = makeClient(sa, { pushIntervalMs: 50 });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    const b = makeClient(sb);
    await waitSynced(b);
    await forceReseed(server, a);
    await waitFor("both got reload-required", () => [a, b].every((c) => c.events.some((e) => e.name === "reload-required")));
    for (const c of [a, b]) {
      const names = c.events.map((e) => e.name);
      expect(names.indexOf("conflict-state")).toBeGreaterThanOrEqual(0);
      expect(names.indexOf("conflict-state")).toBeLessThan(names.indexOf("reload-required"));
      const conflict = c.events.find((e) => e.name === "conflict-state");
      expect(conflict && conflict.name === "conflict-state" && conflict.payload.inConflict).toBe(true);
    }
    await waitRelay(server, "live again or waiting", (i) => i.gen >= 2);
  });
});

test("7c. a client that joins during a conflict learns the state, because the relay sends the event only on a change", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("bob")]);
    const a = makeClient(sa, { pushIntervalMs: 50 });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    await server.takeForeignLock(sa);
    randomEdit(a.client.doc, () => 0.3, "x");
    await waitFor("a sees the conflict", () => a.events.some((e) => e.name === "conflict-state" && e.payload.inConflict));

    const late = makeClient(sb);
    await waitSynced(late);
    await waitFor("the late client learns the conflict", () =>
      late.events.some((e) => e.name === "conflict-state" && e.payload.inConflict),
    );
  });
});
