// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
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
const MIB = 1024 * 1024;
const header = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);
const video = (fill: number) => new File([header, new Uint8Array(20 * MIB).fill(fill)], `clip${fill}.mp4`);
const idOf = async (file: File) => createHash("sha256").update(new Uint8Array(await file.arrayBuffer())).digest("hex").slice(0, 32);

// Real: the session, the relay client, the push with its wait for the reupload, the AssetClient with its queue. Fake: the socket, the fetch (the server), and the document seed.
describe("the push of a page whose server lost two large kept assets", { timeout: 60_000 }, () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
    vi.unstubAllGlobals();
  });

  it("sends both files one at a time, with no 429, and pushes only after the store holds both", async () => {
    const files = [video(1), video(2)];
    const ids = await Promise.all(files.map(idOf));
    const store = new Set<string>();
    const events: string[] = [];
    const puts: { stored: string[] }[] = [];
    let open = 0;
    let tooMany = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const id = /assets\/([0-9a-f]{32})/.exec(String(url))?.[1] ?? "";
        if (init?.method === "HEAD") return new Response(null, { status: store.has(id) ? 200 : 404 });
        if (init?.method === "POST") {
          const body = init.body as File;
          if (open > 0) {
            tooMany++;
            return new Response(JSON.stringify({ code: "too-many-uploads" }), { status: 429 });
          }
          open++;
          const stored = await idOf(body);
          await new Promise((resolve) => setTimeout(resolve, 20));
          store.add(stored);
          events.push(`stored ${stored.slice(0, 4)}`);
          open--;
          return new Response(JSON.stringify({ id: stored, ext: "mp4", type: "video/mp4", size: body.size, used: store.size * 20 * MIB, budget: 96 * MIB }), { status: 201, headers: { "Content-Type": "application/json" } });
        }
        if (init?.method === "PUT") {
          puts.push({ stored: [...store] });
          events.push("put");
          return new Response(null, { status: 204 });
        }
        return new Response('{"inConflict":false,"saveStalled":false}');
      }),
    );
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, pushIntervalMs: 50 } as never;
    await docsProfile.load?.();
    session = createSession(base, docsProfile, direct);
    const client = session.client;
    const blocks = ids.map((id, i) => ({ type: "video", props: { url: `asset:${id}`, name: `clip${i + 1}.mp4` } }));
    const result = docsProfile.parse(new TextEncoder().encode(JSON.stringify({ format: 1, schema: 1, blocks })));
    if (!result.ok) throw new Error("refused");
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 2, canWrite: true }));
    ws.serve({ type: "entry", index: 0, update: updateOf((doc) => seedDocument(docsProfile, doc, result), 7001) } satisfies ServerFrame);
    ws.serve({ type: "synced", next: 1 });
    ws.serve({ type: "role", syncer: true });
    for (const file of files) await session.assets!.upload(file, "media");
    await vi.waitFor(() => expect(puts.length).toBeGreaterThan(0));

    store.clear();
    puts.length = 0;
    events.length = 0;
    ws.serverClose(1006);
    await vi.waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(1));
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ state: 2, canWrite: true, resume: true }));
    ws2.serve({ type: "synced", next: 1 });
    ws2.serve({ type: "role", syncer: true });
    client.doc.getMap("local").set("k", "v");
    await vi.waitFor(() => expect(puts.length).toBeGreaterThan(0), { timeout: 20_000 });

    expect(tooMany).toBe(0);
    expect(puts[0]!.stored.sort()).toEqual([...ids].sort());
    expect(events.filter((event) => event !== "put")).toHaveLength(2);
    expect(events.indexOf("put")).toBe(2);
  });

  it("sends a file that the upload kept after its last try, with no reconnect, when the connection is up", async () => {
    const file = video(3);
    const id = await idOf(file);
    const store = new Set<string>();
    let down = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const wanted = /assets\/([0-9a-f]{32})/.exec(String(url))?.[1] ?? "";
        if (init?.method === "HEAD") return new Response(null, { status: store.has(wanted) ? 200 : 404 });
        if (init?.method === "POST") {
          if (down) return new Response(JSON.stringify({ code: "shutting-down" }), { status: 503 });
          store.add(id);
          return new Response(JSON.stringify({ id, ext: "mp4", type: "video/mp4", size: file.size, used: 20 * MIB, budget: 96 * MIB }), { status: 201 });
        }
        return init?.method === "PUT" ? new Response(null, { status: 204 }) : new Response('{"inConflict":false,"saveStalled":false}');
      }),
    );
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, pushIntervalMs: 50 } as never;
    await docsProfile.load?.();
    session = createSession(base, docsProfile, direct);
    const blocks = [{ type: "video", props: { url: `asset:${id}`, name: "clip3.mp4" } }];
    const result = docsProfile.parse(new TextEncoder().encode(JSON.stringify({ format: 1, schema: 1, blocks })));
    if (!result.ok) throw new Error("refused");
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 2, canWrite: true }));
    ws.serve({ type: "entry", index: 0, update: updateOf((doc) => seedDocument(docsProfile, doc, result), 7002) } satisfies ServerFrame);
    ws.serve({ type: "synced", next: 1 });
    ws.serve({ type: "role", syncer: true });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const kept = session.assets!.upload(file, "media");
      await vi.advanceTimersByTimeAsync(2000 * 61);
      expect(await kept).toMatchObject({ id });
      expect(store.size).toBe(0);
      down = false;
      await vi.advanceTimersByTimeAsync(1500);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(store.has(id)).toBe(true));
  });
});
