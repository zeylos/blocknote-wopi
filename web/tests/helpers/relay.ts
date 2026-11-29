import { expect } from "vitest";
import * as Y from "yjs";
import {
  RelayClient,
  SeedLoadError,
  type RelayClientOptions,
  type RelayEvents,
  type RelayState,
} from "../../src/relay";
import {
  decodeServerFrame,
  encodeClientFrame,
  type ClientFrame,
  type ServerFrame,
} from "../../src/relay/frames";
import { SEED_FILE, randomEdit, seedFromFile, serialise } from "./doc";
import { RequestTimeoutError, limitedFetch, startServer, type LaunchedSession, type RunningServer, type StartOptions } from "./server";

export const TIMEOUT = 15_000;

// Short heartbeat values. Only the tests that cut the network with no close (a black hole) need them.
export const FAST_HEARTBEAT = { pingIntervalMs: 2000, pongTimeoutMs: 2000 };

export async function waitFor(
  what: string | (() => string),
  cond: () => boolean | Promise<boolean>,
  timeoutMs = TIMEOUT,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastTimeout: RequestTimeoutError | null = null;
  for (;;) {
    try {
      if (await cond()) return;
    } catch (err) {
      // A request that timed out is not the end: the condition can hold at the next try.
      if (!(err instanceof RequestTimeoutError)) throw err;
      lastTimeout = err;
    }
    if (Date.now() > deadline) {
      const last = lastTimeout ? ` (last request: ${lastTimeout.message})` : "";
      throw new Error(`timeout while waiting for: ${typeof what === "function" ? what() : what}${last}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

export async function fetchFile(session: LaunchedSession): Promise<string> {
  // The room hint lets a replica that does not own the file send the request to the owner.
  const r = await limitedFetch(`${session.fileUrl}?room=${encodeURIComponent(session.config.fileId)}`, {
    headers: { Authorization: `Bearer ${session.config.sessionToken}` },
  });
  if (!r.ok) throw new SeedLoadError(r.status, `GET /api/file answered ${r.status}`);
  return r.text();
}

export interface TestClient {
  client: RelayClient;
  session: LaunchedSession;
  states: RelayState[];
  closes: number[];
  errors: Error[];
  docs: Y.Doc[];
  // The `discardedChanges` value of each doc event.
  discarded: boolean[];
  // The unsaved copy (`previous`) of each doc event; a copy that nobody keeps is destroyed.
  previous: Y.Doc[];
  events: RelayEvents["event"][];
  pushes: RelayEvents["push"][];
  // Calls of onSeed.
  seeds: number;
  // Seeds that loaded the file and were not aborted.
  seedsDone: number;
  roles: boolean[];
  joins: RelayEvents["join"][];
  destroy(): void;
}

export interface TestClientOptions extends Partial<RelayClientOptions> {
  autoConnect?: boolean;
  // Overrides what onSeed fills in.
  seedText?: string;
}

const live = new Set<TestClient>();

export function destroyAllClients(): void {
  for (const c of live) c.destroy();
  live.clear();
}

export function makeClient(session: LaunchedSession, opts: TestClientOptions = {}): TestClient {
  const { autoConnect = true, seedText, ...rest } = opts;
  const t: TestClient = {
    session,
    states: [],
    closes: [],
    errors: [],
    docs: [],
    discarded: [],
    previous: [],
    events: [],
    pushes: [],
    seeds: 0,
    seedsDone: 0,
    roles: [],
    joins: [],
    destroy: () => t.client.destroy(),
    client: undefined as unknown as RelayClient,
  };
  const client: RelayClient = new RelayClient({
    url: session.wsUrl,
    token: session.config.sessionToken,
    editor: session.config.editor,
    schema: 1,
    userId: session.config.userId,
    fileId: session.config.fileId,
    fileUrl: session.fileUrl,
    serialise: () => serialise(t.client.doc),
    onSeed: async (doc, ctx) => {
      t.seeds++;
      seedFromFile(doc, seedText ?? (await fetchFile(session)));
      if (!ctx.signal.aborted) t.seedsDone++;
    },
    batchMs: 6,
    backoff: { minMs: 20, maxMs: 200, delayedMs: 100 },
    ...rest,
  });
  t.client = client;
  client.on("state", (s) => t.states.push(s.state));
  client.on("close", (r) => t.closes.push(r.code));
  client.on("error", (e) => t.errors.push(e.error));
  client.on("doc", (d) => {
    t.docs.push(d.doc);
    t.discarded.push(d.discardedChanges);
    t.previous.push(d.previous);
  });
  client.on("event", (e) => t.events.push(e));
  client.on("push", (p) => t.pushes.push(p));
  client.on("role", (r) => t.roles.push(r.syncer));
  client.on("join", (j) => t.joins.push(j));
  live.add(t);
  if (autoConnect) client.connect();
  return t;
}

function debugOf(t: TestClient): string {
  const ws = (t.client as unknown as { conn: { ws: WebSocket; open: boolean; welcomed: boolean } | null }).conn;
  return `socket ${ws ? `readyState ${ws.ws.readyState}, open ${ws.open}, welcomed ${ws.welcomed}` : "none"}, closes ${t.closes.join(",")}, errors ${t.errors.map((e) => e.message).join("|")}`;
}

export function waitState(t: TestClient, state: RelayState, timeoutMs = TIMEOUT): Promise<void> {
  return waitFor(
    () => `state ${state} (now ${t.client.status.state}, history ${t.states.join(",")}, ${debugOf(t)})`,
    () => t.client.status.state === state,
    timeoutMs,
  );
}

export function waitSynced(t: TestClient): Promise<void> {
  return waitState(t, "synced");
}

// All local updates reached the relay and are acknowledged.
export function waitAcked(t: TestClient): Promise<void> {
  return waitFor("all updates acknowledged", () => t.client.status.unacked === 0);
}

export async function waitRelay(server: RunningServer, what: string, cond: (i: NonNullable<Awaited<ReturnType<RunningServer["relayInfo"]>>>) => boolean) {
  await waitFor(what, async () => {
    const i = await server.relayInfo();
    return !!i && cond(i);
  });
}

// Each raw JOIN gets a higher connection counter than the one before, as the sockets of one page do.
// The base is above the counter that a RelayClient reaches in a test, so a raw JOIN replaces its socket.
let joinCounter = 1_000_000;

// A raw protocol client for tests that need exact control over the frames.
export class RawConn {
  readonly ws: WebSocket;
  readonly frames: ServerFrame[] = [];
  closeCode: number | null = null;
  private cursor = 0;
  private seq = 0;
  gen = 0;
  epoch = "";

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = "arraybuffer";
    this.ws.onmessage = (ev) => {
      const f = decodeServerFrame(new Uint8Array(ev.data as ArrayBuffer));
      if (f.type === "welcome" || f.type === "reset") {
        this.gen = f.gen;
        this.epoch = f.epoch;
      } else if (f.type === "seed-request") {
        this.gen = f.gen;
      }
      this.frames.push(f);
    };
    this.ws.onclose = (ev) => {
      this.closeCode = ev.code;
    };
  }

  opened(timeoutMs = TIMEOUT): Promise<void> {
    return new Promise((res, rej) => {
      if (this.ws.readyState === WebSocket.OPEN) return res();
      const timer = setTimeout(() => rej(new OpenTimeoutError(timeoutMs)), timeoutMs);
      this.ws.onopen = () => {
        clearTimeout(timer);
        res();
      };
      this.ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          rej(new Error("socket error"));
        },
        { once: true },
      );
    });
  }

  send(f: ClientFrame): void {
    this.ws.send(encodeClientFrame(f));
  }

  join(session: LaunchedSession, o: { editor?: string; schema?: number; epoch?: string; instance?: string; next?: number; hostVersion?: string; unsaved?: boolean; counter?: number } = {}): void {
    this.send({
      type: "join",
      version: 1,
      token: session.config.sessionToken,
      editor: o.editor ?? session.config.editor,
      schema: o.schema ?? 1,
      epoch: o.epoch ?? "",
      instance: o.instance ?? "",
      next: o.next ?? 0,
      hostVersion: o.hostVersion ?? "",
      unsaved: o.unsaved ?? false,
      counter: o.counter ?? ++joinCounter,
    });
  }

  update(update: Uint8Array, gen = this.gen): void {
    this.seq++;
    this.send({ type: "update", gen, seq: this.seq, update });
  }

  async next<T extends ServerFrame["type"]>(type: T, pred?: (f: Extract<ServerFrame, { type: T }>) => boolean): Promise<Extract<ServerFrame, { type: T }>> {
    let found: Extract<ServerFrame, { type: T }> | undefined;
    await waitFor(`frame ${type} (frames so far: ${this.frames.slice(this.cursor).map((f) => f.type).join(",")}, close ${this.closeCode})`, () => {
      while (this.cursor < this.frames.length) {
        const f = this.frames[this.cursor++]!;
        if (f.type === type && (!pred || pred(f as Extract<ServerFrame, { type: T }>))) {
          found = f as Extract<ServerFrame, { type: T }>;
          return true;
        }
      }
      return this.closeCode !== null && (() => { throw new Error(`closed with ${this.closeCode} while waiting for ${type}`); })();
    });
    return found!;
  }

  waitClose(): Promise<number> {
    return waitFor("close", () => this.closeCode !== null).then(() => this.closeCode!);
  }

  close(): void {
    this.ws.close();
  }
}

class OpenTimeoutError extends Error {
  constructor(ms: number) {
    super(`the socket was not open after ${ms} ms`);
  }
}

// The sandbox loopback sometimes holds a new connection for 20 s or more with no event on either side.
// Nothing is sent before the socket opens, so a new socket after a short wait is safe.
export async function rawConnect(session: LaunchedSession): Promise<RawConn> {
  const attempts = 4;
  for (let i = 1; ; i++) {
    const c = new RawConn(session.wsUrl);
    try {
      await c.opened(3000);
      return c;
    } catch (err) {
      c.ws.onopen = c.ws.onmessage = c.ws.onclose = null;
      c.ws.close();
      if (!(err instanceof OpenTimeoutError)) throw err;
      if (i === attempts) throw new Error(`${session.wsUrl}: ${attempts} sockets did not open in 3 s each`, { cause: err });
    }
  }
}

// Applies the entries of a raw replay in order and checks that no update waits for a missing one.
export function applyEntries(entries: Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  for (const u of entries) Y.applyUpdate(doc, u);
  expect(doc.store.pendingStructs, "an entry arrived before its dependency").toBeNull();
  return doc;
}

export { SEED_FILE };

export async function withServer(opts: StartOptions, fn: (server: RunningServer) => Promise<void>): Promise<void> {
  const server = await startServer(opts);
  try {
    await fn(server);
  } catch (err) {
    if (err instanceof Error) err.message += `\n--- server log (tail) ---\n${server.logs().slice(-2500)}`;
    throw err;
  } finally {
    destroyAllClients();
    await server.stop();
  }
}

// A WebSocket class that a test can cut, or make deaf, to simulate a network fault.
export interface FlakyControl {
  WebSocket: typeof WebSocket;
  sockets: WebSocket[];
  // Drop each frame that the client sends, as a network that holds the traffic back.
  blackhole: boolean;
  // Close the newest socket without a close handshake from the server side being awaited.
  cut(): void;
  // Keep each frame that the client sends until release(), as a slow uplink does.
  hold: boolean;
  // Sends the held frames in their order and stops the hold.
  release(): void;
  // The network of the newest socket goes away with no close: the socket stays open for the server, drops
  // the frames of the client, and the client gets a close event with code 1006 as a ping timeout would give.
  kill(): void;
  // The close codes that the sockets got from the server.
  closeCodes: number[];
  // Closes the real sockets that kill() kept open.
  closeAll(): void;
}

export function flakyWebSocket(): FlakyControl {
  const ctl: FlakyControl = {
    sockets: [],
    blackhole: false,
    hold: false,
    release() {
      ctl.hold = false;
      for (const ws of ctl.sockets) (ws as unknown as { sendHeld(): void }).sendHeld();
    },
    closeCodes: [],
    cut() {
      const ws = ctl.sockets[ctl.sockets.length - 1];
      ws?.close(4000, "cut");
    },
    kill() {
      const ws = ctl.sockets[ctl.sockets.length - 1] as unknown as { dead: boolean; dispatchEvent(e: Event): boolean };
      ws.dead = true;
      ws.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "network lost", wasClean: false }));
    },
    closeAll() {
      for (const ws of ctl.sockets) ws.close();
    },
    WebSocket: undefined as unknown as typeof WebSocket,
  };
  class Flaky extends WebSocket {
    dead = false;
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      ctl.sockets.push(this);
      this.addEventListener("close", (ev) => ctl.closeCodes.push((ev as CloseEvent).code));
    }
    held: Array<Parameters<WebSocket["send"]>[0]> = [];
    override send(data: Parameters<WebSocket["send"]>[0]): void {
      if (ctl.blackhole || this.dead) return;
      if (ctl.hold) {
        this.held.push(data);
        return;
      }
      super.send(data);
    }
    sendHeld(): void {
      for (const d of this.held.splice(0)) super.send(d);
    }
    // A dead socket keeps its connection open, so the server does not see a close.
    override close(code?: number, reason?: string): void {
      if (this.dead) return;
      super.close(code, reason);
    }
  }
  ctl.WebSocket = Flaky;
  return ctl;
}

export async function tick(): Promise<void> {
  await new Promise((r) => setImmediate(r));
}

// Makes the server ask for a new seed: a foreign lock makes the save fail, and the writer
// resolves the conflict with "reload". The writer must be the syncer, with a short push interval.
export async function forceReseed(server: RunningServer, writer: TestClient): Promise<void> {
  const before = writer.client.status.epoch;
  await server.takeForeignLock(writer.session);
  const events = writer.events.length;
  randomEdit(writer.client.doc, () => 0.3, "reseed");
  await waitFor("conflict-state event", () =>
    writer.events.slice(events).some((e) => e.name === "conflict-state" && e.payload.inConflict),
  );
  const res = await limitedFetch(`${writer.session.fileUrl}/conflict/resolve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${writer.session.config.sessionToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ overwrite: false }),
  });
  if (res.status !== 204) throw new Error(`resolve answered ${res.status}`);
  await waitFor("a new epoch", () => writer.client.status.epoch !== before && writer.client.status.epoch !== "");
}

// Joins as a raw client and returns what the relay replays, as a document and as frames.
export async function rawReplay(session: LaunchedSession): Promise<{ doc: Y.Doc; entries: number; frames: ServerFrame[] }> {
  const c = await rawConnect(session);
  c.join(session);
  await c.next("welcome");
  await c.next("synced");
  const updates: Uint8Array[] = [];
  let entries = 0;
  for (const f of c.frames) {
    if (f.type === "state") updates.push(f.state);
    if (f.type === "entry") {
      updates.push(f.update);
      entries++;
    }
  }
  const frames = [...c.frames];
  c.close();
  return { doc: applyEntries(updates), entries, frames };
}
