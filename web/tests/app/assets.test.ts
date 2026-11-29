// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetClient, BLOB_TYPES, ImageUploadError, MISSING_IMAGE, assetIdOf, noticeOfAnswer, sniffImageType } from "../../src/app/assets";
import { bytesOfDataUrl, cleanCopiedHtml, refuseFileDrop, resolveImageBlocks } from "../../src/app/images";

const ID = "0123456789abcdef0123456789abcdef";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

function client(fetchImpl: typeof fetch, maxBytes?: number) {
  return new AssetClient({ origin: "http://localhost:8090", apiBase: "/api", fileId: "f 1", token: "tok", fetch: fetchImpl, maxBytes });
}

afterEach(() => vi.restoreAllMocks());

describe("the image type of the first bytes", () => {
  it("knows the five types and nothing else", () => {
    expect(sniffImageType(PNG)).toBe("image/png");
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageType(new TextEncoder().encode("GIF89a...."))).toBe("image/gif");
    expect(sniffImageType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImageType(new TextEncoder().encode('﻿<?xml version="1.0"?>\n<!-- c -->\n<!DOCTYPE svg>\n<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe("image/svg+xml");
    expect(sniffImageType(new TextEncoder().encode("<svg:svg xmlns:svg='x'/>"))).toBe("image/svg+xml");
    expect(sniffImageType(new TextEncoder().encode("<html><svg/></html>"))).toBeNull();
    expect(sniffImageType(new TextEncoder().encode("%PDF-1.7"))).toBeNull();
    expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(sniffImageType(new Uint8Array())).toBeNull();
  });
});

describe("the address rule", () => {
  it("accepts asset: and 32 lower-case hexadecimal characters only", () => {
    expect(assetIdOf(`asset:${ID}`)).toBe(ID);
    for (const bad of ["", `asset:${ID.toUpperCase()}`, `asset:${ID}0`, `asset:${ID.slice(1)}`, `ASSET:${ID}`, `https://x.example/${ID}`, `asset:${ID}?x`, ` asset:${ID}`, 5, undefined]) expect(assetIdOf(bad)).toBeNull();
  });
});

describe("the notice for each answer of the asset routes", () => {
  it.each([
    [415, "image-type", "image-type"],
    [413, "image-too-large", "image-too-large"],
    [413, "file-too-large", "file-too-large"],
    [413, undefined, "file-too-large"],
    [403, "read-only", "read-only"],
    [409, "editor-mismatch", "editor-mismatch"],
    [401, undefined, "session"],
    [500, undefined, "failed"],
    [422, "docs-invalid", "failed"],
    [502, undefined, "failed"],
  ] as const)("%i %s gives %s", (status, code, notice) => {
    expect(noticeOfAnswer(status, code)).toBe(notice);
  });
});

describe("the upload", () => {
  it("posts the bytes with the bearer token and the room, and returns the identifier", async () => {
    const fetchMock = vi.fn(async () => json(201, { id: ID, ext: "png", type: "image/png", size: PNG.length }));
    const asset = await client(fetchMock as never).upload(new Blob([PNG as BlobPart]));
    expect(asset.id).toBe(ID);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:8090/api/assets?room=f%201&kind=image");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer tok");
  });

  it("checks the type and the size before it sends anything", async () => {
    const fetchMock = vi.fn();
    const c = client(fetchMock as never, 10);
    await expect(c.upload(new Blob(["not an image"]))).rejects.toMatchObject({ notice: "image-too-large" });
    await expect(client(fetchMock as never).upload(new Blob(["not an image"]))).rejects.toMatchObject({ notice: "image-type" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [415, { code: "image-type" }, "image-type"],
    [413, { code: "image-too-large" }, "image-too-large"],
    [413, { code: "file-too-large" }, "file-too-large"],
    [403, { code: "read-only" }, "read-only"],
    [409, { code: "editor-mismatch" }, "editor-mismatch"],
    [500, {}, "failed"],
  ])("maps the answer %i %j to %s", async (status, body, notice) => {
    const fetchMock = vi.fn(async () => json(status, body));
    await expect(client(fetchMock as never).upload(new Blob([PNG as BlobPart]))).rejects.toMatchObject({ notice });
  });

  it("maps a network error to the notice network, and an answer with no identifier to failed", async () => {
    await expect(client((async () => Promise.reject(new TypeError("down"))) as never).upload(new Blob([PNG as BlobPart]))).rejects.toMatchObject({ notice: "network" });
    await expect(client((async () => json(201, { id: "../x" })) as never).upload(new Blob([PNG as BlobPart]))).rejects.toBeInstanceOf(ImageUploadError);
  });
});

describe("the bytes for an export", () => {
  const answer = (bytes: Uint8Array, type: string, status = 200) => new Response(bytes as BodyInit, { status, headers: { "Content-Type": type } });

  it("gives the bytes and the type with the bearer token, and makes no object address", async () => {
    const create = vi.spyOn(URL, "createObjectURL");
    const fetchMock = vi.fn(async () => answer(PNG, "image/png"));
    const found = await client(fetchMock as never).bytes(`asset:${ID}`);
    expect(found?.type).toBe("image/png");
    expect([...found!.bytes]).toEqual([...PNG]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`http://localhost:8090/api/assets/${ID}?room=f%201`);
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer tok");
    expect(create).not.toHaveBeenCalled();
  });

  it("gives null for a foreign address, a missing asset, a wrong type, bytes of another type, and a stopped client", async () => {
    const fetchMock = vi.fn(async () => answer(PNG, "image/png"));
    const c = client(fetchMock as never);
    expect(await c.bytes("https://other.example/a.png")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await client((async () => answer(PNG, "image/png", 404)) as never).bytes(`asset:${ID}`)).toBeNull();
    expect(await client((async () => answer(PNG, "text/html")) as never).bytes(`asset:${ID}`)).toBeNull();
    expect(await client((async () => answer(new TextEncoder().encode("<svg/>"), "image/png")) as never).bytes(`asset:${ID}`)).toBeNull();
    expect(await client((async () => Promise.reject(new Error("down"))) as never).bytes(`asset:${ID}`)).toBeNull();
    c.dispose();
    expect(await c.bytes(`asset:${ID}`)).toBeNull();
  });
});

describe("the display", () => {
  const png = () => new Response(PNG as BodyInit, { status: 200, headers: { "Content-Type": "image/png" } });

  it("gives the missing image for each address that is not asset:<id>, and sends no request", async () => {
    const fetchMock = vi.fn();
    const c = client(fetchMock as never);
    for (const url of ["", "https://other.example/a.png", "http://localhost:8090/api/file", `asset:${ID.toUpperCase()}`, "data:image/png;base64,AAAA", "blob:http://localhost/x"]) {
      expect(await c.resolve(url)).toBe(MISSING_IMAGE);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches with the bearer token, makes one object address for each id, and revokes it", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:http://localhost/${Math.random()}`);
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const fetchMock = vi.fn(async () => png());
    const c = client(fetchMock as never);
    const [a, b] = await Promise.all([c.resolve(`asset:${ID}`), c.resolve(`asset:${ID}`)]);
    const again = await c.resolve(`asset:${ID}`);
    expect(a).toBe(b);
    expect(again).toBe(a);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`http://localhost:8090/api/assets/${ID}?room=f%201`);
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer tok");
    expect(c.idOfAddress(a)).toBe(ID);
    c.dispose();
    expect(revoke).toHaveBeenCalledWith(a);
    expect(c.idOfAddress(a)).toBeNull();
    expect(await c.resolve(`asset:${ID}`)).toBe(MISSING_IMAGE);
  });

  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><rect width="1" height="1"/></svg>';
  const GIF = new Uint8Array([...new TextEncoder().encode("GIF89a"), 1, 0, 1, 0, 0, 0, 0]);
  const answer = (bytes: Uint8Array | string, type: string) => new Response(bytes as BodyInit, { status: 200, headers: { "Content-Type": type } });

  it("shows the missing image for an SVG asset and makes no address for it", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:never");
    const c = client((async () => answer(SVG, "Image/SVG+XML; charset=utf-8")) as never);
    expect(await c.resolve(`asset:${ID}`)).toBe(MISSING_IMAGE);
    expect(create).not.toHaveBeenCalled();
    expect(c.idOfAddress(MISSING_IMAGE)).toBeNull();
  });

  it("makes an object address with a type from the fixed table, and not with the header value", async () => {
    expect(BLOB_TYPES).toEqual({ "image/png": "image/png", "image/jpeg": "image/jpeg", "image/gif": "image/gif", "image/webp": "image/webp" });
    const types: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => (types.push((blob as Blob).type), `blob:http://localhost/${types.length}`));
    await client((async () => answer(PNG, "IMAGE/PNG; charset=utf-8")) as never).resolve(`asset:${ID}`);
    await client((async () => answer(GIF, "image/gif;x=y")) as never).resolve(`asset:${ID}`);
    expect(types).toEqual(["image/png", "image/gif"]);
  });

  it("gives the missing image when the header type is not in the table or the bytes do not match the type", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:never");
    for (const [bytes, type] of [
      [PNG, "text/html"],
      [PNG, "image/x-icon"],
      [PNG, "image/svg+xml"],
      [PNG, ""],
      [new TextEncoder().encode("<html><script>alert(1)</script></html>"), "image/png"],
      [new TextEncoder().encode(SVG), "image/png"],
      [GIF, "image/png"],
    ] as const) {
      expect(await client((async () => answer(bytes as Uint8Array, type)) as never).resolve(`asset:${ID}`), type).toBe(MISSING_IMAGE);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("revokes only the object addresses at dispose", async () => {
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:http://localhost/p");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const other = "f".repeat(32);
    const c = client((async (url: string) => (url.includes(other) ? answer(SVG, "image/svg+xml") : answer(PNG, "image/png"))) as never);
    await c.resolve(`asset:${ID}`);
    await c.resolve(`asset:${other}`);
    c.dispose();
    expect(revoke.mock.calls).toEqual([["blob:http://localhost/p"]]);
  });

  it("gives the missing image for a 404, a network error, and a type that is not an image", async () => {
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:x");
    expect(await client((async () => json(404, { code: "not-found" })) as never).resolve(`asset:${ID}`)).toBe(MISSING_IMAGE);
    expect(await client((async () => Promise.reject(new TypeError("down"))) as never).resolve(`asset:${ID}`)).toBe(MISSING_IMAGE);
    expect(await client((async () => new Response("<html>", { headers: { "Content-Type": "text/html" } })) as never).resolve(`asset:${ID}`)).toBe(MISSING_IMAGE);
  });

  it("does not cache a failure", async () => {
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:ok");
    const fetchMock = vi.fn().mockResolvedValueOnce(json(404, { code: "not-found" })).mockResolvedValue(png());
    const c = client(fetchMock as never);
    expect(await c.resolve(`asset:${ID}`)).toBe(MISSING_IMAGE);
    expect(await c.resolve(`asset:${ID}`)).toBe("blob:ok");
  });

  it("answers true for `has` only on a 200", async () => {
    const heads = [200, 404, 500];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe("HEAD");
      return new Response(null, { status: heads.shift()! });
    });
    const c = client(fetchMock as never);
    expect(await c.has(ID)).toBe(true);
    expect(await c.has(ID)).toBe(false);
    expect(await c.has(ID)).toBe(false);
    expect(await c.has("not an id")).toBe(false);
  });
});

describe("the images of a paste", () => {
  it("reads an image data address within the size limit", () => {
    const b64 = btoa(String.fromCharCode(...PNG));
    expect([...(bytesOfDataUrl(`data:image/png;base64,${b64}`, 100) ?? [])]).toEqual([...PNG]);
    expect(bytesOfDataUrl(`data:image/png;base64,${b64}`, 5)).toBeNull();
    expect(bytesOfDataUrl("data:image/png,plain", 100)).toBeNull();
    expect(bytesOfDataUrl("https://x.example/a.png", 100)).toBeNull();
    expect(bytesOfDataUrl("data:image/png;base64,@@@", 100)).toBeNull();
  });

  it("keeps an asset of this file, uploads a data image, and drops each other address with its block", async () => {
    const upload = vi.fn(async () => ({ id: ID, ext: "png", type: "image/png", size: 1 }));
    const has = vi.fn(async (id: string) => id === ID);
    const assets = { upload, has, maxBytes: 100 } as unknown as AssetClient;
    const other = "f".repeat(32);
    const blocks = [
      { type: "image", props: { url: `asset:${ID}` } },
      { type: "image", props: { url: `asset:${other}` } },
      { type: "image", props: { url: "https://evil.example/a.png" } },
      { type: "image", props: { url: "blob:http://localhost/1" } },
      { type: "image", props: { url: `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}` } },
      { type: "image", props: { url: `data:image/png;base64,${btoa("not an image at all")}` } },
      { type: "paragraph", children: [{ type: "image", props: { url: "https://evil.example/b.png" } }, { type: "paragraph" }] },
    ];
    const out = await resolveImageBlocks(blocks, assets);
    expect(out.dropped).toBe(true);
    expect(out.blocks.map((b) => (b.type === "image" ? b.props!["url"] : b.type))).toEqual([`asset:${ID}`, `asset:${ID}`, "paragraph"]);
    expect(out.blocks[2]!.children!.map((b) => b.type)).toEqual(["paragraph"]);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("drops every image when the page has no asset client", async () => {
    const out = await resolveImageBlocks([{ type: "image", props: { url: `asset:${ID}` } }], undefined);
    expect(out).toEqual({ blocks: [], dropped: true, svg: false, remote: false });
  });

  it("drops an image with an SVG data address, with no upload, and reports it", async () => {
    const upload = vi.fn();
    const assets = { has: vi.fn(), maxBytes: 100_000, upload } as unknown as AssetClient;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    for (const url of [`data:image/svg+xml;base64,${btoa(svg)}`, `data:image/svg+xml,${encodeURIComponent(svg)}`, `data:image/png;base64,${btoa(svg)}`]) {
      const out = await resolveImageBlocks([{ type: "image", props: { url } }], assets);
      expect(out).toEqual({ blocks: [], dropped: true, svg: true, remote: false });
    }
    expect(upload).not.toHaveBeenCalled();
  });

  it("reports an SVG data address that comes after the count limit of images", async () => {
    const upload = vi.fn(async () => ({ id: ID, ext: "png", type: "image/png", size: 1 }));
    const assets = { has: vi.fn(), maxBytes: 100_000, upload } as unknown as AssetClient;
    const png = { type: "image", props: { url: `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}` } };
    const svg = { type: "image", props: { url: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"/>')}` } };
    const out = await resolveImageBlocks([...Array.from({ length: 21 }, () => png), svg], assets);
    expect(out.svg).toBe(true);
    expect(out.dropped).toBe(true);
    expect(upload).toHaveBeenCalledTimes(20);
  });

  it("writes asset:<id> in place of an object address in copied HTML, and removes any other blob address", () => {
    const assets = { idOfAddress: (address: string) => (address === "blob:http://localhost/a" ? ID : null) };
    const html = `<div><img src="blob:http://localhost/a" alt="x"><img src="blob:http://localhost/zzz"><div style="background:url(blob:http://localhost/a)">t</div></div>`;
    const clean = cleanCopiedHtml(html, assets);
    expect(clean).toContain(`src="asset:${ID}"`);
    expect(clean).not.toContain("blob:");
    expect(cleanCopiedHtml("<p>no blob</p>", assets)).toBe("<p>no blob</p>");
  });

  it("keeps a video, an audio, and a file block when the server holds the asset, and drops the others as remote", async () => {
    const has = vi.fn(async (id: string) => id === ID);
    const assets = { has, maxBytes: 100 } as unknown as AssetClient;
    const other = "f".repeat(32);
    const blocks = [
      { type: "video", props: { url: `asset:${ID}`, name: "a.mp4" } },
      { type: "audio", props: { url: `asset:${other}`, caption: "kept text" } },
      { type: "file", props: { url: "https://evil.example/a.pdf" } },
    ];
    const out = await resolveImageBlocks(blocks, assets);
    expect(out.dropped).toBe(true);
    expect(out.remote).toBe(true);
    expect(out.blocks.map((b) => b.type)).toEqual(["video", "paragraph"]);
    expect((await resolveImageBlocks(blocks, undefined)).blocks.map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("never puts a blob or an asset address in a link, and writes asset:<id> in the source of a medium", () => {
    const assets = { idOfAddress: (address: string) => (address === "blob:http://localhost/a" ? ID : null) };
    const html = `<a href="blob:http://localhost/a">x</a><a href="asset:${ID}">y</a><a href="https://example.com/">z</a><video src="blob:http://localhost/a"></video><p data-url="asset:${ID}">n</p>`;
    const clean = cleanCopiedHtml(html, assets);
    expect(clean).not.toMatch(/href="(blob|asset):/);
    expect(clean).toContain('href="https://example.com/"');
    expect(clean).toContain(`<video src="asset:${ID}">`);
    expect(clean).toContain(`data-url="asset:${ID}"`);
  });

  it("removes each data address of an SVG from a copy", () => {
    const clean = cleanCopiedHtml(`<img src="data:image/svg+xml;base64,PHN2Zy8+"><img src="data:image/png;base64,AAAA">`, { idOfAddress: () => null });
    expect(clean).not.toContain("svg+xml");
    expect(clean).toContain("data:image/png");
  });

  it("stops a drop that holds a file that is not an image, and tells the user", () => {
    const item = (type: string) => ({ kind: "file", type });
    const event = (types: string[]) => ({
      dataTransfer: { types: ["Files"], items: types.map(item) } as unknown as DataTransfer,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    const notify = vi.fn();
    const pdf = event(["application/pdf"]);
    expect(refuseFileDrop(pdf, notify)).toBe(true);
    expect(pdf.stopPropagation).toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("image-type");
    expect(refuseFileDrop(event(["image/png", ""]), notify)).toBe(true);
    const ok = event(["image/png", "image/svg+xml"]);
    expect(refuseFileDrop(ok, notify)).toBe(false);
    expect(ok.stopPropagation).not.toHaveBeenCalled();
    expect(refuseFileDrop({ dataTransfer: { types: ["text/plain"], items: [] } as unknown as DataTransfer, preventDefault: vi.fn(), stopPropagation: vi.fn() }, notify)).toBe(false);
  });
});
