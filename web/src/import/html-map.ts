import { LIMIT_STRING, MAX_SPAN } from "../profiles/docs/shape";
import { LIMITS, TOO_MANY_BLOCKS } from "../profiles/docs/limits";
import { ImportRefused } from "./errors";
import { refusalOf } from "./finish";
import type { Admitted } from "./images";
import { IMPORT_LIMITS } from "./limits";
import type { Losses } from "./losses";
import { clean, holderBlocks, inlineOf, safeHref, text, type Piece, type Style } from "./inline";
import { tableBlock, type CellIn } from "./table";

export interface HtmlContext {
  losses: Losses;
  /** Loss key for an element that the mapper drops with its content. */
  droppedKey: string;
  /** Reads `$…$` in the text as an inline formula. For the HTML tables of our Markdown export. */
  texMath?: boolean;
  /** Reads the `src` of an image: the key of an admitted image, the reason for a loss, or `remote` for any other address. */
  image(src: string): Admitted | { ok: false; loss: "remote" };
}

const ELEMENT = 1;
const TEXT = 3;

const DROP = new Set(["script", "style", "template", "noscript", "head", "title", "meta", "link", "iframe", "object", "embed", "svg", "math", "canvas", "audio", "video"]);

/** A dropped video or audio element has its own loss key, so that the text can name it. */
const lossOfDropped = (tag: string, fallback: string): string => (tag === "video" || tag === "audio" ? "media" : fallback);
const INLINE = new Set([
  "a", "abbr", "b", "bdi", "bdo", "big", "br", "cite", "code", "data", "del", "dfn", "em", "font", "i", "img", "ins", "kbd", "label", "mark", "q", "s",
  "samp", "small", "span", "strike", "strong", "sub", "sup", "time", "tt", "u", "var", "wbr",
]);
const BOLD = new Set(["strong", "b"]);
const ITALIC = new Set(["em", "i", "cite", "dfn", "var"]);
const UNDERLINE = new Set(["u", "ins"]);
const STRIKE = new Set(["s", "strike", "del"]);
const CODE = new Set(["code", "kbd", "tt", "samp"]);
const STYLE_OF_TAG: ReadonlyArray<readonly [ReadonlySet<string>, "bold" | "italic" | "underline" | "strike" | "code"]> = [
  [BOLD, "bold"],
  [ITALIC, "italic"],
  [UNDERLINE, "underline"],
  [STRIKE, "strike"],
  [CODE, "code"],
];

interface State {
  styles: Style;
  href: string | null;
  cell: boolean;
}

const tooDeep = () => new ImportRefused("too-deep", `The nesting of blocks is deeper than ${LIMITS.maxNesting} levels.`);

const integer = (value: string | null, fallback: number, max: number): number => {
  const parsed = value === null ? NaN : Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), max) : fallback;
};

const INLINE_TEX = /(?<!\\)\$(?=[^\s$])((?:[^$\\\n]|\\.)+?)(?<=\S)\$(?!\d)/g;

function withMath(data: string, state: State): Piece[] {
  const out: Piece[] = [];
  let last = 0;
  for (const match of data.matchAll(INLINE_TEX)) {
    if (match.index > last) out.push(text(data.slice(last, match.index), state.styles, state.href));
    out.push({ kind: "math", tex: match[1]! });
    last = match.index + match[0].length;
  }
  if (last < data.length) out.push(text(data.slice(last), state.styles, state.href));
  return out;
}

/** The pieces for the text of a remote image: a link to its address, with the alt text or the address as text. */
export function remoteImage(src: string, alt: string, losses: Losses): Piece[] {
  losses.add("image-remote");
  const href = safeHref(src);
  if (href) return [text(alt || src, {}, href)];
  return alt ? [text(alt)] : [];
}

/** Maps the HTML of the converter to blocks. The mapper reads a detached document only, and it reads no attribute but `href`, `colspan`, `rowspan`, `src`, `alt`, and `start`. */
export class HtmlMapper {
  private visited = 0;
  private made = 0;

  constructor(private readonly context: HtmlContext) {}

  private visit(): void {
    if (++this.visited > IMPORT_LIMITS.htmlNodes) throw new ImportRefused("too-complex", `The HTML has more than ${IMPORT_LIMITS.htmlNodes} nodes.`);
  }

  private countBlock(): void {
    if (++this.made > LIMITS.maxBlocks) throw refusalOf(TOO_MANY_BLOCKS);
  }

  blocks(parent: Node): unknown[] {
    return this.blocksOf(Array.from(parent.childNodes), 0);
  }

