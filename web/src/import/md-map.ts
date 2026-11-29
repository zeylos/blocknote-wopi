import type { InlineItem, MdBlock, TextRun } from "../profiles/markdown/blocks";
import { LIMITS } from "../profiles/docs/limits";
import { LIMIT_STRING } from "../profiles/docs/shape";
import { ImportRefused } from "./errors";
import { HtmlMapper, remoteImage } from "./html-map";
import { bytesOfDataUrl, type ImageStore } from "./images";
import { IMPORT_LIMITS } from "./limits";
import type { Losses } from "./losses";
import { clean, holderBlocks, inlineOf, plainOf, safeHref, text, type Piece, type Style } from "./inline";
import { tableBlock, type CellIn } from "./table";

export interface MdContext {
  losses: Losses;
  images: ImageStore;
  definitions: Map<string, { url: string; title?: string }>;
  /** Gives the real address for an address that the import took out of the text before the parse. */
  restore(url: string): string;
  /** The key of each admitted image, by its address, so that a reference definition that two images share gives one upload. */
  keys: Map<string, string>;
}

const ALERT_EMOJI: Record<string, string> = { NOTE: "ℹ️", TIP: "💡", IMPORTANT: "❗", WARNING: "⚠️", CAUTION: "❌" };
const LEADING_EMOJI = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*)[ \t]?/u;
const PAGE_BREAK = /^<!--\s*pagebreak\s*-->$/i;

const INLINE_TAGS: Record<string, keyof Style> = { u: "underline", b: "bold", strong: "bold", i: "italic", em: "italic", s: "strike", del: "strike", strike: "strike", code: "code" };
const TAG = /^<(\/?)([A-Za-z][A-Za-z0-9]*)\b[^>]*?(\/?)>$/;

const asInline = (block: MdBlock): InlineItem[] => (Array.isArray(block.content) ? block.content : []);

function imagePieces(url: string, alt: string, title: string | undefined, ctx: MdContext, cell: boolean): Piece[] {
  const real = ctx.restore(url);
  if (!/^data:/i.test(real)) return remoteImage(real, alt, ctx.losses);
  let key = ctx.keys.get(url);
  let loss: string | null = null;
  if (!key) {
    if (cell) loss = "image-in-cell";
    else {
      const decoded = bytesOfDataUrl(real);
      if (decoded.kind !== "bytes") loss = decoded.kind === "too-large" ? "image-size" : "image-type";
      else {
        const admitted = ctx.images.add(decoded.bytes);
        if (admitted.ok) {
          key = admitted.key;
          ctx.keys.set(url, key);
        } else loss = admitted.loss;
      }
    }
  }
  if (!key) {
    ctx.losses.add(loss ?? "image-type");
    return alt ? [text(alt)] : [];
  }
  const caption = clean(alt).slice(0, LIMIT_STRING.caption);
  const name = title ? clean(title).slice(0, LIMIT_STRING.name) : "";
  return [{ kind: "image", block: { type: "image", props: { url: `import:${key}`, ...(caption ? { caption } : {}), ...(name ? { name } : {}) } } }];
}

interface InlineState {
  out: Piece[];
  open: Record<string, number>;
  ctx: MdContext;
  cell: boolean;
}

function styledRun(state: InlineState, styles: Record<string, unknown>): Style {
  const result: Style = {};
  for (const key of ["bold", "italic", "strike", "code"] as const) if (styles[key] === true || (state.open[key] ?? 0) > 0) result[key] = true;
  if ((state.open["underline"] ?? 0) > 0) result.underline = true;
  return result;
}

function pushLink(state: InlineState, href: string, runs: readonly TextRun[]): void {
  const safe = safeHref(href);
  if (!safe) state.ctx.losses.add("link-dropped");
  for (const run of runs) state.out.push(text(run.text, styledRun(state, run.styles), safe));
}

