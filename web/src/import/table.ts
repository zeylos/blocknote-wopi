import { Refused, canonicalBlocks } from "../profiles/docs/canonical";
import { LIMITS, TOO_MANY_CELLS } from "../profiles/docs/limits";
import { MAX_SPAN } from "../profiles/docs/shape";
import { ImportRefused } from "./errors";
import { plainOf } from "./inline";
import type { Losses } from "./losses";

export interface CellIn {
  content: unknown[];
  colspan: number;
  rowspan: number;
  header: boolean;
  textAlignment?: "center" | "right";
}

interface Placed {
  cell: CellIn;
  colspan: number;
  rowspan: number;
}

const clamp = (value: number, max: number): number => Math.min(Math.max(Number.isFinite(value) ? Math.trunc(value) : 1, 1), max);

const empty = (): CellIn => ({ content: [], colspan: 1, rowspan: 1, header: false });

/** Places each cell in the first free column. A column that a span covers from above is skipped. Null when a row ends with no cell. */
function layout(rows: readonly (readonly CellIn[])[]): Placed[][] | null {
  let open: number[] = [];
  const covered: boolean[][] = [];
  const placed: Placed[][] = [];
  const ends: number[] = [];
  let width = 0;
  rows.forEach((row, r) => {
    const now = open.map((left) => left > 0);
    covered.push(now);
    const after = open.map((left) => Math.max(left - 1, 0));
    const own: Placed[] = [];
    let col = 0;
    for (const cell of row) {
      while (now[col]) col++;
      const colspan = clamp(cell.colspan, MAX_SPAN);
      const rowspan = clamp(cell.rowspan, rows.length - r);
      own.push({ cell, colspan, rowspan });
      for (let c = col; c < col + colspan; c++) after[c] = rowspan - 1;
      col += colspan;
    }
    for (let c = 0; c < after.length; c++) after[c] ??= 0;
    open = after;
    ends.push(col);
    width = Math.max(width, col, now.lastIndexOf(true) + 1);
    placed.push(own);
  });
  if (width * rows.length > LIMITS.maxTableCells) throw new ImportRefused("too-complex", TOO_MANY_CELLS(width * rows.length).message);
  placed.forEach((row, r) => {
    for (let col = ends[r]!; col < width; col++) if (!covered[r]![col]) row.push({ cell: empty(), colspan: 1, rowspan: 1 });
  });
  return placed.every((row) => row.length > 0) ? placed : null;
}

function rowsOut(placed: readonly (readonly Placed[])[], headerRows: number): unknown {
  return {
    type: "table",
    content: {
      type: "tableContent",
      ...(headerRows > 0 ? { headerRows } : {}),
      rows: placed.map((row) => ({
        cells: row.map(({ cell, colspan, rowspan }) => {
          const props = { ...(colspan > 1 ? { colspan } : {}), ...(rowspan > 1 ? { rowspan } : {}), ...(cell.textAlignment ? { textAlignment: cell.textAlignment } : {}) };
          return { type: "tableCell", content: cell.content, ...(Object.keys(props).length > 0 ? { props } : {}) };
        }),
      })),
    },
  };
}

const valid = (block: unknown): boolean => {
  try {
    canonicalBlocks([block], { strict: true });
    return true;
  } catch (error) {
    if (error instanceof Refused) return false;
    throw error;
  }
};

const textOfCell = (cell: CellIn): string => plainOf(cell.content);

/**
 * Makes a table block from rows of cells. The cells go to a grid with the spans. A grid that the editor would refuse (a row with no cell,
 * a header that does not settle) is tried again with no spans, then with no header rows, and then it becomes paragraphs of text.
 */
export function tableBlock(rows: readonly (readonly CellIn[])[], losses: Losses): unknown[] {
  const cellCount = rows.reduce((total, row) => total + row.length, 0);
  if (cellCount > LIMITS.maxTableCells) throw new ImportRefused("too-complex", TOO_MANY_CELLS(cellCount).message);
  if (cellCount === 0) return [];
  let headerRows = 0;
  while (headerRows < rows.length && rows[headerRows]!.length > 0 && rows[headerRows]!.every((cell) => cell.header)) headerRows++;
  const spans = rows.some((row) => row.some((cell) => cell.colspan > 1 || cell.rowspan > 1));
  const attempts: Array<() => unknown> = [];
  attempts.push(() => {
    const placed = layout(rows);
    return placed ? rowsOut(placed, headerRows) : null;
  });
  if (spans) {
    const flat = rows.map((row) => row.map((cell) => ({ ...cell, colspan: 1, rowspan: 1 })));
    attempts.push(() => {
      const placed = layout(flat);
      return placed ? rowsOut(placed, headerRows) : null;
    });
    attempts.push(() => {
      const placed = layout(flat);
      return placed ? rowsOut(placed, 0) : null;
    });
  }
  for (const [index, attempt] of attempts.entries()) {
    const block = attempt();
    if (block && valid(block)) {
      if (index > 0) losses.add("table-merge");
      return [block];
    }
  }
  losses.add("table-flat");
  return rows.map((row) => ({ type: "paragraph", content: [{ type: "text", text: row.map(textOfCell).join("\t") }] })).filter((block) => block.content[0]!.text.trim() !== "");
}
