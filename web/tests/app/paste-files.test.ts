// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetClient, type ImageNotice } from "../../src/app/assets";
import { takeFileDrop } from "../../src/app/images";
import { createPlacer } from "../../src/app/pasteHandler";
import { PasteLimitError, brokenInSaved } from "../../src/app/pasteLimits";
import { profile } from "../docs/support/profile";
import { open, paste, types, type Opened } from "./support/paste";

const tick = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);

/** A fake server. The POST numbers in `refuse` get 413. A POST of a Blob (kind media or file) gets the `bin` class. */
function server(refuse: number[] = []) {
  let posts = 0;
  const fetchMock = (async (_url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "POST") {
      posts++;
      if (refuse.includes(posts)) return new Response(JSON.stringify({ code: "file-too-large" }), { status: 413 });
      const id = posts.toString(16).padStart(32, "0");
      return new Response(JSON.stringify({ id, ext: "bin", type: "application/octet-stream", size: 3, used: 3, budget: 1 << 30 }), { status: 201 });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return new AssetClient({ origin: "http://localhost", apiBase: "/api", fileId: "f", token: "t", fetch: fetchMock, sleep: async () => undefined });
}

const pdf = (n: string) => new File(["%PDF-1.7 " + n], n, { type: "application/pdf" });
const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text, styles: {} }] });
const fileBlock = (i: number) => ({ type: "file", props: { url: `asset:${i.toString(16).padStart(32, "a")}`, name: `f${i}` } });
const documentOf = (blocks: unknown[], schema = 1) => JSON.stringify({ format: 1, schema, blocks });

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

async function start(assets: AssetClient, blocks: unknown[]) {
  const notices: ImageNotice[] = [];
  const onImageNotice = (notice: ImageNotice) => notices.push(notice);
  const o = (current = await open(documentOf(blocks), profile, { assets, onImageNotice }));
  const send = (files: File[]) => paste(o, {}, files, profile, { assets, onImageNotice });
  return { o, notices, send };
}

const count = (o: Opened, type: string) => types(o).filter((t) => t === type).length;

describe("a paste of several files when one upload fails", () => {
  it("puts the next files in after the failed one, and tells about the failed file only", async () => {
    const { o, notices, send } = await start(server([1]), [paragraph("a"), paragraph("b")]);
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...a: unknown[]) => errors.push(a);
    send([pdf("1.pdf"), pdf("2.pdf"), pdf("3.pdf")]);
    await tick(300);
    console.error = log;
    expect(count(o, "file")).toBe(2);
    expect(notices).toEqual(["file-too-large"]);
    expect(errors).toEqual([]);
  });

  it("does the same when the failed file is the middle one, and keeps the order of the others", async () => {
    const { o, send } = await start(server([2]), [paragraph("a")]);
    send([pdf("1.pdf"), pdf("2.pdf"), pdf("3.pdf")]);
    await tick(300);
    const names = (o.editor.document as unknown as { type: string; props: { name?: string } }[]).filter((b) => b.type === "file").map((b) => b.props.name);
    expect(names).toEqual(["1.pdf", "3.pdf"]);
  });

  it("does the same for image files, which the docs profile sends through the same path", async () => {
    const { o, notices, send } = await start(server([1]), [paragraph("a"), paragraph("b")]);
    const image = (name: string) => new File([PNG as BlobPart], name, { type: "image/png" });
    send([image("1.png"), image("2.png"), image("3.png")]);
    await tick(300);
    expect(count(o, "image")).toBe(2);
    expect(notices).toEqual(["file-too-large"]);
  });

  it("makes an image block of PNG bytes whose file type is empty", async () => {
    const { o, send } = await start(server(), [paragraph("a")]);
    send([new File([PNG as BlobPart], "noext", { type: "" })]);
    await tick(300);
    expect(count(o, "image")).toBe(1);
    expect(count(o, "file")).toBe(0);
  });

  it("puts the next files where the first file was, when the first file replaced an empty paragraph and failed", async () => {
    const { o, send } = await start(server([1]), [paragraph("a"), { type: "paragraph", content: [] }, paragraph("z")]);
    const editor = o.editor as unknown as { document: { id: string }[]; setTextCursorPosition(id: string): void };
    editor.setTextCursorPosition(editor.document[1]!.id);
    const log = console.error;
    console.error = () => undefined;
    send([pdf("1.pdf"), pdf("2.pdf"), pdf("3.pdf")]);
    await tick(300);
    console.error = log;
    expect(types(o)).toEqual(["paragraph", "file", "file", "paragraph"]);
    const names = (o.editor.document as unknown as { props: { name?: string } }[]).map((b) => b.props.name);
    expect(names.slice(1, 3)).toEqual(["2.pdf", "3.pdf"]);
  });

  it("keeps an empty heading and puts the first file after it", async () => {
    const { o, send } = await start(server(), [{ type: "heading", props: { level: 2 }, content: [] }]);
    send([pdf("1.pdf")]);
    await tick(300);
    expect(types(o).slice(0, 2)).toEqual(["heading", "file"]);
  });
});