  private blocksOf(nodes: readonly Node[], depth: number): unknown[] {
    if (depth > LIMITS.maxNesting) throw tooDeep();
    const out: unknown[] = [];
    let loose: Node[] = [];
    const flush = () => {
      if (loose.length === 0) return;
      const pieces = this.pieces(loose, { styles: {}, href: null, cell: false });
      loose = [];
      if (pieces.some((piece) => piece.kind !== "text" || piece.text.trim() !== "")) {
        this.countBlock();
        out.push(...holderBlocks("paragraph", {}, pieces, []));
      }
    };
    for (const node of nodes) {
      this.visit();
      if (node.nodeType === TEXT) loose.push(node);
      else if (node.nodeType === ELEMENT) {
        const element = node as Element;
        const tag = element.tagName.toLowerCase();
        if (DROP.has(tag)) this.context.losses.add(lossOfDropped(tag, this.context.droppedKey));
        else if (INLINE.has(tag)) loose.push(element);
        else {
          flush();
          out.push(...this.block(element, tag, depth));
        }
      }
    }
    flush();
    return out;
  }

  private block(element: Element, tag: string, depth: number): unknown[] {
    const children = Array.from(element.childNodes);
    if (/^(h[1-6]|p|table|blockquote|pre|hr)$/.test(tag)) this.countBlock();
    const heading = /^h([1-6])$/.exec(tag);
    if (heading) return holderBlocks("heading", { level: Number(heading[1]) }, this.trimmed(children), []);
    switch (tag) {
      case "p": {
        const pieces = this.trimmed(children);
        return pieces.length === 0 ? [] : holderBlocks("paragraph", {}, pieces, []);
      }
      case "ul":
      case "ol":
        return this.list(element, tag === "ol", depth);
      case "li":
        return this.item(element, "bulletListItem", {}, depth);
      case "table":
        return this.table(element);
      case "blockquote": {
        const inner = this.blocksOf(children, depth + 1);
        const first = inner[0] as { type?: string; content?: unknown[] } | undefined;
        if (first?.type === "paragraph" && !("children" in first)) return [{ type: "quote", ...(first.content ? { content: first.content } : {}), ...(inner.length > 1 ? { children: inner.slice(1) } : {}) }];
        return [{ type: "quote", ...(inner.length > 0 ? { children: inner } : {}) }];
      }
      case "pre": {
        const source = this.rawText(element).replace(/\n$/, "");
        return [{ type: "codeBlock", ...(source === "" ? {} : { content: [{ type: "text", text: clean(source) }] }) }];
      }
      case "hr":
        return [{ type: "pageBreak" }];
      default:
        return this.blocksOf(children, depth + 1);
    }
  }

  private trimmed(nodes: readonly Node[]): Piece[] {
    const pieces = this.pieces(nodes, { styles: {}, href: null, cell: false });
    while (pieces.length > 0) {
      const last = pieces[pieces.length - 1]!;
      if (last.kind === "text" && last.text.trim() === "") pieces.pop();
      else break;
    }
    return pieces;
  }

  private rawText(element: Node): string {
    let out = "";
    const stack: Node[] = [element];
    while (stack.length > 0) {
      const node = stack.pop()!;
      this.visit();
      if (node.nodeType === TEXT) out += (node as globalThis.Text).data;
      else if (node.nodeType === ELEMENT) {
        const tag = (node as Element).tagName.toLowerCase();
        if (tag === "br") out += "\n";
        else if (!DROP.has(tag)) for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
      }
    }
    return out;
  }

  private list(element: Element, ordered: boolean, depth: number): unknown[] {
    if (depth > LIMITS.maxNesting) throw tooDeep();
    const type = ordered ? "numberedListItem" : "bulletListItem";
    const out: unknown[] = [];
    let start: number | null = null;
    if (ordered) {
      const value = Number.parseInt(element.getAttribute("start") ?? "", 10);
      if (Number.isInteger(value) && value >= 0 && value <= 1_000_000_000 && value !== 1) start = value;
    }
    for (const child of Array.from(element.children)) {
      this.visit();
      const tag = child.tagName.toLowerCase();
      if (DROP.has(tag)) continue;
      const props = out.length === 0 && start !== null ? { start } : {};
      if (tag === "ul" || tag === "ol") {
        // A list inside a list with no item between: it nests under the item before.
        const nested = this.list(child, tag === "ol", depth + 1);
        const last = out[out.length - 1] as { children?: unknown[] } | undefined;
        if (last) last.children = [...(last.children ?? []), ...nested];
        else out.push(...nested);
      } else out.push(...this.item(child, type, props, depth));
    }
    return out;
  }

  private item(element: Element, type: string, props: Record<string, unknown>, depth: number): unknown[] {
    this.countBlock();
    const nodes = Array.from(element.childNodes);
    const split = nodes.findIndex((node) => node.nodeType === ELEMENT && !INLINE.has((node as Element).tagName.toLowerCase()) && !DROP.has((node as Element).tagName.toLowerCase()));
    const head = split < 0 ? nodes : nodes.slice(0, split);
    let rest = split < 0 ? [] : nodes.slice(split);
    let pieces = this.trimmed(head);
    if (pieces.length === 0 && rest[0] && (rest[0] as Element).tagName.toLowerCase() === "p") {
      pieces = this.trimmed(Array.from(rest[0].childNodes));
      rest = rest.slice(1);
    }
    return holderBlocks(type, props, pieces, this.blocksOf(rest, depth + 1));
  }

  tableOf(element: Element): unknown[] {
    return this.table(element);
  }

