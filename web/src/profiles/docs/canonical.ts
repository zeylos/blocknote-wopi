import type { ParseError } from "../types";
import {
  ALIGNMENTS,
  BLOCKS,
  BOOLEAN_STYLES,
  CELL_PROPS,
  COLOURS,
  COLOUR_STYLES,
  LIMIT_STRING,
  MAX_SPAN,
  STYLE_ORDER,
  type BlockShape,
  type PropRule,
} from "./shape";
import { formulaLimit, lineCount } from "./guards";
import { DIAGRAM_TOO_LONG, FORMULA_TOO_DEEP, FORMULA_TOO_LONG, INVALID, LIMITS, TOO_DEEP, TOO_MANY_BLOCKS, UNKNOWN_CONTENT } from "./limits";

type Loose = Record<string, unknown>;

export interface Run {
  type: "text";
  text: string;
  styles?: Loose;
}
export interface LinkOut {
  type: "link";
  href: string;
  content: Run[];
}
export interface MathOut {
  type: "math";
  content: string;
}
export type InlineOut = Run | LinkOut | MathOut;

export interface CellOut {
  type: "tableCell";
  content: InlineOut[];
  props?: Loose;
}
export interface TableOut {
  type: "tableContent";
  columnWidths?: (number | null)[];
  headerRows?: number;
  headerCols?: number;
  rows: { cells: CellOut[] }[];
}

export interface BlockOut {
  type: string;
  props?: Loose;
  content?: InlineOut[] | TableOut;
  children?: BlockOut[];
}

/** Thrown in strict mode at the first fault. */
export class Refused extends Error {
  constructor(readonly error: ParseError) {
    super(error.message);
  }
}

/**
 * `strict`: the parse. A fault throws `Refused`. Otherwise (the save) the fault is repaired: an unknown block becomes a paragraph
 * with its text, an unknown inline element becomes its text, an unknown style, an unknown prop, and a wrong value are dropped.
 */
export interface Mode {
  strict: boolean;
}

const isRecord = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
const has = (value: Loose, key: string): boolean => Object.hasOwn(value, key);
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const wellFormed = (text: string): boolean => !LONE_SURROGATE.test(text);

function bad(mode: Mode, error: ParseError): void {
  if (mode.strict) throw new Refused(error);
}

function onlyKeys(mode: Mode, value: Loose, keys: readonly string[], what: string): void {
  for (const key of Object.keys(value)) if (!keys.includes(key)) bad(mode, UNKNOWN_CONTENT(`${what} "${key}"`));
}

function valueOf(rule: PropRule, value: unknown): { ok: true; value: unknown; isDefault: boolean } | { ok: false } {
  switch (rule.kind) {
    case "string":
      return typeof value === "string" && value.length <= rule.max && wellFormed(value) ? { ok: true, value, isDefault: value === (rule.default ?? "") } : { ok: false };
    case "number":
      return typeof value === "number" && Number.isFinite(value) && (!rule.integer || Number.isInteger(value)) && value >= rule.min && value <= rule.max
        ? { ok: true, value, isDefault: false }
        : { ok: false };
    case "boolean":
      return typeof value === "boolean" ? { ok: true, value, isDefault: value === (rule.default ?? false) } : { ok: false };
    case "enum":
      return rule.values.includes(value as string | number) ? { ok: true, value, isDefault: value === rule.default } : { ok: false };
  }
}

/** The props with a value that is not the default, in the order of the shape. A `null` for an optional number means no value. */
function propsOf(raw: unknown, rules: Readonly<Record<string, PropRule>>, mode: Mode, what: string): Loose | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    bad(mode, INVALID(`the props of ${what} must be an object`));
    return undefined;
  }
  onlyKeys(mode, raw, Object.keys(rules), `prop of ${what}`);
  const out: Loose = {};
  for (const [name, rule] of Object.entries(rules)) {
    if (!has(raw, name)) continue;
    const value = raw[name];
    if (value === undefined || (value === null && rule.kind === "number")) continue;
    const checked = valueOf(rule, value);
    if (!checked.ok) bad(mode, INVALID(`the prop "${name}" of ${what} has a value that the editor does not know`));
    else if (!checked.isDefault) out[name] = checked.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function stylesOf(raw: unknown, mode: Mode): Loose | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    bad(mode, INVALID("the styles of a text must be an object"));
    return undefined;
  }
  onlyKeys(mode, raw, STYLE_ORDER, "style");
  const out: Loose = {};
  for (const key of BOOLEAN_STYLES) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") bad(mode, INVALID(`the style "${key}" must be true or false`));
    else if (value) out[key] = true;
  }
  for (const key of COLOUR_STYLES) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !(COLOURS as readonly string[]).includes(value)) bad(mode, INVALID(`the style "${key}" has a colour that the editor does not know`));
    else if (value !== "default") out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const sameStyles = (a?: Loose, b?: Loose): boolean => {
  const left = Object.keys(a ?? {});
  const right = Object.keys(b ?? {});
  return left.length === right.length && left.every((key) => a?.[key] === b?.[key]);
};

