import type { ProfileFeatures } from "../profiles";
import { allowsBlock } from "./features";
import { PASTE_LIMITS, PasteLimitError } from "./pasteLimits";

// A block of BlockNote as the paste code sees it. The editor types are generic over the schema, so this module uses a loose shape.
export interface LooseBlock {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: LooseBlock[];
}

interface Cell {
  type: "tableCell";
  content: unknown[];
  props?: Record<string, unknown>;
}

interface TableData {
  type: "tableContent";
  headerRows?: number;
  columnWidths?: unknown[];
  rows: { cells: Cell[] }[];
}

const MEDIA_BLOCKS: ReadonlySet<string> = new Set(["image", "video", "audio", "file"]);
const MEDIA_SELECTOR = "img, picture, video, audio, source, svg, canvas, object, embed, iframe";
// A profile that stores images keeps `img`: the paste code decides for each address. A `picture` gives its `img` and drops its `source` elements.
const MEDIA_SELECTOR_KEEPING_IMAGES = "video, audio, source, svg, canvas, object, embed, iframe";

// The internal HTML of BlockNote marks a block by `data-content-type`. These blocks hold a medium that a target with no image cannot keep.
const MEDIA_BLOCK_SELECTOR = '[data-content-type="image"], [data-content-type="video"], [data-content-type="audio"], [data-content-type="file"], [data-file-block]';

/**
 * Removes the media block of this content element and puts its caption and its children in its place, so no empty paragraph stays.
 * An element with no block of our own form around it is a foreign wrapper: its text stays. It returns true for a block of our own form.
 */
function removeBlockOf(content: Element): boolean {
  const outer = content.closest("[data-node-type='blockOuter']") ?? content.closest("[data-node-type='blockContainer']");
  if (!outer) {
    content.replaceWith(...content.childNodes);
    return false;
  }
  const group = content.parentElement?.querySelector(":scope > [data-node-type='blockGroup']");
  const caption = content.getAttribute("data-caption") ?? "";
  const kept = [...(group ? group.children : [])];
  if (caption !== "") kept.unshift(captionBlock(content.ownerDocument, caption));
  outer.replaceWith(...kept);
  return true;
}

/** A paragraph block in the internal form, for the caption of a removed medium. */
function captionBlock(doc: Document, text: string): Element {
  const html = '<div class="bn-block-outer" data-node-type="blockOuter"><div class="bn-block" data-node-type="blockContainer"><div class="bn-block-content" data-content-type="paragraph"><p class="bn-inline-content"></p></div></div></div>';
  const holder = doc.createElement("div");
  holder.innerHTML = html;
  holder.querySelector("p")!.textContent = text;
  return holder.firstElementChild!;
}

/** The text of an element of the internal HTML, with a line end for each `<br>`. The text keeps its spaces. */
function rawText(root: Element): string {
  let out = "";
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) out += node.nodeValue ?? "";
    else if (node.nodeType === Node.ELEMENT_NODE) {
      if ((node as Element).tagName === "BR") out += "\n";
      else node.childNodes.forEach(walk);
    }
  };
  walk(root);
  return out;
}

/** The TeX source of a MathML element that BlockNote or Docs wrote: the annotation, else the alternative text, else the text. */
const sourceOfMath = (element: Element): string =>
  element.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? element.getAttribute("alttext") ?? element.textContent ?? "";

/**
 * Makes the internal HTML of a document that has images, diagrams, page breaks, and formulas fit a target that has none of them.
 * A medium or a page break block goes with no empty block. A diagram becomes a code block of the language `mermaid`. A formula becomes
 * the inline math style or a math block, so the text of its MathML never shows twice. It reports the number of media blocks that it removed.
 */
