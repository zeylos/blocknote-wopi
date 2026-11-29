// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { AssetClient, ImageUploadError, imageSize, noticeOfAnswer, tooManyPixels, type ImageNotice } from "../../src/app/assets";
import { createUploadFile } from "../../src/app/images";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const svg = () => `<svg ${NS} width="20" height="10"><rect width="1" height="1"/></svg>`;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const FAKE_PNG = new Uint8Array([...PNG_SIGNATURE, 1, 2, 3, 4]);

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set(PNG_SIGNATURE);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set(new TextEncoder().encode("IHDR"), 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function client(overrides: Partial<ConstructorParameters<typeof AssetClient>[0]> = {}) {
  const bodies: Uint8Array[] = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    bodies.push(init!.body as Uint8Array);
    return new Response(JSON.stringify({ id: "a".repeat(32), ext: "png", type: "image/png", size: 4 }), { status: 201 });
  });
  const assets = new AssetClient({ origin: "http://localhost", apiBase: "/api", fileId: "f", token: "t", fetch: fetchMock as never, ...overrides });
  return { assets, bodies, fetchMock };
}

describe("the upload of an SVG", () => {
  it("refuses an SVG with the notice image-svg, and sends nothing", async () => {
    const { assets, fetchMock } = client();
    await expect(assets.upload(new File([svg()], "logo.svg", { type: "image/svg+xml" }))).rejects.toMatchObject({ notice: "image-svg" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an SVG by its first bytes, whatever its name and its declared type", async () => {
    const { assets, fetchMock } = client();
    for (const file of [new File([svg()], "a.png", { type: "image/png" }), new File([svg()], "a", { type: "" }), new File([`<?xml version="1.0"?>\n<!-- c -->${svg()}`], "b.jpg", { type: "image/jpeg" })])
      await expect(assets.upload(file)).rejects.toMatchObject({ notice: "image-svg" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives the same notice for a text that is not valid XML, with no parse", async () => {
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    const { assets } = client();
    await expect(assets.upload(new Blob(["<svg><g>"]))).rejects.toMatchObject({ notice: "image-svg" });
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });

  it("tells the user once, removes the empty block, and throws when the upload function fails", async () => {
    const notices: ImageNotice[] = [];
    const { assets } = client();
    await expect(createUploadFile(assets, () => undefined, (notice) => notices.push(notice))(new File([svg()], "a.svg"))).rejects.toBeInstanceOf(ImageUploadError);
    expect(notices).toEqual(["image-svg"]);
  });

  it("still accepts a PNG", async () => {
    const { assets, bodies } = client();
    await expect(assets.upload(new File([FAKE_PNG as BlobPart], "b.png", { type: "image/png" }))).resolves.toMatchObject({ name: "b.png" });
    expect(bodies).toHaveLength(1);
  });
});

describe("the pixel limits", () => {
  it("reads the size of a PNG header, a GIF, a JPEG, and a WebP", () => {
    expect(imageSize(pngHeader(20_000, 30))).toEqual({ width: 20_000, height: 30 });
    expect(imageSize(new Uint8Array([...new TextEncoder().encode("GIF89a"), 0x10, 0, 0x20, 0, 0, 0]))).toEqual({ width: 16, height: 32 });
    expect(imageSize(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc2, 0, 11, 8, 0x01, 0x00, 0x02, 0x00, 1, 1, 0x11, 0]))).toEqual({ width: 512, height: 256 });
    const x = new Uint8Array(30);
    x.set(new TextEncoder().encode("RIFF"), 0);
    x.set(new TextEncoder().encode("WEBPVP8X"), 8);
    x.set([0x63, 0, 0, 0x31, 0, 0], 24);
    expect(imageSize(x)).toEqual({ width: 100, height: 50 });
    expect(imageSize(FAKE_PNG)).toBeNull();
  });

  it("refuses above 16384 pixels on a side or above 50 million pixels", () => {
    expect(tooManyPixels({ width: 16_384, height: 3000 })).toBe(false);
    expect(tooManyPixels({ width: 16_385, height: 1 })).toBe(true);
    expect(tooManyPixels({ width: 7000, height: 7000 })).toBe(false);
    expect(tooManyPixels({ width: 7100, height: 7100 })).toBe(true);
  });

  it("refuses an image of 20000 by 20000 pixels before the upload, with the notice", async () => {
    const { assets, fetchMock } = client();
    await expect(assets.upload(new Blob([pngHeader(20_000, 20_000) as BlobPart]))).rejects.toMatchObject({ notice: "image-dimensions" });
    await expect(assets.upload(new Blob([pngHeader(8000, 8000) as BlobPart]))).rejects.toMatchObject({ notice: "image-dimensions" });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(assets.upload(new Blob([pngHeader(4000, 4000) as BlobPart]))).resolves.toBeDefined();
  });

  it("maps the code image-dimensions of the server to the same notice, also for the status 413", () => {
    expect(noticeOfAnswer(413, "image-dimensions")).toBe("image-dimensions");
    expect(noticeOfAnswer(413, "file-too-large")).toBe("file-too-large");
  });
});
