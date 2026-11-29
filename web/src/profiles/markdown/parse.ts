import { checkOpened } from "./check";
import { openEnvelope } from "./envelope";
import { checkBytes, checkLines, checkTree } from "./limits";
import { readMarkdown } from "./read";
import type { ParseError, ParseResult, ParseRun, ProfileBlock } from "../types";

const refusal = (error: ParseError): ParseRun => ({ result: { ok: false, error } });

/**
 * The parser alone. It does not import the editor schema, so a worker can load it.
 * The `check` of the answer runs the check at open on the tree and the blocks of this parse, with no second parse of the file.
 */
export function parseRun(bytes: Uint8Array): ParseRun {
  const tooLarge = checkBytes(bytes.length);
  if (tooLarge) return refusal(tooLarge);
  try {
    const envelope = openEnvelope(bytes);
    if (!envelope) return refusal({ code: "not-utf8", message: "The file is not valid UTF-8 text." });
    const tooDeepLines = checkLines(envelope.text);
    if (tooDeepLines) return refusal(tooDeepLines);
    const read = readMarkdown(envelope.text, checkTree);
    if (!read.ok) return refusal(read.error);
    const blocks = read.blocks as unknown as ProfileBlock[];
    return { result: { ok: true, blocks, meta: envelope.meta }, check: () => checkOpened(envelope.text, read.tree, read.blocks) };
  } catch (error) {
    if (error instanceof RangeError) return refusal({ code: "too-deep", message: "The nesting is too deep to read." });
    return refusal({ code: "internal", message: error instanceof Error ? error.message : String(error) });
  }
}

export const parse = (bytes: Uint8Array): ParseResult => parseRun(bytes).result;
