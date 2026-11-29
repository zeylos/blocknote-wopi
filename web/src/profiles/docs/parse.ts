import { Refused, canonicalBlocks, type BlockOut } from "./canonical";
import { checkOpened } from "./check";
import { INVALID, NEWER_FORMAT, UNKNOWN_CONTENT, checkBytes } from "./limits";
import { measure } from "./measure";
import { FORMAT_VERSION, SCHEMA_VERSION } from "./shape";
import type { ParseError, ParseResult, ParseRun, ProfileBlock, ProfileMeta } from "../types";

const decoder = new TextDecoder("utf-8", { fatal: true });
const refusal = (error: ParseError): ParseRun => ({ result: { ok: false, error } });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isVersion = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;

/** Reads the envelope. The result is the list of blocks as JSON, or the refusal. */
function openEnvelope(value: unknown): { blocks: unknown } | ParseError {
  if (!isRecord(value)) return INVALID("the file must hold one object");
  if (!isVersion(value["format"])) return INVALID('the field "format" must be a whole number of 1 or more');
  if (!isVersion(value["schema"])) return INVALID('the field "schema" must be a whole number of 1 or more');
  if (value["format"] > FORMAT_VERSION || value["schema"] > SCHEMA_VERSION) return NEWER_FORMAT;
  for (const key of Object.keys(value)) if (key !== "format" && key !== "schema" && key !== "blocks") return UNKNOWN_CONTENT(`field "${key}"`);
  if (!Array.isArray(value["blocks"])) return INVALID('the field "blocks" must be a list');
  return { blocks: value["blocks"] };
}

function readBlocks(text: string): { blocks: BlockOut[] } | { error: ParseError } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    if (error instanceof RangeError) return { error: { code: "too-deep", message: "The nesting of the file is too deep to read." } };
    return { error: INVALID("the text is not JSON") };
  }
  const opened = openEnvelope(json);
  if ("code" in opened) return { error: opened };
  try {
    const blocks = canonicalBlocks(opened.blocks, { strict: true });
    const measured = measure(blocks);
    return measured.error ? { error: measured.error } : { blocks };
  } catch (error) {
    if (error instanceof Refused) return { error: error.error };
    throw error;
  }
}

/**
 * The parser alone. It does not import the editor schema, so a worker can load it. A file of zero bytes is a new document.
 * The blocks have no id, no prop with its default value, and no empty list, and adjacent runs with equal styles are one run.
 */
export function parseRun(bytes: Uint8Array): ParseRun {
  const tooLarge = checkBytes(bytes.length);
  if (tooLarge) return refusal(tooLarge);
  const meta: ProfileMeta = {};
  if (bytes.length === 0) return { result: { ok: true, blocks: [], meta }, check: () => ({ class: "none" }) };
  try {
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      return refusal({ code: "not-utf8", message: "The file is not valid UTF-8 text." });
    }
    const read = readBlocks(text);
    if ("error" in read) return refusal(read.error);
    const blocks = read.blocks as unknown as ProfileBlock[];
    return { result: { ok: true, blocks, meta }, check: () => checkOpened(blocks) };
  } catch (error) {
    if (error instanceof RangeError) return refusal({ code: "too-deep", message: "The nesting is too deep to read." });
    return refusal({ code: "internal", message: error instanceof Error ? error.message : String(error) });
  }
}

export const parse = (bytes: Uint8Array): ParseResult => parseRun(bytes).result;
