// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { AssetClient, MAX_IMAGE_PIXELS, PAGE_IMAGE_BYTES, megabytesOf, megapixelsOf, tooManyPixels } from "../../src/app/assets";
import { translator } from "../../src/app/i18n";
import { imageLimitsOf, positiveNumber, readLaunchConfig } from "../../src/config";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngHeader(width: number, height: number, extra = 0): Uint8Array {
  const bytes = new Uint8Array(33 + extra);
  bytes.set(PNG_SIGNATURE);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set(new TextEncoder().encode("IHDR"), 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function client(overrides: Partial<ConstructorParameters<typeof AssetClient>[0]> = {}) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "a".repeat(32), ext: "png", type: "image/png", size: 4 }), { status: 201 }));
  const assets = new AssetClient({ origin: "http://localhost", apiBase: "/api", fileId: "f", token: "t", fetch: fetchMock as never, ...overrides });
  return { assets, fetchMock };
}

const blob = (bytes: Uint8Array) => new Blob([bytes as BlobPart]);

describe("the image limits of the page configuration", () => {
  it.each([
    [undefined, undefined],
    [0, undefined],
    [-5, undefined],
    ["12", undefined],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
    [null, undefined],
    [true, undefined],
    [1, 1],
    [2_000_000, 2_000_000],
  ])("reads %s as %s", (value, wanted) => {
    expect(positiveNumber(value)).toBe(wanted);
  });

  it("gives only the fields that are positive numbers", () => {
    expect(imageLimitsOf({})).toEqual({});
    expect(imageLimitsOf({ maxImageBytes: 100, maxImagePixels: 0 })).toEqual({ maxBytes: 100 });
    expect(imageLimitsOf({ maxImageBytes: 100, maxImagePixels: 9 })).toEqual({ maxBytes: 100, maxPixels: 9 });
    expect(imageLimitsOf({ maxImageBytes: "x" as never })).toEqual({});
  });

  it("reads the two fields from the element of the page", () => {
    document.body.innerHTML = '<script type="application/json" id="mw-config">{"editor":"docs","maxImageBytes":5242880,"maxImagePixels":"many"}</script>';
    const config = readLaunchConfig();
    expect(config.maxImageBytes).toBe(5_242_880);
    expect(imageLimitsOf(config)).toEqual({ maxBytes: 5_242_880 });
  });
});

describe("the image limits of the asset client", () => {
  it("keeps the defaults with no option and with a value that is not positive", () => {
    for (const options of [{}, { maxBytes: 0, maxPixels: -1 }, { maxBytes: Number.NaN }]) {
      const { assets } = client(options);
      expect(assets.maxBytes).toBe(PAGE_IMAGE_BYTES);
      expect(assets.maxPixels).toBe(MAX_IMAGE_PIXELS);
    }
  });

  it("refuses a file above the configured size and names the limit", async () => {
    const { assets, fetchMock } = client({ maxBytes: 5 * 1024 * 1024 });
    await expect(assets.check(blob(pngHeader(1, 1, 5 * 1024 * 1024)))).rejects.toMatchObject({ notice: "image-too-large", detail: "5" });
    await expect(assets.upload(blob(pngHeader(1, 1, 5 * 1024 * 1024)))).rejects.toMatchObject({ notice: "image-too-large", detail: "5" });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(assets.upload(blob(pngHeader(1, 1, 4 * 1024 * 1024)))).resolves.toBeDefined();
  });

  it("accepts a file of 6 MiB with the default limit, and names 10 MB at the default", async () => {
    const { assets } = client();
    await expect(assets.upload(blob(pngHeader(1, 1, 6 * 1024 * 1024)))).resolves.toBeDefined();
    await expect(assets.upload(blob(pngHeader(1, 1, 10 * 1024 * 1024)))).rejects.toMatchObject({ notice: "image-too-large", detail: "10" });
  });

  it("refuses an image above the configured pixel count and names the limit", async () => {
    const { assets, fetchMock } = client({ maxPixels: 4_000_000 });
    await expect(assets.upload(blob(pngHeader(2001, 2000)))).rejects.toMatchObject({ notice: "image-dimensions", detail: "4" });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(assets.upload(blob(pngHeader(2000, 2000)))).resolves.toBeDefined();
  });

  it("allows more pixels when the configuration is higher, but never a side above 16 384", async () => {
    const { assets } = client({ maxPixels: 400_000_000 });
    await expect(assets.upload(blob(pngHeader(10_000, 10_000)))).resolves.toBeDefined();
    await expect(assets.upload(blob(pngHeader(16_385, 100)))).rejects.toMatchObject({ notice: "image-dimensions", detail: "400" });
  });

  it("applies `tooManyPixels` with a limit", () => {
    expect(tooManyPixels({ width: 100, height: 100 }, 9999)).toBe(true);
    expect(tooManyPixels({ width: 100, height: 100 }, 10_000)).toBe(false);
    expect(tooManyPixels({ width: 7100, height: 7100 })).toBe(true);
  });

  it("gives a server answer for a too large image the limit of the page", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: "image-too-large" }), { status: 413, headers: { "Content-Type": "application/json" } }));
    const { assets } = client({ fetch: fetchMock as never, maxBytes: 3 * 1024 * 1024 });
    await expect(assets.upload(blob(pngHeader(1, 1)))).rejects.toMatchObject({ notice: "image-too-large", detail: "3" });
  });
});

describe("the readable unit of a limit", () => {
  it.each([
    [10 * 1024 * 1024, "10"],
    [5 * 1024 * 1024, "5"],
    [1536 * 1024, "1.5"],
    [20_000, "0.02"],
  ])("writes %s bytes as %s MB", (bytes, wanted) => {
    expect(megabytesOf(bytes)).toBe(wanted);
  });

  it.each([
    [50_000_000, "50"],
    [4_000_000, "4"],
    [2_500_000, "2.5"],
  ])("writes %s pixels as %s megapixels", (pixels, wanted) => {
    expect(megapixelsOf(pixels)).toBe(wanted);
  });

  it("puts the limit in the notice, in each language", () => {
    expect(translator("en")("imageNotice.image-too-large", { name: megabytesOf(PAGE_IMAGE_BYTES) })).toContain("10 MB");
    expect(translator("en")("imageNotice.image-dimensions", { name: megapixelsOf(MAX_IMAGE_PIXELS) })).toContain("50 megapixels");
    expect(translator("fr")("imageNotice.image-too-large", { name: "10" })).toContain("10 Mo");
    expect(translator("fr")("imageNotice.image-dimensions", { name: "50" })).toContain("50 mégapixels");
    for (const locale of ["en", "fr"] as const) {
      expect(translator(locale)("imageNotice.image-too-large", { name: "7" })).not.toContain("{name}");
      expect(translator(locale)("imageNotice.image-dimensions", { name: "7" })).not.toContain("{name}");
    }
  });
});