function pushRun(list: Run[] | InlineOut[], run: Run | undefined): void {
  if (!run || run.text === "") return;
  const last = list[list.length - 1];
  if (last?.type === "text" && sameStyles(last.styles, run.styles)) last.text += run.text;
  else (list as InlineOut[]).push(run);
}

function runOf(item: Loose, mode: Mode): Run | undefined {
  onlyKeys(mode, item, ["type", "text", "styles"], "text key");
  const text = item["text"];
  if (typeof text !== "string" || !wellFormed(text)) {
    bad(mode, INVALID("a text run must hold a text without a lone surrogate"));
    return undefined;
  }
  const styles = stylesOf(item["styles"], mode);
  return styles ? { type: "text", text, styles } : { type: "text", text };
}

/** The text of any content that the shape does not know. It collects `text` strings and plain strings, in order. */
function textOfAny(content: unknown): string {
  const stack: unknown[] = [content];
  let out = "";
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === "string") out += next;
    else if (Array.isArray(next)) for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
    else if (isRecord(next)) {
      if (typeof next["text"] === "string") stack.push(next["text"]);
      else if (next["content"] !== undefined) stack.push(next["content"]);
      else if (Array.isArray(next["rows"])) {
        const rows = next["rows"] as unknown[];
        for (let i = rows.length - 1; i >= 0; i--) stack.push(i < rows.length - 1 ? [rows[i], "\n"] : rows[i]);
      } else if (Array.isArray(next["cells"])) {
        const cells = next["cells"] as unknown[];
        for (let i = cells.length - 1; i >= 0; i--) stack.push(i < cells.length - 1 ? [cells[i], " "] : cells[i]);
      }
    }
  }
  return out;
}

function linkInto(out: InlineOut[], item: Loose, mode: Mode): void {
  onlyKeys(mode, item, ["type", "href", "content"], "link key");
  const href = item["href"];
  const valid = typeof href === "string" && href.length > 0 && href.length <= LIMIT_STRING.href && wellFormed(href);
  if (!valid) bad(mode, INVALID("a link must have an address of 1 to 4096 characters"));
  const runs: Run[] = [];
  if (!Array.isArray(item["content"])) bad(mode, INVALID("a link must hold a list of text runs"));
  else
    for (const inner of item["content"] as unknown[]) {
      if (!isRecord(inner) || inner["type"] !== "text") bad(mode, INVALID("a link holds text runs only"));
      else pushRun(runs, runOf(inner, mode));
    }
  if (!valid) for (const run of runs) pushRun(out, run);
  else if (runs.length > 0) {
    const last = out[out.length - 1];
    if (last?.type === "link" && last.href === href) for (const run of runs) pushRun(last.content, run);
    else out.push({ type: "link", href, content: runs });
  }
}

function mathInto(out: InlineOut[], item: Loose, mode: Mode): void {
  onlyKeys(mode, item, ["type", "props", "content"], "math key");
  if (isRecord(item["props"]) && Object.keys(item["props"]).length > 0) bad(mode, UNKNOWN_CONTENT("a prop of an inline formula"));
  const content = item["content"];
  if (typeof content !== "string" || !wellFormed(content)) {
    bad(mode, INVALID("a formula must hold a text with no lone surrogate"));
    pushRun(out, { type: "text", text: textOfAny(content) });
  } else {
    // The save keeps a formula above the limit: the save gate refuses the bytes, and the user keeps the text.
    const fault = formulaLimit(content, false);
    if (fault) bad(mode, fault === "long" ? FORMULA_TOO_LONG("formula", LIMITS.maxFormulaChars) : FORMULA_TOO_DEEP);
    out.push({ type: "math", content });
  }
}

