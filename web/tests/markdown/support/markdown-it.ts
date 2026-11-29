import MarkdownIt from "markdown-it";

// Plain markdown-it: the footnote and task list plugins of the experiment are not installed. Both sides of a comparison use the same parser.
const renderer = new MarkdownIt({ html: true, linkify: true });
const INLINE = new Set(["EM", "STRONG", "DEL", "S", "CODE", "A", "SUP"]);
const BLOCK = new Set(["P", "LI", "UL", "OL", "BLOCKQUOTE", "TABLE", "TH", "TD", "TR", "PRE", "H1", "H2", "H3", "H4", "H5", "H6", "SECTION"]);

export const render = (markdown: string): string => renderer.render(markdown);

export interface Signature {
  /** Visible words. */
  text: string;
  /** Inline context of each visible character. */
  chars: string;
  /** Block skeleton. */
  blocks: string;
}

export function signature(markdown: string): Signature {
  const div = document.createElement("div");
  div.innerHTML = renderer.render(markdown);
  const chars: string[] = [];
  const blocks: string[] = [];
  let text = "";
  const walk = (node: Node, inline: string[], block: string): void => {
    if (node.nodeType === 3) {
      for (const ch of ((node as Text).data).replace(/[\s\u00a0]+/g, " ")) {
        text += ch;
        chars.push(ch === " " ? " " : `${ch}|${inline.join(",")}`);
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName;
    if (tag === "IMG") {
      text += `[img ${el.getAttribute("src")} ${el.getAttribute("alt")}]`;
      chars.push(`img|${el.getAttribute("src")}|${inline.join(",")}`);
      return;
    }
    if (tag === "BR") {
      text += "\n";
      chars.push(`br|${inline.filter((x) => !x.startsWith("A")).join(",")}`);
      return;
    }
    if (tag === "INPUT") {
      chars.push(`check:${(el as HTMLInputElement).checked}`);
      return;
    }
    let nextInline = inline;
    let nextBlock = block;
    if (INLINE.has(tag)) nextInline = [...inline, tag === "A" ? `A=${el.getAttribute("href")}` : tag === "S" ? "DEL" : tag].sort();
    if (BLOCK.has(tag)) {
      const start = tag === "OL" && el.getAttribute("start") ? el.getAttribute("start") : "";
      const style = el.getAttribute("style") ? `{${el.getAttribute("style")}}` : "";
      nextBlock = `${block}/${tag}${start}${style}`;
      blocks.push(nextBlock);
      text += " ";
      chars.push(" ");
    }
    for (const child of Array.from(el.childNodes)) walk(child, [...new Set(nextInline)], nextBlock);
  };
  for (const child of Array.from(div.childNodes)) walk(child, [], "");
  const squash = (items: string[]) => items.filter((c, i) => !(c === " " && (i === 0 || items[i - 1] === " ")));
  return {
    text: text.split(/[\s\u00a0]+/).filter(Boolean).join(" "),
    chars: squash(chars).join("\u0001"),
    blocks: blocks.join("\n"),
  };
}

export type Difference = "same" | "content" | "structure" | "style" | "markup-only";

/** How markdown-it sees the difference between two Markdown strings. */
export function classify(a: string, b: string): Difference {
  const x = signature(a);
  const y = signature(b);
  if (x.text !== y.text) return "content";
  if (x.blocks !== y.blocks) return "structure";
  if (x.chars !== y.chars) return "style";
  if (render(a).replace(/\s+/g, " ") !== render(b).replace(/\s+/g, " ")) return "markup-only";
  return "same";
}
