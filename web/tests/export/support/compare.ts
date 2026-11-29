import { calloutKind } from "../../../src/export/markdown";
import { texForCell, texForMarkdown } from "../../../src/export/markdown-escape";
import { readMarkdown } from "../../../src/profiles/markdown/read";
import type { MdBlock } from "../../../src/profiles/markdown/blocks";

/** A block, reduced to what the comparison looks at. */
export interface Cmp {
  type: string;
  text: string;
  /** The styles of the characters that are not white space, as runs. */
  styles: string;
  children: Cmp[];
}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : null);
const str = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const clean = (text: string): string => text.replace(/\r\n?/g, "\n").replace(/\0/g, "�");

interface Ch {
  ch: string;
  key: string;
}

function encode(chars: Ch[]): { text: string; styles: string } {
  const text = chars.map((c) => c.ch).join("");
  const runs: string[] = [];
  let last = "";
  for (const c of chars) {
    if (/\s/.test(c.ch)) continue;
    if (c.key === last) runs[runs.length - 1] += c.ch;
    else {
      runs.push(c.key + ":" + c.ch);
      last = c.key;
    }
  }
  return { text, styles: runs.join("|") };
}

const languageOf = (value: string): string => {
  const word = value.trim().split(/\s+/)[0]?.replace(/`/g, "") ?? "";
  return word === "text" ? "" : word;
};

// A parser merges neighbour autolinks of one address, so the text can be the address more than once.
const isAutolink = (href: string, text: string): boolean => {
  const base = href.replace(/^(https?:\/\/|mailto:)/, "");
  return [text, `http://${text}`, `https://${text}`, `mailto:${text}`].includes(href) || (base !== "" && text.length % base.length === 0 && base.repeat(text.length / base.length) === text);
};

function expectedChars(content: unknown, mode: "block" | "line" | "cell" | "html"): Ch[] {
  const out: Ch[] = [];
  const push = (text: string, key: string) => {
    for (const ch of Array.from(text)) out.push({ ch, key });
  };
  const run = (item: unknown, link: string): { text: string; key: string } | null => {
    const r = typeof item === "string" ? { text: item } : rec(item);
    if (!r) return null;
    const styles = rec(r["styles"]) ?? {};
    const flags = ["bold", "italic", "strike", "underline", "code"].filter((name) => styles[name] === true);
    if (link) flags.push(link);
    let text = clean(str(r["text"]));
    if (mode === "line") text = text.replace(/\n/g, " ");
    return { text, key: flags.sort().join("+") };
  };
  for (const item of Array.isArray(content) ? content : typeof content === "string" ? [content] : []) {
    const node = rec(item);
    if (node?.["type"] === "link") {
      const parts = (Array.isArray(node["content"]) ? node["content"] : []).map((part) => run(part, ""));
      const joined = parts.map((p) => p?.text ?? "").join("");
      const link = isAutolink(str(node["href"]), joined) ? "" : `link=${str(node["href"])}`;
      for (const part of parts) if (part) push(part.text, [...part.key.split("+"), link].filter(Boolean).sort().join("+"));
    } else if (node?.["type"] === "math") {
      let tex = clean(str(node["content"])).replace(/\s+/g, " ").trim();
      if (tex === "") continue;
      if (mode === "cell") tex = texForCell(tex).replace(/\s+/g, " ").trim();
      if (mode !== "html") tex = texForMarkdown(tex).replace(/\s+/g, " ").trim();
      push(mode === "html" ? `$${tex}$` : tex, mode === "html" ? "" : "math");
    } else if (node && node["type"] !== "text") continue;
    else {
      const part = run(item, "");
      if (part) push(part.text, part.key);
    }
  }
  if (mode === "block") {
    while (out[0]?.ch === "\n") out.shift();
    while (out[out.length - 1]?.ch === "\n") out.pop();
  }
  return out;
}

const HTML_FLAGS: Record<string, string> = { "<u>": "underline", "<strong>": "bold", "<em>": "italic", "<del>": "strike" };

function actualChars(content: unknown): Ch[] {
  const out: Ch[] = [];
  const open = new Map<string, number>();
  const push = (text: string, flags: string[]) => {
    const all = [...flags];
    for (const [name, n] of open) if (n > 0) all.push(name);
    const key = [...new Set(all)].sort().join("+");
    for (const ch of Array.from(text)) out.push({ ch, key });
  };
  const runFlags = (styles: Rec): string[] => {
    const flags = ["bold", "italic", "strike", "code"].filter((name) => styles[name] === true);
    if (styles["inlineMath"] === true) flags.push("math");
    return flags;
  };
  const items = Array.isArray(content) ? content : [];
  for (const raw of items) {
    const item = rec(raw);
    if (!item) continue;
    if (item["type"] === "text") push(str(item["text"]), runFlags(rec(item["styles"]) ?? {}));
    else if (item["type"] === "link") {
      const runs = (Array.isArray(item["content"]) ? item["content"] : []).map((r) => rec(r) ?? {});
      const joined = runs.map((r) => str(r["text"])).join("");
      const href = str(item["href"]);
      for (const r of runs) push(str(r["text"]), [...runFlags(rec(r["styles"]) ?? {}), ...(isAutolink(href, joined) ? [] : [`link=${href}`])]);
    } else if (item["type"] === "htmlInline") {
      const value = str(rec(item["props"])?.["value"]);
      const flag = HTML_FLAGS[value];
      const closing = HTML_FLAGS[value.replace("</", "<")];
      if (flag) open.set(flag, (open.get(flag) ?? 0) + 1);
      else if (value.startsWith("</") && closing) open.set(closing, (open.get(closing) ?? 0) - 1);
      else if (value !== "<!-- -->") push(value, []);
    }
  }
  return out;
}

const encodeExpected = (content: unknown, mode: "block" | "line" | "cell" | "html") => encode(expectedChars(content, mode));

function expectedTable(block: Rec): Cmp | null {
  const content = rec(block["content"]);
  const rows = (Array.isArray(content?.["rows"]) ? (content["rows"] as unknown[]) : []).map((row) => (Array.isArray(rec(row)?.["cells"]) ? (rec(row)?.["cells"] as unknown[]) : []).map((c) => rec(c) ?? {}));
  if (Math.max(0, ...rows.map((r) => r.length)) === 0) return null;
  const propsOf = (cell: Rec) => rec(cell["props"]) ?? {};
  const html = rows.flat().some((c) => {
    const p = propsOf(c);
    return Number(p["colspan"] ?? 1) > 1 || Number(p["rowspan"] ?? 1) > 1 || str(p["backgroundColor"], "default") !== "default" || str(p["textColor"], "default") !== "default";
  });
  const headerRows = Number(content?.["headerRows"] ?? 0);
  const headerCols = Number(content?.["headerCols"] ?? 0);
  const lines: string[] = [];
  if (html) {
    rows.forEach((row, r) =>
      lines.push(
        row
          .map((cell, c) => {
            const p = propsOf(cell);
            const tag = r < headerRows || c < headerCols ? "th" : "td";
            const coloured = str(p["backgroundColor"], "default") !== "default" ? "bg" : "";
            const text = encodeExpected(cell["content"], "html");
            return `${tag}:${p["colspan"] ?? 1}:${p["rowspan"] ?? 1}:${coloured}:${text.text}`;
          })
          .join("\u0001"),
      ),
    );
  } else {
    const width = Math.max(...rows.map((r) => r.length));
    const align = Array.from({ length: width }, (_, i) => {
      const a = str(propsOf(rows[0]?.[i] ?? {})["textAlignment"], "left");
      return a === "center" || a === "right" ? a : "left";
    });
    lines.push(`align:${align.join(",")}`);
    for (const row of rows) {
      lines.push(
        Array.from({ length: width }, (_, i) => {
          const e = encodeExpected(row[i]?.["content"] ?? [], "cell");
          return `${e.text}\u0002${e.styles}`;
        }).join("\u0001"),
      );
    }
  }
  return { type: html ? "table:html" : "table", text: lines.join("\n"), styles: "", children: [] };
}

/** The blocks that the export should produce, in the form of the comparison, as far as Markdown can hold them. */
export function expectedBlocks(blocks: unknown, imageOk: (url: string) => boolean): Cmp[] {
  const out: Cmp[] = [];
  const list = Array.isArray(blocks) ? blocks : [];
  let previousNumbered = false;
  for (const raw of list) {
    const block = rec(raw);
    if (!block) continue;
    const type = str(block["type"]);
    const props = rec(block["props"]) ?? {};
    const children = (): Cmp[] => expectedBlocks(block["children"], imageOk);
    let own: Cmp | null = null;
    let contained = false;
    switch (type) {
      case "paragraph": {
        const e = encodeExpected(block["content"], "block");
        own = e.text === "" ? null : { type: "paragraph", ...e, children: [] };
        break;
      }
      case "heading":
        own = { type: `heading:${Math.min(6, Math.max(1, Number(props["level"] ?? 1)))}`, ...encodeExpected(block["content"], "line"), children: [] };
        break;
      case "bulletListItem":
      case "toggleListItem":
        own = { type: "bulletListItem", ...encodeExpected(block["content"], "block"), children: children() };
        contained = true;
        break;
      case "checkListItem": {
        const e = encodeExpected(block["content"], "block");
        own = { type: `checkListItem:${props["checked"] === true ? "x" : "o"}`, ...e, children: children() };
        contained = true;
        break;
      }
      case "numberedListItem": {
        const first = !previousNumbered || props["start"] !== undefined;
        own = { type: first ? `numberedListItem:first:${props["start"] ?? 1}` : "numberedListItem", ...encodeExpected(block["content"], "block"), children: children() };
        contained = true;
        break;
      }
      case "quote":
        own = { type: "quote", ...encodeExpected(block["content"], "block"), children: children() };
        contained = true;
        break;
      case "callout": {
        const emoji = str(props["emoji"], "💡");
        const kind = calloutKind(emoji);
        const body = expectedChars(block["content"], "block");
        if (!kind) {
          const lead = Array.from(emoji.trim() + (emoji.trim() && body.length ? " " : "")).map((ch) => ({ ch, key: "" }));
          own = { type: "quote:NOTE", ...encode([...lead, ...body]), children: children() };
        } else own = { type: `quote:${kind}`, ...encode(body), children: children() };
        contained = true;
        break;
      }
      case "codeBlock": {
        const lang = str(props["language"], "text");
        own = { type: `codeBlock:${languageOf(lang)}`, text: clean(plainOf(block["content"])), styles: "", children: [] };
        break;
      }
      case "diagram":
        own = { type: "codeBlock:mermaid", text: clean(plainOf(block["content"])), styles: "", children: [] };
        break;
      case "mathBlock":
        own = { type: "mathBlock", text: texForMarkdown(clean(plainOf(block["content"]))), styles: "", children: [] };
        break;
      case "divider":
        own = { type: "divider", text: "", styles: "", children: [] };
        break;
      case "pageBreak":
        own = { type: "pageBreak", text: "", styles: "", children: [] };
        break;
      case "table":
        own = expectedTable(block);
        break;
      case "image": {
        const caption = clean(str(props["caption"])).replace(/\s+/g, " ").trim();
        const name = clean(str(props["name"])).replace(/\s+/g, " ").trim();
        const alt = caption || name;
        if (imageOk(str(props["url"]))) own = { type: "image", text: alt, styles: "", children: [] };
        else {
          const e = encode(Array.from(alt || "image").map((ch) => ({ ch, key: "italic" })));
          own = { type: "paragraph", ...e, children: [] };
        }
        break;
      }
      default:
        break;
    }
    previousNumbered = type === "numberedListItem";
    // A parser reads the first paragraph after an empty holder as the content of the holder.
    const lead = own?.children[0];
    if (own && contained && type !== "checkListItem" && own.text === "" && own.styles === "" && lead?.type === "paragraph") {
      own = { ...own, text: lead.text, styles: lead.styles, children: own.children.slice(1) };
    }
    if (own) out.push(own);
    if (!contained) out.push(...children());
  }
  return out;
}

function plainOf(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((p: unknown) => (typeof p === "string" ? p : str(rec(p)?.["text"]))).join("") : "";
}

interface Domish {
  querySelectorAll(selector: string): ArrayLike<Domish>;
  getAttribute(name: string): string | null;
  textContent: string | null;
  tagName: string;
  innerHTML: string;
  cells?: ArrayLike<Domish>;
}

function htmlTableShape(html: string): string {
  const holder = document.createElement("div");
  holder.innerHTML = html;
  const rows = Array.from(holder.querySelectorAll("tr")) as unknown as Domish[];
  return rows
    .map((row) =>
      Array.from(row.cells ?? [])
        .map((cell) => {
          cell.innerHTML = cell.innerHTML.replace(/<br\s*\/?>/g, "\n");
          const bg = /background-color/.test(cell.getAttribute("style") ?? "") ? "bg" : "";
          return `${cell.tagName.toLowerCase()}:${cell.getAttribute("colspan") ?? 1}:${cell.getAttribute("rowspan") ?? 1}:${bg}:${cell.textContent ?? ""}`;
        })
        .join("\u0001"),
    )
    .join("\n");
}

function actualTable(block: MdBlock): Cmp {
  const content = block.content as unknown as { rows: { cells: { props?: Rec; content: unknown }[] }[] };
  const align = (content.rows[0]?.cells ?? []).map((c) => {
    const a = str(c.props?.["textAlignment"], "left");
    return a === "center" || a === "right" ? a : "left";
  });
  const lines = [`align:${align.join(",")}`];
  for (const row of content.rows) {
    lines.push(
      row.cells
        .map((cell) => {
          const e = encode(actualChars(cell.content));
          return `${e.text}\u0002${e.styles}`;
        })
        .join("\u0001"),
    );
  }
  return { type: "table", text: lines.join("\n"), styles: "", children: [] };
}

export interface Parsed {
  blocks: Cmp[];
  /** The `definition` blocks of the file, by label. */
  definitions: Map<string, string>;
}

function actualBlocks(blocks: readonly MdBlock[], definitions: Map<string, string>): Cmp[] {
  const out: Cmp[] = [];
  for (const block of blocks) {
    const props = block.props ?? {};
    const content = block.content;
    const inline = Array.isArray(content) ? content : [];
    const kids = () => actualBlocks(block.children ?? [], definitions);
    const plain = encode(actualChars(inline));
    switch (block.type) {
      case "paragraph": {
        const only = inline.length === 1 ? (inline[0] as { type: string; props?: Rec }) : null;
        if (only?.type === "imageReference") out.push({ type: "image", text: str(only.props?.["alt"]), styles: "", children: [] });
        else out.push({ type: "paragraph", ...plain, children: kids() });
        break;
      }
      case "heading":
        out.push({ type: `heading:${props["level"]}`, ...plain, children: kids() });
        break;
      case "bulletListItem":
        out.push({ type: "bulletListItem", ...plain, children: kids() });
        break;
      case "checkListItem":
        out.push({ type: `checkListItem:${props["checked"] ? "x" : "o"}`, ...plain, children: kids() });
        break;
      case "numberedListItem": {
        const prev = out[out.length - 1];
        const first = props["newList"] === true || !prev || !prev.type.startsWith("numberedListItem");
        out.push({ type: first ? `numberedListItem:first:${props["start"] ?? 1}` : "numberedListItem", ...plain, children: kids() });
        break;
      }
      case "quote": {
        const alert = str(props["alert"]).toUpperCase();
        out.push({ type: alert ? `quote:${alert}` : "quote", ...plain, children: kids() });
        break;
      }
      case "codeBlock":
        out.push({ type: `codeBlock:${str(props["language"])}`, text: plainOfMd(inline), styles: "", children: [] });
        break;
      case "mathBlock":
        out.push({ type: "mathBlock", text: plainOfMd(inline), styles: "", children: [] });
        break;
      case "divider":
        out.push({ type: "divider", text: "", styles: "", children: [] });
        break;
      case "htmlBlock": {
        const value = plainOfMd(inline);
        if (value.trim() === "<!-- pagebreak -->") out.push({ type: "pageBreak", text: "", styles: "", children: [] });
        else if (value.startsWith("<table>")) out.push({ type: "table:html", text: htmlTableShape(value), styles: "", children: [] });
        else out.push({ type: "htmlBlock", text: value, styles: "", children: [] });
        break;
      }
      case "table":
        out.push(actualTable(block));
        break;
      case "definition":
        definitions.set(str(props["identifier"]), str(props["url"]));
        break;
      default:
        out.push({ type: block.type, ...plain, children: kids() });
    }
  }
  return out;
}

const plainOfMd = (inline: unknown[]): string => inline.map((p) => str(rec(p)?.["text"])).join("");

/** Reads the Markdown with the parser of the `md` profile. */
export function parseWithCodec(markdown: string): Parsed {
  const read = readMarkdown(markdown);
  if (!read.ok) throw new Error(read.error.message);
  const definitions = new Map<string, string>();
  return { blocks: actualBlocks(read.blocks, definitions), definitions };
}

export const countBlocks = (blocks: readonly Cmp[]): number => blocks.reduce((n, b) => n + 1 + countBlocks(b.children), 0);

/** Each difference between two block lists, with the path of the block. */
export function diffBlocks(expected: readonly Cmp[], actual: readonly Cmp[], path = ""): { differences: string[]; equal: number } {
  const differences: string[] = [];
  let equal = 0;
  const n = Math.max(expected.length, actual.length);
  for (let i = 0; i < n; i++) {
    const e = expected[i];
    const a = actual[i];
    const where = `${path}/${i}`;
    if (!e || !a) {
      differences.push(`${where}: ${e ? `missing ${e.type}` : `extra ${a?.type}`}`);
      continue;
    }
    const own: string[] = [];
    if (e.type !== a.type) own.push(`type ${e.type} != ${a.type}`);
    if (e.text !== a.text) own.push(`text ${JSON.stringify(e.text)} != ${JSON.stringify(a.text)}`);
    if (e.styles !== a.styles) own.push(`styles ${JSON.stringify(e.styles)} != ${JSON.stringify(a.styles)}`);
    const inner = diffBlocks(e.children, a.children, where);
    differences.push(...own.map((d) => `${where}: ${d}`), ...inner.differences);
    equal += (own.length === 0 ? 1 : 0) + inner.equal;
  }
  return { differences, equal };
}

/** The text of the document in reading order, with no style: what a parser must find in the file. */
export function expectedText(blocks: unknown, imageOk: (url: string) => boolean): string {
  const parts: string[] = [];
  const walk = (list: unknown) => {
    for (const raw of Array.isArray(list) ? list : []) {
      const block = rec(raw);
      if (!block) continue;
      const props = rec(block["props"]) ?? {};
      const type = str(block["type"]);
      const plain = (mode: "block" | "line") => encodeExpected(block["content"], mode).text;
      if (type === "heading") parts.push(plain("line"));
      else if (["paragraph", "bulletListItem", "toggleListItem", "checkListItem", "numberedListItem", "quote"].includes(type)) parts.push(plain("block"));
      else if (type === "callout") {
        const emoji = str(props["emoji"], "💡");
        const kind = calloutKind(emoji);
        parts.push(`[!${kind ?? "NOTE"}]`, kind ? "" : emoji.trim(), plain("block"));
      } else if (type === "mathBlock") parts.push(texForMarkdown(clean(plainOf(block["content"]))));
      else if (["codeBlock", "diagram"].includes(type)) parts.push(clean(plainOf(block["content"])));
      else if (type === "image") {
        const alt = clean(str(props["caption"])).replace(/\s+/g, " ").trim() || clean(str(props["name"])).replace(/\s+/g, " ").trim();
        parts.push(imageOk(str(props["url"])) ? alt : alt || "image");
      } else if (type === "table") {
        const shape = expectedTable(block);
        const mode = shape?.type === "table:html" ? "html" : "cell";
        const rows = rec(block["content"])?.["rows"];
        for (const row of Array.isArray(rows) ? rows : []) {
          const cells = rec(row)?.["cells"];
          for (const cell of Array.isArray(cells) ? cells : []) parts.push(encodeExpected(rec(cell)?.["content"] ?? [], mode).text);
        }
      }
      walk(block["children"]);
    }
  };
  walk(blocks);
  return parts.join("");
}
