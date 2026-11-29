import type { ExportBlocks, ExportOptions, ExportResources } from "./types";
import { blockFence, escapeAttribute, escapeText, texForMarkdown } from "./markdown-escape";
import { clean, renderInline, type Lose } from "./markdown-inline";

export const MAX_OUTPUT_BYTES = 50 * 1024 * 1024;

export class ExportTooLarge extends Error {
  readonly limit = MAX_OUTPUT_BYTES;
  constructor(readonly size: number) {
    super(`The Markdown file would be larger than ${MAX_OUTPUT_BYTES} bytes.`);
    this.name = "ExportTooLarge";
  }
}

export interface MarkdownExport {
  text: string;
  /** What the file could not hold, as a key with a count. The keys are: colour, alignment, toggle, nesting, list-number, callout-emoji, empty-paragraph, empty-formula, edge-break, unknown-block, media, image-missing, image-width, column-width, empty-table, table-header. */
  losses: Array<{ key: string; count: number }>;
}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : null);
const str = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);

interface Chunk {
  text: string;
  list: boolean;
}

interface ListState {
  kind: "ul" | "ol" | null;
  variant: number;
}

interface Stored {
  label: string;
}

class Images {
  private readonly known = new Map<string, Stored | null>();
  readonly definitions: string[] = [];
  private bytes = 0;
  private count = 0;

  constructor(private readonly resources: ExportResources) {}

