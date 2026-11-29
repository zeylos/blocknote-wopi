import { expect } from "vitest";
import { FrameType } from "../../src/relay/frames";
import { SEED_FILE, docsEqual, notes, serialise } from "./doc";
import type { RelayClientOptions } from "../../src/relay";
import { destroyAllClients, makeClient, waitFor, type TestClient } from "./relay";
import { startFakeHost, startServer, type FakeHostProcess, type RunningServer, type StartOptions } from "./server";

export const SAVE = { saveIntervalMs: 100, idleFlushMs: 100, closeGraceMs: 100, pollMs: 50 };
export const decode = (b: Uint8Array) => new TextDecoder().decode(b);

export interface CrashEnv {
  host: FakeHostProcess;
  server: RunningServer;
}

// A fake host process that outlives the server process, and a server with the fast save schedule.
export async function withCrashEnv(opts: Omit<StartOptions, "host">, fn: (env: CrashEnv) => Promise<void>): Promise<void> {
  const host = await startFakeHost();
  let server: RunningServer | undefined;
  try {
    server = await startServer({ save: SAVE, ...opts, host });
    await fn({ host, server });
  } catch (err) {
    if (err instanceof Error) {
      err.message += `\n--- server log (tail) ---\n${server?.logs().slice(-2500)}\n--- host log ---\n${host.logs().slice(-1000)}`;
    }
    throw err;
  } finally {
    destroyAllClients();
    await server?.stop();
    await host.stop();
  }
}

export function append(c: TestClient, s: string): void {
  const t = notes(c.client.doc);
  t.insert(t.length, s);
}

export const text = (c: TestClient): string => decode(serialise(c.client.doc));

export function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

export async function waitEqual(clients: TestClient[]): Promise<void> {
  await waitFor(
    () => `equal documents: ${clients.map((c) => text(c)).join(" | ")}`,
    () => clients.every((c) => c.client.status.state === "synced" && docsEqual(clients[0]!.client.doc, c.client.doc)),
  );
}

export async function waitAllAcked(clients: TestClient[]): Promise<void> {
  await waitFor("all updates acknowledged", () => clients.every((c) => c.client.status.unacked === 0));
}

// The host file holds the document of the client after a save (the test client serialises the notes and the blocks as JSON).
export async function waitHostHolds(host: FakeHostProcess, c: TestClient, putCountAbove = 0, timeoutMs = 30_000): Promise<void> {
  await waitFor(
    "the host file equals the document",
    async () => (await host.fakeState()).putCount > putCountAbove && decode(await host.getFile("f-local.md")) === text(c),
    timeoutMs,
  );
}

export function expectOnce(doc: string, ...parts: string[]): void {
  for (const p of parts) expect(count(doc, p), `${p} in ${doc}`).toBe(1);
}

// A WebSocket class that a test can send to a dead port (offline), cut, make deaf, or stop before a seed ends.
export interface Net {
  WebSocket: typeof WebSocket;
  offline: boolean;
  // Drop each SEEDED frame that the client sends.
  dropSeeded: boolean;
  // Drop each frame that the client gets.
  deaf: boolean;
  cut(): void;
}

export function netSwitch(): Net {
  const sockets: WebSocket[] = [];
  const net: Net = {
    offline: false,
    dropSeeded: false,
    deaf: false,
    cut: () => sockets[sockets.length - 1]?.close(4000, "cut"),
    WebSocket: undefined as unknown as typeof WebSocket,
  };
  class Switched extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(net.offline ? "ws://127.0.0.1:9/" : url, protocols);
      sockets.push(this);
      let handler: ((ev: MessageEvent) => void) | null = null;
      this.addEventListener("message", (ev) => {
        if (!net.deaf) handler?.(ev as MessageEvent);
      });
      Object.defineProperty(this, "onmessage", {
        configurable: true,
        get: () => handler,
        set: (fn: ((ev: MessageEvent) => void) | null) => {
          handler = fn;
        },
      });
    }
    override send(data: Parameters<WebSocket["send"]>[0]): void {
      if (net.dropSeeded && data instanceof Uint8Array && data[0] === FrameType.Seeded) return;
      super.send(data);
    }
  }
  net.WebSocket = Switched;
  return net;
}

export interface Pair {
  a: TestClient;
  b: TestClient;
  netA: Net;
  netB: Net;
  // The PutFile count after the first save.
  puts: number;
}

// Two writers with one saved edit (A1) and then one unsaved edit each (A2, B2): the host rejects each later save.
export async function pairWithUnsavedEdits({ host, server }: CrashEnv, extra: Partial<RelayClientOptions> = {}): Promise<Pair> {
  await host.putFile("f-local.md", SEED_FILE);
  const netA = netSwitch();
  const netB = netSwitch();
  const a = makeClient(await server.launch("alice"), { WebSocket: netA.WebSocket, pushIntervalMs: 50, ...extra });
  await waitFor("a synced", () => a.client.status.state === "synced");
  const b = makeClient(await server.launch("carol"), { WebSocket: netB.WebSocket, pushIntervalMs: 50, ...extra });
  await waitFor("b synced", () => b.client.status.state === "synced");
  append(a, "A1;");
  await waitFor("first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
  await waitFor("both clients know the save", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent());
  const puts = (await host.fakeState()).putCount;
  await host.failNext("PutFile", 503, 1000);
  append(a, "A2;");
  append(b, "B2;");
  await waitEqual([a, b]);
  await waitAllAcked([a, b]);
  expect(a.client.hasUnsavedContent() && b.client.hasUnsavedContent()).toBe(true);
  return { a, b, netA, netB, puts };
}
