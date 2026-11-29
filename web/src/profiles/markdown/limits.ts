import type { Link, Root, RootContent, Table } from "mdast";
import type { ParseError } from "../types";

// These limits protect against a crash or a memory explosion. The page does not use them to predict time:
// a worker with a time limit ends a slow parse (see `src/app/parse`).
export const LIMITS = {
  /** Largest `.md` file that the profile opens, in bytes. */
  maxBytes: 1024 * 1024,
  /** Widest indentation of a line outside code, in columns. */
  maxIndent: 512,
  /** Most quote and list markers (mixed) in the prefix of one line outside code. */
  maxPrefixMarkers: 100,
  /** Deepest nesting of quotes, lists, and footnote definitions. BlockNote overflows its stack at about 300. */
  maxNesting: 100,
  /** Most cells that the padding of one table adds, when a row is longer than the header. */
  maxTableAddedCells: 2000,
  /** Most cells in one table after the padding. */
  maxTableCells: 10_000,
  /**
   * The next three limits bound the work of the seed and of the editor on the main thread, where the time limit of the
   * worker does not apply. They count elements: blocks, inline nodes that are not plain text, and table cells after the padding.
   * Each one is at least twice the count of the largest normal file of the tests.
   */
  maxNodes: 40_000,
  /** Most blocks. The render of a flat list of blocks costs more than its count. */
  maxBlocks: 17_000,
  /** Most inline elements in one paragraph, heading, or table cell. The render of one block costs more than its count. */
  maxInlineNodes: 4_000,
  /**
   * Most bytes of values that the inline atoms and text runs carry, for the whole document. A link, a reference, or a wrapper
   * that holds many leaves copies its address, its title, its label, and its wrapper chain into each leaf, so a small file can
   * make a very large seed. The sum is over each leaf: the bytes that it carries from its wrappers, and its own values.
   * The largest real file of the tests sums to 23 753 bytes.
   */
  maxInlineBytes: 500_000,
};

const CONTAINERS = new Set(["blockquote", "list", "footnoteDefinition"]);
const PHRASING_PARENTS = new Set(["paragraph", "heading", "tableCell"]);

const refuse = (code: ParseError["code"], message: string): ParseError => ({ code, message });

export function checkBytes(length: number): ParseError | null {
  if (length <= LIMITS.maxBytes) return null;
  return refuse("too-large", `The file has ${length} bytes. The limit is ${LIMITS.maxBytes} bytes.`);
}

const TOO_DEEP = refuse("too-deep", `The nesting of quotes and lists is deeper than ${LIMITS.maxNesting} levels.`);

const MARKER = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const BLOCK_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";

/** The first line of an HTML block and the line that ends it. A null `end` means that a blank line ends it. */
const HTML_STARTS: readonly { start: RegExp; end: RegExp | null }[] = [
  { start: /^ {0,3}<(?:script|pre|style|textarea)(?:[ \t>]|$)/i, end: /<\/(?:script|pre|style|textarea)>/i },
  { start: /^ {0,3}<!--/, end: /-->/ },
  { start: /^ {0,3}<\?/, end: /\?>/ },
  { start: /^ {0,3}<!\[CDATA\[/, end: /\]\]>/ },
  { start: /^ {0,3}<![A-Za-z]/, end: />/ },
  { start: new RegExp(`^ {0,3}</?(?:${BLOCK_TAGS})(?:[ \\t]|/?>|$)`, "i"), end: null },
];
const HTML_TYPE_7 = /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t][^<>]*)?\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;

const isBlank = (line: string) => line.trim() === "";

interface Prefix {
  markers: number;
  /** Quote markers only. */
  quotes: number;
  /** Column after the last list marker and one space, or 0 when the line has no list marker. A list item holds the lines that start at this column or later. */
  listColumn: number;
  /** Index in the text where the line content starts. */
  content: number;
  /** Column where the line content starts. */
  column: number;
  tooDeep: boolean;
}

