// @vitest-environment jsdom
import type { PhrasingContent, Root, RootContent } from "mdast";
import { afterEach, describe, expect, it } from "vitest";
import { LIMITS, checkTree, measureTree } from "../../src/profiles/markdown/limits";
import { parseMarkdown } from "../../src/profiles/markdown/remark";
import { profile } from "./support/pipeline";

const text = (value = "a"): PhrasingContent => ({ type: "text", value });
const code = (value = "a"): PhrasingContent => ({ type: "inlineCode", value });
const paragraph = (...children: PhrasingContent[]): RootContent => ({ type: "paragraph", children });
const root = (...children: RootContent[]): Root => ({ type: "root", children });
const tree = (markdown: string) => parseMarkdown(markdown);
const parse = (markdown: string) => profile.parse(new TextEncoder().encode(markdown));

const saved = { ...LIMITS };
afterEach(() => Object.assign(LIMITS, saved));

describe("the count of nodes", () => {
  const thematicBreaks = (count: number) => root(...Array.from({ length: count }, () => ({ type: "thematicBreak" }) as RootContent));

  it("counts blocks and inline nodes, and not the root and not plain text", () => {
    expect(measureTree(root(paragraph(text(), { type: "emphasis", children: [text()] }))).nodes).toBe(2);
    expect(measureTree(root()).nodes).toBe(0);
  });

  it("counts the nodes that a parsed document holds", () => {
    // heading, paragraph, emphasis, inline code, list, 2 list items, 2 paragraphs
    expect(measureTree(tree("# T\n\nSome *text* with `code`.\n\n- a\n- b\n")).nodes).toBe(9);
  });

  it("counts a table cell after the padding", () => {
    // The header has 2 cells and a row has 4: the padding makes 2 rows of 4 cells. The text nodes are not counted.
    const measured = measureTree(tree("| a | b |\n|---|---|\n| 1 | 2 | 3 | 4 |\n"));
    expect(measured.nodes).toBe(1 + 2 + 8);
  });

  it("counts the inline elements in a table cell", () => {
    expect(measureTree(tree("| *a* |\n|---|\n| `b` |\n")).nodes).toBe(1 + 2 + 2 + 2);
  });

  it("accepts a tree with exactly the limit and refuses one node more", () => {
    LIMITS.maxNodes = 50;
    LIMITS.maxBlocks = 1_000_000;
    expect(checkTree(thematicBreaks(50))).toBeNull();
    expect(checkTree(thematicBreaks(51))).toMatchObject({ code: "too-complex" });
  });

  it("has the limits that the report names, so that a change shows in a test", () => {
    expect(LIMITS).toMatchObject({ maxNodes: 40_000, maxBlocks: 17_000, maxInlineNodes: 4_000, maxTableCells: 10_000 });
  });

  it("accepts the blocks at the limit and refuses one block more", () => {
    LIMITS.maxBlocks = 40;
    expect(checkTree(thematicBreaks(40))).toBeNull();
    const error = checkTree(thematicBreaks(41));
    expect(error).toMatchObject({ code: "too-complex" });
    expect(error?.message).toMatch(/blocks/);
  });

  it("does not count a list as a block, and counts its items", () => {
    expect(measureTree(tree("- a\n- b\n- c\n")).blocks).toBe(6);
  });

  it("stops the walk at the limit, so the count stays near it", () => {
    LIMITS.maxNodes = 10;
    const measured = measureTree(root(...Array.from({ length: 1000 }, () => paragraph(text()))));
    expect(measured.error?.code).toBe("too-complex");
    expect(measured.nodes).toBeLessThanOrEqual(11);
  });

  it("refuses a table whose cells exceed the limit of the document", () => {
    LIMITS.maxNodes = 20;
    // 1 table, 5 rows, 10 cells, and 20 text nodes that no count includes: 16 elements.
    const table = "| a | b |\n|---|---|\n| 1 | 2 |\n| 1 | 2 |\n| 1 | 2 |\n| 1 | 2 |\n";
    expect(checkTree(tree(table))).toBeNull();
    LIMITS.maxNodes = 15;
    expect(checkTree(tree(table))).toMatchObject({ code: "too-complex" });
  });

  it("gives a message that names the elements, in a refusal of a document and of a table", () => {
    LIMITS.maxNodes = 2;
    expect(checkTree(tree("a\n\nb\n\nc\n"))?.message).toContain(`has more than ${saved.maxNodes} elements (blocks,`);
    LIMITS.maxNodes = 10_000;
    LIMITS.maxTableCells = 3;
    expect(checkTree(tree("| a |\n|---|\n| 1 | 2 |\n"))?.message).toBe("A table has 4 cells. The limit is 3 cells.");
  });

  it("refuses a document through the profile, from the walk and not from the parser time", () => {
    LIMITS.maxNodes = 100;
    expect(parse("a\n\n".repeat(100))).toMatchObject({ ok: true });
    expect(parse("a\n\n".repeat(101))).toMatchObject({ ok: false, error: { code: "too-complex" } });
  });
});

describe("the count of inline nodes in one block", () => {
  const inline = (count: number) => paragraph(...Array.from({ length: count }, () => code()));

  it("accepts a block with exactly the limit and refuses one node more", () => {
    expect(checkTree(root(inline(LIMITS.maxInlineNodes)))).toBeNull();
    expect(checkTree(root(inline(LIMITS.maxInlineNodes + 1)))).toMatchObject({ code: "too-complex" });
    expect(checkTree(root(inline(LIMITS.maxInlineNodes + 1)))?.message).toMatch(/inline elements/);
  });

  it("does not count plain text", () => {
    expect(checkTree(root(paragraph(...Array.from({ length: LIMITS.maxInlineNodes * 2 }, () => text()))))).toBeNull();
  });

  it("counts the nodes inside emphasis and links in the same block", () => {
    const wrapped = paragraph({ type: "emphasis", children: Array.from({ length: LIMITS.maxInlineNodes }, () => code()) });
    expect(checkTree(root(wrapped))).toMatchObject({ code: "too-complex" });
  });

  it("counts each block alone", () => {
    expect(checkTree(root(inline(LIMITS.maxInlineNodes), inline(LIMITS.maxInlineNodes)))).toBeNull();
  });

  it("counts each table cell alone", () => {
    const cell = (count: number) => ({ type: "tableCell", children: Array.from({ length: count }, () => code()) });
    const table = (count: number): RootContent => ({ type: "table", children: [{ type: "tableRow", children: [cell(count), cell(count)] }] }) as RootContent;
    expect(checkTree(root(table(LIMITS.maxInlineNodes)))).toBeNull();
    expect(checkTree(root(table(LIMITS.maxInlineNodes + 1)))).toMatchObject({ code: "too-complex" });
  });

  it("refuses a flood of inline HTML in one paragraph through the profile", () => {
    expect(parse("<a><b>".repeat(LIMITS.maxInlineNodes / 2))).toMatchObject({ ok: true });
    expect(parse("<a><b>".repeat(LIMITS.maxInlineNodes / 2 + 1))).toMatchObject({ ok: false, error: { code: "too-complex" } });
  });

  it("reports the largest block", () => {
    expect(measureTree(root(inline(3), inline(7), inline(5))).maxInline).toBe(7);
  });
});