function inlineOf(raw: unknown, mode: Mode): InlineOut[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    bad(mode, INVALID("inline content must be a list"));
    return [];
  }
  const out: InlineOut[] = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) {
      bad(mode, INVALID("an inline element must be an object"));
      continue;
    }
    const type = item["type"];
    if (type === "text") pushRun(out, runOf(item, mode));
    else if (type === "link") linkInto(out, item, mode);
    else if (type === "math") mathInto(out, item, mode);
    else {
      bad(mode, UNKNOWN_CONTENT(`inline type "${String(type)}"`));
      pushRun(out, { type: "text", text: textOfAny(item) });
    }
  }
  return out;
}

function plainOf(raw: unknown, mode: Mode): Run[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    bad(mode, INVALID("plain content must be a list of text runs"));
    return undefined;
  }
  let text = "";
  for (const item of raw as unknown[]) {
    if (!isRecord(item) || item["type"] !== "text") {
      bad(mode, INVALID("plain content holds text runs only"));
      continue;
    }
    const run = runOf(item, mode);
    if (!run) continue;
    if (run.styles) bad(mode, INVALID("plain content has no style"));
    text += run.text;
  }
  return text === "" ? undefined : [{ type: "text", text }];
}

const CELL_RULES: Readonly<Record<string, PropRule>> = {
  backgroundColor: { kind: "enum", values: COLOURS, default: "default" },
  textColor: { kind: "enum", values: COLOURS, default: "default" },
  textAlignment: { kind: "enum", values: ALIGNMENTS, default: "left" },
  colspan: { kind: "number", integer: true, min: 1, max: MAX_SPAN },
  rowspan: { kind: "number", integer: true, min: 1, max: MAX_SPAN },
};

function cellOf(raw: unknown, mode: Mode): CellOut | undefined {
  const source = Array.isArray(raw) ? { type: "tableCell", content: raw } : raw;
  if (!isRecord(source) || source["type"] !== "tableCell") {
    bad(mode, INVALID("a table cell must be an object of the type tableCell"));
    return undefined;
  }
  onlyKeys(mode, source, ["type", "content", "props"], "table cell key");
  const cell: CellOut = { type: "tableCell", content: inlineOf(source["content"], mode) };
  const props = propsOf(source["props"], CELL_RULES, mode, "a table cell");
  // A span of 1 is the default, so it never appears.
  if (props) {
    for (const key of ["colspan", "rowspan"] as const) if (props[key] === CELL_PROPS[key]) delete props[key];
    if (Object.keys(props).length > 0) cell.props = orderCell(props);
  }
  return cell;
}

const orderCell = (props: Loose): Loose => {
  const out: Loose = {};
  for (const key of Object.keys(CELL_RULES)) if (has(props, key)) out[key] = props[key];
  return out;
};

const spanOf = (cell: CellOut, key: "colspan" | "rowspan"): number => (cell.props?.[key] as number | undefined) ?? 1;

/** True when the cells tile a grid with no gap and no overlap, and no rowspan goes below the last row. */
function tilesGrid(rows: { cells: CellOut[] }[]): boolean {
  const used: number[] = [];
  let width = 0;
  for (let r = 0; r < rows.length; r++) {
    let col = 0;
    for (const cell of rows[r]!.cells) {
      while ((used[col] ?? 0) > 0 && (r === 0 || col < width)) col++;
      const colspan = spanOf(cell, "colspan");
      if (r > 0 && col + colspan > width) return false;
      for (let c = col; c < col + colspan; c++) {
        if ((used[c] ?? 0) > 0) return false;
        used[c] = spanOf(cell, "rowspan");
      }
      col += colspan;
    }
    if (r === 0) width = col;
    for (let c = 0; c < width; c++) {
      if ((used[c] ?? 0) <= 0) return false;
      used[c] = used[c]! - 1;
    }
  }
  return used.every((left) => left <= 0);
}

/**
 * The editor marks the cell number `k` of row `r` as a header when `r < headerRows` or `k < headerCols`, and it reads the flags back
 * as the count of rows with only headers and the count of columns with only headers. A table with merged cells does not give the
 * numbers back (the cell number is not the grid column). The canonical numbers are the ones that the editor gives back for themselves.
 */
