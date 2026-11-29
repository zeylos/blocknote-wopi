import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { FrameType } from "../../src/relay/frames";
import { SEED_FILE } from "../helpers/doc";
import { append, count, decode, netSwitch, text, withCrashEnv } from "../helpers/crash";
import { destroyAllClients, makeClient, waitFor, waitSynced } from "../helpers/relay";
import { buildFakeHost, buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

// The restore seeder edits after its JOIN (an upload answer) and loses the socket between SEEDED and SYNCED.
// The room is live with edited = false. The page must send the edit again, so that the push stores it.
test("a seeder that loses the socket after SEEDED sends its late edit again and the host file gets it", async () => {
  await withCrashEnv({}, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const net = netSwitch();
    let armed = false;
    let late: (() => void) | null = null;
    class Hooked extends net.WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        net.deaf = false;
      }
      override send(data: Parameters<WebSocket["send"]>[0]): void {
        super.send(data);
        if (!armed || !(data instanceof Uint8Array)) return;
        if (data[0] === FrameType.Join) late?.();
        if (data[0] === FrameType.Seeded) {
          armed = false;
          net.deaf = true;
          setTimeout(() => net.cut(), 0);
        }
      }
    }
    const a = makeClient(await server.launch("alice"), { WebSocket: Hooked, pushIntervalMs: 50 });
    late = () => append(a, "LATE;");
    await waitSynced(a);
    append(a, "A1;");
    await waitFor("first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("the client knows the save", () => !a.client.hasUnsavedContent());

    await server.kill();
    armed = true;
    await server.start({ restoreWindowMs: 5000 });
    await waitFor("the restore ended", () => !armed);
    await waitSynced(a);
    await waitFor("the host file holds the late edit", async () => decode(await host.getFile("f-local.md")).includes("LATE;"));
    await waitFor("the page shows saved", () => !a.client.status.unsaved && a.client.status.unacked === 0);
    expect((await server.relayInfo())?.edited).toBe(true);
  });
});

// The seeder drops after SEEDED; with `offline` it stays offline until the test lets it back.
function hookedSeeder(opts: { offlineAfterCut?: boolean; cut?: boolean } = {}) {
  const net = netSwitch();
  const s = { armed: false, late: null as (() => void) | null };
  class Hooked extends net.WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      net.deaf = false;
    }
    override send(data: Parameters<WebSocket["send"]>[0]): void {
      super.send(data);
      if (!s.armed || !(data instanceof Uint8Array)) return;
      if (data[0] === FrameType.Join) s.late?.();
      if (data[0] === FrameType.Seeded) {
        s.armed = false;
        if (opts.cut === false) return;
        net.deaf = true;
        if (opts.offlineAfterCut) net.offline = true;
        setTimeout(() => net.cut(), 0);
      }
    }
  }
  return { net, s, WS: Hooked };
}

const isSaved = (c: { client: { status: { unsaved: boolean; unacked: number } } }) => !c.client.status.unsaved && c.client.status.unacked === 0;

test("two writers: the seeder drops after SEEDED, the other writer is the syncer, both pages show saved", async () => {
  await withCrashEnv({}, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const h = hookedSeeder({ offlineAfterCut: true });
    const netB = netSwitch();
    const a = makeClient(await server.launch("alice"), { WebSocket: h.WS, pushIntervalMs: 50 });
    h.s.late = () => append(a, "LATE;");
    await waitSynced(a);
    const b = makeClient(await server.launch("carol"), { WebSocket: netB.WebSocket, pushIntervalMs: 50 });
    await waitSynced(b);
    append(a, "A1;");
    await waitFor("first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("both know the save", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent());
    netB.offline = true;
    await server.kill();
    h.s.armed = true;
    await server.start({ restoreWindowMs: 5000 });
    await waitFor("the restore ended", () => !h.s.armed);
    netB.offline = false;
    b.client.reconnectNow();
    await waitSynced(b);
    await waitFor("b sees the late edit", () => text(b).includes("LATE;"));
    h.net.offline = false;
    a.client.reconnectNow();
    await waitSynced(a);
    await waitFor("the host file holds the late edit", async () => decode(await host.getFile("f-local.md")).includes("LATE;"));
    await waitFor("both pages show saved", () => isSaved(a) && isSaved(b));
    expect(b.client.status.syncer).toBe(true);
    expect(count(decode(await host.getFile("f-local.md")), "LATE;")).toBe(1);
  });
});

test("the other writer edits between the two joins of the seeder: the file holds all and the seeder shows saved", async () => {
  await withCrashEnv({}, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const h = hookedSeeder({ offlineAfterCut: true });
    const netB = netSwitch();
    const a = makeClient(await server.launch("alice"), { WebSocket: h.WS, pushIntervalMs: 50 });
    h.s.late = () => append(a, "LATE;");
    await waitSynced(a);
    const b = makeClient(await server.launch("carol"), { WebSocket: netB.WebSocket, pushIntervalMs: 50 });
    await waitSynced(b);
    append(a, "A1;");
    await waitFor("first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("both know the save", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent());
    netB.offline = true;
    await server.kill();
    h.s.armed = true;
    await server.start({ restoreWindowMs: 5000 });
    await waitFor("the restore ended", () => !h.s.armed);
    netB.offline = false;
    b.client.reconnectNow();
    await waitSynced(b);
    await waitFor("b sees the late edit", () => text(b).includes("LATE;"));
    append(b, "B2;");
    await waitFor("b acked", () => b.client.status.unacked === 0);
    h.net.offline = false;
    a.client.reconnectNow();
    await waitSynced(a);
    await waitFor("a sees B2", () => text(a).includes("B2;"));
    await waitFor("the host file holds both edits", async () => {
      const f = decode(await host.getFile("f-local.md"));
      return f.includes("LATE;") && f.includes("B2;");
    });
    await waitFor("both pages show saved", () => isSaved(a) && isSaved(b));
    const file = decode(await host.getFile("f-local.md"));
    expect(count(file, "LATE;")).toBe(1);
    expect(count(file, "B2;")).toBe(1);
  });
});

test("a fresh writer opens in the restore window and becomes the syncer: the copy of the seeder is stored", async () => {
  await withCrashEnv({}, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const h = hookedSeeder({ cut: false });
    const a = makeClient(await server.launch("alice"), { WebSocket: h.WS, pushIntervalMs: 50 });
    h.s.late = () => append(a, "LATE;");
    await waitSynced(a);
    append(a, "A1;");
    await waitFor("first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("the client knows the save", () => !a.client.hasUnsavedContent());
    h.net.offline = true;
    await server.kill();
    h.s.armed = true;
    await server.start({ restoreWindowMs: 5000 });
    const c = makeClient(await server.launch("carol"), { pushIntervalMs: 50 });
    await waitFor("c waits in the room", () => c.client.status.state === "waiting" || c.client.status.state === "connecting");
    await new Promise((r) => setTimeout(r, 300));
    h.net.offline = false;
    a.client.reconnectNow();
    await waitFor("the restore ended", () => !h.s.armed);
    await waitSynced(a);
    await waitSynced(c);
    await waitFor("the host file holds the late edit", async () => decode(await host.getFile("f-local.md")).includes("LATE;"));
    await waitFor("both pages show saved", () => isSaved(a) && isSaved(c));
    expect(c.client.status.syncer).toBe(true);
  });
});
