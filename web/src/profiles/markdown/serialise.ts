import { blocksToRoot } from "./from-blocks";
import type { MdBlock } from "./blocks";
import { closeEnvelope } from "./envelope";
import { frontMatterKind, stringifyMdast } from "./remark";
import type { ProfileBlock, ProfileMeta } from "../types";

/** The Markdown text of the blocks, before the file envelope. */
export function blocksToMarkdown(blocks: readonly ProfileBlock[]): string {
  const root = blocksToRoot(blocks as unknown as readonly MdBlock[]);
  let markdown = stringifyMdast(root);
  // A first paragraph with a "+++" line would read as TOML front matter when a closing "+++" line follows.
  if (root.children[0]?.type !== "toml" && /^\+\+\+[ \t]*\n/.test(markdown) && frontMatterKind(markdown) === "toml") markdown = `\\${markdown}`;
  return markdown;
}

export function serialise(blocks: readonly ProfileBlock[], meta: ProfileMeta): Uint8Array {
  return closeEnvelope(blocksToMarkdown(blocks), meta);
}
