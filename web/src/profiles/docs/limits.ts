import type { ParseError } from "../types";

// These limits protect the main thread and the relay frame. `tests/docs/seed-size.test.ts` measures the seed of the largest
// document that they accept. Counts follow the save estimate of the page (`tallyBlocks`): a block counts one, with no wrapper.
export const LIMITS = {
  /** Largest `document.json` that the profile opens, in bytes. */
  maxBytes: 2 * 1024 * 1024,
  /** Deepest nesting of blocks. BlockNote overflows its stack at about 300. */
  maxNesting: 100,
  /** Most blocks, nested blocks included. */
  maxBlocks: 17_000,
  /** Most elements: blocks, inline elements that are not plain text, table rows, and table cells. */
  maxNodes: 40_000,
  /** Most inline elements in one block or table cell. */
  maxInlineNodes: 4_000,
  /** Most cells in one table (rows times the widest row). */
  maxTableCells: 10_000,
  /**
   * Most bytes that the links and the styles of the text runs repeat, for the whole document. A link copies its address into
   * each text run inside it, so a small file can make a large seed.
   */
  maxInlineBytes: 500_000,
  /** Most characters of one inline formula. The page draws it with KaTeX only when it is near the visible part. */
  maxFormulaChars: 512,
  /** Most characters of one math block. */
  maxMathBlockChars: 2_048,
  /** Deepest nesting of groups (`{`, `\left`, `\begin`) in one formula. KaTeX overflows its stack at about 8000. */
  maxFormulaDepth: 32,
  /** Most inline formulas in one block or table cell. */
  maxFormulasInBlock: 250,
  /** Most inline formulas in the document. */
  maxFormulas: 2_500,
  /** Most math blocks in the document. */
  maxMathBlocks: 1_000,
  /** Most characters of one diagram source. */
  maxDiagramChars: 4_096,
  /** Most lines of one diagram source. A line is about one edge. */
  maxDiagramLines: 100,
  /** Most diagrams in the document. */
  maxDiagrams: 200,
  /** Most video, audio, and file blocks together. Each one can start a download of up to 50 MiB. */
  maxMediaBlocks: 200,
};

/** Bounds of the diagram types that the page draws. A diagram above one is shown as text with a notice; the file still opens, so these are not limits of the file. */
export const DIAGRAM_BOUNDS = {
  /** Most edges of a flowchart, counted with the `&` lists and the chains. Mermaid refuses 500. The layout takes about 6 ms for each edge. */
  maxFlowchartEdges: 200,
  /** Most nodes and edges of a flowchart together. A node with no edge costs layout time too. The hand-drawn look counts each part two times. */
  maxFlowchartParts: 400,
  /** Most steps that Mermaid takes for the tasks of a gantt chart with `excludes` or `weekend`: a task of d days takes d * 7 / (7 - excluded days of the week) steps, plus one for each excluded date. 30 000 steps take about 0.6 s. A chart with `after` that names a later task counts 11 times. */
  maxGanttSteps: 30_000,
  /** Most characters of the `dateFormat` of a gantt chart. Mermaid parses each date with it, and a long format makes each day of the walk cost more. */
  maxGanttFormat: 32,
  /** Most words of a block diagram. The layout takes about 5 ms for each block. */
  maxBlockWords: 300,
  /** Deepest nesting of blocks in a block diagram. The layout time is about 3.7 times longer for each two more levels. */
  maxBlockDepth: 8,
  /** Most bits that the fields of a packet diagram span. The drawing time grows with the count of bits: 100 000 bits take about 1.4 s. */
  maxPacketBits: 16_383,
  /** Most sets of a Venn diagram. The layout time grows with the third power of the count. */
  maxVennSets: 20,
};

const refuse = (code: ParseError["code"], message: string): ParseError => ({ code, message });

export const NEWER_FORMAT = refuse("newer", "The file was made by a newer version of the editor");
export const UNKNOWN_CONTENT = (what: string): ParseError => refuse("unsupported", `The file holds content that this editor does not know: ${what}`);
export const INVALID = (what: string): ParseError => refuse("invalid", `The file is not a valid document: ${what}`);

export function checkBytes(length: number): ParseError | null {
  if (length <= LIMITS.maxBytes) return null;
  return refuse("too-large", `The file has ${length} bytes. The limit is ${LIMITS.maxBytes} bytes.`);
}

export const TOO_DEEP = refuse("too-deep", `The nesting of blocks is deeper than ${LIMITS.maxNesting} levels.`);
export const TOO_MANY_BLOCKS = refuse("too-complex", `The document has more than ${LIMITS.maxBlocks} blocks.`);
export const TOO_MANY_NODES = refuse("too-complex", `The document has more than ${LIMITS.maxNodes} elements (blocks, inline elements, table rows, and table cells).`);
export const TOO_MANY_INLINE = refuse("too-complex", `A paragraph, a heading, or a table cell has more than ${LIMITS.maxInlineNodes} inline elements.`);
export const TOO_MANY_BYTES = refuse("too-complex", `The links and inline elements of the document repeat more than ${LIMITS.maxInlineBytes} bytes of data.`);
export const TOO_MANY_CELLS = (cells: number) => refuse("too-complex", `A table has ${cells} cells. The limit is ${LIMITS.maxTableCells} cells.`);

export const FORMULA_TOO_LONG = (kind: "formula" | "math block", limit: number) => refuse("too-complex", `A ${kind} has more than ${limit} characters.`);
export const FORMULA_TOO_DEEP = refuse("too-complex", `A formula nests groups deeper than ${LIMITS.maxFormulaDepth} levels.`);
export const TOO_MANY_FORMULAS_IN_BLOCK = refuse("too-complex", `A block or a table cell has more than ${LIMITS.maxFormulasInBlock} inline formulas.`);
export const TOO_MANY_FORMULAS = refuse("too-complex", `The document has more than ${LIMITS.maxFormulas} inline formulas.`);
export const TOO_MANY_MATH_BLOCKS = refuse("too-complex", `The document has more than ${LIMITS.maxMathBlocks} math blocks.`);
export const DIAGRAM_TOO_LONG = refuse("too-complex", `A diagram has more than ${LIMITS.maxDiagramChars} characters or ${LIMITS.maxDiagramLines} lines.`);
export const TOO_MANY_MEDIA = refuse("too-complex", `The document has more than ${LIMITS.maxMediaBlocks} video, audio, and file blocks.`);
export const TOO_MANY_DIAGRAMS = refuse("too-complex", `The document has more than ${LIMITS.maxDiagrams} diagrams.`);
