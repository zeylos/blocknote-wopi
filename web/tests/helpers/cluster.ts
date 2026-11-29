import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  startFakeHost,
  startServer,
  type FakeHostProcess,
  type RunningServer,
  type StartOptions,
} from "./server";

export interface ClusterOptions extends Omit<StartOptions, "host" | "peersFile"> {
  // The count of editor processes (default 2).
  replicas?: number;
}

export interface Cluster {
  // The standalone fake host that all servers use.
  host: FakeHostProcess;
  servers: RunningServer[];
  peersFile: string;
  // Writes the peer list: the servers (or other addresses) in the order given, one for each line. The write is atomic.
  // It then waits until each running server holds the set.
  setPeers(peers: Array<RunningServer | string>): Promise<void>;
  // The server that owns the file id under the peer list that the cluster wrote last.
  ownerOf(fileId: string): RunningServer;
  // A new file name (default extension md) that the server at `index` owns under the present peer list.
  fileOwnedBy(index: number, prefix?: string, ext?: string): string;
  stop(): Promise<void>;
}

// The rendezvous hash of internal/peers: the highest score of sha256(fileId + "\0" + peer) wins. A tie goes to the larger peer.
export function rendezvousOwner(fileId: string, peers: string[]): string {
  let best = "";
  let bestScore = -1n;
  for (const peer of peers) {
    const digest = createHash("sha256").update(`${fileId}\0${peer}`).digest();
    const score = digest.readBigUInt64BE(0);
    if (score > bestScore || (score === bestScore && peer > best)) {
      best = peer;
      bestScore = score;
    }
  }
  return best;
}

let fileCounter = 0;

// Starts one standalone fake host and `replicas` editor processes that use it and share one peers file.
// All servers are peers when this function returns.
export async function startCluster(opts: ClusterOptions = {}): Promise<Cluster> {
  const { replicas = 2, ...serverOpts } = opts;
  const dir = await mkdtemp(join(tmpdir(), "blocknote-wopi-peers-"));
  const peersFile = join(dir, "peers");
  await writeFile(peersFile, "");
  const servers: RunningServer[] = [];
  let host: FakeHostProcess | undefined;
  let current: string[] = [];
  const stop = async () => {
    await Promise.all(servers.map((s) => s.stop()));
    await host?.stop();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    host = await startFakeHost();
    for (let i = 0; i < replicas; i++) servers.push(await startServer({ ...serverOpts, host, peersFile }));
  } catch (err) {
    await stop();
    throw err;
  }

  const setPeers: Cluster["setPeers"] = async (peers) => {
    const urls = peers.map((p) => (typeof p === "string" ? p : p.url));
    const tmp = `${peersFile}.tmp`;
    await writeFile(tmp, urls.map((u) => `${u}\n`).join(""));
    await rename(tmp, peersFile);
    current = urls;
    const want = JSON.stringify([...new Set(urls)].sort());
    const deadline = Date.now() + 10_000;
    for (const server of servers) {
      while (server.running() && JSON.stringify((await server.peers()).peers) !== want) {
        if (Date.now() > deadline) throw new Error(`${server.url} did not take the peer set ${want}\n${server.logs()}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  };

  const ownerOf: Cluster["ownerOf"] = (fileId) => {
    const url = current.length === 0 ? undefined : rendezvousOwner(fileId, current);
    const server = servers.find((s) => s.url === url);
    if (!server) throw new Error(`no server of the cluster owns ${fileId} under the peers ${current.join(", ")}`);
    return server;
  };

  const fileOwnedBy: Cluster["fileOwnedBy"] = (index, prefix = "owned", ext = "md") => {
    const target = servers[index]!.url;
    for (let i = 0; i < 1000; i++) {
      const name = `${prefix}-${process.pid}-${++fileCounter}.${ext}`;
      if (rendezvousOwner(name.replace(".", "-"), current) === target) return name;
    }
    throw new Error(`no file name found that ${target} owns under the peers ${current.join(", ")}`);
  };

  const cluster: Cluster = { host, servers, peersFile, setPeers, ownerOf, fileOwnedBy, stop };
  try {
    await setPeers(servers);
  } catch (err) {
    await stop();
    throw err;
  }
  return cluster;
}
