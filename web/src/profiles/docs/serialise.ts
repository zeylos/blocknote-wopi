import { canonicalBlocks } from "./canonical";
import { FORMAT_VERSION, SCHEMA_VERSION } from "./shape";
import type { ProfileBlock } from "../types";

const encoder = new TextEncoder();

// Bytes that `parse` refuses, so that the save gate stops a save after an internal fault. The page never pushes them.
const UNREADABLE = encoder.encode("{");

/**
 * Writes `{"format":1,"schema":1,"blocks":[…]}` with a fixed key order and no white space. The blocks go through the same reader as
 * the parse, in repair mode: an unknown block becomes a paragraph with its text, and an unknown inline element becomes its text.
 * An unknown style, an unknown prop, and a wrong value are dropped. So the bytes hold only what `parse` accepts, except a value above a limit.
 */
export function serialise(blocks: readonly ProfileBlock[]): Uint8Array {
  try {
    const out = canonicalBlocks(blocks, { strict: false });
    return encoder.encode(JSON.stringify({ format: FORMAT_VERSION, schema: SCHEMA_VERSION, blocks: out }));
  } catch {
    return UNREADABLE;
  }
}
