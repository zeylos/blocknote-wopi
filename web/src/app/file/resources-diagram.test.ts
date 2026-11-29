// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const drawn = vi.hoisted(() => ({ svg: "", used: [] as unknown[] }));
const convert = vi.hoisted(() => vi.fn(async () => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])])));

vi.mock("../../profiles/docs/diagram", () => ({
  MAX_RENDER_MS: 10_000,
  drawDiagramSvg: vi.fn(async (_source: string, _font: string | undefined, use: (svg: string) => Promise<unknown>) => {
    const result = await use(drawn.svg);
    drawn.used.push(result);
    return result;
  }),
}));
vi.mock("../diagramPng", async (original) => ({ ...(await original<typeof import("../diagramPng")>()), convertSvgToPng: convert }));

import { pageResources } from "./resources";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const mermaid = `<svg ${NS} id="m1" viewBox="0 0 200 100" style="max-width:200px"><style>#m1 .node rect{fill:#ececff}#m1 .edge{filter:none}</style><marker id="m1_end" viewBox="0 0 10 10"><path d="M0 0L10 5L0 10z"/></marker><g class="node"><rect width="80" height="30"/></g></svg>`;

describe("the PNG of a diagram of an export", () => {
  beforeEach(() => {
    drawn.used = [];
    convert.mockClear();
  });

  it("converts the Mermaid SVG with its marker and its style sheet, with the render time limit", async () => {
    drawn.svg = mermaid;
    const diagram = await pageResources(undefined).diagram("graph TD\nA-->B");
    expect(diagram?.png.length).toBe(4);
    expect(diagram).toMatchObject({ width: 200, height: 100 });
    expect(convert).toHaveBeenCalledWith(mermaid, 10_000);
  });

  it("gives null, with no conversion, for an SVG that breaks a cost check", async () => {
    drawn.svg = mermaid.replace("</svg>", '<circle r="100000" fill="none" stroke="#000" stroke-dasharray="0.01"/></svg>');
    expect(await pageResources(undefined).diagram("graph TD\nA-->B")).toBeNull();
    expect(convert).not.toHaveBeenCalled();
  });

  it("gives null for an SVG with an element that Mermaid does not write", async () => {
    drawn.svg = mermaid.replace("</svg>", '<image href="x.png"/></svg>');
    expect(await pageResources(undefined).diagram("graph TD\nA-->B")).toBeNull();
  });

  it("gives null when the conversion fails", async () => {
    drawn.svg = mermaid;
    convert.mockRejectedValueOnce(new Error("decode"));
    expect(await pageResources(undefined).diagram("graph TD\nA-->B")).toBeNull();
  });
});
