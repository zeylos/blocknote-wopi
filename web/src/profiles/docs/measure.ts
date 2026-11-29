import type { ParseError } from "../types";
import type { BlockOut, CellOut, InlineOut, TableOut } from "./canonical";
import { BLOCKS, MEDIA_BLOCKS } from "./shape";
import {
  LIMITS,
  TOO_DEEP,
  TOO_MANY_BLOCKS,
  TOO_MANY_BYTES,
  TOO_MANY_CELLS,
  TOO_MANY_DIAGRAMS,
  TOO_MANY_FORMULAS,
  TOO_MANY_FORMULAS_IN_BLOCK,
  TOO_MANY_INLINE,
  TOO_MANY_MEDIA,
  TOO_MANY_MATH_BLOCKS,
  TOO_MANY_NODES,
} from "./limits";

export interface Measure {
  blocks: number;
  nodes: number;
  maxInline: number;
  depth: number;
  maxTableCells: number;
  inlineBytes: number;
  formulas: number;
  maxFormulasInBlock: number;
  mathBlocks: number;
  diagrams: number;
  media: number;
  error: ParseError | null;
}

const encoder = new TextEncoder();
const utf8 = (text: string): number => encoder.encode(text).length;

interface Inline {
  count: number;
  bytes: number;
  formulas: number;
}

/**
 * The inline elements as the save estimate of the page counts them (`tallyBlocks`): each style that is on, each line end in a text,
 * and each link or formula. The bytes are the address of a link once for each text run in it, and the colour values.
 */
function inlineOf(content: readonly InlineOut[]): Inline {
  let count = 0;
  let bytes = 0;
  let formulas = 0;
  const runs = (list: readonly InlineOut[], carried: number) => {
    for (const item of list) {
      if (item.type === "text") {
        const styles = Object.entries(item.styles ?? {});
        count += styles.length;
        for (const [, value] of styles) if (typeof value === "string") bytes += value.length;
        for (let at = item.text.indexOf("\n"); at >= 0; at = item.text.indexOf("\n", at + 1)) count++;
        bytes += carried;
      } else {
        count++;
        if (item.type === "math") formulas++;
        if (item.type === "link") runs(item.content, utf8(item.href));
      }
    }
  };
  runs(content, 0);
  return { count, bytes, formulas };
}

function addInline(m: Measure, content: readonly InlineOut[]): ParseError | null {
  const inline = inlineOf(content);
  m.nodes += inline.count;
  m.maxInline = Math.max(m.maxInline, inline.count);
  m.inlineBytes += inline.bytes;
  m.formulas += inline.formulas;
  m.maxFormulasInBlock = Math.max(m.maxFormulasInBlock, inline.formulas);
  if (inline.formulas > LIMITS.maxFormulasInBlock) return TOO_MANY_FORMULAS_IN_BLOCK;
  if (m.formulas > LIMITS.maxFormulas) return TOO_MANY_FORMULAS;
  if (inline.count > LIMITS.maxInlineNodes) return TOO_MANY_INLINE;
  if (m.inlineBytes > LIMITS.maxInlineBytes) return TOO_MANY_BYTES;
  return m.nodes > LIMITS.maxNodes ? TOO_MANY_NODES : null;
}

function countKindLimit(m: Measure, type: string): ParseError | null {
  if (type === "mathBlock" && ++m.mathBlocks > LIMITS.maxMathBlocks) return TOO_MANY_MATH_BLOCKS;
  if (type === "diagram" && ++m.diagrams > LIMITS.maxDiagrams) return TOO_MANY_DIAGRAMS;
  if (MEDIA_BLOCKS.includes(type) && ++m.media > LIMITS.maxMediaBlocks) return TOO_MANY_MEDIA;
  return null;
}

function measureTable(m: Measure, table: TableOut): ParseError | null {
  const width = table.rows.reduce((most, row) => Math.max(most, row.cells.length), 0);
  const cells = width * table.rows.length;
  m.maxTableCells = Math.max(m.maxTableCells, cells);
  if (cells > LIMITS.maxTableCells) return TOO_MANY_CELLS(cells);
  m.nodes += table.rows.length + cells;
  if (m.nodes > LIMITS.maxNodes) return TOO_MANY_NODES;
  for (const row of table.rows) {
    for (const cell of row.cells as CellOut[]) {
      const error = addInline(m, cell.content);
      if (error) return error;
    }
  }
  return null;
}

function measureContent(m: Measure, block: BlockOut): ParseError | null {
  const kind = BLOCKS[block.type]?.content;
  if (kind === "inline" && Array.isArray(block.content)) return addInline(m, block.content);
  if (kind === "table" && block.content && !Array.isArray(block.content)) return measureTable(m, block.content as TableOut);
  return null;
}

/** Counts the blocks with a loop and stops at the first limit that the document breaks. */
export function measure(blocks: readonly BlockOut[]): Measure {
  const m: Measure = { blocks: 0, nodes: 0, maxInline: 0, depth: 0, maxTableCells: 0, inlineBytes: 0, formulas: 0, maxFormulasInBlock: 0, mathBlocks: 0, diagrams: 0, media: 0, error: null };
  const stack = blocks.map((block) => ({ block, depth: 0 }));
  const fail = (error: ParseError): Measure => ((m.error = error), m);
  while (stack.length > 0) {
    const { block, depth } = stack.pop()!;
    if (++m.blocks > LIMITS.maxBlocks) return fail(TOO_MANY_BLOCKS);
    if (++m.nodes > LIMITS.maxNodes) return fail(TOO_MANY_NODES);
    if (depth > LIMITS.maxNesting) return fail(TOO_DEEP);
    m.depth = Math.max(m.depth, depth);
    const error = countKindLimit(m, block.type) ?? measureContent(m, block);
    if (error) return fail(error);
    for (const child of block.children ?? []) stack.push({ block: child, depth: depth + 1 });
  }
  return m;
}
