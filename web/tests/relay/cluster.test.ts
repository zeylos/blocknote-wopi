import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE } from "../helpers/doc";
import { rendezvousOwner, startCluster, type Cluster } from "../helpers/cluster";
import { destroyAllClients, makeClient, waitFor, waitSynced } from "../helpers/relay";
import { buildFakeHost, buildServer, fakeFileId, limitedFetch } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

const SAVE = { saveIntervalMs: 100, idleFlushMs: 100, closeGraceMs: 100, pollMs: 50 };

async function withCluster(fn: (cluster: Cluster) => Promise<void>): Promise<void> {
  const cluster = await startCluster({ save: SAVE });
  try {
    await fn(cluster);
  } catch (err) {
    if (err instanceof Error) err.message += cluster.servers.map((s, i) => `\n--- server ${i} log (tail) ---\n${s.logs().slice(-1500)}`).join("");
    throw err;
  } finally {
    destroyAllClients();
    await cluster.stop();
  }
}

test("T6c. the owner of a file serves it, a request on the other process reaches the owner, and a new peers file moves the owner", async () => {
  await withCluster(async (cluster) => {
    const [a, b] = cluster.servers as [(typeof cluster.servers)[0], (typeof cluster.servers)[0]];
    expect((await a.peers()).peers).toEqual([a.url, b.url].sort());
    expect((await b.peers()).self).toBe(b.url);

    const name = cluster.fileOwnedBy(1);
    const room = fakeFileId(name);
    expect(cluster.ownerOf(room)).toBe(b);
    await cluster.host.putFile(name, SEED_FILE);

    // The launch goes to the process that does not own the file, as the load balancer of a host can.
    const s = await a.launch("alice", { file: name });
    const first = makeClient(s);
    await waitSynced(first);
    expect(await b.relayInfo(room)).toMatchObject({ conns: 1, state: "live" });
    expect(await a.relayInfo(room)).toBeNull();

    // A call with no room hint on the process that does not own the file gets 421.
    const direct = await limitedFetch(s.fileUrl, { headers: { Authorization: `Bearer ${s.config.sessionToken}` } });
    expect(direct.status).toBe(421);
    const viaOwner = await limitedFetch(`${b.url}/api/file`, { headers: { Authorization: `Bearer ${s.config.sessionToken}` } });
    expect(viaOwner.status).toBe(200);

    // Only a is a peer now: both processes see the set, and a owns the file.
    await cluster.setPeers([a]);
    expect((await a.peers()).peers).toEqual([a.url]);
    expect((await b.peers()).peers).toEqual([a.url]);
    expect(rendezvousOwner(room, [a.url])).toBe(a.url);

    const s2 = await b.launch("carol", { file: name });
    const second = makeClient(s2);
    await waitSynced(second);
    await waitFor("the room on the new owner", async () => ((await a.relayInfo(room))?.conns ?? 0) >= 1);
    expect(first.errors).toEqual([]);
    expect(second.errors).toEqual([]);
  });
});

test("T6c. the rendezvous hash of the helper picks the same owner as the Go cluster", async () => {
  await withCluster(async (cluster) => {
    for (let index = 0; index < cluster.servers.length; index++) {
      const name = cluster.fileOwnedBy(index);
      const owner = cluster.servers[index]!;
      const other = cluster.servers[1 - index]!;
      const s = await owner.launch("alice", { file: name });
      expect(
        (await limitedFetch(`${other.url}/api/file?room=${fakeFileId(name)}`, { headers: { Authorization: `Bearer ${s.config.sessionToken}` } })).status,
      ).toBe(200);
      const viaOther = await limitedFetch(`${other.url}/api/file`, { headers: { Authorization: `Bearer ${s.config.sessionToken}` } });
      expect(viaOther.status).toBe(421);
    }
  });
});
