import { expect } from "vitest";
import type { ImportResult } from "../../../src/export/types";
import { parse } from "../../../src/profiles/docs/parse";

/** The docs parser accepts the blocks, and the parse gives the same blocks back. */
export function expectParsed(result: ImportResult): void {
  const bytes = new TextEncoder().encode(JSON.stringify({ format: 1, schema: 1, blocks: result.blocks }));
  const parsed = parse(bytes);
  expect(parsed.ok, parsed.ok ? "" : parsed.error.message).toBe(true);
  if (parsed.ok) expect(parsed.blocks).toEqual(result.blocks);
  for (const block of walk(result.blocks)) {
    const url = (block.props as { url?: string } | undefined)?.url;
    if (block.type === "image") {
      expect(url).toMatch(/^import:\w+$/);
      expect(result.images.has(url!.slice("import:".length))).toBe(true);
    }
  }
}

export interface Loose {
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: Loose[];
}

export function* walk(blocks: unknown[]): Generator<Loose> {
  for (const block of blocks as Loose[]) {
    yield block;
    if (block.children) yield* walk(block.children);
  }
}

export const lossesOf = (result: ImportResult): Record<string, number> => Object.fromEntries(result.losses.map((loss) => [loss.key, loss.count]));

export const types = (result: ImportResult): string[] => result.blocks.map((block) => (block as Loose).type);

export const textOf = (content: unknown): string => {
  if (!Array.isArray(content)) return "";
  return content.map((item: { text?: string; content?: unknown }) => (typeof item.text === "string" ? item.text : typeof item.content === "string" ? item.content : textOf(item.content))).join("");
};

// A 1x1 PNG, a 1x1 GIF, a JPEG header, and a WebP header: enough for the type check from the bytes.
export const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64"));
export const GIF = Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
export const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
export const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
export const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

export const dataUrl = (bytes: Uint8Array, type = "image/png"): string => `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