function inlineText(state: InlineState, item: InlineItem): void {
  const run = item as TextRun;
  if (run.styles["inlineMath"] === true) state.out.push({ kind: "math", tex: run.text });
  else state.out.push(text(run.text, styledRun(state, run.styles)));
}

function inlineLinkReference(state: InlineState, item: InlineItem): void {
  const reference = item as unknown as { props: { identifier?: string }; content: TextRun[] };
  const found = state.ctx.definitions.get(reference.props.identifier ?? "");
  if (found) pushLink(state, found.url, reference.content);
  else for (const run of reference.content) state.out.push(text(run.text, styledRun(state, run.styles)));
}

function inlineImage(state: InlineState, item: InlineItem): void {
  const props = (item as { props: { url?: string; alt?: string; title?: string } }).props;
  state.out.push(...imagePieces(props.url ?? "", props.alt ?? "", props.title, state.ctx, state.cell));
}

function inlineImageReference(state: InlineState, item: InlineItem): void {
  const props = (item as { props: { identifier?: string; alt?: string } }).props;
  const found = state.ctx.definitions.get(props.identifier ?? "");
  if (found) state.out.push(...imagePieces(found.url, props.alt ?? "", found.title, state.ctx, state.cell));
  else if (props.alt) state.out.push(text(props.alt));
}

function inlineFootnoteReference(state: InlineState, item: InlineItem): void {
  const props = (item as { props: { identifier?: string; label?: string } }).props;
  state.out.push(text(`[${props.label ?? props.identifier ?? ""}]`));
}

function inlineHtml(state: InlineState, item: InlineItem): void {
  const value = String((item as { props: { value?: unknown } }).props.value ?? "");
  const tag = TAG.exec(value.trim());
  const name = tag ? tag[2]!.toLowerCase() : "";
  const style = Object.hasOwn(INLINE_TAGS, name) ? INLINE_TAGS[name] : undefined;
  if (name === "br") state.out.push(text("\n"));
  else if (tag && style) state.open[style] = Math.max((state.open[style] ?? 0) + (tag[1] ? -1 : tag[3] ? 0 : 1), 0);
  else state.ctx.losses.add(name === "video" || name === "audio" ? "media" : "html");
}

const INLINE_HANDLERS: Record<string, (state: InlineState, item: InlineItem) => void> = {
  text: inlineText,
  link: (state, item) => pushLink(state, (item as { href: string }).href, (item as { content: TextRun[] }).content),
  linkReference: inlineLinkReference,
  inlineImage,
  imageReference: inlineImageReference,
  footnoteReference: inlineFootnoteReference,
  htmlInline: inlineHtml,
};

function mapInline(items: readonly InlineItem[], ctx: MdContext, cell: boolean): Piece[] {
  const state: InlineState = { out: [], open: {}, ctx, cell };
  for (const item of items) {
    const handler = Object.hasOwn(INLINE_HANDLERS, item.type) ? INLINE_HANDLERS[item.type] : undefined;
    if (handler) handler(state, item);
  }
  return state.out;
}

/** The text of an HTML block, one string for each line: no tag, no script, no style. An image gives its alt text. */
function textOfHtml(html: string): string[] {
  if (typeof DOMParser === "undefined") return html.replace(/<[^>]*>/g, "").split("\n");
  const body = new DOMParser().parseFromString(html, "text/html").body;
  const lines: string[] = [""];
  const stack: Node[] = [body];
  let visited = 0;
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (++visited > IMPORT_LIMITS.htmlNodes) throw new ImportRefused("too-complex", "The HTML block has too many nodes.");
    if (node.nodeType === 3) lines[lines.length - 1] += (node as globalThis.Text).data.replace(/\s+/g, " ");
    else if (node.nodeType === 1 || node === body) {
      const tag = node === body ? "body" : (node as Element).tagName.toLowerCase();
      if (["script", "style", "template", "noscript", "head", "title"].includes(tag)) continue;
      if (tag === "img") lines[lines.length - 1] += (node as Element).getAttribute("alt") ?? "";
      else if (tag === "br") lines.push("");
      else {
        if (!["body", "a", "b", "i", "u", "s", "em", "strong", "span", "code", "kbd", "sub", "sup", "small", "mark", "del", "ins"].includes(tag)) lines.push("");
        for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
      }
    }
  }
  return lines.map((line) => line.trim()).filter((line) => line !== "");
}