function settleHeaders(rows: { cells: CellOut[] }[], headerRows: number, headerCols: number): { headerRows: number; headerCols: number; settled: boolean } {
  const lengths = rows.map((row) => row.cells.length);
  let rowsNow = headerRows;
  let colsNow = headerCols;
  for (let pass = 0; pass <= 2 * (rows.length + lengths[0]!); pass++) {
    let rowCount = 0;
    for (let r = 0; r < lengths.length; r++) if (r < rowsNow || lengths[r]! <= colsNow) rowCount++;
    let colCount = 0;
    for (let k = 0; k < lengths[0]!; k++) if (lengths.every((length, r) => k < length && (r < rowsNow || k < colsNow))) colCount++;
    if (rowCount === rowsNow && colCount === colsNow) return { headerRows: rowsNow, headerCols: colsNow, settled: true };
    rowsNow = rowCount;
    colsNow = colCount;
  }
  return { headerRows: rowsNow, headerCols: colsNow, settled: false };
}

function rowsOf(rawRows: unknown[], mode: Mode): { cells: CellOut[] }[] {
  const rows: { cells: CellOut[] }[] = [];
  for (const row of rawRows) {
    if (!isRecord(row) || !Array.isArray(row["cells"])) {
      bad(mode, INVALID("a table row must be an object with a list of cells"));
      continue;
    }
    onlyKeys(mode, row, ["cells"], "table row key");
    const cells: CellOut[] = [];
    for (const cell of row["cells"] as unknown[]) {
      const made = cellOf(cell, mode);
      if (made) cells.push(made);
    }
    rows.push({ cells });
  }
  return rows;
}

const isColumnWidth = (w: unknown): boolean => w === null || w === undefined || (typeof w === "number" && Number.isFinite(w) && w > 0 && w <= 100_000);

function columnWidthsOf(widths: unknown, width: number, mode: Mode): (number | null)[] | undefined {
  if (widths === undefined) return undefined;
  const valid = Array.isArray(widths) && widths.length === width && (widths as unknown[]).every(isColumnWidth);
  if (!valid) {
    bad(mode, INVALID("the column widths of a table must match its columns"));
    return undefined;
  }
  if ((widths as unknown[]).some((w) => typeof w === "number")) return (widths as unknown[]).map((w) => (typeof w === "number" ? w : null));
  return undefined;
}

function headerCountsOf(raw: Loose, rowCount: number, width: number, mode: Mode): { headerRows?: number; headerCols?: number } {
  const headers: { headerRows?: number; headerCols?: number } = {};
  for (const [key, max] of [["headerRows", rowCount], ["headerCols", width]] as const) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) bad(mode, INVALID(`${key} of a table must be a whole number from 0 to ${max}`));
    else if (value > 0) headers[key] = value;
  }
  return headers;
}

function tableOf(raw: unknown, mode: Mode): TableOut | undefined {
  if (!isRecord(raw) || raw["type"] !== "tableContent" || !Array.isArray(raw["rows"])) {
    bad(mode, INVALID("a table must hold content of the type tableContent with a list of rows"));
    return undefined;
  }
  onlyKeys(mode, raw, ["type", "columnWidths", "headerRows", "headerCols", "rows"], "table key");
  const rows = rowsOf(raw["rows"] as unknown[], mode);
  // The editor refuses a row with no cell, also when a rowspan above fills the row.
  if (rows.length === 0 || rows.some((row) => row.cells.length === 0) || !tilesGrid(rows)) {
    bad(mode, INVALID("the cells of a table do not make a grid"));
    return undefined;
  }
  const width = rows[0]?.cells.reduce((total, cell) => total + spanOf(cell, "colspan"), 0) ?? 0;
  const columnWidths = columnWidthsOf(raw["columnWidths"], width, mode);
  const headers = headerCountsOf(raw, rows.length, width, mode);
  const settled = settleHeaders(rows, headers.headerRows ?? 0, headers.headerCols ?? 0);
  if (!settled.settled) bad(mode, INVALID("the header rows and the header columns of a table do not settle"));
  const flags: { headerRows?: number; headerCols?: number } = {};
  if (settled.headerRows > 0) flags.headerRows = settled.headerRows;
  if (settled.headerCols > 0) flags.headerCols = settled.headerCols;
  // The keys follow the order of the editor output.
  return { type: "tableContent", ...(columnWidths ? { columnWidths } : {}), ...flags, rows };
}

