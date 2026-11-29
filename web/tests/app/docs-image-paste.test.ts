// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetClient, type ImageNotice } from "../../src/app/assets";
import { profile } from "../docs/support/profile";
import { open, paste, texts, types, type Opened } from "./support/paste";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const idOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex").slice(0, 32);
const PNG_ID = idOf(PNG);
const dataUrl = (bytes: Uint8Array) => `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
const tick = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A fake server for the asset routes. `refuse` makes each upload fail with this status and code. */
const FILE_ID = "d".repeat(32);

function fakeServer(options: { known?: string[]; refuse?: [number, string] | "network" } = {}) {
  const known = new Set(options.known ?? []);
  const calls: string[] = [];
  const fetchMock = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (method === "POST") {
      if (options.refuse === "network") throw new TypeError("down");
      if (options.refuse) return new Response(JSON.stringify({ code: options.refuse[1] }), { status: options.refuse[0] });
      const body = init!.body as Uint8Array | Blob;
      if (body instanceof Blob) {
        known.add(FILE_ID);
        return new Response(JSON.stringify({ id: FILE_ID, ext: "bin", type: "application/octet-stream", size: body.size }), { status: 201 });
      }
      const bytes = body;
      const id = idOf(bytes);
      known.add(id);
      return new Response(JSON.stringify({ id, ext: "png", type: "image/png", size: bytes.length }), { status: 201 });
    }
    const id = /\/assets\/([0-9a-f]{32})/.exec(url)?.[1] ?? "";
    return new Response(method === "HEAD" ? null : PNG, { status: known.has(id) ? 200 : 404, headers: { "Content-Type": "image/png" } });
  }) as unknown as typeof fetch;
  const assets = new AssetClient({ origin: "http://localhost", apiBase: "/api", fileId: "f", token: "t", fetch: fetchMock });
  return { assets, calls, known };
}

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

async function start(server: ReturnType<typeof fakeServer>, blocks: unknown[] = []) {
  const notices: ImageNotice[] = [];
  const onImageNotice = (notice: ImageNotice) => notices.push(notice);
  current = await open(JSON.stringify({ format: 1, schema: 1, blocks }), profile, { assets: server.assets, onImageNotice });
  const send = (items: Record<string, string>, files: boolean | File[] = false) => paste(current!, items, files, profile, { assets: server.assets, onImageNotice });
  return { o: current, notices, send };
}

const imageBlocks = (o: Opened) => (o.editor.document as unknown as { type: string; props: { url: string; name: string } }[]).filter((block) => block.type === "image");
const file = (bytes: Uint8Array | string, name: string, type: string) => new File([bytes as BlobPart], name, { type });

describe("images in pasted HTML", () => {
  it("drops an image with an address on another server, sends no request, and tells the user", async () => {
    const server = fakeServer();
    const { o, notices, send } = await start(server);
    send({ "text/html": '<p>text</p><img src="https://evil.example/a.png"><img src="blob:http://localhost/x"><img src="/api/file">' });
    await tick();
    expect(imageBlocks(o)).toEqual([]);
    expect(texts(o).join("|")).toContain("text");
    expect(notices).toContain("dropped-remote");
    expect(server.calls).toEqual([]);
  });

  it("uploads an image data address of one of the five types and keeps the block", async () => {
    const server = fakeServer();
    const { o, notices, send } = await start(server);
    send({ "text/html": `<p>before</p><img src="${dataUrl(PNG)}" alt="photo">` });
    await tick(60);
    expect(imageBlocks(o).map((b) => b.props.url)).toEqual([`asset:${PNG_ID}`]);
    expect(server.calls.filter((call) => call.startsWith("POST"))).toHaveLength(1);
    expect(notices).toEqual([]);
  });

  it("gives the generic notice, not the remote one, for a dropped image that is not remote", async () => {
    const server = fakeServer();
    const { notices, send } = await start(server);
    send({ "text/html": '<p>a</p><img src="blob:http://localhost/x">' });
    await tick();
    expect(notices).toContain("dropped");
    expect(notices).not.toContain("dropped-remote");
  });

  it("drops a data address that holds no image", async () => {
    const server = fakeServer();
    const { o, notices, send } = await start(server);
    send({ "text/html": `<p>a</p><img src="data:image/png;base64,${Buffer.from("<html>").toString("base64")}">` });
    await tick();
    expect(imageBlocks(o)).toEqual([]);
    expect(notices).toContain("dropped");
    expect(server.calls).toEqual([]);
  });

  it("keeps the caption of a dropped figure as a paragraph", async () => {
    const server = fakeServer();
    const { o, notices, send } = await start(server);
    send({ "text/html": '<p>before</p><figure><img src="https://evil.example/a.png"><figcaption>The caption</figcaption></figure>' });
    await tick(60);
    expect(imageBlocks(o)).toEqual([]);
    expect(texts(o)).toContain("The caption");
    expect(types(o).every((type) => type === "paragraph")).toBe(true);
    expect(notices).toContain("dropped-remote");
  });

  it("keeps an asset of this file when the server holds it, and drops one that it does not hold", async () => {
    const server = fakeServer({ known: [PNG_ID] });
    const { o, notices, send } = await start(server);
    send({ "text/html": `<img src="asset:${PNG_ID}"><img src="asset:${"e".repeat(32)}">` });
    await tick(60);
    expect(imageBlocks(o).map((b) => b.props.url)).toEqual([`asset:${PNG_ID}`]);
    expect(server.calls.filter((call) => call.startsWith("HEAD"))).toHaveLength(2);
    expect(notices).toContain("dropped");
  });

  it("keeps the asset of the internal type of BlockNote and drops it for another file", async () => {
    const html = `<div data-node-type="blockGroup"><div data-node-type="blockContainer" data-id="a"><div class="bn-block-content" data-content-type="image" data-url="asset:${PNG_ID}" data-name="x.png"></div></div></div>`;
    const known = fakeServer({ known: [PNG_ID] });
    const first = await start(known);
    first.send({ "blocknote/html": html });
    await tick(60);
    expect(imageBlocks(first.o).map((b) => b.props.url)).toEqual([`asset:${PNG_ID}`]);
    first.o.el.remove();
    const empty = fakeServer();
    const second = await start(empty);
    second.send({ "blocknote/html": html, "text/plain": "fallback" });
    await tick(60);
    expect(imageBlocks(second.o)).toEqual([]);
  });

  it("uses an image file of the clipboard when the HTML holds only an image of another server", async () => {
    const server = fakeServer();
    const { o, send } = await start(server);
    send({ "text/html": '<img src="https://web.example/p.png">' }, [file(PNG, "p.png", "image/png")]);
    await tick(80);
    expect(imageBlocks(o).map((b) => b.props.url)).toEqual([`asset:${PNG_ID}`]);
  });
});

describe("image files of the clipboard", () => {
  it("makes an image block that holds the address after the upload", async () => {
    const server = fakeServer();
    const { o, notices, send } = await start(server);
    send({}, [file(PNG, "shot.png", "image/png")]);
    await tick(80);
    expect(imageBlocks(o)).toEqual([expect.objectContaining({ props: expect.objectContaining({ url: `asset:${PNG_ID}`, name: "shot.png" }) })]);
    expect(notices).toEqual([]);
  });

  it("makes a file block for a file that is not an image, with the kind file", async () => {
    const server = fakeServer();
    const { o, notices, send } = await start(server);
    send({}, [file("%PDF-1.7", "a.pdf", "application/pdf")]);
    await tick(80);
    expect(types(o)).toContain("file");
    expect(notices).toEqual([]);
    expect(server.calls.filter((call) => call.startsWith("POST"))).toEqual([expect.stringContaining("kind=file")]);
  });

  it("makes a file block, not an image block, for a file that has an image type and other bytes", async () => {
    const server = fakeServer();
    const { o, notices, send } = await start(server);
    send({}, [file("<html>not an image</html>", "x.png", "image/png")]);
    await tick(80);
    expect(imageBlocks(o)).toEqual([]);
    expect(types(o)).toContain("file");
    expect(notices).toEqual([]);
  });

  it("makes no block for an image above the size limit, and sends nothing", async () => {
    const server = fakeServer();
    const big = new Uint8Array(server.assets.maxBytes + 1);
    big.set(PNG);
    const { o, notices, send } = await start(server);
    send({}, [file(big, "big.png", "image/png")]);
    await tick(100);
    expect(imageBlocks(o)).toEqual([]);
    expect(notices).toEqual(["image-too-large"]);
    expect(server.calls).toEqual([]);
  });

  it.each([
    [[415, "image-type"], "image-type"],
    [[413, "image-too-large"], "image-too-large"],
    [[413, "file-too-large"], "file-too-large"],
    [[403, "read-only"], "read-only"],
    [[409, "editor-mismatch"], "editor-mismatch"],
    ["network", "network"],
  ] as const)("removes the empty image block after the refusal %j and gives the notice %s", async (refuse, notice) => {
    const server = fakeServer({ refuse: refuse as never });
    const { o, notices, send } = await start(server, [{ type: "paragraph", content: [{ type: "text", text: "keep" }] }]);
    send({}, [file(PNG, "p.png", "image/png")]);
    await tick(100);
    expect(imageBlocks(o)).toEqual([]);
    expect(texts(o).join("|")).toContain("keep");
    expect(notices).toEqual([notice]);
  });
});

describe("a failed upload in a document with one block", () => {
  it("leaves an empty paragraph and not an empty image block", async () => {
    const server = fakeServer({ refuse: [415, "image-type"] });
    const { o, notices, send } = await start(server);
    send({}, [file(PNG, "p.png", "image/png")]);
    await tick(100);
    expect(types(o)).toEqual(["paragraph"]);
    expect(notices).toEqual(["image-type"]);
  });
});

describe("the upload function of the editor", () => {
  it("removes the empty block of the file panel when the upload fails, and keeps a block that holds an address", async () => {
    const server = fakeServer({ refuse: [415, "image-type"] });
    const { o, notices } = await start(server, [{ type: "image" }, { type: "image", props: { url: `asset:${PNG_ID}` } }]);
    const [empty, full] = o.editor.document as unknown as { id: string }[];
    const upload = (o.editor as unknown as { uploadFile(file: File, id: string): Promise<unknown> }).uploadFile;
    await expect(upload.call(o.editor, file(PNG, "p.png", "image/png"), empty!.id)).rejects.toBeDefined();
    await expect(upload.call(o.editor, file(PNG, "p.png", "image/png"), full!.id)).rejects.toBeDefined();
    expect(imageBlocks(o).map((b) => b.props.url)).toEqual([`asset:${PNG_ID}`]);
    expect(notices).toEqual(["image-type", "image-type"]);
  });

  it("gives the props of the block after a success", async () => {
    const server = fakeServer();
    const { o } = await start(server);
    const upload = (o.editor as unknown as { uploadFile(file: File, id?: string): Promise<{ props: object }> }).uploadFile;
    expect(await upload.call(o.editor, file(PNG, "name.png", "image/png"))).toEqual({ props: { url: `asset:${PNG_ID}`, name: "name.png" } });
  });
});

describe("the editor options", () => {
  it("shows an address that is not an asset as the missing image, and requests nothing", async () => {
    const server = fakeServer();
    const { o } = await start(server);
    const resolve = (o.editor as unknown as { resolveFileUrl(url: string): Promise<string> }).resolveFileUrl;
    const MISSING = await resolve("https://evil.example/a.png");
    expect(MISSING.startsWith("data:image/svg+xml,")).toBe(true);
    expect(await resolve("")).toBe(MISSING);
    expect(await resolve("blob:http://localhost/x")).toBe(MISSING);
    expect(server.calls).toEqual([]);
    vi.restoreAllMocks();
  });
});
