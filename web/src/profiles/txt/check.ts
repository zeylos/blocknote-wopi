import { decode, readLines } from "./envelope";
import { parseRun } from "./parse";
import { serialise } from "./serialise";
import type { CheckResult, ProfileBlock, ProfileMeta } from "../types";

const FAILED: CheckResult = { class: "risky", items: [{ kind: "failed", line: null }], total: 1 };
const UNCHECKED: CheckResult = { class: "unchecked", reason: "failed" };
const BYTES_REFUSED = new Set(["not-utf8", "too-large"]);

/** The 1-based line of the byte at `offset`: each line end before it adds one. */
function lineAt(bytes: Uint8Array, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0x0a || (byte === 0x0d && bytes[i + 1] !== 0x0a)) line++;
  }
  return line;
}

function differingLines(before: Uint8Array, after: Uint8Array): number {
  const a = readLines(decode(before) ?? "").lines;
  const b = readLines(decode(after) ?? "").lines;
  let total = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i]?.text !== b[i]?.text || a[i]?.before !== b[i]?.before) total++;
  return total;
}

/** Saves the blocks and compares the bytes with the file. Equal bytes give `none`. */
export function checkOpened(bytes: Uint8Array, blocks: readonly ProfileBlock[], meta: ProfileMeta): CheckResult {
  try {
    const saved = serialise(blocks, meta);
    let first = 0;
    while (first < bytes.length && first < saved.length && bytes[first] === saved[first]) first++;
    if (first === bytes.length && first === saved.length) return { class: "none" };
    return { class: "risky", items: [{ kind: "text", line: lineAt(bytes, first) }], total: Math.max(1, differingLines(bytes, saved)) };
  } catch {
    return FAILED;
  }
}

/** A file that the parse refuses for its bytes gets no check: `unchecked`. A refusal of the content is `risky` with `failed`. */
export function checkTxt(bytes: Uint8Array): CheckResult {
  try {
    const run = parseRun(bytes);
    if (!run.result.ok) return BYTES_REFUSED.has(run.result.error.code) ? UNCHECKED : FAILED;
    return run.check ? run.check() : FAILED;
  } catch {
    return FAILED;
  }
}