/** Reads the quote and list markers at the start of a line. It stops at the limit, so it stays linear. */
function scanPrefix(text: string, start: number, end: number): Prefix {
  let markers = 0;
  let quotes = 0;
  let listColumn = 0;
  let col = 0;
  let i = start;
  while (i < end) {
    const ch = text.charCodeAt(i);
    if (ch === 32 || ch === 9) {
      col += ch === 9 ? 4 : 1;
      if (col > LIMITS.maxIndent) return { markers, quotes, listColumn, content: i, column: col, tooDeep: true };
      i++;
      continue;
    }
    let length = 1;
    if (ch === 62) quotes++;
    else {
      const match = MARKER.exec(text.slice(i, Math.min(end, i + 12)));
      if (!match) break;
      length = match[0].replace(/[ \t]$/, "").length;
      listColumn = col + length + 1;
    }
    if (++markers > LIMITS.maxPrefixMarkers) return { markers, quotes, listColumn, content: i, column: col, tooDeep: true };
    i += length;
    col += length;
  }
  return { markers, quotes, listColumn, content: i, column: col, tooDeep: false };
}

interface Fence {
  char: string;
  length: number;
  /** The fence opens at the start of a line, so its closing line is read from the whole line. */
  bare: boolean;
  container: Container;
}

/** The quote depth and the list column of the line that opens a fence or an HTML block. */
interface Container {
  quotes: number;
  listColumn: number;
}

/** A fence or an HTML block ends with its container: a line with fewer quote markers, or a non-blank line left of the list item. */
const leavesContainer = (container: Container, prefix: Prefix, blank: boolean): boolean =>
  prefix.quotes < container.quotes || (!blank && container.listColumn > 0 && prefix.column < container.listColumn);

interface LineState {
  fence: Fence | null;
  html: { end: RegExp | null; container: Container } | null;
  /** Column of the content of the last list item that a line outside code opened, for a fence or an HTML block with no marker. */
  itemColumn: number;
}

function leaveContainer(state: LineState, prefix: Prefix, blank: boolean): void {
  if (state.fence && leavesContainer(state.fence.container, prefix, blank)) state.fence = null;
  else if (state.html && leavesContainer(state.html.container, prefix, blank)) state.html = null;
}

function trackItemColumn(state: LineState, prefix: Prefix): void {
  if (prefix.listColumn > 0) state.itemColumn = prefix.listColumn;
  else if (prefix.column < state.itemColumn) state.itemColumn = 0;
}

function closesFence(fence: Fence, raw: string, content: string): boolean {
  const closing = FENCE.exec(fence.bare ? raw : content);
  return !!closing && closing[1]![0] === fence.char && closing[1]!.length >= fence.length && closing[2]!.trim() === "";
}

function openBlockOutsideCode(state: LineState, prefix: Prefix, content: string, blank: boolean, prevBlank: boolean, container: Container): ParseError | null {
  if (prefix.tooDeep && !THEMATIC_BREAK.test(content)) return TOO_DEEP;
  const opening = FENCE.exec(content);
  if (opening && !(opening[1]![0] === "`" && opening[2]!.includes("`"))) {
    state.fence = { char: opening[1]![0]!, length: opening[1]!.length, bare: prefix.markers === 0, container };
  } else if (!blank) {
    const kind = HTML_STARTS.find((candidate) => candidate.start.test(content));
    if (kind) state.html = kind.end && kind.end.test(content.slice(1)) ? null : { end: kind.end, container };
    else if (prevBlank && HTML_TYPE_7.test(content)) state.html = { end: null, container };
  }
  return null;
}

/**
 * Looks at the quote and list markers at the start of each line, before the parser runs. It is linear in the
 * size of the text. Lines inside a fenced code block or an HTML block are not counted: the parser reads them as text.
 */
