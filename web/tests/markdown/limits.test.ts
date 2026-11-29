// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { LIMITS, checkBytes, checkLines } from "../../src/profiles/markdown/limits";
import { profile } from "./support/pipeline";

const encoder = new TextEncoder();
const parse = (markdown: string) => profile.parse(encoder.encode(markdown));
const code = (markdown: string) => {
  const result = parse(markdown);
  return result.ok ? "ok" : result.error.code;
};
const lines = (markdown: string) => checkLines(markdown)?.code ?? null;

describe("the size limit", () => {
  it("accepts a file at the limit and refuses one byte more", () => {
    expect(checkBytes(LIMITS.maxBytes)).toBeNull();
    expect(checkBytes(LIMITS.maxBytes + 1)?.code).toBe("too-large");
  });

  it("refuses a large file before it reads the text", () => {
    expect(profile.parse(new Uint8Array(LIMITS.maxBytes + 1).fill(0xff))).toMatchObject({ ok: false, error: { code: "too-large" } });
  });
});

describe("valid UTF-8", () => {
  it("refuses bytes that are not UTF-8", () => {
    expect(profile.parse(new Uint8Array([0x41, 0xff, 0xfe]))).toMatchObject({ ok: false, error: { code: "not-utf8" } });
  });
});

describe("the chain of markers on one line", () => {
  it("refuses a chain that is too long", () => {
    expect(lines("- ".repeat(LIMITS.maxPrefixMarkers + 1) + "a")).toBe("too-deep");
    expect(code("> - ".repeat(LIMITS.maxPrefixMarkers) + "a")).toBe("too-deep");
  });

  it("accepts a chain at the limit", () => {
    expect(lines("- ".repeat(LIMITS.maxPrefixMarkers) + "a")).toBeNull();
    expect(code("- ".repeat(LIMITS.maxPrefixMarkers) + "a")).toBe("ok");
  });

  it("refuses a very long chain on one line, without a parse", () => {
    expect(lines("> - ".repeat(60_000) + "a\n")).toBe("too-deep");
  });

  it("does not count dashes inside prose as markers", () => {
    expect(code(Array.from({ length: 300 }, () => "a - b").join(" ") + "\n")).toBe("ok");
  });

  it("refuses a line with a very wide indent", () => {
    expect(lines(`${" ".repeat(LIMITS.maxIndent + 1)}a\n`)).toBe("too-deep");
    expect(lines(`${" ".repeat(LIMITS.maxIndent)}a\n`)).toBeNull();
  });

  it("accepts a thematic break with many markers", () => {
    expect(lines(`${"- ".repeat(150)}\n`)).toBeNull();
    expect(lines(`${"* ".repeat(150)}\n`)).toBeNull();
  });
});

describe("code and HTML are not counted", () => {
  const chain = `${"> ".repeat(150)}x\n`;

  it("ignores a chain inside a fenced code block", () => {
    expect(lines(`\`\`\`md\n${chain}\`\`\`\n`)).toBeNull();
    expect(lines(`~~~\n${chain}~~~\n`)).toBeNull();
    expect(lines(`\`\`\`\`\n${chain}\`\`\`\n${chain}\`\`\`\`\n`)).toBeNull();
  });

  it("ignores a very wide indent inside a fenced code block", () => {
    expect(lines(`\`\`\`\n${" ".repeat(900)}x\n\`\`\`\n`)).toBeNull();
  });

  it("ignores a chain inside a fence in a list item and in a quote", () => {
    expect(lines(`- a\n\n  \`\`\`\n  ${chain}  \`\`\`\n`)).toBeNull();
    expect(lines(`> \`\`\`\n> ${chain}> \`\`\`\n`)).toBeNull();
  });

  it("counts a line after the fence closes", () => {
    expect(lines(`\`\`\`\n${chain}\`\`\`\n${chain}`)).toBe("too-deep");
  });

  it("counts a line after an unclosed backtick fence line with a backtick in its info", () => {
    expect(lines(`\`\`\` a\`b\n${chain}`)).toBe("too-deep");
  });

  it("ignores a chain inside an HTML block", () => {
    expect(lines(`<div>\n${chain}</div>\n\ntext\n`)).toBeNull();
    expect(lines(`<!--\n${chain}-->\n`)).toBeNull();
    expect(lines(`<pre>\n${chain}</pre>\n`)).toBeNull();
  });

  it("counts a chain after the HTML block ends", () => {
    expect(lines(`<div>\nx\n\n${chain}`)).toBe("too-deep");
    expect(lines(`<!-- a -->\n${chain}`)).toBe("too-deep");
  });
});

describe("the nesting limit", () => {
  const nested = (levels: number) => Array.from({ length: levels }, (_, i) => `${"  ".repeat(i)}- a\n`).join("");

  it("accepts a list nested to the limit", () => {
    expect(code(nested(LIMITS.maxNesting))).toBe("ok");
  });

  it("refuses a list nested one level deeper", () => {
    expect(code(nested(LIMITS.maxNesting + 1))).toBe("too-deep");
  });

  it("refuses nested quotes above the limit", () => {
    expect(code(`${">".repeat(LIMITS.maxNesting + 1)} a\n`)).toBe("too-deep");
    expect(code(`${">".repeat(LIMITS.maxNesting)} a\n`)).toBe("ok");
  });

  it("does not count markers in a fenced code block that sits in a list", () => {
    expect(code(`- a\n\n  \`\`\`\n  ${"> ".repeat(150)}x\n  \`\`\`\n`)).toBe("ok");
  });
});

describe("the table limits", () => {
  const wide = (cells: number, rows: number) => `|a|\n|-|\n|${"x|".repeat(cells)}\n${"|b|\n".repeat(rows)}`;

  it("refuses a table whose padding adds too many cells", () => {
    const result = parse(wide(2000, 3000));
    expect(result).toMatchObject({ ok: false, error: { code: "too-complex" } });
  });

  it("refuses a ragged table of 20 KB with a long row and many short rows", () => {
    expect(code(wide(1000, 5000))).toBe("too-complex");
  });

  it("refuses a table with too many cells", () => {
    expect(code(`|a|b|\n|-|-|\n${"|1|2|\n".repeat(LIMITS.maxTableCells / 2)}`)).toBe("too-complex");
  });

  it("accepts a table at the limit of the cells and of the padding, and refuses one step more", () => {
    const rows = LIMITS.maxTableCells / 2;
    expect(code(`|a|b|\n|-|-|\n${"|1|2|\n".repeat(rows - 1)}`)).toBe("ok");
    expect(code(`|a|b|\n|-|-|\n${"|1|2|\n".repeat(rows)}`)).toBe("too-complex");
    expect(code(wide(3, LIMITS.maxTableAddedCells / 2 - 1))).toBe("ok");
    expect(code(wide(3, LIMITS.maxTableAddedCells / 2))).toBe("too-complex");
  });

  it("accepts a normal table", () => {
    expect(code(`|a|b|\n|-|-|\n${"|1|2|\n".repeat(2000)}`)).toBe("ok");
  });
});
