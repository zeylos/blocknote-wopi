import { LINE_END_TEXT, encode, isLineEnd } from "./envelope";
import type { ProfileBlock, ProfileMeta } from "../types";

type Loose = Record<string, unknown>;

const isRecord = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);

// Explicit stacks, not recursion: a deep tree must not overflow the call stack.
function inlineText(content: unknown): string {
  const stack: unknown[] = [content];
  let out = "";
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === "string") out += next;
    else if (Array.isArray(next)) {
      for (let i = next.length - 1; i >= 0; i--) {
        const item: unknown = next[i];
        if (!isRecord(item)) continue;
        if (typeof item["text"] === "string") stack.push(item["text"]);
        else if (item["content"] !== undefined) stack.push(item["content"]);
      }
    }
  }
  return out;
}

function tableText(content: Loose): string {
  const rows = Array.isArray(content["rows"]) ? (content["rows"] as unknown[]) : [];
  return rows
    .map((row) => (isRecord(row) && Array.isArray(row["cells"]) ? (row["cells"] as unknown[]) : []).map((cell) => inlineText(isRecord(cell) ? (cell["content"] ?? cell) : cell)).join("\t"))
    .join("\n");
}

function textOf(block: Loose): string {
  const content = block["content"];
  return isRecord(content) && content["type"] === "tableContent" ? tableText(content) : inlineText(content);
}

/** The blocks in reading order: a block, then its children. */
function flatten(blocks: readonly unknown[]): Loose[] {
  const out: Loose[] = [];
  const stack: unknown[] = [];
  for (let i = blocks.length - 1; i >= 0; i--) stack.push(blocks[i]);
  while (stack.length > 0) {
    const block = stack.pop();
    if (!isRecord(block)) continue;
    out.push(block);
    const children = block["children"];
    if (Array.isArray(children)) for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return out;
}

export function serialise(blocks: readonly ProfileBlock[], meta: ProfileMeta): Uint8Array {
  const eol = isLineEnd(meta["eol"]) ? meta["eol"] : "lf";
  const majority = LINE_END_TEXT[eol];
  const lines = flatten(blocks);
  let text = "";
  lines.forEach((block, index) => {
    if (index > 0) {
      const props = block["props"];
      const own = isRecord(props) ? props["eol"] : undefined;
      text += isLineEnd(own) ? LINE_END_TEXT[own] : majority;
    }
    text += textOf(block).replace(/\r\n|\r|\n/g, majority);
  });
  if (lines.length > 0 && meta["finalNewline"] === "1") text += isLineEnd(meta["finalEol"]) ? LINE_END_TEXT[meta["finalEol"]] : majority;
  return encode(meta["bom"] === "1" ? `\uFEFF${text}` : text);
}
