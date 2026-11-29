import type { BlockContent, DefinitionContent, Html, ListItem, PhrasingContent, Root, RootContent, Table, TableCell } from "mdast";
import type { InlineItem, MdBlock, Props, TableContent } from "./blocks";
import { isText } from "./blocks";
import { inlineFromBlocks } from "./inline-from-blocks";
import { softBreakOffsets } from "./wrap";

type FlowNode = BlockContent | DefinitionContent | RootContent;
type Kind = "ul" | "ol";

const props = (block: MdBlock): Props => block.props ?? {};

function plainText(content: MdBlock["content"]): string {
  if (!Array.isArray(content)) return "";
  return content.map((item) => (typeof item === "string" ? item : isText(item) ? item.text : "")).join("");
}

// A task item that the user created has no `ordered` prop and takes the kind of the item before it.
function listKind(block: MdBlock, inherited: Kind | null = null): Kind | null {
  if (block.type === "bulletListItem" || block.type === "toggleListItem") return "ul";
  if (block.type === "numberedListItem") return "ol";
  if (block.type !== "checkListItem") return null;
  const ordered = props(block)["ordered"];
  return ordered === undefined ? (inherited ?? "ul") : ordered ? "ol" : "ul";
}

const inlineOf = (block: MdBlock, softBreaks = true): PhrasingContent[] => {
  const content = Array.isArray(block.content) ? (block.content as InlineItem[]) : [];
  return inlineFromBlocks(content, { softOffsets: softBreaks ? softBreakOffsets(content, props(block)["wrap"]) : [], lineBreaks: softBreaks });
};

// An empty task item has no Markdown form; one space written as a character reference keeps its check state.
const TASK_PLACEHOLDER: Html = { type: "html", value: "&#x20;" };

function bodyOf(block: MdBlock): FlowNode[] {
  const inline = inlineOf(block);
  const first: FlowNode[] = inline.length
    ? [{ type: "paragraph", children: inline }]
    : block.type === "checkListItem"
      ? [{ type: "paragraph", children: [TASK_PLACEHOLDER] }]
      : [];
  return [...first, ...blocksFromBlocks(block.children ?? [], 1)];
}

function quoteFromBlocks(block: MdBlock): FlowNode {
  const tag = props(block)["alert"];
  if (!tag) return { type: "blockquote", children: bodyOf(block) as BlockContent[] };
  // An html node is written verbatim, which keeps "[!NOTE]" from being escaped.
  const head: PhrasingContent[] = [{ type: "html", value: `[!${String(tag)}]` }];
  const inline = inlineOf(block);
  const first: FlowNode = {
    type: "paragraph",
    children: inline.length ? [...head, { type: "text", value: "\n" }, ...inline] : head,
  };
  return { type: "blockquote", children: [first, ...blocksFromBlocks(block.children ?? [], 1)] as BlockContent[] };
}

function tableFromBlocks(block: MdBlock): Table {
  const content = block.content as TableContent;
  const rows = content.rows.map((row) => row.cells.map((cell) => (Array.isArray(cell) ? { content: cell as InlineItem[], props: {} as Props } : cell)));
  const width = Math.max(0, ...rows.map((row) => row.length));
  // BlockNote cells cannot tell "left" from "no alignment", so ":---" comes back as "---".
  const align = Array.from({ length: width }, (_, i) => {
    const a = rows[0]?.[i]?.props?.["textAlignment"];
    return a === "center" || a === "right" ? a : null;
  });
  return {
    type: "table",
    align,
    children: rows.map((row) => ({
      type: "tableRow",
      children: row.map((cell): TableCell => ({ type: "tableCell", children: inlineFromBlocks(cell.content, { table: true }) })),
    })),
  };
}

// The writer puts a blank line after a paragraph that a paragraph or a definition follows, so the reader sees a spread item.
const hasForcedBlank = (body: readonly FlowNode[]) =>
  body.some((node, i) => node.type === "paragraph" && (body[i + 1]?.type === "paragraph" || body[i + 1]?.type === "definition"));

const isSource = (block: MdBlock) => props(block)["loose"] !== undefined;
const majority = (items: readonly MdBlock[], flag: string) => items.filter((b) => props(b)[flag]).length * 2 > items.length;

// The props of one item are hints. The form of the list comes from the whole run of items:
// the first item that has a start or a source decides the start, and a majority of the source items decides the rest.
function listFromBlocks(group: MdBlock[], kind: Kind): FlowNode {
  const sources = group.filter(isSource);
  const decider = group.find((b) => props(b)["start"] !== undefined || isSource(b)) ?? (group[0] as MdBlock);
  return {
    type: "list",
    ordered: kind === "ol",
    start: kind === "ol" ? ((props(decider)["start"] as number | undefined) ?? 1) : null,
    spread: majority(sources, "loose"),
    ...(kind === "ol" && majority(sources, "sameNumber") ? { data: { sameNumber: true } } : {}),
    children: group.map((b): ListItem => {
      const body = bodyOf(b) as BlockContent[];
      return {
        type: "listItem",
        spread: !!props(b)["spread"] || hasForcedBlank(body),
        checked: b.type === "checkListItem" ? !!props(b)["checked"] : null,
        children: body,
      };
    }),
  };
}