  private table(element: Element): unknown[] {
    const rows: CellIn[][] = [];
    const rowElements: Element[] = [];
    for (const child of Array.from(element.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === "tr") rowElements.push(child);
      else if (tag === "thead" || tag === "tbody" || tag === "tfoot") for (const row of Array.from(child.children)) if (row.tagName.toLowerCase() === "tr") rowElements.push(row);
    }
    for (const row of rowElements) {
      const cells: CellIn[] = [];
      for (const cell of Array.from(row.children)) {
        this.visit();
        const tag = cell.tagName.toLowerCase();
        if (tag !== "td" && tag !== "th") continue;
        cells.push({
          content: inlineOf(this.cellPieces(cell)),
          colspan: integer(cell.getAttribute("colspan"), 1, MAX_SPAN),
          rowspan: integer(cell.getAttribute("rowspan"), 1, MAX_SPAN),
          header: tag === "th",
        });
      }
      rows.push(cells);
    }
    return tableBlock(rows, this.context.losses);
  }

  /** The text of a cell: one line for each paragraph or list item. A table inside the cell gives its text. */
  private cellPieces(cell: Element): Piece[] {
    const pieces = this.pieces(Array.from(cell.childNodes), { styles: {}, href: null, cell: true });
    while (pieces.length > 0) {
      const last = pieces[pieces.length - 1]!;
      if (last.kind === "text" && last.text.trim() === "" ) pieces.pop();
      else break;
    }
    return pieces;
  }

  private pieces(nodes: readonly Node[], state: State, out: Piece[] = [], depth = 0): Piece[] {
    if (depth > 600) throw tooDeep();
    for (const node of nodes) {
      this.visit();
      if (node.nodeType === TEXT) {
        const data = (node as globalThis.Text).data;
        if (this.context.texMath && !state.styles.code) out.push(...withMath(data, state));
        else out.push(text(data, state.styles, state.href));
        continue;
      }
      if (node.nodeType !== ELEMENT) continue;
      const element = node as Element;
      const tag = element.tagName.toLowerCase();
      if (DROP.has(tag)) {
        this.context.losses.add(lossOfDropped(tag, this.context.droppedKey));
        continue;
      }
      if (tag === "br") {
        out.push(text("\n"));
        continue;
      }
      if (tag === "img") {
        this.image(element, state, out);
        continue;
      }
      if (tag === "table") {
        this.nestedTable(element, state, out);
        continue;
      }
      const next = this.nextState(element, tag, state);
      if (!next) continue;
      const block = !INLINE.has(tag);
      if (block) this.lineBreak(out);
      this.pieces(Array.from(element.childNodes), next, out, depth + 1);
      if (block) this.lineBreak(out);
    }
    return out;
  }

  private nestedTable(element: Element, state: State, out: Piece[]): void {
    this.context.losses.add("nested-table");
    const lines: string[] = [];
    for (const row of Array.from(element.querySelectorAll("tr"))) {
      lines.push(
        Array.from(row.children)
          .map((cell) => this.rawText(cell).replace(/\s+/g, " ").trim())
          .join(" "),
      );
    }
    this.lineBreak(out);
    out.push(text(lines.join("\n"), state.styles, state.href));
    this.lineBreak(out);
  }

  /** The state for the children of an element, or null when the element is a back link that the import drops with its content. */
  private nextState(element: Element, tag: string, state: State): State | null {
    if (tag === "a") return this.linkState(element, state);
    const style = STYLE_OF_TAG.find(([tags]) => tags.has(tag));
    return style ? { ...state, styles: { ...state.styles, [style[1]]: true } } : state;
  }

  private linkState(element: Element, state: State): State | null {
    const raw = element.getAttribute("href") ?? "";
    if (raw.startsWith("#")) {
      // Notes and bookmarks: the target is in the converter output only. The back link of a note holds only an arrow.
      return this.rawText(element).trim() === "↑" ? null : state;
    }
    if (raw === "") return state;
    const href = safeHref(raw);
    if (href) return { ...state, href };
    this.context.losses.add("link-dropped");
    return state;
  }

  private lineBreak(out: Piece[]): void {
    const last = out[out.length - 1];
    if (last && !(last.kind === "text" && last.text.endsWith("\n"))) out.push(text("\n"));
  }

  private image(element: Element, state: State, out: Piece[]): void {
    const src = element.getAttribute("src") ?? "";
    const alt = clean(element.getAttribute("alt") ?? "");
    const { losses } = this.context;
    if (state.cell) {
      losses.add("image-in-cell");
      if (alt) out.push(text(alt));
      return;
    }
    const found = this.context.image(src);
    if (found.ok) {
      const caption = alt.slice(0, LIMIT_STRING.caption);
      out.push({ kind: "image", block: { type: "image", props: { url: `import:${found.key}`, ...(caption ? { caption } : {}) } } });
    } else if (found.loss === "remote") out.push(...remoteImage(src, alt, losses));
    else {
      losses.add(found.loss);
      if (alt) out.push(text(alt));
    }
  }
}
