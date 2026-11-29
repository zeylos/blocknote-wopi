import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import type { ProfileBlock } from "../src/profiles";
import { docsProfile } from "../src/profiles/docs";
import { assetEntries, assetFile, archiveEntries, docsArchive, documentOfArchive, type ArchiveOptions, type AssetFile } from "../tests/helpers/docsArchive";
import { editorBlocks, featureFilesIn } from "./helpers";

export const DOCS_FEATURES_DIR = join(import.meta.dirname, "..", "tests", "corpus", "docs-features");

export interface DocsCase {
  label: string;
  /** The text of `document.json`. */
  json: Buffer;
}

export const docsFeatureCases = (): DocsCase[] =>
  featureFilesIn(DOCS_FEATURES_DIR, ".json").map((name) => ({ label: `docs-features/${name}`, json: readFileSync(join(DOCS_FEATURES_DIR, name)) }));

/** The host bytes of a `.docs` file: a real archive that holds this `document.json` and these assets. */
export const docsHostBytes = (documentJson: string | Uint8Array, options: ArchiveOptions = {}): Buffer => docsArchive(documentJson, options);

/** The `document.json` bytes inside the archive that the host holds. */
export const documentOfHost = (hostBytes: Uint8Array): Uint8Array => documentOfArchive(hostBytes);

export { archiveEntries, assetEntries, assetFile, docsArchive };
export type { AssetFile };

export const documentText = (blocks: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({ format: 1, schema: 1, ...extra, blocks });

/** The blocks of a `document.json`, in the canonical form of the parse. */
export function parsedBlocks(json: Uint8Array): ProfileBlock[] {
  const result = docsProfile.parse(json);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.blocks;
}

interface HostReader {
  getFile(name: string): Promise<Uint8Array>;
}

/**
 * Polls until the host file is an archive that `until` accepts, then gives it. An empty or a partial file is not an error: the poll waits.
 * A test that reads the host file once, after a state of the page, can read it before the room wrote the archive.
 */
export async function waitForHostArchive(server: HostReader, name: string, until: (archive: Buffer) => boolean = () => true, timeout = 20_000): Promise<Buffer> {
  let archive: Buffer = Buffer.alloc(0);
  await expect
    .poll(
      async () => {
        archive = Buffer.from(await server.getFile(name).catch(() => new Uint8Array()));
        try {
          return archive.length > 0 && until(archive);
        } catch {
          return false;
        }
      },
      { timeout, intervals: [200, 500, 1000] },
    )
    .toBe(true);
  return archive;
}

/** Like `waitForHostArchive`, for a test of the document text: `until` reads the JSON text of the blocks that the archive holds. */
export async function waitForHostDocument(server: HostReader, name: string, until: (json: string) => boolean = () => true, timeout = 20_000): Promise<{ archive: Buffer; blocks: ProfileBlock[]; json: string }> {
  const archive = await waitForHostArchive(server, name, (bytes) => until(JSON.stringify(parsedBlocks(documentOfHost(bytes)))), timeout);
  const blocks = parsedBlocks(documentOfHost(archive));
  return { archive, blocks, json: JSON.stringify(blocks) };
}

/** The blocks of the live editor, in the canonical form: the profile writes them and reads them again. */
export async function liveBlocks(page: Page): Promise<ProfileBlock[]> {
  return parsedBlocks(docsProfile.serialise((await editorBlocks(page)) as ProfileBlock[], {}));
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** A valid PNG of `width` by `height` pixels in one colour. Two different colours give two different files. */
export function pngBytes(colour: [number, number, number] = [200, 30, 30], width = 4, height = 3): Uint8Array {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8);
  const row = new Uint8Array(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(colour, 1 + x * 3);
  const raw = new Uint8Array(row.length * height);
  for (let y = 0; y < height; y++) raw.set(row, y * row.length);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())];
  return Buffer.concat(parts);
}

/** A valid black and white PNG of any size. One bit for each pixel and one colour make a file of a few tens of kilobytes, also for 20000 by 20000 pixels. */
export function bigPngBytes(width: number, height: number): Uint8Array {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([1, 0, 0, 0, 0], 8);
  const raw = new Uint8Array((1 + Math.ceil(width / 8)) * height);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", new Uint8Array())];
  return Buffer.concat(parts);
}

/** An SVG of about 1.3 KB with `levels` levels of doubled `use`: it draws 2^levels rectangles. 20 levels freeze a tab for minutes. */
export function useBomb(levels = 20): Uint8Array {
  let defs = '<rect id="a0" width="1" height="1" fill="#c33"/>';
  for (let i = 1; i <= levels; i++) defs += `<g id="a${i}"><use href="#a${i - 1}"/><use href="#a${i - 1}" x="1"/></g>`;
  return new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300" viewBox="0 0 600 300"><defs>${defs}</defs><use href="#a${levels}"/></svg>`);
}

