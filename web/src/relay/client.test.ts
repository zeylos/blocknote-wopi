import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { RelayClient, closeReasonFor, type RelayClientOptions } from "./client";
import {
  decodeClientFrame,
  encodeServerFrame,
  type ClientFrame,
  type ServerFrame,
} from "./frames";

// A scripted relay: the test sends server frames and reads the client frames.
class FakeSocket {
  static instances: FakeSocket[] = [];
  binaryType = "blob";
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: ClientFrame[] = [];
  closedWith: number | null = null;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: Uint8Array): void {
    this.sent.push(decodeClientFrame(data));
  }
  close(code?: number): void {
    this.closedWith = code ?? 1000;
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  serve(f: ServerFrame): void {
    const b = encodeServerFrame(f);
    this.onmessage?.({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer });
  }
  serveText(): void {
    this.onmessage?.({ data: "text" });
  }
  serverClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  frames<T extends ClientFrame["type"]>(type: T): Array<Extract<ClientFrame, { type: T }>> {
    return this.sent.filter((f) => f.type === type) as Array<Extract<ClientFrame, { type: T }>>;
  }
}

const last = () => FakeSocket.instances[FakeSocket.instances.length - 1]!;

function welcome(o: Partial<Extract<ServerFrame, { type: "welcome" }>> = {}): ServerFrame {
  return { type: "welcome", canWrite: true, instance: "inst", gen: 1, epoch: "e1", state: 2, resume: false, stored: 0, restore: false, ...o };
}

function make(o: Partial<RelayClientOptions> = {}) {
  const seeds: Y.Doc[] = [];
  const client = new RelayClient({
    url: "ws://test/ws",
    token: "tok",
    editor: "md",
    schema: 1,
    onSeed: (doc) => {
      seeds.push(doc);
      doc.getText("t").insert(0, "seed");
    },
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    batchMs: 6,
    random: () => 1,
    ...o,
  });
  const events = {
    states: [] as string[],
    closes: [] as Array<{ code: number; action: string }>,
    errors: [] as string[],
    docs: [] as Y.Doc[],
    roles: [] as boolean[],
    ev: [] as string[],
  };
  client.on("state", (s) => events.states.push(s.state));
  client.on("close", (c) => events.closes.push({ code: c.code, action: c.action }));
  client.on("error", (e) => events.errors.push(`${e.source}: ${e.error.message}`));
  client.on("doc", (d) => events.docs.push(d.doc));
  client.on("role", (r) => events.roles.push(r.syncer));
  client.on("event", (e) => events.ev.push(e.name));
  return { client, events, seeds };
}

// Connects and walks to the state synced with a live room that has the given replay.
function syncLive(client: RelayClient, replay: ServerFrame[] = [], w: Partial<Extract<ServerFrame, { type: "welcome" }>> = {}) {
  client.connect();
  const ws = last();
  ws.open();
  ws.serve(welcome(w));
  for (const f of replay) ws.serve(f);
  ws.serve({ type: "synced", next: 1 });
  return ws;
}

