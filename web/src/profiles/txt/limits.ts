import type { ParseError } from "../types";

// These limits protect the main thread: the seed and the first render of the editor. The worker time limit covers the parse.
export const LIMITS = {
  /** Largest `.txt` file that the profile opens, in bytes. */
  maxBytes: 256 * 1024,
  /** Most lines, which is most blocks. The same limit as for Markdown. */
  maxBlocks: 17_000,
};

const refuse = (code: ParseError["code"], message: string): ParseError => ({ code, message });

export function checkBytes(length: number): ParseError | null {
  if (length <= LIMITS.maxBytes) return null;
  return refuse("too-large", `The file has ${length} bytes. The limit is ${LIMITS.maxBytes} bytes.`);
}

export const TOO_MANY_LINES = refuse("too-complex", `The file has more than ${LIMITS.maxBlocks} lines.`);