const TABLE_TAGS = new Set(["table", "thead", "tbody", "tfoot", "tr", "th", "td", "strong", "b", "em", "i", "u", "s", "del", "strike", "code", "a", "br", "span", "sub", "sup"]);

/** The `table` element when the HTML is a table of the form that our export writes, with nothing else around it. Else null. */
function exportTable(html: string): Element | null {
  if (typeof DOMParser === "undefined" || !/^<table[\s>]/i.test(html)) return null;
  const body = new DOMParser().parseFromString(html, "text/html").body;
  const content = Array.from(body.childNodes).filter((node) => !(node.nodeType === 3 && (node as globalThis.Text).data.trim() === "") && node.nodeType !== 8);
  const table = content[0];
  if (content.length !== 1 || !table || table.nodeType !== 1 || (table as Element).tagName.toLowerCase() !== "table") return null;
  for (const element of Array.from(body.querySelectorAll("*"))) if (!TABLE_TAGS.has(element.tagName.toLowerCase())) return null;
  return table as Element;
}

function htmlBlock(value: string, ctx: MdContext): unknown[] {
  const html = value.trim();
  if (PAGE_BREAK.test(html)) return [{ type: "pageBreak" }];
  const table = exportTable(html);
  if (table) {
    const mapper = new HtmlMapper({ losses: ctx.losses, droppedKey: "html", image: () => ({ ok: false, loss: "remote" }), texMath: true });
    return mapper.tableOf(table);
  }
  ctx.losses.add("html");
  if (/<\s*(?:video|audio)\b/i.test(html)) ctx.losses.add("media");
  return textOfHtml(html).map((line) => ({ type: "paragraph", content: [{ type: "text", text: clean(line) }] }));
}

function calloutOf(block: MdBlock, tag: string, ctx: MdContext, children: unknown[]): unknown[] {
  const kind = tag.toUpperCase();
  const pieces = mapInline(asInline(block), ctx, false);
  let emoji = ALERT_EMOJI[kind]!;
  if (kind === "NOTE") {
    const first = pieces[0];
    const lead = first && first.kind === "text" ? LEADING_EMOJI.exec(first.text) : null;
    if (first && first.kind === "text" && lead && lead[1]!.length <= LIMIT_STRING.emoji) {
      emoji = lead[1]!;
      first.text = first.text.slice(lead[0].length);
    }
  }
  return holderBlocks("callout", { emoji }, pieces, children);
}

function mapTable(block: MdBlock, ctx: MdContext): unknown[] {
  const table = block.content;
  if (!table || Array.isArray(table)) return [];
  const rows: CellIn[][] = table.rows.map((row, r) =>
    row.cells.map((cell) => {
      const align = cell.props["textAlignment"];
      return {
        content: inlineOf(mapInline(cell.content, ctx, true)),
        colspan: 1,
        rowspan: 1,
        header: r < table.headerRows,
        ...(align === "center" || align === "right" ? { textAlignment: align } : {}),
      };
    }),
  );
  return tableBlock(rows, ctx.losses);
}

const plainBlock = (type: string, source: string, props?: Record<string, unknown>): unknown => ({
  type,
  ...(props ? { props } : {}),
  ...(source === "" ? {} : { content: [{ type: "text", text: clean(source) }] }),
});

interface BlockScope {
  block: MdBlock;
  props: Record<string, unknown>;
  ctx: MdContext;
  inline: () => Piece[];
  children: () => unknown[];
}