function updateOf(fn: (d: Y.Doc) => void): Uint8Array {
  const d = new Y.Doc();
  fn(d);
  return Y.encodeStateAsUpdate(d);
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("close codes", () => {
  test.each([
    [1009, "fatal"],
    [1013, "reconnect-delayed"],
    [4400, "fatal"],
    [4401, "reopen-from-host"],
    [4403, "fatal"],
    [4408, "reconnect"],
    [4409, "reload-page"],
    [4410, "reconnect"],
    [4411, "reopen-from-host"],
    [4421, "reconnect"],
    [4426, "reload-page"],
    [4429, "reconnect-delayed"],
    [1006, "reconnect"],
    [1000, "reconnect"],
  ])("code %i gives the action %s", (code, action) => {
    expect(closeReasonFor(code).action).toBe(action);
  });

  test("a fatal close stops the client, a transient close starts a new attempt", async () => {
    const { client, events } = make();
    client.connect();
    last().open();
    last().serverClose(4426);
    expect(client.status.state).toBe("closed");
    expect(client.status.reason).toMatchObject({ code: 4426, action: "reload-page" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(events.states).toEqual(["connecting", "closed"]);

    const b = make();
    b.client.connect();
    last().open();
    last().serverClose(4410);
    expect(b.client.status.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(b.client.status.state).toBe("connecting");
    b.client.destroy();
    client.destroy();
  });
});

describe("reconnect with backoff", () => {
  test("the delay doubles up to the maximum and a sync resets it", async () => {
    const { client } = make({ backoff: { minMs: 100, maxMs: 800 } });
    client.connect();
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      last().open();
      last().serverClose(1006);
      const n = FakeSocket.instances.length;
      const t0 = Date.now();
      while (FakeSocket.instances.length === n) await vi.advanceTimersByTimeAsync(10);
      delays.push(Math.round((Date.now() - t0) / 10) * 10);
    }
    expect(delays).toEqual([100, 200, 400, 800, 800, 800]);

    last().open();
    last().serve(welcome());
    last().serve({ type: "synced", next: 0 });
    expect(client.status.state).toBe("synced");
    last().serverClose(1006);
    const n = FakeSocket.instances.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances.length).toBe(n + 1);
    client.destroy();
  });

  test("a delayed close waits at least the delayed time", async () => {
    const { client } = make({ backoff: { minMs: 10, maxMs: 20, delayedMs: 3000 } });
    client.connect();
    last().open();
    last().serverClose(1013);
    await vi.advanceTimersByTimeAsync(2900);
    expect(FakeSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(FakeSocket.instances).toHaveLength(2);
    client.destroy();
  });

  test("reconnectNow skips the wait", async () => {
    const { client } = make({ backoff: { minMs: 60_000, maxMs: 60_000 }, joinTimeoutMs: 1e9 });
    client.connect();
    last().open();
    last().serverClose(1006);
    expect(client.status.state).toBe("reconnecting");
    client.reconnectNow();
    expect(FakeSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSocket.instances).toHaveLength(2);
    client.destroy();
  });

  test("no WELCOME in joinTimeoutMs drops the socket and tries again", async () => {
    const { client } = make({ joinTimeoutMs: 1000, backoff: { minMs: 50, maxMs: 50 } });
    client.connect();
    last().open();
    await vi.advanceTimersByTimeAsync(1001);
    expect(FakeSocket.instances[0]!.closedWith).toBe(4408);
    expect(client.status.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances).toHaveLength(2);
    client.destroy();
  });
});

describe("heartbeat", () => {
  test("a PING goes at the interval and a PONG keeps the connection", async () => {
    const { client } = make({ pingIntervalMs: 1000, pongTimeoutMs: 500 });
    const ws = syncLive(client);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.frames("ping")).toEqual([{ type: "ping", nonce: 1 }]);
    ws.serve({ type: "pong", nonce: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.frames("ping").map((p) => p.nonce)).toEqual([1, 2]);
    ws.serve({ type: "pong", nonce: 2 });
    await vi.advanceTimersByTimeAsync(400);
    expect(client.status.state).toBe("synced");
    expect(ws.closedWith).toBeNull();
    client.destroy();
  });

  test("a PONG with a nonce above the last PING counts: the relay drops old PONG frames", async () => {
    const { client } = make({ pingIntervalMs: 1000, pongTimeoutMs: 500 });
    const ws = syncLive(client);
    await vi.advanceTimersByTimeAsync(1000);
    ws.serve({ type: "pong", nonce: 7 });
    await vi.advanceTimersByTimeAsync(600);
    expect(client.status.state).toBe("synced");
    client.destroy();
  });

  test("a PONG with an old nonce does not count", async () => {
    const { client } = make({ pingIntervalMs: 1000, pongTimeoutMs: 500 });
    const ws = syncLive(client);
    await vi.advanceTimersByTimeAsync(1000);
    ws.serve({ type: "pong", nonce: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    ws.serve({ type: "pong", nonce: 1 });
    await vi.advanceTimersByTimeAsync(600);
    expect(client.status.state).toBe("reconnecting");
    client.destroy();
  });

  test("no PONG in the timeout closes the socket and reconnects", async () => {
    const { client, events } = make({ pingIntervalMs: 1000, pongTimeoutMs: 500, backoff: { minMs: 10, maxMs: 10 } });
    const ws = syncLive(client);
    // The client waits one more turn before it drops the socket. A timer with 0 ms runs 1 ms later inside a tick.
    await vi.advanceTimersByTimeAsync(1502);
    expect(ws.closedWith).not.toBeNull();
    expect(events.closes).toEqual([{ code: 1006, action: "reconnect" }]);
    expect(client.status.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(20);
    expect(FakeSocket.instances).toHaveLength(2);
    client.destroy();
  });

  test("checkConnection pings at once", () => {
    const { client } = make({ pingIntervalMs: 60_000 });
    const ws = syncLive(client);
    client.checkConnection();
    expect(ws.frames("ping")).toHaveLength(1);
    client.checkConnection();
    expect(ws.frames("ping")).toHaveLength(1);
    client.destroy();
  });
});

describe("destroy", () => {
  test("it leaves no timer and no listener", async () => {
    const { client } = make({
      pingIntervalMs: 1000,
      pushIntervalMs: 1000,
      fileId: "f",
      fileUrl: "http://x/api/file",
      serialise: () => new Uint8Array(),
      fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    });
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    client.awareness.setLocalState({ a: 1 });
    client.doc.getText("t").insert(0, "x");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    client.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(ws.onmessage).toBeNull();
    expect(ws.onclose).toBeNull();
    expect(ws.closedWith).toBe(1000);
    expect(client.status.state).toBe("closed");
    expect(client.status.reason?.action).toBe("destroyed");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  test("it clears the reconnect timer and a pending seed", async () => {
    const { client } = make({ onSeed: () => new Promise(() => undefined) });
    client.connect();
    last().open();
    last().serve(welcome({ state: 1 }));
    last().serve({ type: "seed-request", gen: 1, mode: 0 });
    expect(client.status.state).toBe("seeding");
    client.destroy();
    expect(vi.getTimerCount()).toBe(0);

    const b = make();
    b.client.connect();
    last().open();
    last().serverClose(1006);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    b.client.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("destroy is safe to call twice and connect after destroy does nothing", () => {
    const { client } = make();
    client.destroy();
    client.destroy();
    client.connect();
    expect(FakeSocket.instances).toHaveLength(0);
  });
});

describe("join and replay", () => {
  test("the JOIN frame holds the local copy", () => {
    const { client } = make();
    syncLive(client, [], { epoch: "e9", instance: "I9" });
    const ws = last();
    expect(ws.frames("join")[0]).toEqual({
      type: "join",
      version: 1,
      token: "tok",
      editor: "md",
      schema: 1,
      epoch: "",
      instance: "",
      next: 0,
      counter: 1,
      hostVersion: "",
      unsaved: false,
    });
    ws.serve({ type: "entry", index: 4, update: updateOf((d) => d.getText("t").insert(0, "a")) });
    ws.serverClose(1006);
    client.reconnectNow();
    expect(last().frames("join")).toEqual([]);
    last().open();
    expect(last().frames("join")[0]).toMatchObject({ epoch: "e9", instance: "I9", next: 5 });
    client.destroy();
  });

  test("a different epoch gives a new document and an event, and the old document is destroyed", () => {
    const { client, events } = make();
    const first = client.doc;
    syncLive(client, [{ type: "entry", index: 0, update: updateOf((d) => d.getText("t").insert(0, "one")) }]);
    expect(client.doc).toBe(first);
    expect(events.docs).toHaveLength(0);
    last().serverClose(1006);
    client.reconnectNow();
    last().open();
    last().serve(welcome({ epoch: "e2", gen: 2 }));
    expect(events.docs).toHaveLength(1);
    expect(client.doc).not.toBe(first);
    expect(client.doc.getText("t").toString()).toBe("");
    expect(first.isDestroyed).toBe(true);
    client.destroy();
  });

  test("the same epoch with resume keeps the document and sends the updates with no ACK again, in order", async () => {
    const { client, events } = make();
    const ws = syncLive(client);
    const t = client.doc.getText("t");
    t.insert(0, "a");
    await vi.advanceTimersByTimeAsync(10);
    t.insert(1, "b");
    await vi.advanceTimersByTimeAsync(10);
    t.insert(2, "c");
    await vi.advanceTimersByTimeAsync(10);
    expect(ws.frames("update").map((u) => u.seq)).toEqual([1, 2, 3]);
    ws.serve({ type: "ack", seq: 1, next: 1 });
    expect(client.status.unacked).toBe(2);
    t.insert(3, "d");
    ws.serverClose(1006);
    client.reconnectNow();
    const w2 = last();
    w2.open();
    w2.serve(welcome({ resume: true }));
    expect(w2.frames("update")).toHaveLength(0);
    w2.serve({ type: "synced", next: 1 });
    const sent = w2.frames("update");
    expect(sent.map((u) => u.seq)).toEqual([1, 2, 3]);
    const check = new Y.Doc();
    Y.applyUpdate(check, ws.frames("update")[0]!.update);
    for (const u of sent) Y.applyUpdate(check, u.update);
    expect(check.getText("t").toString()).toBe("abcd");
    expect(events.docs).toHaveLength(0);
    w2.serve({ type: "ack", seq: 3, next: 1 });
    expect(client.status.unacked).toBe(0);
    client.destroy();
  });

  test("the same epoch without resume sends one update with all that the replay lacks", async () => {
    const { client } = make();
    const ws = syncLive(client);
    const shared = updateOf((d) => d.getText("t").insert(0, "S"));
    ws.serve({ type: "entry", index: 1, update: shared });
    client.doc.getText("t").insert(1, "L");
    await vi.advanceTimersByTimeAsync(10);
    ws.serverClose(1006);
    client.doc.getText("t").insert(2, "M");
    client.reconnectNow();
    const w2 = last();
    w2.open();
    w2.serve(welcome({ resume: false }));
    // The relay replays the base and one entry that the client already holds.
    w2.serve({ type: "state", k: 1, state: shared });
    w2.serve({ type: "entry", index: 1, update: updateOf((d) => d.getText("o").insert(0, "other")) });
    w2.serve({ type: "synced", next: 2 });
    const sent = w2.frames("update");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.seq).toBe(1);
    const replayDoc = new Y.Doc();
    Y.applyUpdate(replayDoc, shared);
    Y.applyUpdate(replayDoc, sent[0]!.update);
    expect(replayDoc.getText("t").toString()).toContain("L");
    expect(replayDoc.getText("t").toString()).toContain("M");
    expect(client.doc.getText("o").toString()).toBe("other");
    client.destroy();
  });

  test("a long queue goes as few frames, so that the burst limit of the relay holds", async () => {
    const { client } = make();
    // A document with a replay: the editor never changes a document with none while the client is offline.
    const ws = syncLive(client, [{ type: "entry", index: 0, update: updateOf((d) => d.getText("o").insert(0, "base")) }]);
    ws.serverClose(1006);
    const t = client.doc.getText("t");
    for (let i = 0; i < 300; i++) t.insert(i, "x");
    expect(client.status.unacked).toBe(300);
    client.reconnectNow();
    const w2 = last();
    w2.open();
    w2.serve(welcome({ resume: true }));
    w2.serve({ type: "synced", next: 1 });
    expect(w2.frames("update").length).toBeLessThan(10);
    const d = new Y.Doc();
    for (const u of w2.frames("update")) Y.applyUpdate(d, u.update);
    expect(d.getText("t").toString()).toBe("x".repeat(300));
    client.destroy();
  });

  test("an empty diff sends nothing", () => {
    const { client } = make();
    const shared = updateOf((d) => d.getText("t").insert(0, "S"));
    const ws = syncLive(client, [{ type: "entry", index: 0, update: shared }]);
    ws.serverClose(1006);
    client.reconnectNow();
    const w2 = last();
    w2.open();
    w2.serve(welcome({ resume: false }));
    w2.serve({ type: "entry", index: 0, update: shared });
    w2.serve({ type: "synced", next: 1 });
    expect(w2.frames("update")).toHaveLength(0);
    client.destroy();
  });

  test("a damaged entry gives CLIENT_ERROR with its index and the client leaves the room", () => {
    const { client, events } = make();
    const ws = syncLive(client);
    ws.serve({ type: "entry", index: 7, update: Uint8Array.of(255, 255, 255) });
    expect(ws.frames("client-error")).toHaveLength(1);
    expect(ws.frames("client-error")[0]).toMatchObject({ code: 1, index: 7 });
    expect(events.errors).toHaveLength(1);
    expect(ws.closedWith).toBe(1000);
    expect(client.status.state).toBe("closed");
    client.destroy();
  });

  test("RESET to a new epoch discards the queue and the role, and the writer waits", () => {
    const { client, events } = make();
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    client.doc.getText("t").insert(0, "mine");
    expect(client.status.unacked).toBe(1);
    const old = client.doc;
    ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 1 });
    expect(client.status).toMatchObject({ state: "waiting", unacked: 0, syncer: false, epoch: "e2", gen: 2 });
    expect(events.roles).toEqual([true, false]);
    expect(client.doc).not.toBe(old);
    expect(events.docs).toHaveLength(1);
    ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 2 });
    expect(client.status.state).toBe("replay");
    expect(events.docs).toHaveLength(1);
    ws.serve({ type: "entry", index: 0, update: updateOf((d) => d.getText("t").insert(0, "new")) });
    ws.serve({ type: "synced", next: 1 });
    expect(client.doc.getText("t").toString()).toBe("new");
    client.destroy();
  });

  test("an ACK for a seq that the client does not wait for is ignored", async () => {
    const { client } = make();
    const ws = syncLive(client);
    client.doc.getText("t").insert(0, "x");
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 99, next: 1 });
    expect(client.status.unacked).toBe(1);
    ws.serve({ type: "ack", seq: 1, next: 1 });
    expect(client.status.unacked).toBe(0);
    client.destroy();
  });

  test("local updates are merged into one frame and a reader sends none", async () => {
    const { client } = make();
    const ws = syncLive(client);
    const t = client.doc.getText("t");
    for (let i = 0; i < 20; i++) t.insert(i, "x");
    await vi.advanceTimersByTimeAsync(10);
    expect(ws.frames("update")).toHaveLength(1);
    client.destroy();

    const r = make();
    const rws = syncLive(r.client, [], { canWrite: false });
    r.client.doc.getText("t").insert(0, "local");
    await vi.advanceTimersByTimeAsync(50);
    expect(rws.frames("update")).toHaveLength(0);
    expect(r.client.status).toMatchObject({ canWrite: false, editable: false, unacked: 0 });
    r.client.destroy();
  });

  test("the editor is editable in the state synced only", () => {
    const { client } = make();
    client.connect();
    expect(client.status.editable).toBe(false);
    last().open();
    last().serve(welcome());
    expect(client.status).toMatchObject({ state: "replay", editable: false });
    last().serve({ type: "synced", next: 0 });
    expect(client.status).toMatchObject({ state: "synced", editable: true });
    last().serverClose(1006);
    expect(client.status).toMatchObject({ state: "reconnecting", editable: false });
    client.destroy();
  });
});

describe("seed", () => {
  test("a seed sends the document and SEEDED, then SYNCED ends it", async () => {
    const { client, seeds } = make();
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1 }));
    expect(client.status.state).toBe("waiting");
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(seeds).toHaveLength(1);
    expect(ws.frames("update").map((u) => u.seq)).toEqual([1]);
    expect(ws.frames("update")[0]!.gen).toBe(1);
    expect(ws.frames("seeded")).toEqual([{ type: "seeded", gen: 1 }]);
    expect(client.status.state).toBe("seeding");
    ws.serve({ type: "ack", seq: 1, next: 1 });
    ws.serve({ type: "synced", next: 1 });
    expect(client.status.state).toBe("synced");
    expect(client.status.unacked).toBe(0);
    expect(client.doc.getText("t").toString()).toBe("seed");
    client.destroy();
  });

  test("a seed with no content sends SEEDED only", async () => {
    const { client } = make({ onSeed: () => undefined });
    client.connect();
    last().open();
    last().serve(welcome({ state: 1 }));
    last().serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(last().frames("update")).toHaveLength(0);
    expect(last().frames("seeded")).toHaveLength(1);
    client.destroy();
  });

  test("a new SEED_REQUEST during a seed starts again with a fresh document", async () => {
    const releases: Array<() => void> = [];
    const docs: Y.Doc[] = [];
    const signals: AbortSignal[] = [];
    const { client, events } = make({
      onSeed: (doc, ctx) => {
        docs.push(doc);
        signals.push(ctx.signal);
        doc.getText("t").insert(0, `seed${docs.length}`);
        return new Promise<void>((res) => releases.push(res));
      },
    });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1 }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 1 });
    ws.serve({ type: "seed-request", gen: 2, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    expect(docs[1]).not.toBe(docs[0]);
    expect(events.docs).toHaveLength(1);

    releases[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.frames("update")).toHaveLength(0);
    expect(ws.frames("seeded")).toHaveLength(0);
    releases[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.frames("seeded")).toEqual([{ type: "seeded", gen: 2 }]);
    const sent = new Y.Doc();
    for (const u of ws.frames("update")) {
      expect(u.gen).toBe(2);
      Y.applyUpdate(sent, u.update);
    }
    expect(sent.getText("t").toString()).toBe("seed2");
    client.destroy();
  });

  test("a second SEED_REQUEST of the same gen after a seed is ignored", async () => {
    const { client, seeds } = make();
    client.connect();
    last().open();
    last().serve(welcome({ state: 1 }));
    last().serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    last().serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(seeds).toHaveLength(1);
    client.destroy();
  });

  test("when the seed function throws the client closes the socket so that another writer seeds", async () => {
    const { client, events } = make({
      onSeed: () => {
        throw new Error("file load failed");
      },
      backoff: { minMs: 10, maxMs: 10 },
    });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1 }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.frames("seeded")).toHaveLength(0);
    expect(ws.closedWith).toBe(4000);
    expect(events.errors[0]).toContain("file load failed");
    expect(client.status.state).toBe("reconnecting");
    client.destroy();
  });

  function bigSeed(doc: Y.Doc): void {
    const f = doc.getXmlFragment("f");
    for (let i = 0; i < 300; i++) {
      const p = new Y.XmlElement("p");
      p.insert(0, [new Y.XmlText(`paragraph ${i} ${"y".repeat(40)}`)]);
      f.insert(f.length, [p]);
    }
  }

  test("a seed that fits the limit goes in one UPDATE frame, also when it is large", async () => {
    const { client } = make({ maxUpdateBytes: 100_000, onSeed: bigSeed });
    client.connect();
    last().open();
    last().serve(welcome({ state: 1 }));
    last().serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    const updates = last().frames("update");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.update.length).toBeGreaterThan(2000);
    expect(updates[0]!.update.length).toBeLessThanOrEqual(100_000);
    expect(last().frames("seeded")).toHaveLength(1);
    const rebuilt = new Y.Doc();
    Y.applyUpdate(rebuilt, updates[0]!.update);
    expect(rebuilt.getXmlFragment("f").length).toBe(300);
    client.destroy();
  });

  test("a seed above the limit sends no piece: the client stops with a fatal close", async () => {
    const { client, events } = make({ maxUpdateBytes: 2000, onSeed: bigSeed });
    client.connect();
    last().open();
    last().serve(welcome({ state: 1 }));
    last().serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(last().frames("update")).toHaveLength(0);
    expect(last().frames("seeded")).toHaveLength(0);
    expect(last().closedWith).toBe(4000);
    expect(client.status.state).toBe("closed");
    expect(events.closes[0]).toMatchObject({ action: "fatal" });
    client.destroy();
  });
});