describe("the limit of the media blocks in a paste and a drop", () => {
  const existing = Array.from({ length: 199 }, (_, i) => fileBlock(i));
  const holds = (o: Opened) => brokenInSaved(o.editor.document as never, profile.features, profile.limits, () => false);

  it("refuses a drop that would pass 200 media blocks, and makes no block", async () => {
    const assets = server();
    const { o } = await start(assets, [paragraph("a"), ...existing]);
    const refused: string[] = [];
    const event = { dataTransfer: { types: ["Files"], files: [pdf("1.pdf"), pdf("2.pdf"), pdf("3.pdf")] } as unknown as DataTransfer, clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} };
    const placer = createPlacer(profile);
    takeFileDrop(event, o.editor as never, assets, () => undefined, () => undefined, (blocks) => {
      try {
        placer.checkLimits(o.editor as never, blocks);
        return true;
      } catch (error) {
        if (!(error instanceof PasteLimitError)) throw error;
        refused.push("refused");
        return false;
      }
    });
    await tick(300);
    expect(count(o, "file")).toBe(199);
    expect(refused).toEqual(["refused"]);
  });

  it("refuses a paste of three files that the browser calls images and the bytes call files", async () => {
    const assets = server();
    const { o, send } = await start(assets, [paragraph("a"), ...existing]);
    send([1, 2, 3].map((i) => new File(["%PDF-1.7 " + i], `${i}.png`, { type: "image/png" })));
    await tick(300);
    expect(count(o, "file")).toBe(199);
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(holds(o)).toBeNull();
  });

  it("accepts a paste that reaches exactly 200 media blocks", async () => {
    const { o, send } = await start(server(), [paragraph("a"), ...existing]);
    send([pdf("1.pdf")]);
    await tick(300);
    expect(count(o, "file")).toBe(200);
    expect(holds(o)).toBeNull();
  });
});

describe("a second paste while the files of a first paste still wait", () => {
  const existing = Array.from({ length: 196 }, (_, i) => fileBlock(i));

  it("counts the blocks of the files that wait, so the document never holds more than 200 media blocks", async () => {
    let posts = 0;
    let openFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (openFirst = resolve));
    const fetchMock = (async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "POST") return new Response(null, { status: 404 });
      posts++;
      if (posts === 1) await gate;
      const id = posts.toString(16).padStart(32, "0");
      return new Response(JSON.stringify({ id, ext: "bin", type: "application/octet-stream", size: 3, used: 3, budget: 1 << 30 }), { status: 201 });
    }) as unknown as typeof fetch;
    const assets = new AssetClient({ origin: "http://localhost", apiBase: "/api", fileId: "f", token: "t", fetch: fetchMock, sleep: async () => undefined });
    const { o, send } = await start(assets, [paragraph("a"), ...existing]);
    send([1, 2, 3, 4].map((i) => pdf(`a${i}.pdf`)));
    await tick(150);
    send([1, 2, 3].map((i) => pdf(`b${i}.pdf`)));
    await tick(150);
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(count(o, "file")).toBe(197);
    openFirst();
    await tick(400);
    expect(count(o, "file")).toBe(200);
    expect(brokenInSaved(o.editor.document as never, profile.features, profile.limits, () => false)).toBeNull();
    expect(posts).toBe(4);
  });

  it("lets a later paste in when the files of the first paste failed", async () => {
    const { o, send } = await start(server([1, 2, 3, 4]), [paragraph("a"), ...existing]);
    const log = console.error;
    console.error = () => undefined;
    send([1, 2, 3, 4].map((i) => pdf(`a${i}.pdf`)));
    await tick(300);
    send([1, 2, 3, 4].map((i) => pdf(`b${i}.pdf`)));
    await tick(300);
    console.error = log;
    expect(count(o, "file")).toBe(200);
    expect(o.onNotice).not.toHaveBeenCalledWith("refused");
  });
});

describe("a drop with no file in the list", () => {
  it("takes the drop and shows no notice", async () => {
    const assets = server();
    const { o } = await start(assets, [paragraph("a")]);
    const notices: string[] = [];
    const event = { dataTransfer: { types: ["Files"], files: [] } as unknown as DataTransfer, clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} };
    const moveCursor = vi.fn();
    expect(takeFileDrop(event, o.editor as never, assets, (n) => notices.push(n), moveCursor)).toBe(true);
    expect(notices).toEqual([]);
    expect(moveCursor).not.toHaveBeenCalled();
  });
});
