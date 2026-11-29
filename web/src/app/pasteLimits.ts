import type { Node as PmNode } from "prosemirror-model";
import type { ProfileFeatures, ProfileLimits } from "../profiles";
import { formulaDepth, lineCount } from "../profiles/docs/guards";

/** A paste that breaks a limit of the open path or of the paste code. The handler falls back to plain text. */
export class PasteLimitError extends Error {
  constructor(
    message: string,
    /** The name that `brokenLimit` gave, when a count limit of the profile caused the error. */
    readonly limit?: string,
  ) {
    super(message);
  }
}

export const PASTE_LIMITS = {
  /** Size of the clipboard HTML. The browser parse and the editor parse of more than this take seconds. */
  maxHtmlBytes: 1024 * 1024,
  /** Element depth of the clipboard HTML. The editor parse of a nested list takes seconds at 1000 levels. */
  maxHtmlDepth: 80,
  maxHtmlElements: 40_000,
  /** Largest `colspan` and `rowspan` that the paste keeps. A wider cell only makes empty cells. */
  maxSpan: 100,
  /** Cells of one clipboard HTML table. The count limit of the profile applies after the paste is read. */
  maxTableCells: 10_000,
  /** Depth of the structures that the paste code walks with recursion: above the nesting limit of any profile. */
  maxStructureDepth: 120,
  /** A text above this size goes to the parse worker. The main thread parses about 25 KiB each second. */
  maxMainThreadMarkdownBytes: 8 * 1024,
  parseTimeoutMs: 5000,
} as const;

const wrapperBlocks = (features: ProfileFeatures): readonly string[] => features.wrapperBlocks ?? features.childrenAllowedUnder;

export interface Tally {
  /** Blocks as the open path counts them: a list item, a quote, or a footnote definition counts its paragraph too. */
  blocks: number;
  /** Blocks, lists, inline nodes that are not plain text, and table cells. */
  nodes: number;
  /** The most inline nodes in one block or table cell. */
  maxInline: number;
  /** The deepest nesting of list items, quotes, and footnote definitions. */
  depth: number;
  /** The most cells of one table. */
  maxTableCells: number;
  /** Inline formulas, and the most of them in one block or cell. */
  formulas: number;
  maxFormulasInBlock: number;
  mathBlocks: number;
  diagrams: number;
  /** Video, audio, and file blocks. */
  media: number;
  /** The largest source of one inline formula, of one math block, and of one diagram, in characters. */
  maxFormulaChars: number;
  maxMathBlockChars: number;
  maxDiagramChars: number;
  maxDiagramLines: number;
  /** The deepest group nesting of one formula or math block. */
  maxFormulaDepth: number;
}

export const emptyTally = (): Tally => ({
  blocks: 0,
  nodes: 0,
  maxInline: 0,
  depth: 0,
  maxTableCells: 0,
  formulas: 0,
  maxFormulasInBlock: 0,
  mathBlocks: 0,
  diagrams: 0,
  media: 0,
  maxFormulaChars: 0,
  maxMathBlockChars: 0,
  maxDiagramChars: 0,
  maxDiagramLines: 0,
  maxFormulaDepth: 0,
});

const MEDIA_TYPES: ReadonlySet<string> = new Set(["video", "audio", "file"]);

/** The text of plain content: the runs of a code, math, or diagram block. */
const plainText = (content: unknown[]): string => content.map((item) => (typeof (item as { text?: unknown }).text === "string" ? (item as { text: string }).text : "")).join("");

/** Counts the inline formulas of one list of inline content, and records the largest one. */
function formulasIn(content: unknown[], tally: Tally): number {
  let count = 0;
  for (const item of content) {
    const { type, content: source } = item as { type?: string; content?: unknown };
    if (type !== "math" || typeof source !== "string") continue;
    count++;
    tally.maxFormulaChars = Math.max(tally.maxFormulaChars, source.length);
    tally.maxFormulaDepth = Math.max(tally.maxFormulaDepth, formulaDepth(source));
  }
  tally.formulas += count;
  tally.maxFormulasInBlock = Math.max(tally.maxFormulasInBlock, count);
  return count;
}

/** Records one block of the types that have a source: a math block or a diagram. */
function sourceBlock(type: string, text: string, tally: Tally): void {
  if (type === "mathBlock") {
    tally.mathBlocks++;
    tally.maxMathBlockChars = Math.max(tally.maxMathBlockChars, text.length);
    tally.maxFormulaDepth = Math.max(tally.maxFormulaDepth, formulaDepth(text));
  } else if (type === "diagram") {
    tally.diagrams++;
    tally.maxDiagramChars = Math.max(tally.maxDiagramChars, text.length);
    tally.maxDiagramLines = Math.max(tally.maxDiagramLines, lineCount(text));
  }
}

interface LooseNode {
  type: string;
  text?: string;
  styles?: Record<string, unknown>;
  content?: unknown;
  children?: LooseNode[];
}