  async get(url: string, title: string): Promise<Stored | null> {
    if (this.known.has(url)) return this.known.get(url) ?? null;
    const image = await Promise.resolve()
      .then(() => this.resources.image(url))
      .catch(() => null);
    if (!image || !/^image\/(png|jpeg|gif|webp)$/.test(image.type)) {
      this.known.set(url, null);
      return null;
    }
    this.bytes += Math.ceil(image.bytes.length / 3) * 4 + 64;
    if (this.bytes > MAX_OUTPUT_BYTES) throw new ExportTooLarge(this.bytes);
    const label = `img-${++this.count}`;
    const quoted = title ? ` "${title.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : "";
    this.definitions.push(`[${label}]: data:${image.type};base64,${base64(image.bytes)}${quoted}`);
    const stored = { label };
    this.known.set(url, stored);
    return stored;
  }
}

// A chunk of 24 576 bytes is a multiple of three, so the parts join to one valid base64 text.
function base64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x6000) parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x6000) as unknown as number[])));
  return parts.join("");
}

interface Ctx {
  images: Images;
  emptyImage: string;
  lose: Lose;
  tick: () => Promise<void> | null;
}

function makeTick(sliceMs: number): () => Promise<void> | null {
  let last = performance.now();
  return () => {
    if (performance.now() - last < sliceMs) return null;
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        last = performance.now();
        resolve();
      }, 0),
    );
  };
}

const LIST_KIND: Record<string, "ul" | "ol"> = { bulletListItem: "ul", checkListItem: "ul", toggleListItem: "ul", numberedListItem: "ol" };

const CALLOUT_KINDS: Record<string, readonly string[]> = {
  NOTE: ["ℹ", "📝", "🗒", "📄", "📋", "✏", "✍", "📖", "📚", "🔖"],
  TIP: ["💡", "✅", "✔", "☑", "🎯", "👍", "🌟", "✨", "🟢"],
  IMPORTANT: ["❗", "❕", "‼", "📌", "📍", "🚩", "⭐", "🔔", "📢", "❓", "❔"],
  WARNING: ["⚠", "🚧", "🟡", "🟠", "⏳"],
  CAUTION: ["🛑", "❌", "🚫", "⛔", "🔥", "💥", "☠", "🔴", "🚨"],
};
const CANONICAL_EMOJI: Record<string, string> = { NOTE: "ℹ", TIP: "💡", IMPORTANT: "❗", WARNING: "⚠", CAUTION: "🛑" };

/** The GitHub alert kind for an emoji, or null when the emoji has no kind. */
export function calloutKind(emoji: string): string | null {
  const bare = emoji.replace(/️/g, "").trim();
  for (const [kind, list] of Object.entries(CALLOUT_KINDS)) if (list.includes(bare)) return kind;
  return null;
}

// The colours of the editor in its light theme (BlockNote 0.57).
const BACKGROUNDS: Record<string, string> = {
  gray: "#ebeced",
  brown: "#e9e5e3",
  red: "#fbe4e4",
  orange: "#f6e9d9",
  yellow: "#fbf3db",
  green: "#ddedea",
  blue: "#ddebf1",
  purple: "#eae4f2",
  pink: "#f4dfeb",
};
const TEXTS: Record<string, string> = {
  gray: "#9b9a97",
  brown: "#64473a",
  red: "#e03e3e",
  orange: "#d9730d",
  yellow: "#dfab01",
  green: "#4d6461",
  blue: "#0b6e99",
  purple: "#6940a5",
  pink: "#ad1a72",
};

const prefixLines = (text: string, first: string, rest: string, blank = ""): string =>
  text
    .split("\n")
    .map((line, i) => (line === "" ? (i === 0 ? first.trimEnd() || blank : blank) : (i === 0 ? first : rest) + line))
    .join("\n");

function loseProps(props: Rec, ctx: Ctx, keys: readonly string[] = ["textColor", "backgroundColor", "textAlignment"]): void {
  for (const key of keys) {
    const value = props[key];
    if (typeof value !== "string") continue;
    if (key === "textAlignment" ? value !== "left" : value !== "default") ctx.lose(key === "textAlignment" ? "alignment" : "colour");
  }
}

const inlineOf = (block: Rec, ctx: Ctx, mode: "block" | "line" = "block"): string => renderInline(block["content"], mode, ctx.lose);

function plainOf(content: unknown): string {
  if (typeof content === "string") return clean(content);
  if (!Array.isArray(content)) return "";
  return clean(content.map((part: unknown) => (typeof part === "string" ? part : str(rec(part)?.["text"]))).join(""));
}

async function renderBlocks(blocks: unknown, ctx: Ctx, state: ListState = { kind: null, variant: 0 }): Promise<Chunk[]> {
  const out: Chunk[] = [];
  if (!Array.isArray(blocks)) return out;
  for (let i = 0; i < blocks.length; i++) {
    const wait = ctx.tick();
    if (wait) await wait;
    const block = rec(blocks[i]);
    if (!block) continue;
    const kind = LIST_KIND[str(block["type"])];
    if (kind) {
      const group = [block];
      while (i + 1 < blocks.length) {
        const next = rec(blocks[i + 1]);
        if (!next || LIST_KIND[str(next["type"])] !== kind) break;
        if (kind === "ol" && rec(next["props"])?.["start"] !== undefined) break;
        group.push(next);
        i++;
      }
      const variant = state.kind === kind ? 1 - state.variant : 0;
      out.push({ text: await renderList(group, kind, variant, ctx), list: true });
      state.kind = kind;
      state.variant = variant;
      continue;
    }
    state.kind = null;
    const chunks = await renderBlock(block, ctx);
    for (const chunk of chunks) out.push(chunk);
    const children = block["children"];
    if (Array.isArray(children) && children.length && !CONTAINERS.has(str(block["type"]))) {
      ctx.lose("nesting");
      for (const chunk of await renderBlocks(children, ctx, state)) out.push(chunk);
    }
  }
  return out;
}

const CONTAINERS = new Set(["quote", "callout"]);
const MAX_LIST_NUMBER = 999_999_999;
const NO_INTERRUPT = /^(?:[-*+]|\d{1,9}[.)])[ \t]*(?:\n|$)|^(?!1[.)])\d{1,9}[.)]/;

async function renderList(group: Rec[], kind: "ul" | "ol", variant: number, ctx: Ctx): Promise<string> {
  const first = rec(group[0]?.["props"]);
  const startProp = typeof first?.["start"] === "number" && Number.isFinite(first["start"]) ? Math.trunc(first["start"]) : 1;
  let number = Math.max(0, startProp);
  const items: string[] = [];
  for (const item of group) {
    const props = rec(item["props"]) ?? {};
    const type = str(item["type"]);
    loseProps(props, ctx);
    if (type === "toggleListItem") ctx.lose("toggle");
    let marker: string;
    if (kind === "ul") marker = variant ? "*" : "-";
    else {
      if (number > MAX_LIST_NUMBER) ctx.lose("list-number");
      marker = `${Math.min(number, MAX_LIST_NUMBER)}${variant ? ")" : "."}`;
      number++;
    }
    const task = type === "checkListItem" ? (props["checked"] === true ? "[x]" : "[ ]") : "";
    let body = inlineOf(item, ctx);
    if (task && body === "") body = "&#x20;";
    const head = task ? `${marker} ${task}` : marker;
    const width = marker.length + 1;
    const indent = " ".repeat(width);
    let text = body === "" ? head : prefixLines(body, `${head} `, indent);
    const children = await renderBlocks(item["children"], ctx);
    children.forEach((chunk, k) => {
      // An empty item, or a numbered item that starts above one, cannot interrupt a paragraph, so it needs a blank line before it.
      const tight = chunk.list && (k === 0 || children[k - 1]?.list) && !(k === 0 && NO_INTERRUPT.test(chunk.text));
      const separator = (k === 0 && body === "" && !task) || tight ? "\n" : "\n\n";
      text += separator + prefixLines(chunk.text, indent, indent);
    });
    items.push(text);
  }
  return items.join("\n");
}

const language = (value: string): string => {
  const word = value.trim().split(/\s+/)[0]?.replace(/`/g, "") ?? "";
  return word === "text" ? "" : word;
};

