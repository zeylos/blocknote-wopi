import { parseRun } from "./parse";
import { serialise } from "./serialise";
import type { CheckResult, ProfileBlock } from "../types";

const FAILED: CheckResult = { class: "risky", items: [{ kind: "failed", line: null }], total: 1 };
const UNSTABLE: CheckResult = { class: "risky", items: [{ kind: "unstable", line: null }], total: 1 };
const UNCHECKED: CheckResult = { class: "unchecked", reason: "failed" };
const BYTES_REFUSED = new Set(["not-utf8", "too-large"]);

/** Plain data with sorted-free comparison: the blocks are JSON, so the key order is the same on both sides. */
const sameBlocks = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Saves the blocks and reads them again. Equal blocks give `none`: the format keeps the document. */
export function checkOpened(blocks: readonly ProfileBlock[]): CheckResult {
  try {
    const again = parseRun(serialise(blocks)).result;
    if (!again.ok) return UNSTABLE;
    return sameBlocks(blocks, again.blocks) ? { class: "none" } : UNSTABLE;
  } catch {
    return FAILED;
  }
}

/** A file that the parse refuses for its bytes gets no check: `unchecked`. A refusal of the content is `risky` with `failed`. */
export function checkDocs(bytes: Uint8Array): CheckResult {
  try {
    const run = parseRun(bytes);
    if (!run.result.ok) return BYTES_REFUSED.has(run.result.error.code) ? UNCHECKED : FAILED;
    return run.check ? run.check() : FAILED;
  } catch {
    return FAILED;
  }
}