describe("snapshot, role, events", () => {
  test("a snapshot request gets the full state, once synced and for the current gen", () => {
    const { client } = make();
    const ws = syncLive(client, [{ type: "entry", index: 0, update: updateOf((d) => d.getText("t").insert(0, "S")) }]);
    ws.serve({ type: "snapshot-request", gen: 1, k: 5 });
    const snap = ws.frames("snapshot");
    expect(snap).toHaveLength(1);
    expect(snap[0]).toMatchObject({ gen: 1, k: 5 });
    const d = new Y.Doc();
    Y.applyUpdate(d, snap[0]!.state);
    expect(d.getText("t").toString()).toBe("S");
    ws.serve({ type: "snapshot-request", gen: 7, k: 6 });
    expect(ws.frames("snapshot")).toHaveLength(1);
    client.destroy();
  });

  test("the local edits that the relay does not hold go before the snapshot", async () => {
    const { client } = make();
    const ws = syncLive(client);
    client.doc.getText("t").insert(0, "unsent");
    ws.serve({ type: "snapshot-request", gen: 1, k: 1 });
    const order = ws.sent.map((f) => f.type).filter((t) => t === "update" || t === "snapshot");
    expect(order).toEqual(["update", "snapshot"]);
    await vi.advanceTimersByTimeAsync(50);
    expect(ws.frames("update")).toHaveLength(1);
    client.destroy();
  });

  test("a state above the frame limit is not sent", () => {
    const { client, events } = make({ maxSnapshotBytes: 10 });
    const ws = syncLive(client);
    client.doc.getText("t").insert(0, "x".repeat(100));
    ws.serve({ type: "snapshot-request", gen: 1, k: 1 });
    expect(ws.frames("snapshot")).toHaveLength(0);
    expect(events.errors[0]).toContain("snapshot");
    client.destroy();
  });

  test("ROLE reaches the application, once for each change", () => {
    const { client, events } = make();
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    ws.serve({ type: "role", syncer: true });
    ws.serve({ type: "role", syncer: false });
    expect(events.roles).toEqual([true, false]);
    client.destroy();
  });

  test("events reach the application and token-expiring is filtered by user id", () => {
    const { client, events } = make({ userId: "alice" });
    const ws = syncLive(client);
    ws.serve({ type: "event", name: "conflict-state", payload: '{"inConflict":true,"saveStalled":false}' });
    ws.serve({ type: "event", name: "reload-required", payload: "{}" });
    ws.serve({ type: "event", name: "token-expiring", payload: '{"userId":"bob"}' });
    ws.serve({ type: "event", name: "token-expiring", payload: '{"userId":"alice"}' });
    ws.serve({ type: "event", name: "future", payload: "[1]" });
    expect(events.ev).toEqual(["conflict-state", "reload-required", "token-expiring", "unknown"]);
    client.destroy();
  });
});

