import { checkOpened } from "./check";
import { decode, readLines } from "./envelope";
import { LIMITS, TOO_MANY_LINES, checkBytes } from "./limits";
import type { ParseError, ParseResult, ParseRun, ProfileBlock, ProfileMeta } from "../types";

interface Block {
  type: "paragraph";
  content: { type: "text"; text: string; styles: Record<string, never> }[];
  props?: { eol: string };
}

const refusal = (error: ParseError): ParseRun => ({ result: { ok: false, error } });

/**
 * The parser alone. It does not import the editor schema, so a worker can load it.
 * The `check` of the answer compares the bytes of the file with the bytes that the blocks give.
 */
export function parseRun(bytes: Uint8Array): ParseRun {
  const tooLarge = checkBytes(bytes.length);
  if (tooLarge) return refusal(tooLarge);
  try {
    const text = decode(bytes);
    if (text === null) return refusal({ code: "not-utf8", message: "The file is not valid UTF-8 text." });
    const { lines, meta: facts } = readLines(text);
    const meta: ProfileMeta = { ...facts };
    if (lines.length > LIMITS.maxBlocks) return refusal(TOO_MANY_LINES);
    const blocks: Block[] = [];
    for (const line of lines) {
      const block: Block = { type: "paragraph", content: line.text === "" ? [] : [{ type: "text", text: line.text, styles: {} }] };
      if (line.before !== "" && line.before !== facts.eol) block.props = { eol: line.before };
      blocks.push(block);
    }
    return { result: { ok: true, blocks: blocks as unknown as ProfileBlock[], meta }, check: () => checkOpened(bytes, blocks as unknown as ProfileBlock[], meta) };
  } catch (error) {
    return refusal({ code: "internal", message: error instanceof Error ? error.message : String(error) });
  }
}

export const parse = (bytes: Uint8Array): ParseResult => parseRun(bytes).result;