function codeBlockOf(scope: BlockScope): unknown[] {
  const language = String(scope.props["language"] ?? "").trim().slice(0, LIMIT_STRING.language);
  const source = plainOf(asInline(scope.block));
  if (language.toLowerCase() === "mermaid") return [plainBlock("diagram", source)];
  return [plainBlock("codeBlock", source, language ? { language } : undefined)];
}

function quoteOf(scope: BlockScope): unknown[] {
  const tag = String(scope.props["alert"] ?? "");
  if (tag !== "" && tag.toUpperCase() in ALERT_EMOJI) return calloutOf(scope.block, tag, scope.ctx, scope.children());
  const pieces = scope.inline();
  // The parse took the line `[!TAG]` of an unknown tag out of the content: the text comes back.
  if (tag !== "") pieces.unshift(text(`[!${tag}]${pieces.length > 0 ? "\n" : ""}`));
  return holderBlocks("quote", {}, pieces, scope.children());
}

function listItemOf(scope: BlockScope): unknown[] {
  const itemProps: Record<string, unknown> = {};
  const start = scope.props["start"];
  if (scope.block.type === "numberedListItem" && typeof start === "number" && Number.isInteger(start) && start >= 0 && start <= 1_000_000_000) itemProps["start"] = start;
  if (scope.block.type === "checkListItem") itemProps["checked"] = scope.props["checked"] === true;
  return holderBlocks(scope.block.type, itemProps, scope.inline(), scope.children());
}

function footnoteDefinitionOf(scope: BlockScope): unknown[] {
  scope.ctx.losses.add("footnote");
  const label = String(scope.props["label"] ?? scope.props["identifier"] ?? "");
  return holderBlocks("paragraph", {}, [text(`[${label}] `), ...scope.inline()], scope.children());
}

function fallbackBlockOf(scope: BlockScope): unknown[] {
  const plain = plainOf(asInline(scope.block));
  return plain !== "" ? [{ type: "paragraph", content: [{ type: "text", text: clean(plain) }] }] : [];
}

const BLOCK_HANDLERS: Record<string, (scope: BlockScope) => unknown[]> = {
  paragraph: (scope) => holderBlocks("paragraph", {}, scope.inline(), []),
  heading: (scope) => holderBlocks("heading", { level: scope.props["level"] }, scope.inline(), []),
  divider: () => [{ type: "divider" }],
  codeBlock: codeBlockOf,
  mathBlock: (scope) => [plainBlock("mathBlock", plainOf(asInline(scope.block)))],
  frontMatter: (scope) => [plainBlock("codeBlock", plainOf(asInline(scope.block)), { language: scope.props["kind"] === "toml" ? "toml" : "yaml" })],
  htmlBlock: (scope) => htmlBlock(plainOf(asInline(scope.block)), scope.ctx),
  definition: () => [],
  quote: quoteOf,
  bulletListItem: listItemOf,
  numberedListItem: listItemOf,
  checkListItem: listItemOf,
  table: (scope) => mapTable(scope.block, scope.ctx),
  footnoteDefinition: footnoteDefinitionOf,
};

export function mapBlocks(blocks: readonly MdBlock[], ctx: MdContext, depth = 0): unknown[] {
  if (depth > LIMITS.maxNesting) throw new ImportRefused("too-deep", `The nesting of blocks is deeper than ${LIMITS.maxNesting} levels.`);
  const out: unknown[] = [];
  for (const block of blocks) {
    const scope: BlockScope = {
      block,
      props: (block.props ?? {}) as Record<string, unknown>,
      ctx,
      inline: () => mapInline(asInline(block), ctx, false),
      children: () => (block.children && block.children.length > 0 ? mapBlocks(block.children, ctx, depth + 1) : []),
    };
    const handler = Object.hasOwn(BLOCK_HANDLERS, block.type) ? BLOCK_HANDLERS[block.type]! : fallbackBlockOf;
    out.push(...handler(scope));
  }
  return out;
}
