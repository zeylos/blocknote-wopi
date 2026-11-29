import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE } from "../helpers/doc";
import { startCluster, type Cluster } from "../helpers/cluster";
import { SAVE, append, decode, expectOnce, text, waitAllAcked, waitEqual } from "../helpers/crash";
import { destroyAllClients, makeClient, waitFor, waitSynced, type TestClient } from "../helpers/relay";
import { buildFakeHost, buildServer, fakeFileId, type LaunchedSession, type RunningServer } from "../helpers/server";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

const PUSH = { pushIntervalMs: 50 };
// The window of the new owner restarts at a change of the peers. 2 s is above the time that two pages need to arrive.
const WINDOW = 2000;
const POLL = 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withCluster(opts: { pollMs?: number }, fn: (cluster: Cluster) => Promise<void>): Promise<void> {
  const cluster = await startCluster({ save: SAVE, restoreWindowMs: WINDOW, peersPollMs: opts.pollMs ?? POLL });
  try {
    await fn(cluster);
  } catch (err) {
    if (err instanceof Error) err.message += cluster.servers.map((s, i) => `\n--- server ${i} log (tail) ---\n${s.logs().slice(-2000)}`).join("");
    throw err;
  } finally {
    destroyAllClients();
    await cluster.stop();
  }
}

// A WebSocket class and a fetch that send each request for a server to another server. A killed process has no port, as when a load balancer moves the traffic.
function redirect() {
  const net = { from: "", to: "", ignoreClose: false };
  const rewrite = (url: string) => (net.to !== "" ? url.replace(`//${net.from}`, `//${net.to}`) : url);
  class Moved extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(rewrite(String(url)), protocols);
      let handler: ((ev: CloseEvent) => void) | null = null;
      this.addEventListener("close", (ev) => {
        if (!net.ignoreClose) handler?.(ev);
      });
      Object.defineProperty(this, "onclose", {
        configurable: true,
        get: () => handler,
        set: (fn: ((ev: CloseEvent) => void) | null) => {
          handler = fn;
        },
      });
    }
  }
  const moved: typeof fetch = (input, init) => fetch(rewrite(String(input)), init);
  return { net, WebSocket: Moved as unknown as typeof WebSocket, fetch: moved };
}

interface Pair {
  cluster: Cluster;
  name: string;
  room: string;
  s0: RunningServer;
  s1: RunningServer;
  a: TestClient;
  b: TestClient;
  puts: number;
}

// Two writers on the owner s0 of a file. Each holds an edit that no host save covers: the host refuses each save from the second edit on.
async function pairOnOwner(cluster: Cluster, extra: (user: string, session: LaunchedSession) => Record<string, unknown> = () => ({})): Promise<Pair> {
  const [s0, s1] = cluster.servers as [RunningServer, RunningServer];
  const name = cluster.fileOwnedBy(0);
  const room = fakeFileId(name);
  expect(cluster.ownerOf(room)).toBe(s0);
  await cluster.host.putFile(name, SEED_FILE);
  const sa = await s0.launch("alice", { file: name });
  const sb = await s0.launch("carol", { file: name });
  const a = makeClient(sa, { ...PUSH, ...extra("alice", sa) });
  await waitSynced(a);
  const b = makeClient(sb, { ...PUSH, ...extra("carol", sb) });
  await waitSynced(b);
  append(a, "A1;");
  await waitFor("first save", async () => decode(await cluster.host.getFile(name)).includes("A1;"));
  await waitFor("both clients know the save", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent());
  const puts = (await cluster.host.fakeState(name)).putCount;
  await cluster.host.failNext("PutFile", 503, 1000, name);
  append(a, "A2;");
  append(b, "B2;");
  await waitEqual([a, b]);
  await waitAllAcked([a, b]);
  expect(a.client.hasUnsavedContent() && b.client.hasUnsavedContent()).toBe(true);
  expect(decode(await cluster.host.getFile(name))).not.toContain("A2;");
  await cluster.host.resetCalls(name);
  return { cluster, name, room, s0, s1, a, b, puts };
}

const lastMode = (c: TestClient) => c.joins.at(-1)?.mode;

async function expectHostHolds(p: Pair, c: TestClient): Promise<void> {
  await waitFor(
    "the host file equals the document",
    async () => (await p.cluster.host.fakeState(p.name)).putCount > p.puts && decode(await p.cluster.host.getFile(p.name)) === text(c),
    30_000,
  );
  expectOnce(decode(await p.cluster.host.getFile(p.name)), "A1;", "A2;", "B2;");
}