const base64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
export const GIF_BYTES = base64("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
// The WebP and the JPEG file come from a canvas of Chromium: 8 by 6 pixels.
export const WEBP_BYTES = base64("UklGRkoCAABXRUJQVlA4WAoAAAAgAAAABwAABQAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDggXAAAANACAJ0BKggABgAAwBIlsAJ0ugH4AImA/oBHACp6sfAA/u+sJPZCxpCnG1BkbyfpO6EPmRGJWf+mwyS7NqpSDv7wPzp//M0vB/y2f5mivHiOULNfslb7JW/7NgAA");
export const JPEG_BYTES = base64("/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAGAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAhEAABAgQHAAAAAAAAAAAAAAAAExUCBBExFCEkMlJUof/EABUBAQEAAAAAAAAAAAAAAAAAAAcI/8QAHxEAAgICAQUAAAAAAAAAAAAAAQIREgAEAxMhMUFR/9oADAMBAAIRAxEAPwCd4yRa0G/W9taLlXZa2XoADhVCzGV/ravHq36ZY3YsbMzdz5ixNV+KsKPQGf/Z");
export const svgBytes = (body = '<rect width="20" height="10" fill="#36c"/>'): Uint8Array =>
  new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10" viewBox="0 0 20 10">${body}</svg>`);

export interface ClipFile {
  name: string;
  type: string;
  bytes: Uint8Array;
}

/** Dispatches a paste event with these clipboard types and these files on the editor. */
export async function pasteWithFiles(page: Page, items: Record<string, string>, files: ClipFile[]): Promise<void> {
  const data = files.map((file) => ({ name: file.name, type: file.type, base64: Buffer.from(file.bytes).toString("base64") }));
  await page.evaluate(
    ([types, list]) => {
      const transfer = new DataTransfer();
      for (const [type, value] of Object.entries(types)) transfer.setData(type, value);
      for (const file of list) transfer.items.add(new File([Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))], file.name, { type: file.type }));
      const event = new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: transfer });
      document.querySelector(".bn-editor")!.dispatchEvent(event);
    },
    [items, data] as const,
  );
}

/** Dispatches a drop event with these files on the block at `blockIndex`. */
export async function dropFiles(page: Page, files: ClipFile[], blockIndex = 0): Promise<{ prevented: boolean }> {
  const data = files.map((file) => ({ name: file.name, type: file.type, base64: Buffer.from(file.bytes).toString("base64") }));
  return page.evaluate(
    ([list, index]) => {
      const transfer = new DataTransfer();
      for (const file of list) transfer.items.add(new File([Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))], file.name, { type: file.type }));
      const target = document.querySelectorAll(".bn-block-content")[index] as HTMLElement;
      const box = target.getBoundingClientRect();
      const event = new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.top + box.height / 2 });
      target.dispatchEvent(event);
      return { prevented: event.defaultPrevented };
    },
    [data, blockIndex] as const,
  );
}

/** The `<img>` elements of the image blocks, with the facts that the tests read. */
export async function shownImages(page: Page): Promise<{ src: string; width: number; missing: boolean; alt: string }[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLImageElement>('.bn-editor [data-content-type="image"] img.bn-visual-media')).map((img) => ({
      src: img.getAttribute("src") ?? "",
      width: img.naturalWidth,
      missing: img.hasAttribute("data-missing"),
      alt: img.alt,
    })),
  );
}

/** The image blocks of the live editor. */
export async function imageBlocks(page: Page): Promise<{ props: { url: string; name: string } }[]> {
  return ((await editorBlocks(page)) as { type: string; props: { url: string; name: string } }[]).filter((block) => block.type === "image");
}

/** Opens the slash menu, filters it with a word without a space (a space closes the menu), and clicks the item with this title. */
export async function slash(page: Page, query: string, title: string): Promise<void> {
  await page.keyboard.type(`/${query}`);
  await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
  await page.locator(".bn-suggestion-menu-item", { hasText: title }).first().click();
}

/** Sends the file through the upload tab of the file panel that is open. */
export async function uploadInPanel(page: Page, file: ClipFile): Promise<void> {
  const panel = page.locator(".bn-panel");
  await expect(panel).toBeVisible();
  await panel.locator("input[type=file]").setInputFiles({ name: file.name, mimeType: file.type, buffer: Buffer.from(file.bytes) });
}

export const ascii = (value: string): number[] => [...value].map((char) => char.charCodeAt(0));

/** A WAV file of silence that a browser plays: 8 kHz, 8 bits, mono. */
export function wavBytes(seconds: number): Uint8Array {
  const rate = 8000;
  const data = rate * seconds;
  const out = new Uint8Array(44 + data).fill(128);
  const view = new DataView(out.buffer);
  out.set(ascii("RIFF"), 0);
  view.setUint32(4, 36 + data, true);
  out.set(ascii("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  out.set(ascii("data"), 36);
  view.setUint32(40, data, true);
  return out;
}

/** The first bytes of an MP4 file. A browser cannot play it, but the sniff of the page and of the server accept it. */
export const mp4Bytes = (): Uint8Array => new Uint8Array([0, 0, 0, 24, ...ascii("ftypisom"), 0, 0, 0, 0, ...ascii("isomiso2"), ...new Array<number>(2048).fill(1)]);
export const pdfBytes = (): Uint8Array => new Uint8Array([...ascii("%PDF-1.7\n"), ...new Array<number>(512).fill(65)]);