export function checkLines(text: string): ParseError | null {
  const state: LineState = { fence: null, html: null, itemColumn: 0 };
  let prevBlank = true;

  for (let start = 0; start <= text.length; ) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const prefix = scanPrefix(text, start, end);
    const raw = text.slice(start, end);
    const content = text.slice(prefix.content, end);
    const blank = isBlank(content);
    const inItem = prefix.listColumn === 0 && prefix.column >= state.itemColumn;
    const container: Container = { quotes: prefix.quotes, listColumn: prefix.listColumn || (inItem ? state.itemColumn : 0) };

    leaveContainer(state, prefix, blank);

    if (state.fence) {
      if (closesFence(state.fence, raw, content)) state.fence = null;
    } else if (state.html) {
      if (state.html.end ? state.html.end.test(content) : blank) state.html = null;
    } else {
      const error = openBlockOutsideCode(state, prefix, content, blank, prevBlank, container);
      if (error) return error;
    }
    if (!state.fence && !state.html && !blank) trackItemColumn(state, prefix);
    prevBlank = blank;
    start = end + 1;
  }
  return null;
}

const TOO_MANY_INLINE = refuse("too-complex", `A paragraph, a heading, or a table cell has more than ${LIMITS.maxInlineNodes} inline elements.`);
const TOO_MANY_NODES = refuse("too-complex", `The document has more than ${LIMITS.maxNodes} elements (blocks, inline elements, and table cells).`);
const TOO_MANY_BYTES = refuse("too-complex", `The links and inline elements of the document repeat more than ${LIMITS.maxInlineBytes} bytes of data.`);
const TOO_MANY_BLOCKS = refuse("too-complex", `The document has more than ${LIMITS.maxBlocks} blocks.`);

/** The cells of the table after the padding, or the error. */
function tableCells(table: Table): { cells: number } | { error: ParseError } {
  const header = table.children[0]?.children.length ?? 0;
  let width = header;
  let cells = 0;
  for (const row of table.children) {
    width = Math.max(width, row.children.length);
    cells += row.children.length;
  }
  const total = width * table.children.length;
  if (total > LIMITS.maxTableCells) return { error: refuse("too-complex", `A table has ${total} cells. The limit is ${LIMITS.maxTableCells} cells.`) };
  if (width > header && total - cells > LIMITS.maxTableAddedCells) {
    return { error: refuse("too-complex", `A table has rows that are longer than its header. Its padding adds ${total - cells} cells. The limit is ${LIMITS.maxTableAddedCells} cells.`) };
  }
  return { cells: total };
}

export interface TreeMeasure {
  /** Elements that the walk counted before it ended: blocks, inline nodes that are not plain text, and table cells (padded). */
  nodes: number;
  /** Block nodes: each node that is not inline and not a list, a table row, or a table cell. */
  blocks: number;
  /** The most inline nodes that one paragraph, heading, or table cell holds. */
  maxInline: number;
  /** The bytes that the inline leaves carry, counted until the walk ended. */
  inlineBytes: number;
  error: ParseError | null;
}

interface Visit {
  node: RootContent | Root;
  depth: number;
  /** The inline count of the block that holds this node, or null for a block. */
  inline: { count: number } | null;
  /** Bytes that a leaf takes from the wrappers around it: the chain entry of each wrapper, and the address, title, and label of each link. */
  carry: number;
  /** Wrappers around this node, inside its block. */
  wrappers: number;
}

// The most bytes that one wrapper adds to the `nest` chain of a leaf: its name, a separator, and a generation number.
// A leaf has a chain only inside two wrappers or more, so the first wrapper pays when the second opens.
const WRAPPER_ENTRY_BYTES = 16;

