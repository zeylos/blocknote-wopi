// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { pngBytes } from "../../../e2e/docsHelpers";
import type { AssetClient } from "../assets";
import { pageResources, webpToPng } from "./resources";

const assets = (found: { bytes: Uint8Array; type: string } | null) => ({ bytes: vi.fn(async () => found) }) as unknown as AssetClient;

describe("the images of an export", () => {
  it("gives the bytes with the size of the image", async () => {
    const image = await pageResources(assets({ bytes: pngBytes([1, 2, 3], 7, 5), type: "image/png" })).image("asset:x");
    expect(image).toMatchObject({ type: "image/png", width: 7, height: 5 });
  });

  it("gives null with no client, no asset, a size that the header does not give, and an SVG", async () => {
    expect(await pageResources(undefined).image("asset:x")).toBeNull();
    expect(await pageResources(assets(null)).image("asset:x")).toBeNull();
    expect(await pageResources(assets({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), type: "image/png" })).image("asset:x")).toBeNull();
    expect(await pageResources(assets({ bytes: new Uint8Array(), type: "image/svg+xml" })).image("asset:x")).toBeNull();
  });

  it("makes a PNG of a WebP image through the canvas, and gives null where the browser cannot", async () => {
    expect(await webpToPng(new Uint8Array([1]))).toBeNull();
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", async () => ({ width: 8, height: 6, close }));
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: () => undefined }), toBlob: (done: (blob: Blob) => void) => done(new Blob([pngBytes() as BlobPart])) };
    vi.spyOn(document, "createElement").mockReturnValueOnce(canvas as never);
    const png = await webpToPng(new Uint8Array([1]));
    expect(png).toMatchObject({ width: 8, height: 6 });
    expect(png!.bytes.length).toBeGreaterThan(8);
    expect(close).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("the formulas of an export", () => {
  it("gives the MathML that the formula worker makes, for an inline formula and a block", async () => {
    const resources = pageResources(undefined);
    expect(await resources.mathml("x^2", false)).toContain("<math");
    expect(await resources.mathml("\\frac{a}{b}", true)).toContain("<mfrac");
  });

  it("gives null for a formula that KaTeX refuses", async () => {
    expect(await pageResources(undefined).mathml("\\frac{", false)).toBeNull();
  });
});

describe("the diagrams of an export", () => {
  it("gives null for a source that a guard refuses, and for an empty source", async () => {
    const resources = pageResources(undefined);
    expect(await resources.diagram("")).toBeNull();
    expect(await resources.diagram("%%{init: {'securityLevel': 'loose'}}%%\ngraph TD;A-->B")).toBeNull();
  });
});
