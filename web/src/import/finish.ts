import type { ImportResult } from "../export/types";
import { Refused, canonicalBlocks, type BlockOut } from "../profiles/docs/canonical";
import { checkBytes } from "../profiles/docs/limits";
import { measure } from "../profiles/docs/measure";
import { FORMAT_VERSION, SCHEMA_VERSION } from "../profiles/docs/shape";
import type { ParseError } from "../profiles/types";
import { ImportRefused } from "./errors";
import type { ImageStore } from "./images";
import type { Losses } from "./losses";

/** The refusal of a limit of the docs profile or of the Markdown codec. A fault of the shape is a fault of the import code. */
export function refusalOf(error: ParseError): ImportRefused {
  if (error.code === "too-large") return new ImportRefused("too-large", error.message);
  if (error.code === "too-deep") return new ImportRefused("too-deep", error.message);
  if (error.code === "too-complex") return new ImportRefused("too-complex", error.message);
  if (error.code === "too-slow") return new ImportRefused("too-slow", error.message);
  return new ImportRefused("failed", error.message);
}

/**
 * Reads the blocks with the reader of the docs profile in its strict mode, so that the result is the canonical form that the parser
 * accepts, and checks each limit of the profile. An import that breaks a limit is refused: nothing is cut.
 */
export function finish(raw: unknown[], store: ImageStore, losses: Losses): ImportResult {
  let blocks: BlockOut[];
  try {
    blocks = canonicalBlocks(raw, { strict: true });
  } catch (error) {
    if (error instanceof Refused) throw refusalOf(error.error);
    throw error;
  }
  const measured = measure(blocks);
  if (measured.error) throw refusalOf(measured.error);
  const bytes = new TextEncoder().encode(JSON.stringify({ format: FORMAT_VERSION, schema: SCHEMA_VERSION, blocks })).length;
  const tooLarge = checkBytes(bytes);
  if (tooLarge) throw refusalOf(tooLarge);
  return { blocks, images: store.images, losses: losses.list() };
}
