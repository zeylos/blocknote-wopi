import { MISSING_IMAGE } from "../profiles/docs/missing";
import { positiveNumber } from "../config";
import { errorCodeOf } from "../relay";
import { readErrorBody } from "../relay/errorBody";
import { assetIdOfBytes, downloadName, extOfMedia, headOf, isMediaType, sniffMediaType, type MediaType, type UploadKind } from "./sniff";

export { sniffMediaType, type MediaType, type UploadKind };

/** The reasons for which an image does not go in. Each one has a notice. */
export type ImageNotice =
  | "image-type"
  | "image-too-large"
  | "image-dimensions"
  | "image-svg"
  | "media-type"
  | "media-too-large"
  | "download-failed"
  | "file-too-large"
  | "read-only"
  | "network"
  | "busy"
  | "editor-mismatch"
  | "session"
  | "failed"
  | "dropped"
  | "dropped-remote";

export const IMAGE_NOTICES: readonly ImageNotice[] = ["image-type", "image-too-large", "image-dimensions", "image-svg", "media-type", "media-too-large", "download-failed", "file-too-large", "read-only", "network", "busy", "editor-mismatch", "session", "failed", "dropped", "dropped-remote"];

/** The size that the page checks before it sends an image. It equals the default of `MAX_IMAGE_BYTES` of the server, which decides. */
export const PAGE_IMAGE_BYTES = 10 * 1024 * 1024;

/** The size that the page checks before it sends a video, an audio file, or a file. It equals the default of `MAX_MEDIA_BYTES` of the server, which decides. */
export const PAGE_MEDIA_BYTES = 50 * 1024 * 1024;

/** The most media addresses that the page holds at one time, and the most media loads that run at one time. A media address keeps a whole file. */
export const MEDIA_CAP = 2;

/** A media file that the page can play: its address and its sniffed type. */
export interface MediaLoad {
  address: string;
  type: MediaType;
}

export class ImageUploadError extends Error {
  constructor(
    readonly notice: ImageNotice,
    message: string = notice,
    /** The value for the `{name}` of the notice text. */
    readonly detail?: string,
    /** The HTTP status of the answer of the server, when the error comes from one. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "ImageUploadError";
  }
}

/** The error of a request that the page ended with `restartUploads`. The upload tries again, whatever its kind. */
class UploadRestarted extends ImageUploadError {
  constructor() {
    super("network", "The page ended the request to send it again.");
  }
}

/** The pixel limits of the server: the longest side, and the count of pixels. A decoded image costs four bytes for each pixel in each page. */
export const MAX_IMAGE_SIDE = 16_384;
export const MAX_IMAGE_PIXELS = 50_000_000;

export interface UploadedAsset {
  /** The name for the image block: the name of the file. */
  name: string;
  id: string;
  ext: string;
  type: string;
  size: number;
}

export type ImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/svg+xml";

/** The types that the page shows. SVG is not here: the page refuses an SVG at insert and never draws SVG bytes of an asset. */
export const BLOB_TYPES: Readonly<Record<string, ImageType>> = { "image/png": "image/png", "image/jpeg": "image/jpeg", "image/gif": "image/gif", "image/webp": "image/webp" };

/** The `asset:<id>` text of an image address, or null for any other address. The id has 32 lower-case hexadecimal characters. */
export const ASSET_URL = /^asset:([0-9a-f]{32})$/;
export const assetIdOf = (url: unknown): string | null => (typeof url === "string" ? (ASSET_URL.exec(url)?.[1] ?? null) : null);

export { MISSING_IMAGE };

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0): boolean => prefix.every((byte, index) => bytes[at + index] === byte);
const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to));

// The same rule as the server: skip a byte order mark, white space, comments, a doctype, and an XML declaration, then look for `<svg`.
function looksLikeSvg(bytes: Uint8Array): boolean {
  let text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 16 * 1024)).replace(/^\uFEFF/, "");
  for (;;) {
    text = text.replace(/^\s+/, "");
    const skipped = text.replace(/^(<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>)/i, "");
    if (skipped === text) break;
    text = skipped;
  }
  return /^<(?:[A-Za-z_][\w.-]*:)?svg[\s/>]/.test(text);
}

