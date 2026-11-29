import { deflateSync } from "node:zlib";
import katex from "katex";
import { JSDOM } from "jsdom";
import { strFromU8, unzipSync } from "fflate";
import type { ExportDiagram, ExportImage, ExportResources } from "../../src/export/types";
import type { DocxLoss } from "../../src/export/docx";

const CRC = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** A real PNG of one flat colour. */
export function makePng(width: number, height: number, rgb: [number, number, number] = [200, 60, 60]): Uint8Array {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8);
  const row = new Uint8Array(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3);
  const raw = new Uint8Array(row.length * height);
  for (let y = 0; y < height; y++) raw.set(row, y * row.length);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const fromBase64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"));

// One real pixel for each type. They are small on purpose: the export never decodes them.
export const GIF_BYTES = fromBase64("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
export const JPEG_BYTES = fromBase64(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
);
export const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

export interface FakeOptions {
  /** Sources for which the formula service gives nothing. */
  noMathFor?: string[];
  /** When true, `diagram` gives null. */
  noDiagram?: boolean;
  /** The bytes of the image with a given address. The default gives a PNG, a JPEG, a GIF, or a WebP by the end of the address. */
  imageBytes?: Uint8Array;
}

export interface Fake extends ExportResources {
  calls: { image: string[]; mathml: Array<[string, boolean]>; diagram: string[] };
}

export function fakeResources(options: FakeOptions = {}): Fake {
  const calls: Fake["calls"] = { image: [], mathml: [], diagram: [] };
  const png = makePng(40, 20);
  return {
    calls,
    async image(url): Promise<ExportImage | null> {
      calls.image.push(url);
      if (url.endsWith("missing")) return null;
      if (url.endsWith("webp")) return { bytes: WEBP_BYTES, type: "image/webp", width: 40, height: 20 };
      if (url.endsWith("jpg")) return { bytes: JPEG_BYTES, type: "image/jpeg", width: 40, height: 20 };
      if (url.endsWith("gif")) return { bytes: GIF_BYTES, type: "image/gif", width: 40, height: 20 };
      return { bytes: options.imageBytes ?? png, type: "image/png", width: 40, height: 20 };
    },
    async mathml(source, display) {
      calls.mathml.push([source, display]);
      if (options.noMathFor?.includes(source)) return null;
      try {
        return katex.renderToString(source, { output: "mathml", displayMode: display, throwOnError: true, strict: "ignore" });
      } catch {
        return null;
      }
    },
    async diagram(source): Promise<ExportDiagram | null> {
      calls.diagram.push(source);
      if (options.noDiagram) return null;
      return { png: makePng(60, 30, [60, 60, 200]), width: 60, height: 30 };
    },
  };
}

export type Files = Record<string, Uint8Array>;

export const unzip = (bytes: Uint8Array): Files => unzipSync(bytes);

const WINDOW = new JSDOM("").window;

export function parseXml(text: string, name = "xml"): Document {
  const doc = new WINDOW.DOMParser().parseFromString(text, "application/xml");
  const error = doc.getElementsByTagName("parsererror")[0];
  if (error) throw new Error(`${name} is not well formed: ${error.textContent?.slice(0, 200)}`);
  return doc;
}

export function xmlOf(files: Files, name: string): Document {
  const bytes = files[name];
  if (!bytes) throw new Error(`The part ${name} does not exist`);
  return parseXml(strFromU8(bytes), name);
}

/** The elements of a tag name (with its prefix), in document order. */
export const all = (root: Document | Element, tag: string): Element[] => Array.from(root.getElementsByTagName(tag));

export const attr = (el: Element, name: string): string | null => el.getAttribute(name);

export const kids = (el: Element, tag?: string): Element[] => Array.from(el.children).filter((child) => !tag || child.tagName === tag);

export const bodyKids = (doc: Document): Element[] => kids(doc.getElementsByTagName("w:body")[0]!);

/** The text of the `w:t` elements of the document, in order. */
export const documentText = (doc: Document): string => all(doc, "w:t").map((t) => t.textContent ?? "").join("");

/** Runs the export and collects the losses. */
export async function runExport(blocks: readonly unknown[], resources: ExportResources = fakeResources(), language: "en" | "fr" = "en") {
  const { exportDocx } = await import("../../src/export/docx");
  const losses: DocxLoss[] = [];
  const bytes = await exportDocx(blocks, resources, { title: "Test title", language, onLoss: (key) => losses.push(key) });
  const files = unzip(bytes);
  return { bytes, files, losses, document: xmlOf(files, "word/document.xml") };
}

// Builders for the blocks of the rich format.
export const text = (value: string, styles?: Record<string, unknown>) => ({ type: "text", text: value, ...(styles ? { styles } : {}) });
export const block = (type: string, content?: unknown, props?: Record<string, unknown>, children?: unknown[]) => ({
  type,
  ...(props ? { props } : {}),
  ...(content !== undefined ? { content } : {}),
  ...(children ? { children } : {}),
});
export const para = (value: string, props?: Record<string, unknown>, children?: unknown[]) => block("paragraph", [text(value)], props, children);
export const cell = (value: string, props?: Record<string, unknown>) => ({ type: "tableCell", content: [text(value)], ...(props ? { props } : {}) });
export const table = (rows: unknown[][], extra: Record<string, unknown> = {}) => block("table", { type: "tableContent", ...extra, rows: rows.map((cells) => ({ cells })) });

/** The texts of a block list in the order that an export writes them. */
export function sourceTexts(blocks: readonly unknown[]): string[] {
  const out: string[] = [];
  const inline = (content: unknown) => {
    if (!Array.isArray(content)) return;
    for (const item of content as Array<Record<string, unknown>>) {
      if (item["type"] === "text" && typeof item["text"] === "string") out.push(item["text"]);
      else if (item["type"] === "link") inline(item["content"]);
    }
  };
  const walk = (list: readonly unknown[]) => {
    for (const raw of list as Array<Record<string, unknown>>) {
      const props = (raw["props"] ?? {}) as Record<string, unknown>;
      const type = raw["type"];
      if (type === "checkListItem") out.push(props["checked"] === true ? "☑" : "☐");
      if (type === "callout") out.push(String(props["emoji"] ?? "💡"));
      if (type === "codeBlock" && typeof raw["content"] === "string") out.push(...raw["content"].split(/\r\n|\r|\n/));
      else if (type === "table") {
        const content = raw["content"] as { rows?: Array<{ cells: Array<{ content: unknown }> }> };
        for (const row of content.rows ?? []) for (const c of row.cells) inline(c.content);
      } else if (type === "image") {
        if (typeof props["caption"] === "string" && props["caption"]) out.push(props["caption"]);
      } else if (type !== "mathBlock" && type !== "diagram") inline(raw["content"]);
      if (Array.isArray(raw["children"])) walk(raw["children"]);
    }
  };
  walk(blocks);
  // eslint-disable-next-line no-control-regex
  return out.map((value) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ""));
}

const squash = (value: string): string => value.replace(/\s+/g, "");

/** Returns the first text that is not found after the previous one, or null when each text is found in order. */
export function firstOutOfOrder(haystack: string, needles: readonly string[]): string | null {
  const flat = squash(haystack);
  let at = 0;
  for (const needle of needles) {
    const piece = squash(needle);
    if (!piece) continue;
    const found = flat.indexOf(piece, at);
    if (found < 0) return needle;
    at = found + piece.length;
  }
  return null;
}
