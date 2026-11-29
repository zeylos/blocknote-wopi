import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE } from "../helpers/doc";
import {
  append,
  count,
  decode,
  expectOnce,
  netSwitch,
  pairWithUnsavedEdits,
  text,
  waitAllAcked,
  waitEqual,
  waitHostHolds,
  withCrashEnv,
} from "../helpers/crash";
import { destroyAllClients, makeClient, waitFor, waitState, waitSynced } from "../helpers/relay";
import { buildFakeHost, buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

const PUSH = { pushIntervalMs: 50 };
const WINDOW = 5000;

test("a. two clients hold edits that no host save covers; after a kill one restores and one merges", async () => {
  await withCrashEnv({}, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const sa = await server.launch("alice");
    const sb = await server.launch("carol");
    const a = makeClient(sa, PUSH);
    await waitSynced(a);
    const b = makeClient(sb, PUSH);
    await waitSynced(b);
    append(a, "A1;");
    await waitFor("first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("both clients know the save", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent());
    const putsBefore = (await host.fakeState()).putCount;

    await host.failNext("PutFile", 503, 1000);
    append(a, "A2;");
    append(b, "B2;");
    await waitEqual([a, b]);
    await waitAllAcked([a, b]);
    expect(a.client.hasUnsavedContent() && b.client.hasUnsavedContent()).toBe(true);
    expect(decode(await host.getFile("f-local.md"))).not.toContain("A2;");

    await server.kill();
    await host.failNext("PutFile", 0, 0);
    await server.start({ restoreWindowMs: WINDOW });
    await waitSynced(a);
    await waitSynced(b);
    await waitEqual([a, b]);
    expectOnce(text(a), "A1;", "A2;", "B2;");
    expect(a.seedsDone + b.seedsDone).toBe(1);
    expect(a.docs).toHaveLength(0);
    expect(b.docs).toHaveLength(0);

    await waitHostHolds(host, a, putsBefore);
    const file = decode(await host.getFile("f-local.md"));
    expectOnce(file, "A1;", "A2;", "B2;");
    const c = makeClient(await server.launch("alice"), PUSH);
    await waitSynced(c);
    expect(text(c)).toBe(text(a));
    expect(c.seedsDone).toBe(0);
    expect((await host.fakeState()).putCount).toBeGreaterThan(putsBefore);
  });
});

test("b. no edit is unsaved: after a restart no PutFile happens and the clients keep their documents", async () => {
  await withCrashEnv({}, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const a = makeClient(await server.launch("alice"), PUSH);
    await waitSynced(a);
    const b = makeClient(await server.launch("carol"), PUSH);
    await waitSynced(b);
    append(a, "A1;");
    await waitFor("first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("both clients know the save", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent());
    const before = await host.fakeState();
    const bytes = await host.getFile("f-local.md");
    const docA = a.client.doc;

    await server.kill();
    await server.start({ restoreWindowMs: WINDOW });
    await waitSynced(a);
    await waitSynced(b);
    await waitEqual([a, b]);
    await waitFor("each client holds a record again", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent());
    await new Promise((r) => setTimeout(r, 1500));
    expect(a.client.doc).toBe(docA);
    expect(a.docs).toHaveLength(0);
    expect(b.docs).toHaveLength(0);
    expect(a.seedsDone + b.seedsDone).toBe(1);
    expect((await host.fakeState()).putCount).toBe(before.putCount);
    expect(await host.getFile("f-local.md")).toEqual(bytes);
    expectOnce(text(a), "A1;");
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// S holds a stale record, V holds a valid one with an unsaved edit (V4), the server is killed, and the host file is at V3.
async function staleAndValid(env: Parameters<Parameters<typeof withCrashEnv>[1]>[0]) {
  const { host, server } = env;
  await host.putFile("f-local.md", SEED_FILE);
  const netS = netSwitch();
  const netV = netSwitch();
  const v = makeClient(await server.launch("alice"), { WebSocket: netV.WebSocket, ...PUSH });
  await waitSynced(v);
  const s = makeClient(await server.launch("carol"), { WebSocket: netS.WebSocket, ...PUSH });
  await waitSynced(s);
  append(v, "A1;");
  await waitFor("save 2", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
  await waitFor("both know save 2", () => !v.client.hasUnsavedContent() && !s.client.hasUnsavedContent());
  netS.offline = true;
  netS.cut();
  await waitState(s, "reconnecting");
  append(v, "V3;");
  await waitFor("save 3", async () => decode(await host.getFile("f-local.md")).includes("V3;"));
  await waitFor("v knows save 3", () => !v.client.hasUnsavedContent());
  const puts = (await host.fakeState()).putCount;
  await host.failNext("PutFile", 503, 1000);
  append(v, "V4;");
  await waitAllAcked([v]);
  netV.offline = true;
  await server.kill();
  await host.failNext("PutFile", 0, 0);
  return { host, server, v, s, netS, netV, puts };
}

test("c1. a stale client and a fresh client come first, inside the window: no file seed; the valid client restores 2 s later", async () => {
  await withCrashEnv({}, async (env) => {
    const { host, server, v, s, netS, netV, puts } = await staleAndValid(env);
    const getsBefore = (await host.calls()).GetFile;
    await server.start({ restoreWindowMs: 10_000 });
    netS.offline = false;
    const f = makeClient(await server.launch("alice"), PUSH);
    await waitState(s, "waiting");
    await waitState(f, "waiting");
    await sleep(2000);
    expect((await server.relayInfo())?.state).toBe("waiting");
    expect(f.seeds + s.seeds).toBe(0);
    expect((await host.calls()).GetFile).toBe(getsBefore);
    expect(s.docs).toHaveLength(0);

    netV.offline = false;
    await waitSynced(v);
    await waitSynced(s);
    await waitSynced(f);
    await waitEqual([v, s, f]);
    expectOnce(text(f), "A1;", "V3;", "V4;");
    expect(s.docs).toHaveLength(0);
    expect(v.docs).toHaveLength(0);
    expect(f.seeds).toBe(0);
    expect((await host.calls()).GetFile).toBe(getsBefore);
    await waitHostHolds(host, f, puts);
    expectOnce(decode(await host.getFile("f-local.md")), "A1;", "V3;", "V4;");
  });
});

test("c2. the same with the window off: a file seed, a new epoch, and the client with unsaved content reports discardedChanges", async () => {
  await withCrashEnv({}, async (env) => {
    const { host, server, v, s, netS, netV, puts } = await staleAndValid(env);
    await server.start();
    const f = makeClient(await server.launch("alice"), PUSH);
    await waitSynced(f);
    netS.offline = false;
    await waitSynced(s);
    netV.offline = false;
    await waitSynced(v);
    await waitEqual([v, s, f]);
    expect(f.seedsDone).toBe(1);
    expect(v.discarded).toEqual([true]);
    expect(s.discarded).toEqual([false]);
    expect(count(text(v), "V4;")).toBe(0);
    expectOnce(text(v), "A1;", "V3;");
    expect((await host.fakeState()).putCount).toBe(puts);
  });
});

test("d. the host file changed while the server was down: no restore, new content, discardedChanges, no PutFile", async () => {
  await withCrashEnv({ relay: { restoreRefusedWaitMs: 200 } }, async (env) => {
    const { host, server } = env;
    const { a, b } = await pairWithUnsavedEdits(env);
    await server.kill();
    await host.failNext("PutFile", 0, 0);
    await host.putFile("f-local.md", "changed by another editor\n");
    const before = await host.fakeState();
    await server.start({ restoreWindowMs: 1000 });
    await waitFor("both clients have the new file", () => [a, b].every((c) => c.discarded.length === 1 && c.client.status.state === "synced"));
    await waitEqual([a, b]);
    for (const c of [a, b]) {
      expect(c.discarded).toEqual([true]);
      expect(text(c)).toContain("changed by another editor");
      expect(count(text(c), "A2;") + count(text(c), "B2;") + count(text(c), "A1;")).toBe(0);
    }
    await sleep(800);
    const after = await host.fakeState();
    expect(after.putCount).toBe(before.putCount);
    expect(after.hash).toBe(before.hash);
    expect(decode(await host.getFile("f-local.md"))).toBe("changed by another editor\n");
  });
});

test("e. the restore seeder stops in the middle of its seed: another client of the epoch seeds, nothing is lost", async () => {
  await withCrashEnv({ relay: { seedTimeoutMs: 600 } }, async (env) => {
    const { host, server } = env;
    const { a, b, netA, netB, puts } = await pairWithUnsavedEdits(env);
    await server.kill();
    append(a, "X3;");
    append(b, "Y3;");
    await host.failNext("PutFile", 0, 0);
    netB.offline = true;
    netA.dropSeeded = true;
    await server.start({ restoreWindowMs: 10_000 });
    await waitState(a, "seeding");
    netB.offline = false;
    await waitState(b, "waiting");
    netA.dropSeeded = false;
    await waitSynced(b);
    await waitSynced(a);
    await waitEqual([a, b]);
    expectOnce(text(a), "A1;", "A2;", "B2;", "X3;", "Y3;");
    expect(a.docs).toHaveLength(0);
    expect(b.docs).toHaveLength(0);
    await waitHostHolds(host, a, puts);
    expectOnce(decode(await host.getFile("f-local.md")), "A1;", "A2;", "B2;", "X3;", "Y3;");
  });
});

test("f. the room ends in the same process: the clients restore by the last save record and keep an edit that no push stored", async () => {
  const save = { saveIntervalMs: 60_000, idleFlushMs: 60_000, closeGraceMs: 200, pollMs: 50 };
  await withCrashEnv({ save, relay: { emptyRoomTTLMs: 300 } }, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const netA = netSwitch();
    const netB = netSwitch();
    const quiet = { pushIntervalMs: 600_000 };
    const a = makeClient(await server.launch("alice"), { WebSocket: netA.WebSocket, ...quiet });
    await waitSynced(a);
    const b = makeClient(await server.launch("carol"), { WebSocket: netB.WebSocket, ...quiet });
    await waitSynced(b);
    append(a, "A1;");
    await waitAllAcked([a]);
    await waitFor("the first push", async () => (await a.client.pushNow()) === "stored");
    await waitFor("the first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("both clients know the save", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent());
    const hostVersionOfClients = a.client.hostVersion();
    append(a, "A2;");
    await waitAllAcked([a]);
    await waitFor("the second push", async () => (await a.client.pushNow()) === "stored");
    append(b, "B3;");
    await waitEqual([a, b]);
    await waitAllAcked([a, b]);
    const instance = (await server.relayInfo())!.instance;
    const putsBefore = (await host.fakeState()).putCount;
    expect(decode(await host.getFile("f-local.md"))).not.toContain("A2;");

    netA.offline = netB.offline = true;
    netA.cut();
    netB.cut();
    await waitFor("the final save", async () => (await host.fakeState()).putCount > putsBefore);
    await waitFor("the room ended", async () => (await server.relayInfo()) === null);
    const saved = decode(await host.getFile("f-local.md"));
    expect(saved).toContain("A2;");
    expect(saved).not.toContain("B3;");
    expect(a.client.hostVersion()).toBe(hostVersionOfClients);

    netA.offline = netB.offline = false;
    await waitSynced(a);
    await waitSynced(b);
    await waitEqual([a, b]);
    expect((await server.relayInfo())!.instance).not.toBe(instance);
    expectOnce(text(a), "A1;", "A2;", "B3;");
    expect(a.docs).toHaveLength(0);
    expect(b.docs).toHaveLength(0);
    expect(a.seedsDone + b.seedsDone).toBe(1);
    await waitFor("the edit reaches the host", async () => {
      await a.client.pushNow();
      await b.client.pushNow();
      return decode(await host.getFile("f-local.md")).includes("B3;");
    });
    expectOnce(decode(await host.getFile("f-local.md")), "A1;", "A2;", "B3;");
  });
});

test("g. two restarts in a row, the second before the first save after the restore", async () => {
  await withCrashEnv({}, async (env) => {
    const { host, server } = env;
    const { a, b, puts } = await pairWithUnsavedEdits(env);
    await server.kill();
    await server.start({ restoreWindowMs: 5000 });
    await waitSynced(a);
    await waitSynced(b);
    await waitEqual([a, b]);
    await waitFor("the clients keep a record", () => a.client.hostVersion() !== "" && b.client.hostVersion() !== "");
    expect((await host.fakeState()).putCount).toBe(puts);
    await server.kill();
    append(b, "B3;");
    await host.failNext("PutFile", 0, 0);
    await server.start({ restoreWindowMs: 5000 });
    await waitSynced(a);
    await waitSynced(b);
    await waitEqual([a, b]);
    expectOnce(text(a), "A1;", "A2;", "B2;", "B3;");
    expect(a.docs).toHaveLength(0);
    expect(b.docs).toHaveLength(0);
    await waitHostHolds(host, a, puts);
    expectOnce(decode(await host.getFile("f-local.md")), "A1;", "A2;", "B2;", "B3;");
  });
});

test("h. a slow client holds a record but lacks entries that the host file holds: it does not restore its document", async () => {
  await withCrashEnv({ relay: { restoreRefusedWaitMs: 300 } }, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const netS = netSwitch();
    const a = makeClient(await server.launch("alice"), PUSH);
    await waitSynced(a);
    const slow = makeClient(await server.launch("carol"), { WebSocket: netS.WebSocket, ...PUSH });
    await waitSynced(slow);
    append(a, "A1;");
    await waitFor("save 2", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("both know save 2", () => !a.client.hasUnsavedContent() && !slow.client.hasUnsavedContent());
    const recordOfSlow = slow.client.hostVersion();

    netS.deaf = true;
    append(slow, "S1;");
    append(a, "A2;");
    await waitFor("save 3", async () => decode(await host.getFile("f-local.md")).includes("A2;"));
    await waitFor("a knows save 3", () => !a.client.hasUnsavedContent());
    expect(slow.client.hostVersion()).toBe(recordOfSlow);
    expect(text(slow)).not.toContain("A2;");
    const puts = (await host.fakeState()).putCount;
    netS.cut();
    await server.kill();
    netS.deaf = false;
    netS.offline = true;
    const netA = a;
    void netA;
    await server.start({ restoreWindowMs: 3000 });
    netS.offline = false;
    await waitSynced(slow);
    await waitSynced(a);
    await waitEqual([a, slow]);
    expectOnce(text(slow), "A1;", "A2;", "S1;");
    expect(slow.docs).toHaveLength(0);
    await waitHostHolds(host, a, puts - 1);
    expectOnce(decode(await host.getFile("f-local.md")), "A1;", "A2;", "S1;");
  });
});

test("b2. the seeder of a file seed and a restore seeder both hold a host version record when they are synced", async () => {
  await withCrashEnv({}, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const a = makeClient(await server.launch("alice"), PUSH);
    await waitSynced(a);
    await waitFor("the file seeder holds a record", () => a.client.hostVersion() !== "" && !a.client.hasUnsavedContent());
    const version = a.client.hostVersion();
    await server.kill();
    await server.start({ restoreWindowMs: WINDOW });
    await waitSynced(a);
    await waitFor("the restore seeder holds a record", () => a.client.hostVersion() !== "" && !a.client.hasUnsavedContent());
    expect(a.client.hostVersion()).toBe(version);
    expect(a.docs).toHaveLength(0);
  });
});

test("f2. the server holds a document that the page lacks: no restore from that page, the retained document gives the content", async () => {
  const save = { saveIntervalMs: 600_000, idleFlushMs: 600_000, closeGraceMs: 5000, pollMs: 50 };
  await withCrashEnv({ save, relay: { emptyRoomTTLMs: 300 } }, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const netA = netSwitch();
    const netS = netSwitch();
    const a = makeClient(await server.launch("alice"), { WebSocket: netA.WebSocket, ...PUSH });
    await waitSynced(a);
    const slow = makeClient(await server.launch("carol"), { WebSocket: netS.WebSocket, ...PUSH });
    await waitSynced(slow);
    append(a, "A1;");
    await waitFor("the first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("both clients know the save", () => !a.client.hasUnsavedContent() && !slow.client.hasUnsavedContent());
    netS.deaf = true;
    append(a, "A2;");
    await waitFor("the push of A2", async () => (await server.relayInfo())?.stored === (await server.relayInfo())?.head && a.client.status.unsaved === false);
    expect(text(slow)).not.toContain("A2;");

    netA.offline = netS.offline = true;
    netA.cut();
    netS.cut();
    await waitFor("the room ended", async () => (await server.relayInfo()) === null);
    netS.deaf = false;
    netS.offline = false;
    await waitSynced(slow);
    expectOnce(text(slow), "A1;", "A2;");
    expect(slow.seedsDone).toBe(1);
    expect(slow.discarded).toEqual([false]);
    expect(decode(await host.getFile("f-local.md"))).not.toContain("A2;");
    netA.offline = false;
    await waitSynced(a);
    await waitEqual([a, slow]);
    expectOnce(text(a), "A1;", "A2;");
  });
});