// A mail address as GFM autolinks it: a local part that ends in `.`, `+`, `-`, or a word character, `@`, and a host with a dot. The pattern has no leading run, so it stays linear.
const LINK_LITERAL = /www\.|:\/\/|[\w.+-]@[\w-]*\.[\w-]/gi;

/** The places in a text where a Markdown parser can make a link of its own: the editor shows these as plain text. */
export function linkLiterals(text: string): number {
  let count = 0;
  for (LINK_LITERAL.lastIndex = 0; LINK_LITERAL.test(text); ) count++;
  return count;
}

/** Inline nodes of a list of inline content. A style is one node, a link is one node, a line break is one node. */
function inlineCount(content: unknown[], literalLinks = false, breaksAreLines = false): number {
  let count = 0;
  const stack: unknown[] = [...content];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item !== "object" || item === null) continue;
    const { type, text, styles, content: inner } = item as { type?: string; text?: string; styles?: Record<string, unknown>; content?: unknown };
    if (type === "text") {
      for (const on of Object.values(styles ?? {})) if (on) count++;
      if (!breaksAreLines) for (let at = text?.indexOf("\n") ?? -1; at >= 0; at = text!.indexOf("\n", at + 1)) count++;
      if (literalLinks && text && !styles?.code) count += linkLiterals(text);
    } else {
      count++;
      if (Array.isArray(inner)) stack.push(...inner);
    }
  }
  return count;
}

const LINE_END = /\r\n|\r|\n/g;

/** The line ends in a text as a plain text file stores them: a lone CR, a CRLF, and an LF count one each. */
function lineEnds(text: string): number {
  let count = 0;
  for (LINE_END.lastIndex = 0; LINE_END.test(text); ) count++;
  return count;
}

function newlinesIn(content: unknown[]): number {
  let count = 0;
  for (const item of content) {
    const text = (item as { type?: string; text?: string }).text;
    if (typeof text === "string") count += lineEnds(text);
  }
  return count;
}

export interface TallyOptions {
  /** The nesting of the place where the blocks go in. */
  baseDepth?: number;
  /** Counts the text that a parser reads as a link, and skips the blocks whose text is never parsed (code, math). */
  saved?: {
    holdsInline: (type: string) => boolean;
    literalLinks: boolean;
    /** A hard break is a line end in the file, so it counts as a block and not as an inline node. */
    breaksAreLines?: boolean;
  };
}

type SavedOptions = NonNullable<TallyOptions["saved"]>;
type TableContent = { type?: string; rows?: { cells: { content?: unknown[] }[] }[] };

function tallyInlineBlock(type: string, content: unknown[], tally: Tally, saved: SavedOptions | undefined): void {
  formulasIn(content, tally);
  if (type === "mathBlock" || type === "diagram") sourceBlock(type, plainText(content), tally);
  const inline = saved && !saved.holdsInline(type) ? 0 : inlineCount(content, saved?.literalLinks === true, saved?.breaksAreLines === true);
  if (saved?.breaksAreLines && saved.holdsInline(type)) {
    const lines = newlinesIn(content);
    tally.blocks += lines;
    tally.nodes += lines;
  }
  tally.nodes += inline;
  tally.maxInline = Math.max(tally.maxInline, inline);
}

function tallyTable(content: TableContent, tally: Tally, saved: SavedOptions | undefined): void {
  let width = 0;
  for (const row of content.rows ?? []) width = Math.max(width, row.cells.length);
  const cells = width * (content.rows?.length ?? 0);
  tally.maxTableCells = Math.max(tally.maxTableCells, cells);
  tally.nodes += (content.rows?.length ?? 0) + cells;
  for (const row of content.rows ?? []) {
    for (const cell of row.cells) {
      if (Array.isArray(cell.content)) formulasIn(cell.content, tally);
      const inline = Array.isArray(cell.content) ? inlineCount(cell.content, saved?.literalLinks === true) : 0;
      tally.nodes += inline;
      tally.maxInline = Math.max(tally.maxInline, inline);
    }
  }
}

/** Counts a list of BlockNote blocks with a loop. */
export function tallyBlocks(blocks: readonly LooseNode[], features: ProfileFeatures, options: TallyOptions = {}): Tally {
  const { baseDepth = 0, saved } = options;
  const tally = emptyTally();
  const stack = blocks.map((block) => ({ block, depth: baseDepth }));
  while (stack.length > 0) {
    const { block, depth } = stack.pop()!;
    const wrapper = wrapperBlocks(features).includes(block.type) ? 1 : 0;
    tally.blocks += 1 + wrapper;
    // A list item also adds its list node.
    tally.nodes += 1 + 2 * wrapper;
    tally.depth = Math.max(tally.depth, depth + wrapper);
    if (MEDIA_TYPES.has(block.type)) tally.media++;
    const content = block.content as TableContent | unknown[] | undefined;
    if (Array.isArray(content)) tallyInlineBlock(block.type, content, tally, saved);
    else if (content?.type === "tableContent") tallyTable(content, tally, saved);
    for (const child of block.children ?? []) stack.push({ block: child, depth: depth + 1 });
  }
  return tally;
}