/** The image type from the first bytes, or null for any other file. The file type of the browser does not count. */
export function sniffImageType(bytes: Uint8Array): ImageType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
  return looksLikeSvg(bytes) ? "image/svg+xml" : null;
}

const u16be = (b: Uint8Array, at: number): number => (b[at]! << 8) | b[at + 1]!;
const u16le = (b: Uint8Array, at: number): number => b[at]! | (b[at + 1]! << 8);
const u24le = (b: Uint8Array, at: number): number => b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);
const u32be = (b: Uint8Array, at: number): number => b[at]! * 0x1000000 + ((b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!);

function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) at++;
    else if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) at += 2;
    else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: u16be(bytes, at + 5), width: u16be(bytes, at + 7) };
    else at += 2 + u16be(bytes, at + 2);
  }
  return null;
}

function webpSize(bytes: Uint8Array): { width: number; height: number } | null {
  const kind = ascii(bytes, 12, 16);
  if (kind === "VP8X" && bytes.length >= 30) return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  if (kind === "VP8L" && bytes.length >= 25) {
    const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
  return null;
}

/** The pixel size that the header of a raster image states, or null. The page reads the header and never decodes the image. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  switch (sniffImageType(bytes)) {
    case "image/png":
      return bytes.length >= 24 && ascii(bytes, 12, 16) === "IHDR" ? { width: u32be(bytes, 16), height: u32be(bytes, 20) } : null;
    case "image/gif":
      return bytes.length >= 10 ? { width: u16le(bytes, 6), height: u16le(bytes, 8) } : null;
    case "image/jpeg":
      return jpegSize(bytes);
    case "image/webp":
      return webpSize(bytes);
    default:
      return null;
  }
}

/** True when the pixel size breaks a limit of the server. */
export const tooManyPixels = (size: { width: number; height: number }, maxPixels: number = MAX_IMAGE_PIXELS): boolean =>
  Math.max(size.width, size.height) > MAX_IMAGE_SIDE || size.width * size.height > maxPixels;

const trimmed = (value: number): string => String(Math.round(value * 10) / 10 || Number(value.toPrecision(1)));

/** The number for the `{name}` of the notice "image-too-large": the limit in MB (1 MB is 1 048 576 bytes). The text of the notice has the unit. */
export const megabytesOf = (bytes: number): string => trimmed(bytes / (1024 * 1024));

/** The number for the `{name}` of the notice "image-dimensions": the limit in megapixels. The text of the notice has the unit. */
export const megapixelsOf = (pixels: number): string => trimmed(pixels / 1_000_000);

/** The notice for an answer of the asset routes. The server sends a JSON `code`: the code decides, and the status only breaks a tie. */
export function noticeOfAnswer(status: number, code: string | undefined): ImageNotice {
  if (code === "media-type") return "media-type";
  if (code === "media-too-large") return "media-too-large";
  if (code === "bad-kind") return "failed";
  if (code === "image-type" || status === 415) return "image-type";
  if (code === "image-too-large") return "image-too-large";
  if (code === "image-dimensions") return "image-dimensions";
  if (code === "file-too-large" || status === 413) return "file-too-large";
  if (code === "read-only") return "read-only";
  if (code === "editor-mismatch") return "editor-mismatch";
  if (status === 401) return "session";
  if (status === 429) return "busy";
  return "failed";
}

/** The most bytes that a page keeps of its own uploads, to send them again after the server lost them. */
export const KEPT_BYTES = 100 * 1024 * 1024;

export interface AssetClientOptions {
  /** The origin of the page. */
  origin: string;
  apiBase: string;
  fileId: string;
  token: string;
  /** Replaces `fetch`, for a test. */
  fetch?: typeof fetch;
  /** Replaces the limit of the size check. */
  maxBytes?: number;
  /** Replaces the limit of the size check for a video, an audio file, and a file. */
  maxMediaBytes?: number;
  /** The bytes that the store of the file can hold, from the launch configuration. The page uses it as a hint. */
  assetBudget?: number;
  /** Replaces the limit of the pixel count. */
  maxPixels?: number;
  /** Replaces the limit of the bytes that the client keeps. */
  keptBytes?: number;
  /** Replaces the wait of a reupload after a 429, for a test. */
  sleep?: (ms: number) => Promise<void>;
  /** Replaces the wait between two tries of an upload, and the most tries of an upload that a user starts. A browser test shortens them. */
  retryWaitMs?: number;
  uploadTries?: number;
  /** Tells if the connection of the page to the server is up. The page keeps an upload after a network error only when it is not. */
  connected?: () => boolean;
}

/** The wait before the reupload tries again after the answer 429, and the most tries after the first one. */
export const REUPLOAD_WAIT_MS = 2_000;
export const REUPLOAD_TRIES = 5;
/**
 * The most tries of an upload that a user starts, after an answer 503 or a network error. At 2 s each, a server that stops has two minutes to come back.
 * An answer 429 comes after the wait of the server for a free slot (2 minutes at most), so it has its own, smaller count of tries.
 */
export const UPLOAD_TRIES = 60;
export const BUSY_TRIES = 3;

/** The time before the page revokes the address of a download. Some browsers cancel a download whose address is revoked at once. */
export const DOWNLOAD_REVOKE_MS = 10_000;

interface Kept {
  blob: Blob;
  name: string;
}

/**
 * The assets of one file. It uploads an image, a video, an audio file, or a file, and it turns `asset:<id>` into an address,
 * because an `<img>` and a `<video>` cannot send the bearer token. The four raster types get a `blob:` address of a fixed type,
 * and any other asset shows the missing image. A media file gets one `blob:` address with its sniffed type, and the client holds
 * two at most. `dispose` revokes each `blob:` address.
 */
export class AssetClient {
  private readonly urls = new Map<string, string>();
  private readonly loading = new Map<string, Promise<string>>();
  private readonly mediaLoads = new Map<string, MediaLoad>();
  private readonly mediaLoading = new Map<string, Promise<MediaLoad | null | "aborted">>();
  private readonly mediaAborts = new Map<string, AbortController>();
  private readonly replaced = new WeakSet<AbortController>();
  private readonly inFlight = new Map<AbortController, number>();
  private readonly restarted = new WeakSet<AbortController>();
  private readonly holds = new Map<string, number>();
  private readonly evictedListeners = new Set<(id: string) => void>();
  private readonly downloads = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly aborter = new AbortController();
  // The server gives one large slot to each room. One queue sends the large bodies one at a time, so a drop of several large files and a reupload never meet a 429 of this page.
  private largeQueue: Promise<unknown> = Promise.resolve();
  private readonly kept = new Map<string, Kept>();
  private keptSize = 0;
  private readonly restoredListeners = new Set<(id: string) => void>();
  private readonly keptLateListeners = new Set<(id: string) => void>();
  private disposed = false;
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  readonly maxBytes: number;
  readonly maxMediaBytes: number;
  readonly maxPixels: number;
  /** The bytes of the store that the last answer of the server stated, or undefined before the first answer. */
  used: number | undefined;
  /** The bytes that the store can hold: the last answer of the server, else the launch configuration. */
  budget: number | undefined;

  constructor(private readonly options: AssetClientOptions) {
    this.base = new URL(`${options.apiBase.replace(/\/$/, "")}/assets`, options.origin).toString();
    this.doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.maxBytes = positiveNumber(options.maxBytes) ?? PAGE_IMAGE_BYTES;
    this.maxMediaBytes = positiveNumber(options.maxMediaBytes) ?? PAGE_MEDIA_BYTES;
    this.maxPixels = positiveNumber(options.maxPixels) ?? MAX_IMAGE_PIXELS;
    this.budget = positiveNumber(options.assetBudget);
  }

  // The notice names the limit of this page. The server answer for a too large image gets the same text.
  private limitError(notice: ImageNotice, message: string = notice, status?: number): ImageUploadError {
    if (notice === "image-too-large") return new ImageUploadError(notice, message, megabytesOf(this.maxBytes), status);
    if (notice === "media-too-large") return new ImageUploadError(notice, message, megabytesOf(this.maxMediaBytes), status);
    if (notice === "image-dimensions") return new ImageUploadError(notice, message, megapixelsOf(this.maxPixels), status);
    return new ImageUploadError(notice, message, undefined, status);
  }

  private url(id: string, kind?: UploadKind): string {
    return `${this.base}${id === "" ? "" : `/${id}`}?room=${encodeURIComponent(this.options.fileId)}${kind ? `&kind=${kind}` : ""}`;
  }

  private get headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.options.token}` };
  }

  /**
   * Checks the size, the first bytes, and the pixel size of the file. A raster image above the pixel limits is refused, and so is an SVG
   * (the page never parses or draws it). It throws `ImageUploadError`, and it sends nothing.
   */
  async check(file: Blob): Promise<Uint8Array> {
    if (file.size > this.maxBytes) throw this.limitError("image-too-large");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const type = sniffImageType(bytes);
    if (type === null) throw new ImageUploadError("image-type");
    if (type === "image/svg+xml") throw new ImageUploadError("image-svg");
    const size = imageSize(bytes);
    if (size && tooManyPixels(size, this.maxPixels)) throw this.limitError("image-dimensions");
    return bytes;
  }

  /**
   * The check for a video, an audio file, or a file: the size and the first 64 KiB, with no read of the whole file. The sniffed media
   * type is null for a file that is not media, and that is an error for the kind `media`.
   */
  async checkLarge(file: Blob, kind: "media" | "file"): Promise<MediaType | null> {
    if (file.size > this.maxMediaBytes) throw this.limitError("media-too-large");
    // The store holds the bytes of a kept file already, so a second block for them needs no room.
    const held = this.keeps(file);
    if (!held && this.budget !== undefined && file.size > this.budget - (this.used ?? 0)) throw new ImageUploadError("file-too-large", "The store has no room for the file.");
    const type = sniffMediaType(await headOf(file));
    if (kind === "media" && type === null) throw new ImageUploadError("media-type");
    return type;
  }

  /**
   * Sends an image, a video, an audio file, or a file, and waits for the answer of the server. The kinds `media` and `file` send the
   * `File` itself and read its first 64 KiB only.
   */
  async upload(file: Blob, kind: UploadKind = "image"): Promise<UploadedAsset> {
    if (this.disposed) throw new ImageUploadError("failed", "The session ended.");
    const fileName = (file as { name?: unknown }).name;
    if (kind !== "image") {
      const type = await this.checkLarge(file, kind);
      const name = typeof fileName === "string" ? fileName : "";
      const asset = await this.sendQueued(file, name, kind, file.size, this.options.uploadTries ?? UPLOAD_TRIES).catch((error: unknown) => this.keepCancelled(error, file, name, type));
      this.keep(asset.id, file, name);
      if (kind === "media" && type !== null) this.addMedia(asset.id, new Blob([file], { type }), type);
      return asset;
    }
    const bytes = await this.check(file);
    const name = typeof fileName === "string" ? fileName : "";
    const asset = await this.sendRestarting(bytes, name, bytes.length);
    this.keep(asset.id, new Blob([bytes as BlobPart], { type: sniffImageType(bytes) ?? "" }), name);
    return asset;
  }

  /**
   * An upload that the shutdown of the server cancels stays in the document when it still fails after the last try with the answer 503, or with a
   * network error while the connection of the page is down or the browser is offline: the page keeps the `File` under the identifier that the
   * server gives to these bytes, and the reupload sends it when the server is back. It throws `error` otherwise.
   */
  private async keepCancelled(error: unknown, file: Blob, name: string, type: MediaType | null): Promise<UploadedAsset> {
    if (!(error instanceof ImageUploadError) || this.disposed || !this.mayKeep(error)) throw error;
    const id = await assetIdOfBytes(file).catch(() => null);
    if (id === null) throw error;
    this.keep(id, file, name);
    if (!this.kept.has(id)) throw error;
    for (const listener of [...this.keptLateListeners]) listener(id);
    return { name, id, ext: type === null ? "bin" : extOfMedia(type), type: type ?? "application/octet-stream", size: file.size };
  }

  private mayKeep(error: ImageUploadError): boolean {
    if (error.status === 503) return true;
    if (error.notice !== "network") return false;
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    return offline || this.options.connected?.() === false;
  }

  /** Calls `listener` with the id of a file that the page kept after an upload that failed, so that the block names it before the file is sent. */
  onKeptLate(listener: (id: string) => void): () => void {
    this.keptLateListeners.add(listener);
    return () => this.keptLateListeners.delete(listener);
  }

  /**
   * Sends a body. A body above the image limit waits in the queue of the large bodies. An answer 503 (the server stops) or a network error
   * makes it wait 2 s and try again, up to `tries` times, so the `File` that the call holds goes to the next server. An answer 429 (the
   * server waited for a free large slot in vain) makes it wait 2 s and try again, up to `BUSY_TRIES` times.
   */
  private sendQueued(body: Blob, name: string, kind: UploadKind, size: number, tries: number): Promise<UploadedAsset> {
    const run = async (): Promise<UploadedAsset> => {
      let busy = 0;
      for (let down = 0; ; ) {
        try {
          return await this.send(body, name, kind, size);
        } catch (error) {
          if (!(error instanceof ImageUploadError) || this.disposed) throw error;
          if (error instanceof UploadRestarted) continue;
          if (error.status === 429) {
            if (++busy > Math.min(BUSY_TRIES, tries)) throw error;
          } else if (error.status === 503 || error.notice === "network") {
            if (++down > tries) throw error;
          } else throw error;
          await this.sleep(this.options.retryWaitMs ?? REUPLOAD_WAIT_MS);
        }
      }
    };
    if (size <= this.maxBytes) return run();
    const next = this.largeQueue.then(run, run);
    this.largeQueue = next.catch(() => undefined);
    return next;
  }

  /** An image upload has no retry for an error, but a request that the page ended with `restartUploads` is sent again. */
  private async sendRestarting(bytes: Uint8Array, name: string, size: number): Promise<UploadedAsset> {
    for (;;) {
      try {
        return await this.send(bytes, name, "image", size);
      } catch (error) {
        if (!(error instanceof UploadRestarted) || this.disposed) throw error;
      }
    }
  }

  private async send(body: Uint8Array | Blob, name: string, kind: UploadKind, size: number): Promise<UploadedAsset> {
    // The page ends the request of an early error answer, so that it does not send the rest of a large body for nothing.
    const request = new AbortController();
    const stop = () => request.abort();
    if (this.aborter.signal.aborted) stop();
    this.aborter.signal.addEventListener("abort", stop, { once: true });
    this.inFlight.set(request, Date.now());
    try {
      let res: Response;
      try {
        res = await this.doFetch(this.url("", kind), { method: "POST", headers: { ...this.headers, "Content-Type": "application/octet-stream" }, body: body as BodyInit, signal: request.signal });
      } catch {
        throw this.restarted.has(request) ? new UploadRestarted() : new ImageUploadError("network");
      }
      this.inFlight.delete(request);
      if (res.status !== 200 && res.status !== 201) {
        const error = this.limitError(noticeOfAnswer(res.status, errorCodeOf(await readErrorBody(res))), `POST /api/assets answered ${res.status}`, res.status);
        stop();
        throw error;
      }
      return await this.readAnswer(res, name, size);
    } finally {
      this.inFlight.delete(request);
      this.aborter.signal.removeEventListener("abort", stop);
    }
  }

  /**
   * Ends each upload request that started at `since` or before, so that it tries again at once. The page calls it when the server
   * restarted: a browser can keep the request of a server that stopped pending for ever, after it got an answer early. A request that
   * started later talks to a live server and stays.
   */
  restartUploads(since: number = Date.now()): void {
    for (const [request, startedAt] of [...this.inFlight]) {
      if (startedAt > since) continue;
      this.restarted.add(request);
      request.abort();
    }
  }

  private async readAnswer(res: Response, name: string, size: number): Promise<UploadedAsset> {
    const answer = await res.arrayBuffer().catch(() => undefined);
    let value: Partial<UploadedAsset> & { used?: unknown; budget?: unknown } = {};
    try {
      value = JSON.parse(new TextDecoder().decode(answer)) as typeof value;
    } catch {
      // The check below gives the error.
    }
    if (!value || typeof value !== "object" || typeof value.id !== "string" || !ASSET_URL.test(`asset:${value.id}`)) throw new ImageUploadError("failed", "The server gave no identifier.");
    if (typeof value.used === "number" && Number.isFinite(value.used) && value.used >= 0) this.used = value.used;
    this.budget = positiveNumber(value.budget) ?? this.budget;
    return { name, id: value.id, ext: String(value.ext ?? ""), type: String(value.type ?? ""), size: Number(value.size ?? size) };
  }

  private keep(id: string, blob: Blob, name: string): void {
    const limit = this.options.keptBytes ?? KEPT_BYTES;
    const old = this.kept.get(id);
    if (old) {
      this.keptSize -= old.blob.size;
      this.kept.delete(id);
    }
    if (blob.size > limit) return;
    this.kept.set(id, { blob, name });
    this.keptSize += blob.size;
    for (const [oldest, entry] of this.kept) {
      if (this.keptSize <= limit) break;
      this.kept.delete(oldest);
      this.keptSize -= entry.blob.size;
    }
  }

  /** True when the page keeps this file: the same object, or a file with the same size, name, and time of change. The store holds its bytes already, so they need no room. */
  keeps(file: Blob): boolean {
    const { name, lastModified } = file as { name?: unknown; lastModified?: unknown };
    return [...this.kept.values()].some((entry) => {
      if (entry.blob === file) return true;
      const kept = entry.blob as { lastModified?: unknown };
      return entry.blob.size === file.size && typeof name === "string" && entry.name === name && typeof lastModified === "number" && kept.lastModified === lastModified;
    });
  }

  /** The ids of the uploads that this page made with success and still keeps, the oldest first. */
  keptIds(): string[] {
    return [...this.kept.keys()];
  }

  /** The size of the bytes that the page keeps for an id, or 0. */
  keptBytesOf(id: string): number {
    return this.kept.get(id)?.blob.size ?? 0;
  }

  /** The status of `HEAD` for an asset, or null after a failure of the request. It ignores the addresses that the client holds. */
  async headStatus(id: string): Promise<number | null> {
    if (this.disposed || !ASSET_URL.test(`asset:${id}`)) return null;
    try {
      return (await this.doFetch(this.url(id), { method: "HEAD", headers: this.headers, signal: this.aborter.signal })).status;
    } catch {
      return null;
    }
  }

  /**
   * Sends the kept bytes of an id again, as the kind `file`: the server classes the bytes itself. An answer 429 means that all large
   * slots are busy, so the method waits and tries again. True after a success, and then the listeners of `onRestored` run. False after any failure.
   */
  async reupload(id: string): Promise<boolean> {
    const entry = this.kept.get(id);
    if (!entry || this.disposed) return false;
    try {
      const asset = await this.sendQueued(entry.blob, entry.name, "file", entry.blob.size, REUPLOAD_TRIES);
      if (asset.id !== id || this.disposed) return false;
    } catch {
      return false;
    }
    for (const listener of [...this.restoredListeners]) listener(id);
    return true;
  }

  /** Calls `listener` with the id of an asset that `reupload` sent with success. It returns the function that removes the listener. */
  onRestored(listener: (id: string) => void): () => void {
    this.restoredListeners.add(listener);
    return () => this.restoredListeners.delete(listener);
  }

  /** True when this file holds an asset with this id (`HEAD`). A failure of any kind gives false. */
  async has(id: string): Promise<boolean> {
    if (this.disposed || !ASSET_URL.test(`asset:${id}`)) return false;
    if (this.urls.has(id) || this.mediaLoads.has(id)) return true;
    try {
      const res = await this.doFetch(this.url(id), { method: "HEAD", headers: this.headers, signal: this.aborter.signal });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  /**
   * The address that an `<img>` can show for `url`. A `url` that is not `asset:<id>`, an answer that is not one of the four raster
   * types, and each failure give `MISSING_IMAGE`. The method never throws and never sends a request to another server.
   */
  resolve(url: string): Promise<string> {
    const id = assetIdOf(url);
    if (id === null || this.disposed) return Promise.resolve(MISSING_IMAGE);
    const known = this.urls.get(id);
    if (known !== undefined) return Promise.resolve(known);
    let pending = this.loading.get(id);
    if (!pending) {
      pending = this.load(id).finally(() => this.loading.delete(id));
      this.loading.set(id, pending);
    }
    return pending;
  }

  /** The id of an address that this client made, or null. The copy of an image uses it to write `asset:<id>` back. */
  idOfAddress(address: string): string | null {
    for (const [id, url] of this.urls) if (url === address) return id;
    for (const [id, found] of this.mediaLoads) if (found.address === address) return id;
    return null;
  }

  /** The media address that the client holds for `url` now, or null. It sends no request. */
  peekMedia(url: string): MediaLoad | null {
    const id = assetIdOf(url);
    return id === null ? null : (this.mediaLoads.get(id) ?? null);
  }

  /**
   * The media address for `url`: one `blob:` address for each id, with the type that the bytes state. A request that fails, an answer
   * that is not a media type of the table, and a `url` that is not `asset:<id>` give null. A load that the client ended to make room for a
   * newer one gives "aborted": the asset is good, and the block can ask again. It never throws.
   */
  media(url: string): Promise<MediaLoad | null | "aborted"> {
    const id = assetIdOf(url);
    if (id === null || this.disposed) return Promise.resolve(null);
    const known = this.mediaLoads.get(id);
    if (known) return Promise.resolve(known);
    let pending = this.mediaLoading.get(id);
    if (!pending) {
      pending = this.loadMedia(id).finally(() => this.mediaLoading.delete(id));
      this.mediaLoading.set(id, pending);
    }
    return pending;
  }

  /** Marks the media of `url` as playing, so that a later load does not revoke its address first. It returns the function that ends the mark. */
  holdMedia(url: string): () => void {
    const id = assetIdOf(url);
    if (id === null) return () => undefined;
    this.holds.set(id, (this.holds.get(id) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (this.holds.get(id) ?? 1) - 1;
      if (left <= 0) this.holds.delete(id);
      else this.holds.set(id, left);
    };
  }

  /** Calls `listener` with the id of a media address that the client revoked to make room. It returns the function that removes the listener. */
  onMediaEvicted(listener: (id: string) => void): () => void {
    this.evictedListeners.add(listener);
    return () => this.evictedListeners.delete(listener);
  }

  private addMedia(id: string, blob: Blob, type: MediaType): MediaLoad {
    const old = this.mediaLoads.get(id);
    if (old) return old;
    while (this.mediaLoads.size >= MEDIA_CAP) {
      const ids = [...this.mediaLoads.keys()];
      const victim = ids.find((candidate) => !this.holds.has(candidate)) ?? ids[0]!;
      URL.revokeObjectURL(this.mediaLoads.get(victim)!.address);
      this.mediaLoads.delete(victim);
      for (const listener of [...this.evictedListeners]) listener(victim);
    }
    const made = { address: URL.createObjectURL(blob), type };
    this.mediaLoads.set(id, made);
    return made;
  }

  /** The result of a load that ended with no address: "aborted" when a newer load took its place, else null. */
  private endOf(stop: AbortController): null | "aborted" {
    return this.replaced.has(stop) && !this.disposed ? "aborted" : null;
  }

  private async loadMedia(id: string): Promise<MediaLoad | null | "aborted"> {
    while (this.mediaAborts.size >= MEDIA_CAP) {
      const oldest = this.mediaAborts.keys().next().value!;
      const older = this.mediaAborts.get(oldest)!;
      this.replaced.add(older);
      older.abort();
      this.mediaAborts.delete(oldest);
    }
    const stop = new AbortController();
    this.mediaAborts.set(id, stop);
    const follow = () => stop.abort();
    this.aborter.signal.addEventListener("abort", follow, { once: true });
    try {
      const res = await this.doFetch(this.url(id), { headers: this.headers, signal: stop.signal });
      if (res.status !== 200 || !isMediaType((res.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase())) return null;
      const blob = await res.blob();
      const type = sniffMediaType(await headOf(blob));
      if (this.disposed || type === null) return this.endOf(stop);
      return stop.signal.aborted ? this.endOf(stop) : this.addMedia(id, new Blob([blob], { type }), type);
    } catch {
      return this.endOf(stop);
    } finally {
      this.aborter.signal.removeEventListener("abort", follow);
      if (this.mediaAborts.get(id) === stop) this.mediaAborts.delete(id);
    }
  }

  /**
   * Gives the asset of `url` to the user as a download. The bytes get the type `application/octet-stream`, never the type of the
   * answer, and the page never opens the address. It throws `ImageUploadError` with the notice `download-failed`.
   */
  async download(url: string, name: string): Promise<void> {
    const id = assetIdOf(url);
    if (id === null || this.disposed) throw new ImageUploadError("download-failed");
    let blob: Blob;
    try {
      const res = await this.doFetch(this.url(id), { headers: this.headers, signal: this.aborter.signal });
      if (res.status !== 200) throw new ImageUploadError("download-failed", `GET answered ${res.status}`);
      blob = await res.blob();
    } catch (error) {
      if (this.disposed) return;
      throw error instanceof ImageUploadError ? error : new ImageUploadError("download-failed");
    }
    if (this.disposed) return;
    const address = URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = address;
    link.download = downloadName(name);
    link.rel = "noopener";
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    this.downloads.set(address, setTimeout(() => this.revokeDownload(address), DOWNLOAD_REVOKE_MS));
  }

  private revokeDownload(address: string): void {
    clearTimeout(this.downloads.get(address));
    this.downloads.delete(address);
    URL.revokeObjectURL(address);
  }

  /** The bytes and the type of an asset of this file, or null for each failure. The type is one of the four raster types. */
  private async fetchRaster(id: string): Promise<{ bytes: Uint8Array; type: string } | null> {
    try {
      const res = await this.doFetch(this.url(id), { headers: this.headers, signal: this.aborter.signal });
      const type = (res.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (res.status !== 200 || BLOB_TYPES[type] === undefined) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      return this.disposed || sniffImageType(bytes) !== type ? null : { bytes, type };
    } catch {
      return null;
    }
  }

  /** The bytes of the image `url` (`asset:<id>`) with its type, for an export. It makes no `blob:` address. Each failure gives null. */
  async bytes(url: string): Promise<{ bytes: Uint8Array; type: ImageType } | null> {
    const id = assetIdOf(url);
    if (id === null || this.disposed) return null;
    const found = await this.fetchRaster(id);
    return found ? { bytes: found.bytes, type: BLOB_TYPES[found.type]! } : null;
  }

  private async load(id: string): Promise<string> {
    const found = await this.fetchRaster(id);
    if (!found) return MISSING_IMAGE;
    const address = URL.createObjectURL(new Blob([found.bytes as BlobPart], { type: BLOB_TYPES[found.type]! }));
    this.urls.set(id, address);
    return address;
  }

  /** Revokes each address and stops each request. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.aborter.abort();
    for (const address of this.urls.values()) if (address.startsWith("blob:")) URL.revokeObjectURL(address);
    for (const { address } of this.mediaLoads.values()) URL.revokeObjectURL(address);
    for (const address of [...this.downloads.keys()]) this.revokeDownload(address);
    this.urls.clear();
    this.loading.clear();
    this.mediaLoads.clear();
    this.mediaLoading.clear();
    this.mediaAborts.clear();
    this.holds.clear();
    this.evictedListeners.clear();
    this.kept.clear();
    this.keptSize = 0;
    this.restoredListeners.clear();
  }
}
