import { BIDI } from "../profiles/docs/mediaHost";

// The media table of the page. The server holds the same table in Go. This module imports no editor code.

export { displayName } from "../profiles/docs/mediaHost";

export type MediaType = "video/mp4" | "audio/mp4" | "video/webm" | "audio/ogg" | "audio/mpeg" | "audio/wav" | "audio/flac";

/** The kind of an upload. The server classes the bytes itself and checks the kind against the class. */
export type UploadKind = "image" | "media" | "file";

/** The bytes that a sniff reads. A `File` is cut to this size before the read. */
export const SNIFF_BYTES = 65_536;

/** The major brands of an MP4 file that a browser plays as video. Each other `ftyp` brand (HEIC, AVIF, QuickTime, 3GP) is a file. */
export const VIDEO_BRANDS: readonly string[] = ["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash", "mmp4", "f4v "];
export const AUDIO_BRANDS: readonly string[] = ["M4A ", "M4B "];

const ascii = (bytes: Uint8Array, from: number, to: number): string => {
  let text = "";
  for (let at = from; at < to && at < bytes.length; at++) text += String.fromCharCode(bytes[at]!);
  return text;
};

// A frame header of MPEG audio: 11 bits of sync, a version that is not reserved, layer III, a bitrate index that is not 0 or 15, and a rate index that is not 3.
function mpegFrame(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || (bytes[1]! & 0xe0) !== 0xe0) return false;
  const version = (bytes[1]! >> 3) & 3;
  const layer = (bytes[1]! >> 1) & 3;
  const bitrate = bytes[2]! >> 4;
  const rate = (bytes[2]! >> 2) & 3;
  return version !== 1 && layer === 1 && bitrate !== 0 && bitrate !== 15 && rate !== 3;
}

/** The media type from the first bytes, or null. The type of the browser and the type of the request never count. */
export function sniffMediaType(bytes: Uint8Array): MediaType | null {
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
    const brand = ascii(bytes, 8, 12);
    if (AUDIO_BRANDS.includes(brand)) return "audio/mp4";
    return VIDEO_BRANDS.includes(brand) ? "video/mp4" : null;
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return ascii(bytes, 4, 64).includes("webm") ? "video/webm" : null;
  if (ascii(bytes, 0, 4) === "OggS") return "audio/ogg";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WAVE") return "audio/wav";
  if (ascii(bytes, 0, 4) === "fLaC") return "audio/flac";
  if (ascii(bytes, 0, 3) === "ID3" || mpegFrame(bytes)) return "audio/mpeg";
  return null;
}

const MEDIA_EXT: Readonly<Record<MediaType, string>> = { "video/mp4": "mp4", "audio/mp4": "m4a", "video/webm": "webm", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/flac": "flac" };

/** True when `type` (the type of an answer, with no parameters) is a media type of the table. */
export const isMediaType = (type: string): type is MediaType => Object.hasOwn(MEDIA_EXT, type);

/** The entry extension that the server gives to a media type. */
export const extOfMedia = (type: MediaType): string => MEDIA_EXT[type];

/** The identifier that the server gives to these bytes: the first 32 hexadecimal characters of their SHA-256. */
export async function assetIdOfBytes(blob: Blob): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  return Array.from(sum.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const isVideoType = (type: string): boolean => type.startsWith("video/");

/** The first bytes of a file or a blob. */
export async function headOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.slice(0, SNIFF_BYTES).arrayBuffer());
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * A name for the `download` attribute: no path separator, no control character, no bidi control character, at most 255 bytes
 * of UTF-8. An empty result gives `file`.
 */
export function downloadName(name: string): string {
  const clean = name.replace(BIDI, "").replace(CONTROL, "").replace(/[\\/]/g, "_").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "").trim();
  const encoder = new TextEncoder();
  let out = "";
  let size = 0;
  for (const char of clean) {
    size += encoder.encode(char).length;
    if (size > 255) break;
    out += char;
  }
  return out === "" || out === "." || out === ".." ? "file" : out;
}