describe("bad frames", () => {
  test("a malformed frame closes the socket with 4400 and stops the client", () => {
    const { client, events } = make();
    client.connect();
    last().open();
    last().onmessage?.({ data: Uint8Array.of(0x7f).buffer });
    expect(last().closedWith).toBe(4400);
    expect(events.errors).toHaveLength(1);
    expect(client.status.state).toBe("closed");
    client.destroy();
  });

  test("a text message is a protocol error", () => {
    const { client } = make();
    client.connect();
    last().open();
    last().serveText();
    expect(last().closedWith).toBe(4400);
    client.destroy();
  });

  test("a frame before WELCOME is a protocol error", () => {
    const { client } = make();
    client.connect();
    last().open();
    last().serve({ type: "synced", next: 0 });
    expect(last().closedWith).toBe(4400);
    client.destroy();
  });
});

describe("conflict state poll", () => {
  test("a client that joins during a conflict gets the state as an event, and the end of it too", async () => {
    let body = '{"inConflict":true,"saveStalled":false}';
    const f = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    const seen: unknown[] = [];
    const { client } = make({ fileUrl: "http://host/api/file", fetch: f });
    client.on("event", (e) => seen.push(e));
    const ws = syncLive(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([{ name: "conflict-state", payload: { inConflict: true, saveStalled: false } }]);
    ws.serverClose(1006);
    body = '{"inConflict":false,"saveStalled":false}';
    client.reconnectNow();
    last().open();
    last().serve(welcome({ resume: true }));
    last().serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ name: "conflict-state", payload: { inConflict: false, saveStalled: false } });
    client.destroy();
  });

  test("no event when the state is the quiet state", async () => {
    const f = (async () => new Response('{"inConflict":false,"saveStalled":false}')) as unknown as typeof fetch;
    const { client, events } = make({ fileUrl: "http://host/api/file", fetch: f });
    syncLive(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(events.ev).toEqual([]);
    client.destroy();
  });
});