const paragraphOf = (block: MdBlock): FlowNode | null => {
  const children = inlineOf(block);
  return children.length ? { type: "paragraph", children } : null;
};

function headingOf(block: MdBlock): FlowNode {
  const level = Number(props(block)["level"] ?? 1);
  // A break fits only a setext heading (level 1 and 2); a deeper heading is written on one line.
  return { type: "heading", depth: level as 1 | 2 | 3 | 4 | 5 | 6, children: inlineOf(block, level <= 2) };
}

function frontMatterOf(block: MdBlock, atStart: boolean): FlowNode {
  // Front matter is only valid first, and with no fence line inside; elsewhere it is written as a code block.
  const value = plainText(block.content);
  const kind = props(block)["kind"] === "toml" ? "toml" : "yaml";
  const fence = kind === "toml" ? /^\+\+\+\s*$/m : /^---\s*$/m;
  return atStart && !fence.test(value) ? { type: kind, value } : { type: "code", lang: kind, meta: null, value };
}

const definitionOf = (block: MdBlock): FlowNode => ({
  type: "definition",
  identifier: String(props(block)["identifier"] ?? ""),
  label: (props(block)["label"] as string | undefined) ?? null,
  url: String(props(block)["url"] ?? ""),
  title: (props(block)["title"] as string | undefined) ?? null,
});

const imageOf = (block: MdBlock): FlowNode => ({
  type: "paragraph",
  children: [{ type: "image", url: String(props(block)["url"] ?? ""), alt: String(props(block)["caption"] || props(block)["name"] || ""), title: null }],
});

function mediaLinkOf(block: MdBlock): FlowNode {
  const url = String(props(block)["url"] ?? "");
  return { type: "paragraph", children: [{ type: "link", url, title: null, children: [{ type: "text", value: String(props(block)["name"] || url) }] }] };
}

const footnoteDefinitionOf = (block: MdBlock): FlowNode => ({
  type: "footnoteDefinition",
  identifier: String(props(block)["identifier"] ?? ""),
  label: (props(block)["label"] as string | undefined) ?? null,
  children: bodyOf(block) as BlockContent[],
});

type NodeBuilder = (block: MdBlock, atStart: boolean) => FlowNode | null;

const NODE_BUILDERS = new Map<string, NodeBuilder>([
  ["paragraph", paragraphOf],
  ["heading", headingOf],
  ["divider", () => ({ type: "thematicBreak" })],
  ["codeBlock", (b) => ({ type: "code", lang: (props(b)["language"] as string) || null, meta: (props(b)["meta"] as string) || null, value: plainText(b.content) })],
  ["mathBlock", (b) => ({ type: "math", meta: (props(b)["meta"] as string) || null, value: plainText(b.content) })],
  ["htmlBlock", (b) => ({ type: "html", value: plainText(b.content) })],
  ["frontMatter", frontMatterOf],
  ["definition", definitionOf],
  ["quote", quoteFromBlocks],
  ["footnoteDefinition", footnoteDefinitionOf],
  ["table", tableFromBlocks],
  ["image", imageOf],
  ["file", mediaLinkOf],
  ["audio", mediaLinkOf],
  ["video", mediaLinkOf],
]);

// A quote and a footnote definition hold their children themselves.
const OWN_CHILDREN = new Set(["quote", "footnoteDefinition"]);

function takeListGroup(blocks: readonly MdBlock[], start: number, kind: Kind): MdBlock[] {
  const group = [blocks[start] as MdBlock];
  while (start + group.length < blocks.length) {
    const next = blocks[start + group.length] as MdBlock;
    if (listKind(next, kind) !== kind || props(next)["newList"]) break;
    group.push(next);
  }
  return group;
}

export function blocksFromBlocks(blocks: readonly MdBlock[], depth = 0): FlowNode[] {
  const out: FlowNode[] = [];
  let previous: Kind | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i] as MdBlock;
    const kind = listKind(b, previous);
    previous = null;
    if (kind) {
      const group = takeListGroup(blocks, i, kind);
      i += group.length - 1;
      out.push(listFromBlocks(group, kind));
      previous = kind;
      continue;
    }
    // A block type that the profile does not know is written as a paragraph of its text, so that a save never throws.
    const node = (NODE_BUILDERS.get(b.type) ?? paragraphOf)(b, out.length === 0 && depth === 0);
    if (node) out.push(node);
    if (!OWN_CHILDREN.has(b.type)) for (const child of blocksFromBlocks(b.children ?? [], depth + 1)) out.push(child);
  }
  return out;
}

// The first node of a document must not be "---": remark-frontmatter reads it as the start of front matter.
function guardLeadingRule(children: FlowNode[]): FlowNode[] {
  const [first, ...rest] = children;
  if (first?.type !== "thematicBreak") return children;
  return [{ type: "html", value: "***" }, ...rest];
}

export const blocksToRoot = (blocks: readonly MdBlock[]): Root => ({
  type: "root",
  children: guardLeadingRule(blocksFromBlocks(blocks)) as RootContent[],
});
