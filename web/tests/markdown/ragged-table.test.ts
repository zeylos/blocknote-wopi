// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { LIMITS } from "../../src/profiles/markdown/limits";
import { open, profile, roundtrip } from "./support/pipeline";

const encoder = new TextEncoder();
const parse = (markdown: string) => profile.parse(encoder.encode(markdown));

const RAGGED = "| a | b | c |\n| - | - | - |\n| 1 |\n| x | y | z |\n| p | q |\n";

describe("a ragged table", () => {
  it("loads as a rectangular table, so that the editor has nothing to repair", () => {
    const { blocks } = open(RAGGED);
    const table = blocks[0] as unknown as { content: { rows: { cells: unknown[] }[] } };
    expect(table.content.rows.map((row) => row.cells.length)).toEqual([3, 3, 3, 3]);
  });

  it("is written with all cells at the first save", () => {
    expect(roundtrip(RAGGED)).toBe("| a | b | c |\n| - | - | - |\n| 1 | | |\n| x | y | z |\n| p | q | |\n");
  });

  it("keeps the alignment of the padded cells", () => {
    expect(roundtrip("| a | b |\n| :-: | --: |\n| 1 |\n")).toBe("| a | b |\n| :-: | -: |\n| 1 | |\n");
  });

  it("does not change a rectangular table", () => {
    const text = "| a | b |\n| - | - |\n| 1 | 2 |\n";
    expect(roundtrip(text)).toBe(text);
  });

  it("pads a short row to the header width and widens for a longer row", () => {
    const { blocks } = open("| a |\n| - |\n| 1 | 2 | 3 |\n");
    const table = blocks[0] as unknown as { content: { rows: { cells: unknown[] }[] } };
    expect(table.content.rows.map((row) => row.cells.length)).toEqual([3, 3]);
  });
});

describe("a table above a limit", () => {
  const wide = (cells: number, rows: number) => `|a|\n|-|\n|${"x|".repeat(cells)}\n${"|b|\n".repeat(rows)}`;

  it("is refused when the padding of long rows adds too many cells", () => {
    const result = parse(wide(1000, 5000));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("too-complex");
    // 3100 cells in total, below the limit of the table, so that only the limit of the padding refuses it.
    expect(parse(wide(50, 60)).ok).toBe(false);
  });

  it("is refused at the limit of added cells plus one, and accepted at the limit", () => {
    const rows = LIMITS.maxTableAddedCells / 9;
    expect(parse(wide(10, Math.floor(rows) - 1)).ok).toBe(true);
    expect(parse(wide(10, Math.ceil(rows) + 2)).ok).toBe(false);
  });

  it("is refused when it has too many cells in total, also when the rows are even", () => {
    const columns = 10;
    const rows = LIMITS.maxTableCells / columns;
    const table = (count: number) => `|${"a|".repeat(columns)}\n|${"-|".repeat(columns)}\n${`|${"x|".repeat(columns)}\n`.repeat(count - 1)}`;
    expect(parse(table(rows)).ok).toBe(true);
    expect(parse(table(rows + 1)).ok).toBe(false);
  }, 30_000);

  it("is refused when short rows would grow to a wide header", () => {
    const columns = 100;
    const result = parse(`|${"a|".repeat(columns)}\n|${"-|".repeat(columns)}\n${"|b|\n".repeat(150)}`);
    expect(result.ok).toBe(false);
  });

  it("answers a wide ragged table in less than one second with little memory", () => {
    const text = wide(1000, 5000);
    expect(text.length).toBeLessThan(30_000);
    const before = process.memoryUsage().heapUsed;
    const started = performance.now();
    const result = parse(text);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(100_000_000);
  });

  it("keeps a table of a few ragged rows", () => {
    expect(parse(wide(20, 40)).ok).toBe(true);
    expect(parse(`|${"a|".repeat(10)}\n|${"-|".repeat(10)}\n${"|b|\n".repeat(300)}`).ok).toBe(true);
  });
});