function fenced(code: string, info: string): string {
  const fence = blockFence(code, "`", 3);
  return code === "" ? `${fence}${info}\n${fence}` : `${fence}${info}\n${code}\n${fence}`;
}

function mathBlock(source: string): string {
  const tex = texForMarkdown(source);
  const fence = blockFence(tex, "$", 2);
  return tex === "" ? `${fence}\n${fence}` : `${fence}\n${tex}\n${fence}`;
}

const one = (text: string): Chunk[] => [{ text, list: false }];

function renderParagraph(block: Rec, props: Rec, ctx: Ctx): Chunk[] {
  loseProps(props, ctx);
  const text = inlineOf(block, ctx);
  if (text === "") {
    ctx.lose("empty-paragraph");
    return [];
  }
  return one(text);
}

function renderHeading(block: Rec, props: Rec, ctx: Ctx): Chunk[] {
  loseProps(props, ctx);
  if (props["isToggleable"] === true) ctx.lose("toggle");
  const level = typeof props["level"] === "number" ? Math.min(6, Math.max(1, Math.trunc(props["level"]))) : 1;
  let text = inlineOf(block, ctx, "line");
  if (text.endsWith("#")) text = `${text.slice(0, -1)}\\#`;
  return one(text === "" ? "#".repeat(level) : `${"#".repeat(level)} ${text}`);
}

async function renderCallout(block: Rec, props: Rec, ctx: Ctx): Promise<Chunk[]> {
  loseProps(props, ctx);
  const emoji = str(props["emoji"], "💡");
  const kind = calloutKind(emoji);
  if (kind && CANONICAL_EMOJI[kind] !== emoji.replace(/️/g, "")) ctx.lose("callout-emoji");
  return one(await container(block, ctx, { kind: kind ?? "NOTE", emoji: kind ? "" : emoji.trim() }));
}

async function renderTableChunks(block: Rec, ctx: Ctx): Promise<Chunk[]> {
  const text = await renderTable(block, ctx);
  return text === null ? [] : one(text);
}

function renderUnknown(block: Rec, ctx: Ctx): Chunk[] {
  ctx.lose("unknown-block");
  const text = Array.isArray(block["content"]) ? inlineOf(block, ctx) : "";
  return text === "" ? [] : one(text);
}

async function renderBlock(block: Rec, ctx: Ctx): Promise<Chunk[]> {
  const props = rec(block["props"]) ?? {};
  const type = str(block["type"]);
  switch (type) {
    case "paragraph":
      return renderParagraph(block, props, ctx);
    case "heading":
      return renderHeading(block, props, ctx);
    case "quote": {
      loseProps(props, ctx, ["textColor", "backgroundColor"]);
      return one(await container(block, ctx, null));
    }
    case "callout":
      return renderCallout(block, props, ctx);
    case "codeBlock":
      return one(fenced(plainOf(block["content"]), language(str(props["language"]))));
    case "diagram":
      return one(fenced(plainOf(block["content"]), "mermaid"));
    case "mathBlock":
      return one(mathBlock(plainOf(block["content"])));
    case "divider":
      return one("---");
    case "pageBreak":
      return one("<!-- pagebreak -->");
    case "table":
      return renderTableChunks(block, ctx);
    case "image":
      return one(await renderImage(props, ctx));
    case "video":
    case "audio":
    case "file":
      return renderMedia(type, props, ctx);
    default:
      return renderUnknown(block, ctx);
  }
}