function adaptBlocks(doc: Document): { media: number; changed: boolean } {
  let media = 0;
  let changed = false;
  for (const content of doc.querySelectorAll(MEDIA_BLOCK_SELECTOR)) {
    if (!content.isConnected) continue;
    if (removeBlockOf(content)) media++;
  }
  for (const content of doc.querySelectorAll('[data-content-type="pageBreak"]')) {
    changed = true;
    removeBlockOf(content);
  }
  // The editor reads `pre` with its spaces and line breaks, and a `div` with the white space of HTML collapsed.
  for (const content of doc.querySelectorAll('[data-content-type="diagram"], [data-content-type="codeBlock"]')) {
    changed = true;
    const code = doc.createElement("code");
    code.setAttribute("data-language", content.getAttribute("data-content-type") === "diagram" ? "mermaid" : (content.getAttribute("data-language") ?? ""));
    code.textContent = rawText(content);
    const pre = doc.createElement("pre");
    pre.append(code);
    content.replaceWith(pre);
  }
  for (const math of doc.querySelectorAll("math")) {
    changed = true;
    const source = sourceOfMath(math);
    const holder = doc.createElement(math.getAttribute("display") === "block" ? "div" : "span");
    if (holder.tagName === "DIV") {
      holder.setAttribute("class", "bn-block-content");
      holder.setAttribute("data-content-type", "mathBlock");
      const inner = doc.createElement("div");
      inner.setAttribute("class", "bn-inline-content");
      inner.textContent = source;
      holder.append(inner);
    } else {
      holder.setAttribute("data-style-type", "inlineMath");
      holder.setAttribute("data-value", "true");
      holder.textContent = source;
    }
    math.replaceWith(holder);
  }
  return { media, changed: changed || media > 0 };
}

export interface SanitiseReport {
  /** True when a media block was in the input. */
  media: boolean;
}

/** The text of a table as a list of inline content, one hard break between cells and rows. */
export function tableAsInline(table: TableData): unknown[] {
  const out: unknown[] = [];
  table.rows.forEach((row, rowIndex) => {
    row.cells.forEach((cell, cellIndex) => {
      if (rowIndex + cellIndex > 0) out.push({ type: "text", text: cellIndex === 0 ? "\n" : "\t", styles: {} });
      out.push(...cell.content);
    });
  });
  return out;
}

const alignmentOf = (value: unknown): "left" | "center" | "right" => (value === "center" || value === "right" ? value : "left");

const spanOf = (value: unknown): number => {
  const span = Math.floor(Number(value ?? 1));
  return Number.isFinite(span) ? Math.min(PASTE_LIMITS.maxSpan, Math.max(1, span)) : 1;
};

/**
 * Makes a table with no merged cell. A merged cell keeps its text in its first position and leaves empty cells in the
 * covered positions. The cell alignment follows the first row, because the file type stores it for the column.
 * A span above `maxSpan` counts as `maxSpan`. A table with more cells than the open path accepts throws `PasteLimitError`.
 */
export function flattenTable(table: TableData): TableData {
  const grid: (Cell | undefined)[][] = [];
  let width = 0;
  let filled = 0;
  table.rows.forEach((row, r) => {
    grid[r] ??= [];
    let c = 0;
    for (const cell of row.cells) {
      while (grid[r]![c] !== undefined) c++;
      const colspan = spanOf(cell.props?.["colspan"]);
      const rowspan = spanOf(cell.props?.["rowspan"]);
      for (let dr = 0; dr < rowspan && r + dr < table.rows.length; dr++) {
        grid[r + dr] ??= [];
        for (let dc = 0; dc < colspan; dc++) {
          if (++filled > PASTE_LIMITS.maxTableCells) throw new PasteLimitError("A table has too many cells.");
          grid[r + dr]![c + dc] = dr === 0 && dc === 0 ? cell : { type: "tableCell", content: [] };
        }
      }
      c += colspan;
      width = Math.max(width, c);
    }
  });
  if (width * table.rows.length > PASTE_LIMITS.maxTableCells) throw new PasteLimitError("A table has too many cells.");
  const first = grid[0] ?? [];
  const rows = table.rows.map((_, r) => ({
    cells: Array.from({ length: width }, (_unused, c): Cell => ({
      type: "tableCell",
      content: grid[r]?.[c]?.content ?? [],
      props: { textAlignment: alignmentOf(first[c]?.props?.["textAlignment"]) },
    })),
  }));
  return { type: "tableContent", headerRows: 1, columnWidths: Array.from({ length: width }, () => undefined), rows };
}

function adaptType(block: LooseBlock, features: ProfileFeatures, schemaTypes: ReadonlySet<string>, props: Record<string, unknown>): { type: string; content: unknown } {
  let type = block.type;
  let content = block.content;
  const known = schemaTypes.has(type);
  const permitted = allowsBlock(features, type, props);
  // The codec stores these types, but no menu offers them. A block of the schema stays as it is.
  const codecOnly = known && !features.blockTypes.includes(type) && type !== "heading";
  if (type === "frontMatter") type = "codeBlock";
  else if (type === "heading" && props["isToggleable"] === true && !features.toggleHeadings) props["isToggleable"] = false;
  else if (!permitted && !codecOnly) {
    if (type === "table") content = tableAsInline(content as TableData);
    type = "paragraph";
    if (!Array.isArray(content)) content = [];
  }
  return { type, content };
}

