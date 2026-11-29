import type { ImportRefusedReason } from "./errors";

export interface ConvertedImage {
  bytes: Uint8Array;
  type: string;
}

/** What the conversion gives back. It holds plain data only, because it crosses the border of the worker. */
export interface ConvertOutput {
  /** The HTML of `mammoth`. An image has the address `docx-image:<index>` or `docx-lost:type` or `docx-lost:size`. */
  html: string;
  images: ConvertedImage[];
  /** The count of each loss that the conversion found, by key. */
  counts: Record<string, number>;
}

export interface ConvertRequest {
  bytes: Uint8Array;
}

export type ConvertResponse = { ok: true; output: ConvertOutput } | { ok: false; reason: ImportRefusedReason; limit?: string };
