// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { AssetClient, MISSING_IMAGE } from "../../src/app/assets";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { redrawImages } from "../../src/app/images";
import { seedDocument } from "../../src/app/model";
import { REUPLOAD_CONCURRENCY, assetIdsOf, createReuploader } from "../../src/app/reupload";
import { installDomPolyfills } from "../markdown/support/dom";
import { tick } from "../markdown/support/editor";
import { bytesOf, documentText, profile } from "../docs/support/profile";

installDomPolyfills();

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A PNG header with 16 bytes after it. The fake server uses these 16 bytes as the identifier. */
const png = (n: number) => new Uint8Array([...SIGNATURE, ...Array.from({ length: 16 }, (_, i) => (i === 15 ? n : 0))]);
const idOf = (n: number) => Array.from(png(n).slice(8), (b) => b.toString(16).padStart(2, "0")).join("");
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface Fake {
  fetch: typeof fetch;
  heads: string[];
  posts: Uint8Array[];
  inFlight: { now: number; max: number };
  /** The status for `HEAD` by id; a missing id gives 200. "network" throws. */
  head: Map<string, number | "network">;
  postStatus: number;
  gate: Promise<void> | null;
}

function fake(): Fake {
  const state: Fake = {
    heads: [],
    posts: [],
    inFlight: { now: 0, max: 0 },
    head: new Map(),
    postStatus: 201,
    gate: null,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "HEAD") {
        const id = /assets\/([0-9a-f]{32})/.exec(url)![1]!;
        state.heads.push(id);
        state.inFlight.now++;
        state.inFlight.max = Math.max(state.inFlight.max, state.inFlight.now);
        try {
          await state.gate;
          await tick(1);
        } finally {
          state.inFlight.now--;
        }
        const answer = state.head.get(id) ?? 200;
        if (answer === "network") throw new TypeError("offline");
        return new Response(null, { status: answer });
      }
      const body = init!.body as Uint8Array | Blob;
      const bytes = body instanceof Uint8Array ? body : new Uint8Array(await body.arrayBuffer());
      state.posts.push(bytes);
      if (state.postStatus !== 201) return json(state.postStatus, { code: "x" });
      return json(201, { id: Array.from(bytes.slice(8, 24), (b) => b.toString(16).padStart(2, "0")).join(""), ext: "png", type: "image/png", size: bytes.length });
    }) as typeof fetch,
  };
  return state;
}

const clientOf = (f: Fake, extra: Partial<ConstructorParameters<typeof AssetClient>[0]> = {}) =>
  new AssetClient({ origin: "http://localhost:8090", apiBase: "/api", fileId: "f", token: "t", fetch: f.fetch, ...extra });

const imageDoc = (ids: string[], nested = false): Y.Doc => {
  const doc = new Y.Doc();
  const images = ids.map((id) => ({ type: "image", props: { url: `asset:${id}`, name: "a.png" } }));
  const blocks = nested ? [{ type: "paragraph", content: [{ type: "text", text: "x" }], children: images }] : images;
  const result = profile.parse(bytesOf(documentText(blocks)));
  if (!result.ok) throw new Error(result.error.message);
  seedDocument(profile, doc, result);
  return doc;
};