async function container(block: Rec, ctx: Ctx, alert: { kind: string; emoji: string } | null): Promise<string> {
  let body = inlineOf(block, ctx);
  if (alert?.emoji) body = body === "" ? alert.emoji : `${alert.emoji} ${body}`;
  const parts: string[] = [];
  if (alert) parts.push(body === "" ? `[!${alert.kind}]` : `[!${alert.kind}]\n${body}`);
  else if (body !== "") parts.push(body);
  for (const chunk of await renderBlocks(block["children"], ctx)) parts.push(chunk.text);
  const text = parts.join("\n\n");
  return text === "" ? ">" : prefixLines(text, "> ", "> ", ">");
}

async function renderImage(props: Rec, ctx: Ctx): Promise<string> {
  loseProps(props, ctx, ["backgroundColor", "textAlignment"]);
  if (typeof props["previewWidth"] === "number") ctx.lose("image-width");
  const caption = clean(str(props["caption"])).replace(/\s+/g, " ").trim();
  const name = clean(str(props["name"])).replace(/\s+/g, " ").trim();
  const alt = caption || name;
  const stored = await ctx.images.get(str(props["url"]), caption && name && caption !== name ? name : "");
  if (!stored) {
    ctx.lose("image-missing");
    return renderInline([{ type: "text", text: alt || ctx.emptyImage, styles: { italic: true } }], "block", ctx.lose);
  }
  return `![${escapeText(alt, false)}][${stored.label}]`;
}

const MEDIA_LABELS: Readonly<Record<string, string>> = { video: "Video", audio: "Audio", file: "File" };

/** A video, an audio, or a file block: the file cannot go into the Markdown text, so the kind, the name, and the caption stay. */
function renderMedia(type: string, props: Rec, ctx: Ctx): Chunk[] {
  loseProps(props, ctx, ["backgroundColor", "textAlignment"]);
  ctx.lose("media");
  const name = clean(str(props["name"])).replace(/\s+/g, " ").trim();
  const caption = clean(str(props["caption"])).replace(/\s+/g, " ").trim();
  const label = MEDIA_LABELS[type] ?? "File";
  const line = renderInline([{ type: "text", text: name ? `[${label}: ${name}]` : `[${label}]`, styles: { italic: true } }], "block", ctx.lose);
  const out: Chunk[] = [{ text: line, list: false }];
  if (caption !== "") out.push({ text: renderInline([{ type: "text", text: caption, styles: {} }], "block", ctx.lose), list: false });
  return out;
}

interface Cell {
  content: unknown;
  colspan: number;
  rowspan: number;
  background: string;
  color: string;
  align: string;
}

const span = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 1);

function readCells(rows: unknown): Cell[][] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const cells = rec(row)?.["cells"];
    if (!Array.isArray(cells)) return [];
    return cells.map((raw): Cell => {
      const cell = rec(raw);
      const props = rec(cell?.["props"]) ?? {};
      return {
        content: Array.isArray(raw) ? raw : (cell?.["content"] ?? []),
        colspan: span(props["colspan"]),
        rowspan: span(props["rowspan"]),
        background: str(props["backgroundColor"], "default"),
        color: str(props["textColor"], "default"),
        align: str(props["textAlignment"], "left"),
      };
    });
  });
}

async function renderTable(block: Rec, ctx: Ctx): Promise<string | null> {
  const content = rec(block["content"]);
  if (!content) return null;
  loseProps(rec(block["props"]) ?? {}, ctx, ["textColor"]);
  const rows = readCells(content["rows"]);
  const headerRows = typeof content["headerRows"] === "number" ? Math.trunc(content["headerRows"]) : 0;
  const headerCols = typeof content["headerCols"] === "number" ? Math.trunc(content["headerCols"]) : 0;
  if (Array.isArray(content["columnWidths"]) && content["columnWidths"].some((w: unknown) => typeof w === "number")) ctx.lose("column-width");
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (width === 0) {
    ctx.lose("empty-table");
    return null;
  }
  const all = rows.flat();
  const html = all.some((c) => c.colspan > 1 || c.rowspan > 1 || c.background !== "default" || c.color !== "default");
  return html ? htmlTable(rows, headerRows, headerCols, ctx) : gfmTable(rows, width, headerRows, headerCols, ctx);
}