interface Made {
  block: BlockOut;
  children: unknown[] | undefined;
}

function checkPlainLimit(type: string, text: string, mode: Mode): void {
  if (type === "mathBlock") {
    const fault = formulaLimit(text, true);
    if (fault) bad(mode, fault === "long" ? FORMULA_TOO_LONG("math block", LIMITS.maxMathBlockChars) : FORMULA_TOO_DEEP);
  } else if (type === "diagram" && (text.length > LIMITS.maxDiagramChars || lineCount(text) > LIMITS.maxDiagramLines)) bad(mode, DIAGRAM_TOO_LONG);
}

function fillContent(block: BlockOut, shape: BlockShape, type: string, table: TableOut | undefined, content: unknown, mode: Mode): void {
  if (shape.content === "none") {
    if (content !== undefined && !(Array.isArray(content) && content.length === 0)) bad(mode, INVALID(`a block of the type ${type} has no content`));
  } else if (shape.content === "inline") {
    const inline = inlineOf(content, mode);
    if (inline.length > 0) block.content = inline;
  } else if (shape.content === "plain") {
    const plain = plainOf(content, mode);
    if (plain) {
      block.content = plain;
      checkPlainLimit(type, plain[0]!.text, mode);
    }
  } else if (table) block.content = table;
}

function checkBlockId(id: unknown, mode: Mode): void {
  if (id !== undefined && (typeof id !== "string" || id.length > 200)) bad(mode, INVALID("the id of a block must be a text of at most 200 characters"));
}

function childrenOf(children: unknown, mode: Mode): unknown[] | undefined {
  if (children !== undefined && !Array.isArray(children)) bad(mode, INVALID("the children of a block must be a list"));
  return Array.isArray(children) && children.length > 0 ? (children as unknown[]) : undefined;
}

function blockOf(raw: unknown, mode: Mode): Made | undefined {
  if (!isRecord(raw)) {
    bad(mode, INVALID("a block must be an object"));
    return undefined;
  }
  onlyKeys(mode, raw, ["id", "type", "props", "content", "children"], "block key");
  checkBlockId(raw["id"], mode);
  const type = raw["type"];
  const known = typeof type === "string" && Object.hasOwn(BLOCKS, type);
  if (!known) bad(mode, typeof type === "string" ? UNKNOWN_CONTENT(`block type "${type}"`) : INVALID("a block must have a type"));
  const shape: BlockShape = known ? BLOCKS[type]! : BLOCKS["paragraph"]!;
  const block: BlockOut = { type: known ? type : "paragraph" };
  let table: TableOut | undefined;
  if (known && shape.content === "table") {
    table = tableOf(raw["content"], mode);
    // The save repairs a table that has no grid into a paragraph with its text.
    if (!table) block.type = "paragraph";
  }
  if (known && block.type === type) {
    const props = propsOf(raw["props"], shape.props, mode, `a block of the type ${type}`);
    if (props) block.props = props;
  }
  const content = raw["content"];
  if (!known || block.type !== type) {
    const text = textOfAny(content);
    if (text !== "") block.content = [{ type: "text", text }];
  } else fillContent(block, shape, type, table, content, mode);
  return { block, children: childrenOf(raw["children"], mode) };
}

interface Frame {
  items: unknown[];
  index: number;
  out: BlockOut[];
  depth: number;
}

/** Reads a list of blocks with a loop, so that a deep tree cannot overflow the stack. */
export function canonicalBlocks(source: unknown, mode: Mode): BlockOut[] {
  if (!Array.isArray(source)) {
    bad(mode, INVALID("the blocks must be a list"));
    return [];
  }
  const root: BlockOut[] = [];
  const stack: Frame[] = [{ items: source as unknown[], index: 0, out: root, depth: 0 }];
  let count = 0;
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.items.length) {
      stack.pop();
      continue;
    }
    const item = frame.items[frame.index++];
    if (mode.strict && ++count > LIMITS.maxBlocks) throw new Refused(TOO_MANY_BLOCKS);
    const made = blockOf(item, mode);
    if (!made) continue;
    frame.out.push(made.block);
    if (!made.children) continue;
    if (mode.strict && frame.depth + 1 > LIMITS.maxNesting) throw new Refused(TOO_DEEP);
    made.block.children = [];
    stack.push({ items: made.children, index: 0, out: made.block.children, depth: frame.depth + 1 });
  }
  return root;
}
