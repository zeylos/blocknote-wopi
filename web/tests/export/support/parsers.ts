import type { Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

export { expectedText } from "./compare";

const gfm = unified().use(remarkParse).use(remarkGfm);
const math = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

/** A plain GFM parser, with no math: what a reader without math support sees. */
export const parseGfm = (markdown: string): Root => gfm.parse(markdown);
/** The same parser with `remark-math`. */
export const parseMath = (markdown: string): Root => math.parse(markdown);

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"' };

export function textOfHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(lt|gt|amp|quot);/g, (m) => ENTITIES[m] ?? m);
}

/** The text of a tree in document order, with the alt text of images and the text of HTML nodes. */
export function textOfTree(node: Nodes): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
    case "code":
    case "inlineMath" as never:
    case "math" as never:
      return (node as unknown as { value: string }).value;
    case "break":
      return "\n";
    case "html":
      return textOfHtml(node.value);
    case "image":
    case "imageReference":
      return node.alt ?? "";
    default:
      return "children" in node ? (node.children as Nodes[]).map(textOfTree).join("") : "";
  }
}