async function gfmTable(rows: Cell[][], width: number, headerRows: number, headerCols: number, ctx: Ctx): Promise<string> {
  if (headerRows !== 1) ctx.lose("table-header");
  if (headerCols > 0) ctx.lose("table-header");
  const align = Array.from({ length: width }, (_, i) => rows[0]?.[i]?.align ?? "left");
  for (const row of rows) row.forEach((cell, i) => cell.align !== (align[i] ?? "left") && ctx.lose("alignment"));
  const lines: string[] = [];
  for (const row of rows) {
    const wait = ctx.tick();
    if (wait) await wait;
    const texts = Array.from({ length: width }, (_, i) => (row[i] ? renderInline(row[i].content, "cell", ctx.lose) : ""));
    lines.push(`| ${texts.join(" | ")} |`);
  }
  const marks = align.map((a) => (a === "center" ? ":---:" : a === "right" ? "---:" : "---"));
  for (const a of align) if (a === "justify") ctx.lose("alignment");
  lines.splice(1, 0, `| ${marks.join(" | ")} |`);
  return lines.join("\n");
}

async function htmlTable(rows: Cell[][], headerRows: number, headerCols: number, ctx: Ctx): Promise<string> {
  const lines = ["<table>"];
  let section = "";
  for (let r = 0; r < rows.length; r++) {
    const wait = ctx.tick();
    if (wait) await wait;
    const inHeader = r < headerRows;
    const wanted = inHeader ? "thead" : "tbody";
    if (wanted !== section) {
      if (section) lines.push(`</${section}>`);
      lines.push(`<${wanted}>`);
      section = wanted;
    }
    const cells = (rows[r] as Cell[]).map((cell, c) => {
      const header = inHeader || c < headerCols;
      const tag = header ? "th" : "td";
      const styles: string[] = [];
      const background = BACKGROUNDS[cell.background];
      const color = TEXTS[cell.color];
      if (background) styles.push(`background-color:${background}`);
      if (color) styles.push(`color:${color}`);
      if (cell.align !== "left") styles.push(`text-align:${cell.align}`);
      const attrs = [
        header ? `scope="${inHeader ? "col" : "row"}"` : "",
        cell.colspan > 1 ? `colspan="${cell.colspan}"` : "",
        cell.rowspan > 1 ? `rowspan="${cell.rowspan}"` : "",
        styles.length ? `style="${escapeAttribute(styles.join(";"))}"` : "",
      ].filter(Boolean);
      return `<${tag}${attrs.map((a) => ` ${a}`).join("")}>${renderInline(cell.content, "html", ctx.lose)}</${tag}>`;
    });
    lines.push(`<tr>${cells.join("")}</tr>`);
  }
  if (section) lines.push(`</${section}>`);
  lines.push("</table>");
  return lines.join("\n");
}

// Three bytes for each UTF-16 unit is an upper bound, so the exact count runs only for a text that could pass the limit.
const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const IMAGE_WORD = { en: "image", fr: "image" } as const;

export async function exportMarkdownWithLosses(blocks: ExportBlocks, resources: ExportResources, options: ExportOptions): Promise<MarkdownExport> {
  const counts = new Map<string, number>();
  const ctx: Ctx = {
    images: new Images(resources),
    emptyImage: IMAGE_WORD[options.language] ?? IMAGE_WORD.en,
    lose: (key, count = 1) => counts.set(key, (counts.get(key) ?? 0) + count),
    tick: makeTick(16),
  };
  const chunks = await renderBlocks(blocks, ctx);
  let text = chunks.map((chunk) => chunk.text).join("\n\n");
  // A first line of three dashes would read as the start of front matter.
  if (text === "---" || text.startsWith("---\n")) text = `***${text.slice(3)}`;
  if (ctx.images.definitions.length) text += `${text ? "\n\n" : ""}${ctx.images.definitions.join("\n")}`;
  if (text) text += "\n";
  if (text.length * 3 > MAX_OUTPUT_BYTES) {
    const size = byteLength(text);
    if (size > MAX_OUTPUT_BYTES) throw new ExportTooLarge(size);
  }
  return { text, losses: [...counts].map(([key, count]) => ({ key, count })) };
}

export async function exportMarkdown(blocks: ExportBlocks, resources: ExportResources, options: ExportOptions): Promise<string> {
  return (await exportMarkdownWithLosses(blocks, resources, options)).text;
}
