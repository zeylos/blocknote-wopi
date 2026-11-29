// Test helpers for the unit tests of the client: a scripted relay socket and a client factory.
import * as Y from "yjs";
import { RelayClient, type RelayClientOptions } from "./client";
import { decodeClientFrame, encodeServerFrame, type ClientFrame, type ServerFrame } from "./frames";

export class FakeSocket {
  static instances: FakeSocket[] = [];
  binaryType = "blob";
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: ClientFrame[] = [];
  closedWith: number | null = null;
  createdAt = Date.now();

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
  serverClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  frames<T extends ClientFrame["type"]>(type: T): Array<Extract<ClientFrame, { type: T }>> {
    return this.sent.filter((f) => f.type === type) as Array<Extract<ClientFrame, { type: T }>>;
  }
}

export const last = (): FakeSocket => FakeSocket.instances[FakeSocket.instances.length - 1]!;

export function welcome(o: Partial<Extract<ServerFrame, { type: "welcome" }>> = {}): ServerFrame {
  return { type: "welcome", canWrite: true, instance: "inst", gen: 1, epoch: "e1", state: 2, resume: false, stored: 0, restore: false, ...o };
}

export function make(o: Partial<RelayClientOptions> = {}) {
  const client = new RelayClient({
    url: "ws://test/ws",
    token: "tok",
    editor: "md",
    schema: 1,
    onSeed: (doc) => void doc.getText("t").insert(0, "seed"),
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    batchMs: 6,
    random: () => 1,
    ...o,
  });
  const seen = {
    closes: [] as Array<{ code: number; action: string }>,
    docs: [] as Array<{ doc: Y.Doc; previous: Y.Doc; discardedChanges: boolean }>,
    errors: [] as string[],
    roles: [] as boolean[],
    pushes: [] as Array<{ result: string; status?: number; reason: string }>,
    states: [] as string[],
  };
  client.on("close", (c) => seen.closes.push({ code: c.code, action: c.action }));
  client.on("doc", (d) => seen.docs.push(d));
  client.on("error", (e) => seen.errors.push(`${e.source}: ${e.error.message}`));
  client.on("role", (r) => seen.roles.push(r.syncer));
  client.on("push", (p) => seen.pushes.push(p));
  client.on("state", (s) => seen.states.push(s.state));
  return { client, seen };
}

// Connects and walks to the state synced with a live room that has the given replay.
export function syncLive(client: RelayClient, replay: ServerFrame[] = [], w: Partial<Extract<ServerFrame, { type: "welcome" }>> = {}) {
  client.connect();
  const ws = last();
  ws.open();
  ws.serve(welcome(w));
  for (const f of replay) ws.serve(f);
  ws.serve({ type: "synced", next: 1 });
  return ws;
}

export function updateOf(fn: (d: Y.Doc) => void, clientID?: number): Uint8Array {
  const d = new Y.Doc();
  if (clientID !== undefined) d.clientID = clientID;
  fn(d);
  return Y.encodeStateAsUpdate(d);
}

export interface PushCall {
  url: string;
  keepalive: boolean | undefined;
  size: number;
  at: number;
}

// A fetch that records the file pushes and answers the conflict poll with the quiet state.
export type PushAnswer = number | { status: number; code: string; pad?: number };

export function recordingFetch(
  answer: (call: PushCall, n: number) => PushAnswer | Promise<PushAnswer> = () => 204,
): { fetch: typeof fetch; calls: PushCall[] } {
  const calls: PushCall[] = [];
  const f = async (url: string, init?: RequestInit): Promise<Response> => {
    if (String(url).includes("/conflict")) return new Response('{"inConflict":false,"saveStalled":false}');
    const call: PushCall = {
      url: String(url),
      keepalive: init?.keepalive,
      size: (init?.body as Uint8Array).length,
      at: Date.now(),
    };
    calls.push(call);
    const result = await answer(call, calls.length);
    if (typeof result === "number") return new Response(null, { status: result });
    return new Response(JSON.stringify({ code: result.code, message: result.code + " ".repeat(result.pad ?? 0) }), { status: result.status, headers: { "Content-Type": "application/json" } });
  };
  return { fetch: f as unknown as typeof fetch, calls };
}

export const pushOptions = (extra: Partial<RelayClientOptions> = {}): Partial<RelayClientOptions> => ({
  fileId: "f1",
  fileUrl: "http://host/api/file",
  serialise: () => new TextEncoder().encode("bytes"),
  ...extra,
});