/** The inline nodes of one text block of the editor: a mark is one node, and a node that is not text is one node. */
export function textblockInline(node: PmNode): number {
  let inline = 0;
  node.forEach((child) => {
    inline += child.isText ? child.marks.length : 1;
  });
  return inline;
}

/** Counts the document of the editor the same way, with a loop. */
export function tallyDocument(doc: PmNode, features: ProfileFeatures, breaksAreLines = false): Tally {
  const tally = emptyTally();
  const stack: PmNode[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const name = node.type.name;
    if (name === "blockContainer") {
      const wrapper = wrapperBlocks(features).includes(node.firstChild?.type.name ?? "") ? 1 : 0;
      tally.blocks += 1 + wrapper;
      tally.nodes += 1 + 2 * wrapper;
    } else if (MEDIA_TYPES.has(name)) {
      tally.media++;
    } else if (name === "tableRow" || name === "tableCell" || name === "tableHeader") {
      tally.nodes++;
    } else if (node.isTextblock) {
      if (name === "mathBlock" || name === "diagram") sourceBlock(name, node.textContent, tally);
      let formulas = 0;
      node.forEach((child) => {
        if (child.type.name !== "math") return;
        formulas++;
        tally.maxFormulaChars = Math.max(tally.maxFormulaChars, child.textContent.length);
        tally.maxFormulaDepth = Math.max(tally.maxFormulaDepth, formulaDepth(child.textContent));
      });
      tally.formulas += formulas;
      tally.maxFormulasInBlock = Math.max(tally.maxFormulasInBlock, formulas);
      const inline = textblockInline(node);
      if (breaksAreLines) {
        const lines = lineEnds(node.textContent);
        tally.blocks += lines;
        tally.nodes += lines;
      }
      tally.nodes += inline;
      tally.maxInline = Math.max(tally.maxInline, inline);
      continue;
    }
    node.forEach((child) => stack.push(child));
  }
  return tally;
}

/** The nesting of the block that holds the caret: the number of blocks above the caret block. */
export function nestingAt(doc: PmNode, pos: number): number {
  const $pos = doc.resolve(pos);
  let containers = 0;
  for (let depth = $pos.depth; depth > 0; depth--) if ($pos.node(depth).type.name === "blockContainer") containers++;
  return Math.max(0, containers - 1);
}

/** The name of the first limit that the document breaks after the paste, or null. */
export function brokenLimit(existing: Tally, pasted: Tally, limits: ProfileLimits): string | null {
  if (existing.blocks + pasted.blocks > limits.maxBlocks) return "blocks";
  if (existing.nodes + pasted.nodes > limits.maxNodes) return "nodes";
  if (pasted.maxInline > limits.maxInlineNodes) return "inline";
  if (pasted.maxTableCells > limits.maxTableCells) return "table";
  if (pasted.depth > limits.maxNesting) return "depth";
  const over = (value: number, limit: number | undefined): boolean => limit !== undefined && value > limit;
  if (over(existing.formulas + pasted.formulas, limits.maxFormulas)) return "formulas";
  if (over(pasted.maxFormulasInBlock, limits.maxFormulasInBlock)) return "formulas in one block";
  if (over(existing.mathBlocks + pasted.mathBlocks, limits.maxMathBlocks)) return "math blocks";
  if (over(existing.diagrams + pasted.diagrams, limits.maxDiagrams)) return "diagrams";
  if (over(existing.media + pasted.media, limits.maxMediaBlocks)) return "media blocks";
  if (over(pasted.maxFormulaChars, limits.maxFormulaChars)) return "formula length";
  if (over(pasted.maxMathBlockChars, limits.maxMathBlockChars)) return "math block length";
  if (over(pasted.maxFormulaDepth, limits.maxFormulaDepth)) return "formula depth";
  if (over(pasted.maxDiagramChars, limits.maxDiagramChars)) return "diagram length";
  if (over(pasted.maxDiagramLines, limits.maxDiagramLines)) return "diagram lines";
  return null;
}

/**
 * The name of the first limit that the saved document breaks, or null. The count is the synchronous estimate of what the open path will read.
 * A profile with no links reads no link from text, so the estimate counts no link-like text for it.
 */
export function brokenInSaved(blocks: readonly LooseNode[], features: ProfileFeatures, limits: ProfileLimits, holdsInline: (type: string) => boolean, breaksAreLines = false): string | null {
  return brokenLimit(emptyTally(), tallyBlocks(blocks, features, { saved: { holdsInline, literalLinks: features.autolinks ?? features.links, breaksAreLines } }), limits);
}
