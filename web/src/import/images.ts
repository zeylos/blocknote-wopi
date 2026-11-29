import type { ImportedImage } from "../export/types";
import { ImportRefused } from "./errors";
import { IMPORT_LIMITS, MIB } from "./limits";

export type RasterType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const startsWith = (bytes: Uint8Array, signature: readonly number[], at = 0): boolean => signature.every((value, i) => bytes[at + i] === value);

/** The type of a raster image from its first bytes: PNG, JPEG, GIF, or WebP. Any other content gives null. */
export function sniffImage(bytes: Uint8Array): RasterType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

export type DataUrl = { kind: "bytes"; bytes: Uint8Array } | { kind: "too-large" } | { kind: "invalid" };

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decodes a `data:` address in base64. The size check comes before the decode. */
export function bytesOfDataUrl(url: string): DataUrl {
  const comma = url.indexOf(",");
  if (!/^data:/i.test(url) || comma < 0 || !/;base64$/i.test(url.slice(0, comma))) return { kind: "invalid" };
  const payload = url.slice(comma + 1).replace(/\s+/g, "");
  if ((payload.length * 3) / 4 > IMPORT_LIMITS.imageBytes) return { kind: "too-large" };
  if (payload.length % 4 === 1 || !BASE64.test(payload)) return { kind: "invalid" };
  try {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return { kind: "bytes", bytes };
  } catch {
    return { kind: "invalid" };
  }
}

export type Admitted = { ok: true; key: string } | { ok: false; loss: "image-type" | "image-size" };

/** Refuses an import that holds more images than the count bound, or more image bytes than the bound of the sum. */
export function checkImageTotals(count: number, total: number): void {
  if (count > IMPORT_LIMITS.images) throw new ImportRefused("too-complex", `${IMPORT_LIMITS.images} images`);
  if (total > IMPORT_LIMITS.imagesBytes) throw new ImportRefused("too-large", `${IMPORT_LIMITS.imagesBytes / MIB} MiB of images in all`);
}

/** The images of one import. An image above the size bound is a loss. A count or a sum above its bound refuses the import. */
export class ImageStore {
  readonly images = new Map<string, ImportedImage>();
  private total = 0;

  add(bytes: Uint8Array): Admitted {
    const type = sniffImage(bytes);
    if (!type) return { ok: false, loss: "image-type" };
    if (bytes.length > IMPORT_LIMITS.imageBytes) return { ok: false, loss: "image-size" };
    checkImageTotals(this.images.size + 1, this.total + bytes.length);
    const key = `img${this.images.size + 1}`;
    this.images.set(key, { bytes, type });
    this.total += bytes.length;
    return { ok: true, key };
  }
}