describe("the bytes that the page keeps", () => {
  it("keeps an upload with success, by id, and nothing after a refusal", async () => {
    const f = fake();
    const c = clientOf(f);
    f.postStatus = 413;
    await expect(c.upload(new Blob([png(1) as BlobPart]))).rejects.toBeDefined();
    expect(c.keptIds()).toEqual([]);
    f.postStatus = 201;
    await c.upload(new Blob([png(1) as BlobPart]));
    expect(c.keptIds()).toEqual([idOf(1)]);
  });

  it("drops the oldest entries first when the sum passes the bound", async () => {
    const f = fake();
    const c = clientOf(f, { keptBytes: 24 * 2 });
    for (const n of [1, 2, 3]) await c.upload(new Blob([png(n) as BlobPart]));
    expect(c.keptIds()).toEqual([idOf(2), idOf(3)]);
  });

  it("makes an id that comes again the newest entry", async () => {
    const f = fake();
    const c = clientOf(f, { keptBytes: 24 * 2 });
    for (const n of [1, 2, 1, 3]) await c.upload(new Blob([png(n) as BlobPart]));
    expect(c.keptIds()).toEqual([idOf(1), idOf(3)]);
  });

  it("does not keep one entry above the bound, and it keeps the older entries", async () => {
    const f = fake();
    const c = clientOf(f, { keptBytes: 30 });
    await c.upload(new Blob([png(1) as BlobPart]));
    await c.upload(new Blob([new Uint8Array([...png(9), ...new Array<number>(20).fill(0)]) as BlobPart]));
    expect(c.keptIds()).toEqual([idOf(1)]);
    const small = clientOf(fake(), { keptBytes: 20 });
    await small.upload(new Blob([png(1) as BlobPart]));
    expect(small.keptIds()).toEqual([]);
  });

  it("keeps nothing after dispose", async () => {
    const f = fake();
    const c = clientOf(f);
    await c.upload(new Blob([png(1) as BlobPart]));
    c.dispose();
    expect(c.keptIds()).toEqual([]);
    expect(await c.reupload(idOf(1))).toBe(false);
  });

  it("calls the listeners only after a second upload with success", async () => {
    const f = fake();
    const c = clientOf(f);
    await c.upload(new Blob([png(1) as BlobPart]));
    const seen: string[] = [];
    const off = c.onRestored((id) => seen.push(id));
    f.postStatus = 500;
    expect(await c.reupload(idOf(1))).toBe(false);
    expect(await c.reupload(idOf(2))).toBe(false);
    expect(seen).toEqual([]);
    f.postStatus = 201;
    expect(await c.reupload(idOf(1))).toBe(true);
    expect(seen).toEqual([idOf(1)]);
    off();
    await c.reupload(idOf(1));
    expect(seen).toHaveLength(1);
  });
});

describe("the walk of the document", () => {
  it("finds the asset addresses of image blocks at each depth", () => {
    expect(assetIdsOf(imageDoc([idOf(1), idOf(2)]))).toEqual(new Set([idOf(1), idOf(2)]));
    expect(assetIdsOf(imageDoc([idOf(3)], true))).toEqual(new Set([idOf(3)]));
  });

  it("finds nothing in a document with no image", () => {
    const doc = new Y.Doc();
    const result = profile.parse(bytesOf(documentText([{ type: "paragraph", content: [{ type: "text", text: "asset:" + idOf(1) }] }])));
    if (!result.ok) throw new Error("refused");
    seedDocument(profile, doc, result);
    expect(assetIdsOf(doc).size).toBe(0);
    expect(assetIdsOf(new Y.Doc()).size).toBe(0);
  });
});

