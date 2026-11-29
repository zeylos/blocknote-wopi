import type { InlineItem } from "./blocks";
import { isLink, isLinkReference, isText } from "./blocks";

/**
 * Hidden wrap data of a block. A Markdown soft line break loads as one space. The block keeps the
 * hash of its loaded text and the offsets of those spaces, so an untouched block saves byte for byte.
 */
export interface WrapData {
  hash: string;
  offsets: number[];
}

const ATOM_CHAR = "￼";

/** Plain text of inline content. Each atom counts as one fixed character, so offsets stay stable. */
export function flattenInline(content: readonly (InlineItem | string)[] | undefined): string {
  let out = "";
  for (const item of content ?? []) {
    if (typeof item === "string") out += item;
    else if (isText(item)) out += item.text;
    else if (isLink(item) || isLinkReference(item)) out += item.content.map((run) => run.text).join("");
    else out += ATOM_CHAR;
  }
  return out;
}

/** cyrb53: a 53-bit string hash, written in base 36. */
export function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Format: `<hash>:<delta>,<delta>,...` with the offset deltas in base 36. */
export function encodeWrap(content: readonly InlineItem[], offsets: readonly number[]): string {
  if (offsets.length === 0) return "";
  let last = 0;
  const deltas = offsets.map((offset) => {
    const delta = offset - last;
    last = offset;
    return delta.toString(36);
  });
  return `${hashText(flattenInline(content))}:${deltas.join(",")}`;
}

export function decodeWrap(value: unknown): WrapData | null {
  if (typeof value !== "string" || value === "") return null;
  const colon = value.indexOf(":");
  if (colon < 1) return null;
  const offsets: number[] = [];
  let last = 0;
  for (const part of value.slice(colon + 1).split(",")) {
    const delta = Number.parseInt(part, 36);
    if (!Number.isSafeInteger(delta) || delta < 0) return null;
    last += delta;
    offsets.push(last);
  }
  return { hash: value.slice(0, colon), offsets };
}

/** Offsets of the soft breaks to write, or an empty list when the text changed since load. */
export function softBreakOffsets(content: readonly (InlineItem | string)[] | undefined, wrapProp: unknown): number[] {
  const data = decodeWrap(wrapProp);
  if (!data) return [];
  const text = flattenInline(content);
  if (hashText(text) !== data.hash) return [];
  return data.offsets.filter((offset) => text[offset] === " ");
}
