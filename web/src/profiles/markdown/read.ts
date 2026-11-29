import type { Root } from "mdast";
import type { MdBlock } from "./blocks";
import { parseMarkdown } from "./remark";
import { rootToBlocks } from "./to-blocks";
import type { ParseError } from "../types";

export type Read = { ok: true; tree: Root; blocks: MdBlock[] } | { ok: false; error: ParseError };

/**
 * The one way from Markdown text to blocks. The product and the check at open both use it, so that the check saves
 * the same blocks that the product saves. `guard` can refuse the tree before the conversion.
 */
export function readMarkdown(text: string, guard?: (tree: Root) => ParseError | null): Read {
  const tree = parseMarkdown(text);
  const error = guard?.(tree);
  if (error) return { ok: false, error };
  return { ok: true, tree, blocks: rootToBlocks(tree, text) };
}