describe("the second upload", () => {
  async function setup(ids: number[], documentIds = ids, canWrite = true) {
    const f = fake();
    const c = clientOf(f);
    for (const n of ids) await c.upload(new Blob([png(n) as BlobPart]));
    f.posts.length = 0;
    const doc = imageDoc(documentIds.map(idOf));
    const reuploader = createReuploader({ assets: c, getDoc: () => doc, canWrite: () => canWrite });
    return { f, c, reuploader };
  }

  it("sends the bytes after a 404 and does nothing after a 200", async () => {
    const { f, reuploader } = await setup([1, 2]);
    f.head.set(idOf(1), 404);
    await reuploader.run();
    expect(f.heads.sort()).toEqual([idOf(1), idOf(2)].sort());
    expect(f.posts.map((p) => [...p])).toEqual([[...png(1)]]);
  });

  it.each([500, 503, 401, 403, 429, "network"] as const)("does nothing after %s", async (answer) => {
    const { f, reuploader } = await setup([1]);
    f.head.set(idOf(1), answer);
    await reuploader.run();
    expect(f.heads).toHaveLength(1);
    expect(f.posts).toHaveLength(0);
  });

  it("sends no request for an id that the document no longer names", async () => {
    const { f, reuploader } = await setup([1, 2], [2]);
    f.head.set(idOf(1), 404);
    f.head.set(idOf(2), 404);
    await reuploader.run();
    expect(f.heads).toEqual([idOf(2)]);
    expect(f.posts.map((p) => [...p])).toEqual([[...png(2)]]);
  });

  it("keeps at most 4 requests open", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => i + 1);
    const { f, reuploader } = await setup(ids);
    await reuploader.run();
    expect(f.heads).toHaveLength(11);
    expect(f.inFlight.max).toBe(REUPLOAD_CONCURRENCY);
    expect(REUPLOAD_CONCURRENCY).toBe(4);
  });

  it("does not run two times at once, and it runs one more time after a call during a run", async () => {
    const { f, reuploader } = await setup([1]);
    let release!: () => void;
    f.gate = new Promise((resolve) => (release = resolve));
    const first = reuploader.run();
    const second = reuploader.run();
    expect(second).toBe(first);
    await tick(5);
    release();
    f.gate = null;
    await first;
    expect(f.inFlight.max).toBe(1);
    expect(f.heads).toHaveLength(2);
  });

  it("does nothing for a read-only session", async () => {
    const { f, reuploader } = await setup([1], [1], false);
    f.head.set(idOf(1), 404);
    await reuploader.run();
    expect(f.heads).toHaveLength(0);
    expect(f.posts).toHaveLength(0);
  });

  it("sends no request when it keeps no bytes", async () => {
    const f = fake();
    const reuploader = createReuploader({ assets: clientOf(f), getDoc: () => imageDoc([idOf(1)]), canWrite: () => true });
    await reuploader.run();
    expect(f.heads).toHaveLength(0);
  });

  it.each([413, 415, 409, 401, 500])("tries again at the next run after a failed upload with %i, and shows no error", async (status) => {
    const { f, c, reuploader } = await setup([1]);
    const seen: string[] = [];
    c.onRestored((id) => seen.push(id));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    f.head.set(idOf(1), 404);
    f.postStatus = status;
    await reuploader.run();
    expect(seen).toEqual([]);
    f.postStatus = 201;
    await reuploader.run();
    expect(seen).toEqual([idOf(1)]);
    expect(f.posts).toHaveLength(2);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("the redraw of an image", () => {
  const created: string[] = [];
  const mounted: HTMLElement[] = [];
  beforeEach(() => {
    URL.createObjectURL = () => {
      const address = `blob:test/${created.length}`;
      created.push(address);
      return address;
    };
  });
  afterEach(() => {
    for (const el of mounted.splice(0)) el.remove();
    created.length = 0;
  });

  it("shows the image again after the server holds the asset again, with no new block", async () => {
    let held = false;
    const fetchImpl = (async () => (held ? new Response(png(1) as BodyInit, { status: 200, headers: { "Content-Type": "image/png" } }) : new Response("", { status: 404 }))) as typeof fetch;
    const assets = new AssetClient({ origin: "http://localhost:8090", apiBase: "/api", fileId: "f", token: "t", fetch: fetchImpl });
    const doc = imageDoc([idOf(1)]);
    const editor = createCollabEditor(profile, doc, new Awareness(doc), { id: "u", name: "U" }, "en", undefined, undefined, { assets });
    const el = document.createElement("div");
    document.body.appendChild(el);
    mounted.push(el);
    editor.mount(el);
    await vi.waitFor(() => expect(el.querySelector("img")?.getAttribute("src")).toBe(MISSING_IMAGE));
    const picture = el.querySelector("img")!;
    expect(picture.getAttribute("data-missing")).toBe("true");
    held = true;
    redrawImages(editor as never, idOf(1), (url) => assets.resolve(url));
    await vi.waitFor(() => expect(picture.getAttribute("src")).toBe("blob:test/0"));
    await vi.waitFor(() => expect(picture.hasAttribute("data-missing")).toBe(false));
    expect(el.querySelectorAll("img")).toHaveLength(1);
    editor.unmount();
  });

  it("leaves an image of another id, and an image that shows a picture", async () => {
    const resolve = vi.fn(async () => "blob:x");
    const fetchImpl = (async () => new Response("", { status: 404 })) as typeof fetch;
    const assets = new AssetClient({ origin: "http://localhost:8090", apiBase: "/api", fileId: "f", token: "t", fetch: fetchImpl });
    const doc = imageDoc([idOf(1)]);
    const editor = createCollabEditor(profile, doc, new Awareness(doc), { id: "u", name: "U" }, "en", undefined, undefined, { assets });
    const el = document.createElement("div");
    document.body.appendChild(el);
    mounted.push(el);
    editor.mount(el);
    await vi.waitFor(() => expect(el.querySelector("img")?.getAttribute("src")).toBe(MISSING_IMAGE));
    redrawImages(editor as never, idOf(2), resolve);
    el.querySelector("img")!.setAttribute("src", "blob:shown");
    redrawImages(editor as never, idOf(1), resolve);
    await tick(10);
    expect(resolve).not.toHaveBeenCalled();
    editor.unmount();
  });
});
