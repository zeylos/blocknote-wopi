import type { Literal } from "mdast";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkStringify from "remark-stringify";
import type { Options } from "remark-stringify";
import { unified } from "unified";

declare module "mdast" {
  interface Toml extends Literal {
    type: "toml";
  }
  interface ListData {
    sameNumber?: boolean;
  }
  interface FrontmatterContentMap {
    toml: Toml;
  }
  interface RootContentMap {
    toml: Toml;
  }
}

type FrontMatterKind = "yaml" | "toml";

const FENCES: Record<FrontMatterKind, string> = { yaml: "---", toml: "+++" };

const parsers = {
  none: unified().use(remarkParse).use(remarkGfm).use(remarkMath),
  yaml: unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ["yaml"]).use(remarkMath),
  toml: unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ["toml"]).use(remarkMath),
};

type Handler = NonNullable<Options["handlers"]>["listItem"];

// The default handler numbers each item. A list with `data.sameNumber` writes its start number on every item.
// This copy of the default handler is right only for the indent mode "one", as set below.
const listItem: Handler = (node, parent, state, info) => {
  let bullet = state.bulletCurrent ?? "-";
  if (parent?.type === "list" && parent.ordered) {
    const start = typeof parent.start === "number" && parent.start > -1 ? parent.start : 1;
    bullet = `${start + (parent.data?.sameNumber ? 0 : parent.children.indexOf(node))}${bullet}`;
  }
  const size = bullet.length + 1;
  const tracker = state.createTracker(info);
  tracker.move(bullet + " ".repeat(size - bullet.length));
  tracker.shift(size);
  const exit = state.enter("listItem");
  const value = state.indentLines(state.containerFlow(node, tracker.current()), (line, index, blank) =>
    index ? (blank ? "" : " ".repeat(size)) + line : (blank ? bullet : bullet + " ".repeat(size - bullet.length)) + line,
  );
  exit();
  return value;
};

const stringifier = unified()
  .use(remarkStringify, { handlers: { listItem }, bullet: "-", emphasis: "*", strong: "*", fences: true, rule: "-", listItemIndent: "one", setext: false })
  .use(remarkGfm, { tablePipeAlign: false })
  .use(remarkFrontmatter, ["yaml", "toml"])
  .use(remarkMath);

/** The text has front matter only when its first line is a fence and a closing fence line follows. */
export function frontMatterKind(text: string): FrontMatterKind | null {
  const kind = text.startsWith("---") ? "yaml" : text.startsWith("+++") ? "toml" : null;
  if (!kind) return null;
  const fence = FENCES[kind];
  let start = 0;
  for (let first = true; start <= text.length; first = false) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end);
    if (line.slice(0, 3) === fence && /^[ \t]*$/.test(line.slice(3))) {
      if (!first) return kind;
    } else if (first) return null;
    if (end >= text.length) return null;
    start = end + 1;
  }
  return null;
}

export const parseMarkdown = (markdown: string) => parsers[frontMatterKind(markdown) ?? "none"].parse(markdown);
export const stringifyMdast = (tree: Parameters<typeof stringifier.stringify>[0]) => stringifier.stringify(tree);