describe("file push", () => {
  function pushSetup(inner: typeof fetch, o: Partial<RelayClientOptions> = {}) {
    // The client also reads the conflict state after each sync. The tests count the pushes only.
    const fetchImpl = (async (url: string, init?: RequestInit) =>
      String(url).includes("/conflict")
        ? new Response('{"inConflict":false,"saveStalled":false}', { status: 200 })
        : inner(url, init)) as unknown as typeof fetch;
    return make({
      fileId: "f1",
      fileUrl: "http://host/api/file",
      pushIntervalMs: 1000,
      serialise: () => new TextEncoder().encode("bytes"),
      fetch: fetchImpl,
      ...o,
    });
  }

  test("it pushes when the role arrives, with the epoch and the bearer token", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    const { client } = pushSetup(f);
    const ws = syncLive(client);
    expect(calls).toHaveLength(0);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://host/api/file?room=f1&epoch=e1&pos=1&n=1&full=1");
    expect((calls[0]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(calls[0]!.init!.method).toBe("PUT");
    client.destroy();
  });

  test("it pushes at the interval while changes exist and stops when nothing changes", async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const { client } = pushSetup(f);
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(n).toBe(1);
    client.doc.getText("t").insert(0, "x");
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 1 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(n).toBe(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(n).toBe(2);
    // A change of another user counts too.
    ws.serve({ type: "entry", index: 3, update: updateOf((d) => d.getText("o").insert(0, "r")) });
    await vi.advanceTimersByTimeAsync(1001);
    expect(n).toBe(3);
    client.destroy();
  });

  test("the interval push waits for the ACK of a local edit", async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const { client } = pushSetup(f);
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    client.doc.getText("t").insert(0, "x");
    expect(await client.pushNow("manual")).toBe("skipped");
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(n).toBe(2);
    client.destroy();
  });

  test("every document of the client takes the awareness client id", () => {
    const { client } = make({});
    const first = client.doc;
    expect(first.clientID).toBe(client.awareness.clientID);
    const ws = syncLive(client);
    client.doc.getText("t").insert(0, "x");
    ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 2 });
    expect(client.doc).not.toBe(first);
    expect(client.doc.clientID).toBe(client.awareness.clientID);
    client.destroy();
  });

  test("a serialise function that returns null pushes nothing and leaves no pending change", async () => {
    let fetched = 0;
    const f = (async () => {
      fetched++;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    let asked = 0;
    const { client } = pushSetup(f, {
      serialise: () => {
        asked++;
        return null;
      },
    });
    const ws = syncLive(client);
    ws.serve({ type: "entry", index: 3, update: updateOf((d) => d.getText("o").insert(0, "r")) });
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toBe(1);
    expect(client.status.unsaved).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(asked).toBe(1);
    expect(fetched).toBe(0);
    client.destroy();
  });

  test("status counts the local updates and reports unsaved changes of the syncer", async () => {
    const f = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const { client } = pushSetup(f);
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.status.localUpdates).toBe(0);
    expect(client.status.unsaved).toBe(false);
    client.doc.getText("t").insert(0, "x");
    expect(client.status.localUpdates).toBe(1);
    expect(client.status.unsaved).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 1 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(client.status.unsaved).toBe(false);
    client.destroy();
  });

  test("pushNow works for the syncer only", async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const { client } = pushSetup(f);
    syncLive(client);
    client.doc.getText("t").insert(0, "x");
    expect(await client.pushNow("hidden")).toBe("skipped");
    expect(n).toBe(0);
    client.destroy();
  });

  test("a 409 stops the pushes until RESET", async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return new Response(null, { status: 409 });
    }) as unknown as typeof fetch;
    const { client } = pushSetup(f);
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(n).toBe(1);
    expect(client.status.pushBlocked).toBe(true);
    client.doc.getText("t").insert(0, "x");
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 1 });
    await vi.advanceTimersByTimeAsync(9000);
    expect(n).toBe(1);
    expect(await client.pushNow()).toBe("skipped");
    ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 1 });
    expect(client.status.pushBlocked).toBe(false);
    client.destroy();
  });

  test("an error status retries at the next interval", async () => {
    const statuses = [500, 204];
    let n = 0;
    const f = (async () => new Response(null, { status: statuses[n++] ?? 204 })) as unknown as typeof fetch;
    const { client, events } = pushSetup(f);
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(n).toBe(1);
    expect(events.errors[0]).toContain("500");
    await vi.advanceTimersByTimeAsync(1001);
    expect(n).toBe(2);
    client.destroy();
  });

  test("a push that returns after an epoch change is ignored", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = (async () => {
      await gate;
      return new Response(null, { status: 409 });
    }) as unknown as typeof fetch;
    const { client } = pushSetup(f);
    const ws = syncLive(client);
    ws.serve({ type: "role", syncer: true });
    await vi.advanceTimersByTimeAsync(0);
    ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 1 });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.status.pushBlocked).toBe(false);
    client.destroy();
  });
});