function dropDisabledProps(props: Record<string, unknown>, features: ProfileFeatures): void {
  if (!features.textColor) delete props["textColor"];
  if (!features.backgroundColor) delete props["backgroundColor"];
  if (!features.textAlignment) delete props["textAlignment"];
  if (!features.toggleHeadings) delete props["isToggleable"];
}

function sanitiseOne(block: LooseBlock, features: ProfileFeatures, schemaTypes: ReadonlySet<string>, report: SanitiseReport, depth: number): LooseBlock[] {
  if (depth > PASTE_LIMITS.maxStructureDepth) throw new PasteLimitError("The blocks are nested too deep.");
  if (MEDIA_BLOCKS.has(block.type) && !features.blockTypes.includes(block.type)) {
    report.media = true;
    return sanitiseAt(block.children ?? [], features, schemaTypes, report, depth + 1);
  }
  const props: Record<string, unknown> = { ...block.props };
  const adapted = adaptType(block, features, schemaTypes, props);
  const { type } = adapted;
  let { content } = adapted;
  dropDisabledProps(props, features);
  if (type === "table" && content && !Array.isArray(content) && features.richTables !== true) content = flattenTable(content as TableData);
  const kept: LooseBlock = { type, props, content, children: [] };
  if (block.content === undefined) delete kept.content;
  const children = block.children ?? [];
  if (features.childrenAllowedUnder.includes(type)) {
    kept.children = sanitiseAt(children, features, schemaTypes, report, depth + 1);
    return [kept];
  }
  return [kept, ...sanitiseAt(children, features, schemaTypes, report, depth)];
}

function sanitiseAt(blocks: readonly LooseBlock[], features: ProfileFeatures, schemaTypes: ReadonlySet<string>, report: SanitiseReport, depth: number): LooseBlock[] {
  return blocks.flatMap((block) => sanitiseOne(block, features, schemaTypes, report, depth));
}

/**
 * Keeps only what the profile permits: no block type outside the schema, no colour, no alignment, no merged table
 * cell, no toggle heading, no child under a block that cannot hold children. Text never goes: a block that the
 * profile does not permit becomes a paragraph with the same inline content.
 */
export function sanitise(blocks: readonly LooseBlock[], features: ProfileFeatures, schemaTypes: ReadonlySet<string>, report: SanitiseReport = { media: false }): LooseBlock[] {
  return sanitiseAt(blocks, features, schemaTypes, report, 0);
}

/** Removes the ids, so that a pasted block never has the id of another block. */
export function withoutIds<T extends LooseBlock>(blocks: readonly T[], depth = 0): T[] {
  if (depth > PASTE_LIMITS.maxStructureDepth) throw new PasteLimitError("The blocks are nested too deep.");
  return blocks.map((block) => {
    const { id: _id, ...rest } = block;
    void _id;
    return { ...rest, children: withoutIds(block.children ?? [], depth + 1) } as T;
  });
}

function checkTagCount(html: string): void {
  // An element has two tags. The count of tags needs no parse, so a deep tree never reaches the parser.
  let tags = 0;
  for (let at = html.indexOf("<"); at >= 0; at = html.indexOf("<", at + 1)) {
    if (++tags > PASTE_LIMITS.maxHtmlElements * 3) throw new PasteLimitError("The HTML has too many tags.");
  }
}

/** Bounds the depth and the count of the elements, and lowers each span above `maxSpan`. It gives true when it changed an attribute. */
function boundTree(doc: Document): boolean {
  let changed = false;
  let elements = 0;
  const stack: { element: Element; depth: number }[] = [...doc.body.children].map((element) => ({ element, depth: 1 }));
  while (stack.length > 0) {
    const { element, depth } = stack.pop()!;
    if (depth > PASTE_LIMITS.maxHtmlDepth) throw new PasteLimitError("The HTML is nested too deep.");
    if (++elements > PASTE_LIMITS.maxHtmlElements) throw new PasteLimitError("The HTML has too many elements.");
    if (element.tagName === "TD" || element.tagName === "TH") {
      for (const name of ["colspan", "rowspan"]) {
        const value = element.getAttribute(name);
        if (value !== null && spanOf(value) !== Number(value)) {
          element.setAttribute(name, String(spanOf(value)));
          changed = true;
        }
      }
    }
    for (const child of element.children) stack.push({ element: child, depth: depth + 1 });
  }
  return changed;
}