function utf8Length(value: string | null | undefined): number {
  if (!value) return 0;
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code < 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** The bytes that a wrapper adds to each leaf inside it, when `wrappers` wrappers are open around it (this one included). */
function wrapperBytes(node: RootContent | Root, wrappers: number): number {
  const chain = wrappers < 2 ? 0 : WRAPPER_ENTRY_BYTES * (wrappers === 2 ? 2 : 1);
  if (node.type === "link") return chain + utf8Length(node.url) + utf8Length(node.title);
  if (node.type === "linkReference") return chain + utf8Length(node.identifier) + utf8Length(node.label);
  return chain;
}

const WRAPPERS = new Set(["strong", "emphasis", "delete", "link", "linkReference"]);

/** The bytes of the own values of a leaf that becomes an atom. */
function atomBytes(node: RootContent | Root): number {
  switch (node.type) {
    case "image":
      return utf8Length(node.url) + utf8Length(node.alt) + utf8Length(node.title);
    case "imageReference":
      return utf8Length(node.identifier) + utf8Length(node.label) + utf8Length(node.alt);
    case "footnoteReference":
      return utf8Length(node.identifier) + utf8Length(node.label);
    case "html":
      return utf8Length(node.value);
    case "link":
      return utf8Length(node.url) + utf8Length(node.title);
    case "linkReference":
      return utf8Length(node.identifier) + utf8Length(node.label);
    default:
      return 0;
  }
}

function countError(m: TreeMeasure, root: Root, node: RootContent | Root, inline: Visit["inline"]): ParseError | null {
  if (node !== root && !inline && node.type !== "list" && ++m.blocks > LIMITS.maxBlocks) return TOO_MANY_BLOCKS;
  if (node !== root && ++m.nodes > LIMITS.maxNodes) return TOO_MANY_NODES;
  if (inline && (m.maxInline = Math.max(m.maxInline, ++inline.count)) > LIMITS.maxInlineNodes) return TOO_MANY_INLINE;
  return null;
}

const addBytes = (m: TreeMeasure, bytes: number): ParseError | null => ((m.inlineBytes += bytes) > LIMITS.maxInlineBytes ? TOO_MANY_BYTES : null);

function leafBytesError(m: TreeMeasure, node: RootContent | Root, inline: Visit["inline"], carry: number): ParseError | null {
  if (inline && (!("children" in node) || (WRAPPERS.has(node.type) && (node as Link).children.length === 0))) return addBytes(m, carry + atomBytes(node));
  return null;
}

function tableError(m: TreeMeasure, table: Table, depth: number, stack: Visit[]): ParseError | null {
  const measured = tableCells(table);
  if ("error" in measured) return measured.error;
  m.nodes += table.children.length + measured.cells;
  if (m.nodes > LIMITS.maxNodes) return TOO_MANY_NODES;
  for (const row of table.children) {
    for (const cell of row.children) {
      const own = { count: 0 };
      for (const child of cell.children as RootContent[]) stack.push({ node: child, depth, inline: own, carry: 0, wrappers: 0 });
    }
  }
  return null;
}

/** Iterative, so that it cannot overflow the stack. It ends at the first error. */
export function measureTree(root: Root): TreeMeasure {
  const stack: Visit[] = [{ node: root, depth: 0, inline: null, carry: 0, wrappers: 0 }];
  const m: TreeMeasure = { nodes: 0, blocks: 0, maxInline: 0, inlineBytes: 0, error: null };
  const end = (error: ParseError | null): TreeMeasure => {
    m.error = error;
    return m;
  };
  while (stack.length) {
    const { node, depth, inline, carry, wrappers } = stack.pop() as Visit;
    if (node.type === "text") {
      const error = addBytes(m, carry);
      if (error) return end(error);
      continue;
    }
    const error = countError(m, root, node, inline) ?? leafBytesError(m, node, inline, carry);
    if (error) return end(error);
    if (node.type === "table") {
      const tableFault = tableError(m, node, depth, stack);
      if (tableFault) return end(tableFault);
      continue;
    }
    if (!("children" in node)) continue;
    const next = depth + (CONTAINERS.has(node.type) ? 1 : 0);
    if (next > LIMITS.maxNesting) return end(TOO_DEEP);
    const own = PHRASING_PARENTS.has(node.type) ? { count: 0 } : inline;
    const wrapping = inline !== null && WRAPPERS.has(node.type);
    const nextWrappers = inline ? wrappers + (wrapping ? 1 : 0) : 0;
    const nextCarry = inline ? carry + (wrapping ? wrapperBytes(node, nextWrappers) : 0) : 0;
    for (const child of node.children as RootContent[]) stack.push({ node: child, depth: next, inline: own, carry: nextCarry, wrappers: nextWrappers });
  }
  return end(null);
}

export const checkTree = (root: Root): ParseError | null => measureTree(root).error;
