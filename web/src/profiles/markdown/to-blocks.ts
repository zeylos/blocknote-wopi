import type { BlockContent, DefinitionContent, ListItem, Paragraph, PhrasingContent, Root, RootContent, Table, Text } from "mdast";
import type { InlineItem, MdBlock, Props, TableContent } from "./blocks";
import { flattenInline } from "./wrap";
import type { InlineResult } from "./inline-to-blocks";
import { inlineToBlocks, wrapProp } from "./inline-to-blocks";

type FlowNode = BlockContent | DefinitionContent | RootContent;

const ALERT = /^\[!([A-Za-z]+)\]/;
const ALERT_TYPES: ReadonlySet<string> = new Set(["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]);

/** The five types of GitHub alert, in any letter case. */
export const isAlertType = (tag: string): boolean => ALERT_TYPES.has(tag.toUpperCase());

const plain = (value: string): InlineItem[] => (value === "" ? [] : [{ type: "text", text: value, styles: {} }]);

type ListKind = "ul" | "ol" | null;
function listKind(block: MdBlock | undefined): ListKind {
  if (!block) return null;
  if (block.type === "bulletListItem") return "ul";
  if (block.type === "numberedListItem") return "ol";
  if (block.type === "checkListItem") return block.props?.["ordered"] ? "ol" : "ul";
  return null;
}

interface Absorbed {
  content: InlineItem[];
  wrap: string;
  children: MdBlock[];
}

// The first paragraph becomes the inline content of the holder block; the other children become child blocks.
function absorb(children: FlowNode[], source: string): Absorbed {
  const [first, ...rest] = children;
  if (first && first.type === "paragraph") {
    const inline = inlineToBlocks(first.children, { source });
    return { content: inline.content, wrap: wrapProp(inline), children: blocksToBlocks(rest, source) };
  }
  return { content: [], wrap: "", children: blocksToBlocks(children, source) };
}

const withWrap = (props: Props, wrap: string): Props => (wrap ? { ...props, wrap } : props);

export interface AlertHead {
  tag: string;
  /** The tag line ends with trailing spaces, which the parser reads as a hard break. */
  hardBreak: boolean;
  /** The inline content of the first paragraph after the tag line. */
  tail: PhrasingContent[];
}

const isBackslashAt = (source: string, offset: number | undefined): boolean => source.charAt(offset ?? -1) === "\\";

// GitHub reads a tag of its five types with trailing spaces as an alert, but not a tag that ends with a backslash break.
function endsWithHardBreak(first: Paragraph, tag: string, rest: string, source: string, topLevel: boolean): boolean {
  const next = first.children[1];
  return topLevel && rest === "" && isAlertType(tag) && next?.type === "break" && !isBackslashAt(source, next.position?.start.offset);
}

function alertTail(first: Paragraph, head: Text, rest: string, hardBreak: boolean): PhrasingContent[] {
  const text = rest.slice(1);
  return text === "" ? first.children.slice(hardBreak ? 2 : 1) : [{ ...head, value: text }, ...first.children.slice(1)];
}

/**
 * The alert tag at the start of a quote, or null when the quote is a normal quote. GitHub shows an alert only in a
 * top-level quote, so a tag line with trailing spaces counts only when `topLevel` is true.
 */
export function alertHead(node: Extract<FlowNode, { type: "blockquote" }>, source: string, topLevel: boolean): AlertHead | null {
  const first = node.children[0];
  const head = first?.type === "paragraph" ? first.children[0] : undefined;
  if (first?.type !== "paragraph" || head?.type !== "text") return null;
  const match = ALERT.exec(head.value);
  // The tree has lost the escape of `\[!NOTE]`, which is no tag.
  if (!match || isBackslashAt(source, head.position?.start.offset)) return null;
  const rest = head.value.slice(match[0].length);
  const hardBreak = endsWithHardBreak(first, match[1] ?? "", rest, source, topLevel);
  if (!(rest === "" ? first.children.length === 1 || hardBreak : rest.startsWith("\n"))) return null;
  return { tag: match[1] ?? "", hardBreak, tail: alertTail(first, head, rest, hardBreak) };
}

function quoteToBlocks(node: Extract<FlowNode, { type: "blockquote" }>, source: string, topLevel: boolean): MdBlock {
  const head = alertHead(node, source, topLevel);
  const kids: FlowNode[] = head ? [...(head.tail.length ? [{ type: "paragraph", children: head.tail } as const] : []), ...node.children.slice(1)] : node.children;
  const absorbed = absorb(kids, source);
  return { type: "quote", props: withWrap({ alert: head?.tag ?? "" }, absorbed.wrap), content: absorbed.content, children: absorbed.children };
}

// An empty GFM task item has no Markdown form, so it is written with one space as content: `- [x] &#x20;`.
function isEmptyTaskContent(item: ListItem, content: InlineItem[]): boolean {
  return item.checked != null && flattenInline(content) === " " && content.length === 1;
}

// The number of each item is not in the tree: a list whose items all carry the same number (`1. 1. 1.`) is read from the source.
function usesOneNumber(list: Extract<FlowNode, { type: "list" }>, source: string): boolean {
  if (!list.ordered || list.children.length < 2) return false;
  const numbers = list.children.map((item) => {
    const offset = item.position?.start.offset;
    return offset === undefined ? null : /^\d+/.exec(source.slice(offset, offset + 12))?.[0];
  });
  return numbers[0] != null && numbers.every((n) => n === numbers[0]);
}

function listToBlocks(list: Extract<FlowNode, { type: "list" }>, prev: MdBlock | undefined, source: string): MdBlock[] {
  const ordered = !!list.ordered;
  const sameNumber = usesOneNumber(list, source);
  return list.children.map((item, i) => {
    const absorbed = absorb(item.children, source);
    const props: Props = { spread: !!item.spread, loose: !!list.spread };
    let type = ordered ? "numberedListItem" : "bulletListItem";
    if (item.checked != null) {
      type = "checkListItem";
      props["checked"] = item.checked;
      props["ordered"] = ordered;
    }
    if (sameNumber) props["sameNumber"] = true;
    if (i === 0) {
      if (ordered && type !== "bulletListItem" && list.start != null && list.start !== 1) props["start"] = list.start;
      if (listKind({ type, props }) === listKind(prev)) props["newList"] = true;
    }
    const empty = isEmptyTaskContent(item, absorbed.content);
    return {
      type,
      props: empty ? props : withWrap(props, absorbed.wrap),
      content: empty ? [] : absorbed.content,
      children: absorbed.children,
    };
  });
}

// BlockNote makes every row of a table as wide as the widest row, and its table plugin repairs a ragged table
// when the editor opens it, which writes to the shared document. The rows are padded here, so that the
// editor has nothing to repair. The file then holds the table with all cells at the first save after an edit.
function tableToBlocks(node: Table, source: string): MdBlock {
  const align = node.align ?? [];
  const alignmentOf = (i: number) => (align[i] === "center" || align[i] === "right" ? align[i] : "left");
  const width = Math.max(0, ...node.children.map((row) => row.children.length));
  const rows = node.children.map((row) => {
    const cells = row.children.map((cell, i) => ({
      type: "tableCell" as const,
      props: { textAlignment: alignmentOf(i) },
      content: inlineToBlocks(cell.children, { table: true, source }).content,
    }));
    for (let i = cells.length; i < width; i++) cells.push({ type: "tableCell", props: { textAlignment: alignmentOf(i) }, content: [] });
    return { cells };
  });
  const content: TableContent = { type: "tableContent", headerRows: 1, rows };
  return { type: "table", content, children: [] };
}

function holder(type: string, props: Props, inline: InlineResult): MdBlock {
  return { type, props: withWrap(props, wrapProp(inline)), content: inline.content, children: [] };
}

function simpleBlock(node: FlowNode, source: string): MdBlock {
  switch (node.type) {
    case "paragraph":
      return holder("paragraph", {}, inlineToBlocks(node.children, { source }));
    case "heading":
      return holder("heading", { level: node.depth }, inlineToBlocks(node.children, { source }));
    case "thematicBreak":
      return { type: "divider", children: [] };
    case "code":
      return { type: "codeBlock", props: { language: node.lang ?? "", meta: node.meta ?? "" }, content: plain(node.value), children: [] };
    case "math":
      return { type: "mathBlock", props: { meta: node.meta ?? "" }, content: plain(node.value), children: [] };
    case "html":
      return { type: "htmlBlock", content: plain(node.value), children: [] };
    case "yaml":
      return { type: "frontMatter", content: plain(node.value), children: [] };
    case "toml":
      return { type: "frontMatter", props: { kind: "toml" }, content: plain(node.value), children: [] };
    case "definition":
      return {
        type: "definition",
        props: { identifier: node.identifier, label: node.label ?? undefined, url: node.url, title: node.title ?? undefined },
        children: [],
      };
    default:
      throw new Error(`unsupported block mdast node: ${(node as { type: string }).type}`);
  }
}

function footnoteToBlocks(node: Extract<FlowNode, { type: "footnoteDefinition" }>, source: string): MdBlock {
  const absorbed = absorb(node.children, source);
  return {
    type: "footnoteDefinition",
    props: withWrap({ identifier: node.identifier, label: node.label ?? undefined }, absorbed.wrap),
    content: absorbed.content,
    children: absorbed.children,
  };
}

export function blocksToBlocks(nodes: readonly FlowNode[], source = "", topLevel = false): MdBlock[] {
  const out: MdBlock[] = [];
  for (const node of nodes) {
    const prev = out[out.length - 1];
    switch (node.type) {
      case "blockquote":
        out.push(quoteToBlocks(node, source, topLevel));
        break;
      case "list":
        for (const item of listToBlocks(node, prev, source)) out.push(item);
        break;
      case "table":
        out.push(tableToBlocks(node, source));
        break;
      case "footnoteDefinition":
        out.push(footnoteToBlocks(node, source));
        break;
      default:
        out.push(simpleBlock(node, source));
    }
  }
  return out;
}

export const rootToBlocks = (root: Root, source = ""): MdBlock[] => blocksToBlocks(root.children, source, true);
