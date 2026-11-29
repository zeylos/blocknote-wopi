// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { docsProfile } from "../profiles/docs";
import type { ServerFrame } from "../relay/frames";
import { FakeSocket, last, updateOf, welcome } from "../relay/testkit";
import { installDomPolyfills } from "../../tests/markdown/support/dom";
import { seedDocument } from "./model";
import { parseInWorker } from "./parse/parse-in-worker";
import { createSession, type Config, type ParseFile, type Session } from "./session";

installDomPolyfills();

const base: Config = { fileId: "f", fileName: "x.docs", editor: "docs", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws", testHooks: true };
const direct: ParseFile = (profile, bytes, options) => parseInWorker(profile.id, bytes, { ...options, mode: "direct" });
const ID = "00000000000000000000000000000001";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);

type Internals = { setState(state: string): void; emit(type: "doc", value: { doc: Y.Doc; previous: Y.Doc; discardedChanges: boolean }): void };

describe("the second upload of images", { timeout: 30_000 }, () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
    vi.unstubAllGlobals();
  });

  async function open(canWrite = true) {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "HEAD" || init?.method === "POST") calls.push(init.method);
        if (init?.method === "HEAD") return new Response(null, { status: 404 });
        return new Response(JSON.stringify({ id: ID, ext: "png", type: "image/png", size: PNG.length }), { status: 201, headers: { "Content-Type": "application/json" } });
      }),
    );
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    await docsProfile.load?.();
    session = createSession({ ...base, canWrite }, docsProfile, direct);
    await session.assets!.upload(new Blob([PNG as BlobPart]));
    calls.length = 0;
    const internals = session.client as unknown as Internals;
    const sync = (replay: ServerFrame[] = []) => {
      const ws = last();
      ws.open();
      ws.serve(welcome({ state: 2, canWrite: true }));
      for (const frame of replay) ws.serve(frame);
      ws.serve({ type: "synced", next: replay.length });
    };
    const result = docsProfile.parse(new TextEncoder().encode(JSON.stringify({ format: 1, schema: 1, blocks: [{ type: "image", props: { url: `asset:${ID}`, name: "a.png" } }] })));
    if (!result.ok) throw new Error("refused");
    // The first synced state of the page already has the image in its document.
    sync([{ type: "entry", index: 0, update: updateOf((doc) => seedDocument(docsProfile, doc, result)) }]);
    const lose = async () => {
      const count = FakeSocket.instances.length;
      last().serverClose(1006);
      await vi.waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(count));
      sync();
    };
    return { calls, sync, lose, internals };
  }

  it("starts nothing at the first synced state of the page", async () => {
    const { calls } = await open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
  });

  it("asks and uploads again at the synced state after a lost connection", async () => {
    const { calls, lose } = await open();
    await lose();
    await vi.waitFor(() => expect(calls).toEqual(["HEAD", "POST"]));
  });

  it("asks again after each lost connection", async () => {
    const { calls, lose } = await open();
    await lose();
    await vi.waitFor(() => expect(calls).toEqual(["HEAD", "POST"]));
    await lose();
    await vi.waitFor(() => expect(calls).toEqual(["HEAD", "POST", "HEAD", "POST"]));
  });

  it("asks again at the synced state after a new document", async () => {
    const { calls, internals } = await open();
    internals.setState("replay");
    internals.emit("doc", { doc: session!.client.doc, previous: new Y.Doc(), discardedChanges: false });
    internals.setState("synced");
    await vi.waitFor(() => expect(calls).toContain("HEAD"));
  });

  it("does nothing for a read-only session", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "HEAD" || init?.method === "POST" ? calls.push(init.method) : 0, new Response(null, { status: 404 }))));
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    await docsProfile.load?.();
    session = createSession({ ...base, canWrite: false }, docsProfile, direct);
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 2, canWrite: false }));
    ws.serve({ type: "synced", next: 1 });
    const count = FakeSocket.instances.length;
    ws.serverClose(1006);
    await vi.waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(count));
    last().open();
    last().serve(welcome({ state: 2, canWrite: false }));
    last().serve({ type: "synced", next: 1 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toEqual([]);
  });
});

describe("a push that waits for the second upload of images", { timeout: 30_000 }, () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
    vi.unstubAllGlobals();
  });

  it("reads the log position after the wait: an entry that comes during the wait is in the position of the push", async () => {
    let release!: () => void;
    const uploadHeld = new Promise<void>((resolve) => (release = resolve));
    const puts: string[] = [];
    let hold = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "HEAD") return new Response(null, { status: 404 });
        if (init?.method === "POST") {
          if (hold) await uploadHeld;
          return new Response(JSON.stringify({ id: ID, ext: "png", type: "image/png", size: PNG.length }), { status: 201, headers: { "Content-Type": "application/json" } });
        }
        if (init?.method === "PUT") {
          puts.push(String(url));
          return new Response(null, { status: 204 });
        }
        return new Response('{"inConflict":false,"saveStalled":false}');
      }),
    );
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, pushIntervalMs: 50 } as never;
    await docsProfile.load?.();
    session = createSession(base, docsProfile, direct);
    const client = session.client;
    const peek = client as unknown as { next: number };
    const result = docsProfile.parse(new TextEncoder().encode(JSON.stringify({ format: 1, schema: 1, blocks: [{ type: "image", props: { url: `asset:${ID}`, name: "a.png" } }] })));
    if (!result.ok) throw new Error("refused");
    const seedEntry: ServerFrame = { type: "entry", index: 0, update: updateOf((doc) => seedDocument(docsProfile, doc, result), 7001) };
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 2, canWrite: true }));
    ws.serve(seedEntry);
    ws.serve({ type: "synced", next: 1 });
    ws.serve({ type: "role", syncer: true });
    await session.assets!.upload(new Blob([PNG as BlobPart]));
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    puts.length = 0;
    hold = true;
    ws.serverClose(1006);
    await vi.waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(1));
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ state: 2, canWrite: true, resume: true }));
    ws2.serve({ type: "synced", next: 1 });
    ws2.serve({ type: "role", syncer: true });
    client.doc.getMap("local").set("k", "v");
    await vi.waitFor(() => expect(ws2.frames("update")).toHaveLength(1));
    ws2.serve({ type: "ack", seq: 1, next: 2 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(puts).toEqual([]);
    ws2.serve({ type: "entry", index: peek.next, update: updateOf((doc) => doc.getMap("remote").set("k", "v"), 7002) });
    const afterEntry = peek.next;
    expect(afterEntry).toBe(3);
    release();
    await vi.waitFor(() => expect(puts.length).toBeGreaterThan(0));
    const query = new URL(puts[0]!, "http://host").searchParams;
    expect(query.get("pos")).toBe(String(afterEntry));
    expect(client.doc.getMap("remote").get("k")).toBe("v");
  });
});