function checkTableCells(doc: Document): void {
  for (const table of doc.querySelectorAll("table")) {
    let width = 0;
    for (const row of table.rows) {
      let cells = 0;
      for (const cell of row.cells) cells += spanOf(cell.getAttribute("colspan"));
      width = Math.max(width, cells);
    }
    if (width * table.rows.length > PASTE_LIMITS.maxTableCells) throw new PasteLimitError("A table has too many cells.");
  }
}

/**
 * Checks the clipboard HTML before the editor parses it, and removes the media. It throws `PasteLimitError` when the
 * HTML is too large, too deep, or has too many elements or table cells. The walk uses a loop, so a deep tree cannot
 * overflow the stack. A `colspan` or `rowspan` above `maxSpan` is lowered.
 */
export function prepareHtml(html: string, options: { keepImages?: boolean } = {}): { html: string; media: boolean } {
  if (byteLength(html) > PASTE_LIMITS.maxHtmlBytes) throw new PasteLimitError("The HTML is too large.");
  checkTagCount(html);
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (options.keepImages) {
    for (const picture of doc.querySelectorAll("picture")) picture.replaceWith(...picture.querySelectorAll("img"));
  }
  const found = doc.querySelectorAll(options.keepImages ? MEDIA_SELECTOR_KEEPING_IMAGES : MEDIA_SELECTOR);
  found.forEach((element) => element.remove());
  const adapted = options.keepImages ? { media: 0, changed: false } : adaptBlocks(doc);
  const mediaBlocks = adapted.media;
  const initiallyChanged = found.length > 0 || adapted.changed || options.keepImages === true;
  const changed = boundTree(doc) || initiallyChanged;
  checkTableCells(doc);
  return changed ? { html: doc.body.innerHTML, media: found.length > 0 || mediaBlocks > 0 } : { html, media: false };
}

const LINE_TAGS: ReadonlySet<string> = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM",
  "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "TR", "UL",
]);

const isHidden = (element: Element): boolean => element.hasAttribute("hidden") || (element as HTMLElement).style?.display === "none";

/**
 * The text of clipboard HTML, with a line end after each block element and for each `<br>`, and a tab between table
 * cells. The text of `<pre>` stays as it is. An element with `hidden` or `display:none` gives no text. The parse is inert:
 * nothing runs and nothing loads. It calls `onMedia` when the HTML held an image or another medium, which gives no text.
 * It throws `PasteLimitError` for HTML that `prepareHtml` refuses.
 */
export function textOfHtml(html: string, onMedia: () => void = () => undefined): string {
  const prepared = prepareHtml(html);
  if (prepared.media) onMedia();
  const doc = new DOMParser().parseFromString(prepared.html, "text/html");
  doc.querySelectorAll("script, style, template, head").forEach((element) => element.remove());
  doc.querySelectorAll("[hidden], [style]").forEach((element) => {
    if (isHidden(element)) element.remove();
  });
  let out = "";
  // True when the last line holds text of `<pre>`: its trailing spaces stay.
  let keepEnd = false;
  const trimEnd = () => {
    if (keepEnd) return;
    let end = out.length;
    while (end > 0 && out.charCodeAt(end - 1) === 32) end--;
    if (end < out.length) out = out.slice(0, end);
  };
  const newLine = () => {
    trimEnd();
    out += "\n";
    keepEnd = false;
  };
  const lineEnd = () => {
    if (out !== "" && !out.endsWith("\n")) newLine();
  };
  const stack: (Node | "line-end" | "tab")[] = [...doc.body.childNodes].reverse();
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (item === "line-end") {
      lineEnd();
    } else if (item === "tab") {
      out += "\t";
    } else if (item.nodeType === Node.TEXT_NODE) {
      const text = item.nodeValue ?? "";
      if (item.parentElement?.closest("pre")) {
        out += text;
        keepEnd = !text.endsWith("\n");
      } else {
        const collapsed = text.replace(/[ \t\r\n]+/g, " ");
        out += out === "" || out.endsWith("\n") ? collapsed.replace(/^ +/, "") : collapsed;
      }
    } else if (item.nodeType === Node.ELEMENT_NODE) {
      const element = item as Element;
      if (element.tagName === "BR") {
        newLine();
        continue;
      }
      const isCell = element.tagName === "TD" || element.tagName === "TH";
      if (LINE_TAGS.has(element.tagName)) {
        lineEnd();
        stack.push("line-end");
      } else if (isCell && element.nextElementSibling) {
        stack.push("tab");
      }
      for (let child = element.lastChild; child; child = child.previousSibling) stack.push(child);
    }
  }
  trimEnd();
  return out.replace(/^\n+|\n+$/g, "");
}