test("i. the owner moves: both pages get 4421, connect again through the other replica, one restores, one merges, and nothing unlocks", async () => {
  await withCluster({}, async (cluster) => {
    const p = await pairOnOwner(cluster);
    const { a, b, s0, s1, name, room } = p;
    const docA = a.client.doc;
    const docB = b.client.doc;
    const seedsBefore = a.seedsDone + b.seedsDone;

    await cluster.setPeers([s1]);
    await waitFor("both pages get 4421", () => a.closes.includes(4421) && b.closes.includes(4421));
    await cluster.host.failNext("PutFile", 0, 0, name);
    await waitSynced(a);
    await waitSynced(b);
    await waitEqual([a, b]);

    expect([lastMode(a), lastMode(b)].sort()).toEqual(["diff", "restore"]);
    expect(a.seedsDone + b.seedsDone).toBe(seedsBefore);
    expect(a.docs).toHaveLength(0);
    expect(b.docs).toHaveLength(0);
    expect(a.client.doc).toBe(docA);
    expect(b.client.doc).toBe(docB);
    expectOnce(text(a), "A1;", "A2;", "B2;");
    expectOnce(text(b), "A1;", "A2;", "B2;");
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
    // The pages reached the new owner through the replica of their socket URL.
    expect(await s1.relayInfo(room)).toMatchObject({ conns: 2, state: "live" });
    expect(await s0.relayInfo(room)).toBeNull();

    await expectHostHolds(p, a);
    expect((await cluster.host.calls(name)).Unlock).toBe(0);

    const c = makeClient(await s0.launch("alice", { file: name }), PUSH);
    await waitSynced(c);
    expect(text(c)).toBe(text(a));
    expect(c.seedsDone).toBe(0);
    expect((await cluster.host.calls(name)).Unlock).toBe(0);
  });
});

test("ii. a flap of the peer set inside one poll does nothing", async () => {
  await withCluster({ pollMs: 1500 }, async (cluster) => {
    const p = await pairOnOwner(cluster);
    const { a, b, s0, s1, name, room } = p;
    const docA = a.client.doc;
    await cluster.setPeers([s1]);
    await cluster.setPeers([s0, s1]);
    await sleep(4500);
    expect(a.closes.filter((code) => code === 4421)).toEqual([]);
    expect(b.closes.filter((code) => code === 4421)).toEqual([]);
    expect(a.client.status.state).toBe("synced");
    expect(b.client.status.state).toBe("synced");
    expect(a.client.doc).toBe(docA);
    expect(a.joins).toHaveLength(1);
    expect(b.joins).toHaveLength(1);
    expect(await s0.relayInfo(room)).toMatchObject({ conns: 2, state: "live" });
    expect(await s1.relayInfo(room)).toBeNull();
    const calls = await cluster.host.calls(name);
    expect(calls.Unlock).toBe(0);
    expect((await cluster.host.fakeState(name)).putCount).toBe(p.puts);
    // The pages still work on the old owner.
    append(a, "A3;");
    await waitEqual([a, b]);
    expect(text(b)).toContain("A3;");
  });
});

test("iii. the old owner is killed, then the peers change: both pages restore on the other replica", async () => {
  await withCluster({}, async (cluster) => {
    const shared = redirect();
    const p = await pairOnOwner(cluster, () => ({ WebSocket: shared.WebSocket, fetch: shared.fetch }));
    const { a, b, s0, s1, name, room } = p;
    shared.net.from = new URL(s0.url).host;
    const seedsBefore = a.seedsDone + b.seedsDone;

    await s0.kill();
    await waitFor("both pages see the loss", () => a.client.status.state === "reconnecting" && b.client.status.state === "reconnecting");
    shared.net.to = new URL(s1.url).host;
    await cluster.host.failNext("PutFile", 0, 0, name);
    await cluster.setPeers([s1]);
    await waitSynced(a);
    await waitSynced(b);
    await waitEqual([a, b]);

    expect([lastMode(a), lastMode(b)].sort()).toEqual(["diff", "restore"]);
    expect(a.seedsDone + b.seedsDone).toBe(seedsBefore);
    expect(a.docs).toHaveLength(0);
    expect(b.docs).toHaveLength(0);
    expectOnce(text(a), "A1;", "A2;", "B2;");
    expect(await s1.relayInfo(room)).toMatchObject({ conns: 2, state: "live" });
    await expectHostHolds(p, a);
    expect((await cluster.host.calls(name)).Unlock).toBe(0);
  });
});

test("iv. a page whose socket stays on the old owner gets 409 for its push and connects again after about 10 s", async () => {
  await withCluster({}, async (cluster) => {
    const shared = redirect();
    const p = await pairOnOwner(cluster, (user) => (user === "alice" ? { WebSocket: shared.WebSocket } : {}));
    const { a, b, s0, s1, name, room } = p;
    // Page a is alone in the room, so the new owner holds no room until page a asks for one.
    b.destroy();
    await waitFor("page b left", async () => (await s0.relayInfo(room))?.conns === 1);

    // The socket of page a ignores the close 4421: the page believes that it is still on the old owner.
    shared.net.ignoreClose = true;
    await cluster.host.failNext("PutFile", 0, 0, name);
    await cluster.setPeers([s1]);
    await waitFor("the old owner holds no room", async () => (await s0.relayInfo(room)) === null);
    expect(a.closes).toEqual([]);
    expect(a.client.status.state).toBe("synced");
    expect(await s1.relayInfo(room)).toBeNull();

    const joins = a.joins.length;
    const began = Date.now();
    expect(await a.client.pushNow("manual")).toBe("stale");
    expect(a.client.status.pushBlocked).toBe(true);
    shared.net.ignoreClose = false;
    await waitFor("page a connects again", () => a.joins.length > joins, 30_000);
    const waited = Date.now() - began;
    expect(waited).toBeGreaterThanOrEqual(9_500);
    expect(waited).toBeLessThan(16_000);
    await waitSynced(a);
    expect(lastMode(a)).toBe("restore");
    expect(a.client.status.pushBlocked).toBe(false);
    expect(a.docs).toHaveLength(0);
    expectOnce(text(a), "A1;", "A2;", "B2;");
    expect(await s1.relayInfo(room)).toMatchObject({ conns: 1, state: "live" });
    await expectHostHolds(p, a);
  });
});
