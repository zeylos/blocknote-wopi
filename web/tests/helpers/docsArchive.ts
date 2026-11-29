import { createHash } from "node:crypto";
import { unzipSync, zipSync, type Zippable } from "fflate";

export const IMAGE_EXTENSIONS = ["png", "jpg", "gif", "webp", "svg"] as const;

const MODIFIED = new Date(2020, 0, 1).getTime();

export interface AssetFile {
  id: string;
  ext: string;
  /** The entry name in the archive. */
  entry: string;
  bytes: Uint8Array;
}

/** The identifier of an image: the first 32 hexadecimal characters of the SHA-256 of its bytes. */
export const assetId = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex").slice(0, 32);

export function assetFile(bytes: Uint8Array, ext = "png"): AssetFile {
  const id = assetId(bytes);
  return { id, ext, entry: `assets/${id}.${ext}`, bytes };
}

export interface ArchiveOptions {
  assets?: readonly AssetFile[];
  info?: Record<string, unknown> | string | null;
  /** Extra entries, by name. They are added as they are. */
  extra?: Record<string, Uint8Array | string>;
}

const encoder = new TextEncoder();
const bytesOf = (value: string | Uint8Array): Uint8Array => (typeof value === "string" ? encoder.encode(value) : value);

/** A `.docs` archive as the server writes it: `info.json` and `document.json`, then the assets. */
export function docsArchive(documentJson: string | Uint8Array, options: ArchiveOptions = {}): Buffer {
  const info = options.info === undefined ? { format: 1, schema: 1, generator: "blocknote-wopi" } : options.info;
  const files: Zippable = {};
  const add = (name: string, data: Uint8Array, level: 0 | 6) => {
    files[name] = [data, { level, mtime: MODIFIED }];
  };
  if (info !== null) add("info.json", bytesOf(typeof info === "string" ? info : JSON.stringify(info)), 6);
  add("document.json", bytesOf(documentJson), 6);
  for (const asset of options.assets ?? []) add(asset.entry, asset.bytes, 0);
  for (const [name, data] of Object.entries(options.extra ?? {})) add(name, bytesOf(data), 6);
  return Buffer.from(zipSync(files));
}

/** The entries of a `.docs` archive, by name. */
export function archiveEntries(archive: Uint8Array): Record<string, Uint8Array> {
  return unzipSync(archive);
}

/** The bytes of `document.json` inside a `.docs` archive. */
export function documentOfArchive(archive: Uint8Array): Uint8Array {
  const entry = archiveEntries(archive)["document.json"];
  if (!entry) throw new Error("The archive has no document.json.");
  return entry;
}

/** The names of the asset entries of an archive, sorted. */
export const assetEntries = (archive: Uint8Array): string[] =>
  Object.keys(archiveEntries(archive))
    .filter((name) => name.startsWith("assets/"))
    .sort();

export const documentJson = (blocks: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({ format: 1, schema: 1, ...extra, blocks });