/**
 * The text content of the blocks in the internal HTML of BlockNote: the text of each block on its own line, with its spaces and its
 * line breaks. A block with no text gives no line. A table gives a tab between cells and a line for each row. It returns null for HTML
 * that has no block, and it calls `onMedia` when it removed an image or another medium. It throws `PasteLimitError` as `prepareHtml` does.
 */
export function textOfBlocks(html: string, onMedia: () => void = () => undefined): string | null {
  const prepared = prepareHtml(html);
  if (prepared.media) onMedia();
  const doc = new DOMParser().parseFromString(prepared.html, "text/html");
  // A code block and a diagram became a `pre` in `prepareHtml`.
  const blocks = doc.querySelectorAll("[data-content-type], pre");
  if (blocks.length === 0) return html.includes("data-content-type=") ? "" : null;
  const lines: string[] = [];
  for (const block of blocks) {
    const table = block.querySelector("table");
    const text = table ? [...table.rows].map((row) => [...row.cells].map((cell) => rawText(cell)).join("\t")).join("\n") : rawText(block);
    if (text !== "") lines.push(text);
  }
  return lines.join("\n");
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const DELIMITER_ROW = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/;
const TASK_MARKER = /^ {0,3}-[ \t]+\[[ xX]\][ \t]+\S/;
const ADDRESS = /^(?:(?:https?|ftp|file|mailto|tel):\S|\/\/\S|www\.\S|(?:\.{1,2}\/|\/|#)\S)/i;
const PATH = /[\w-]\.[A-Za-z0-9]|\w\/\w/;
const AFTER_WORD = /[\w)\]]/;

/** The address of a link whose `(` follows the `]` at `close`, and the place after its `)`. It reads at most 700 characters. */
function targetAfter(line: string, close: number): { address: string; end: number } | null {
  if (line[close + 1] !== "(") return null;
  const from = close + 2;
  let at = from;
  while (at < line.length && at - from <= 500 && !/[\s()]/.test(line[at]!)) at++;
  if (at === from || at - from > 500) return null;
  const address = line.slice(from, at);
  if (line[at] === ")") return { address, end: at + 1 };
  if (line[at] !== " " && line[at] !== "\t") return null;
  while (line[at] === " " || line[at] === "\t") at++;
  if (line[at] !== '"') return null;
  const quote = line.indexOf('"', at + 1);
  if (quote < 0 || quote - at - 1 > 200 || line[quote + 1] !== ")") return null;
  return { address, end: quote + 2 };
}

/**
 * True for `[text](address)` or `![text](address)` with an address or a path. A "[" after a word character is an
 * index, as in `a[i](y)`. The scan is linear: each "]" is read once, and a "[" looks only at the next "]".
 */
function hasLink(line: string): boolean {
  let close = -1;
  let target: { address: string; end: number } | null = null;
  for (let at = line.indexOf("["); at >= 0; at = line.indexOf("[", at + 1)) {
    if (at > 0 && AFTER_WORD.test(line[at - 1]!)) continue;
    if (close < at) {
      close = line.indexOf("]", at + 1);
      if (close < 0) return false;
      target = targetAfter(line, close);
    }
    if (close - at - 1 < 1 || close - at - 1 > 200 || !target) continue;
    if (ADDRESS.test(target.address) || PATH.test(target.address)) return true;
    at = target.end - 1;
  }
  return false;
}

function hasFence(lines: readonly string[]): boolean {
  let open: RegExpExecArray | null = null;
  for (const line of lines) {
    const fence = FENCE_LINE.exec(line);
    if (!fence) continue;
    if (!open) {
      if (!(fence[1]![0] === "`" && fence[2]!.includes("`"))) open = fence;
    } else if (fence[1]![0] === open[1]![0] && fence[1]!.length >= open[1]!.length && fence[2]!.trim() === "") return true;
  }
  return false;
}

/**
 * True only when the text has strong evidence of Markdown: a code fence with a closing fence, a table with a delimiter
 * row, a link or an image with an address or a path, or a task marker. A heading, a list, a quote, emphasis, and inline
 * code are no evidence: shell scripts, YAML, diffs, logs, and chat text use them too.
 */
export function looksLikeMarkdown(text: string): boolean {
  const lines = text.split(/\r\n|\r|\n/);
  if (hasFence(lines)) return true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (TASK_MARKER.test(line) || hasLink(line)) return true;
    if (i > 0 && DELIMITER_ROW.test(line) && lines[i - 1]!.includes("|")) return true;
  }
  return false;
}

export const byteLength = (text: string): number => new TextEncoder().encode(text).length;
