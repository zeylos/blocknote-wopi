// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { importDocx } from "../../src/import/docx";
import { expectParsed, lossesOf, textOf, types, walk, type Loose } from "./support/check";
import { featureDocument, officeEnabled, toDocx } from "./support/office";

const HTML = `<html><body><h1>HTML heading</h1><p>Some <b>bold</b> and <i>italic</i> text with <a href="https://example.test/">a link</a>.</p><ul><li>one<ul><li>nested</li></ul></li><li>two</li></ul><table border="1"><tr><td colspan="2">wide</td></tr><tr><td>a</td><td>b</td></tr></table></body></html>`;

describe.skipIf(!officeEnabled)("importDocx: files that LibreOffice wrote (BN_OFFICE=1)", () => {
  it("reads headings, styles, a link, lists, a table with merged cells, an image, a footnote, a page break, and an equation", async () => {
    const result = await importDocx(toDocx("features.fodt", featureDocument()));
    expectParsed(result);
    const all = [...walk(result.blocks)];
    const heading = result.blocks[0] as Loose;
    expect(heading).toMatchObject({ type: "heading" });
    expect(textOf(heading.content)).toBe("Feature report");
    expect(all.filter((b) => b.type === "heading").map((b) => b.props?.["level"] ?? 1)).toEqual([1, 2, 2]);
    const paragraph = result.blocks[1] as Loose;
    const runs = paragraph.content as { type: string; text?: string; styles?: Record<string, boolean>; href?: string }[];
    expect(runs.find((r) => r.text === "bold")?.styles).toEqual({ bold: true });
    expect(runs.find((r) => r.text === "italic")?.styles).toEqual({ italic: true });
    expect(runs.find((r) => r.type === "link")).toMatchObject({ href: "https://example.test/page" });
    const bullets = all.filter((b) => b.type === "bulletListItem");
    expect(bullets.map((b) => textOf(b.content))).toEqual(["First", "Nested one", "Second"]);
    expect(result.blocks.find((b) => (b as Loose).type === "bulletListItem")).toMatchObject({ children: [{ type: "bulletListItem" }] });
    expect(all.filter((b) => b.type === "numberedListItem")).toHaveLength(2 + 1);
    const table = all.find((b) => b.type === "table")!;
    const rows = (table.content as { rows: { cells: { props?: Record<string, number>; content: unknown[] }[] }[] }).rows;
    expect(rows[0]!.cells[0]!.props).toEqual({ colspan: 2 });
    expect(rows[1]!.cells[0]!.props).toEqual({ rowspan: 2 });
    expect(types(result)).toContain("pageBreak");
    expect(types(result)).toContain("image");
    expect(result.images.size).toBe(1);
    expect([...result.images.values()][0]!.type).toBe("image/png");
    expect(JSON.stringify(result.blocks)).toContain("The footnote text.");
    expect(JSON.stringify(result.blocks)).not.toContain("#footnote");
    expect(lossesOf(result)["docx-equations"]).toBe(1);
    expect(lossesOf(result)["docx-notes"]).toBe(1);
  }, 150_000);

  it("reads a document that LibreOffice made from HTML", async () => {
    const result = await importDocx(toDocx("page.html", HTML));
    expectParsed(result);
    expect(result.blocks[0]).toMatchObject({ type: "heading" });
    const all = [...walk(result.blocks)];
    expect(all.filter((b) => b.type === "bulletListItem").map((b) => textOf(b.content))).toEqual(["one", "nested", "two"]);
    expect(all.find((b) => b.type === "table")).toBeTruthy();
    expect(JSON.stringify(result.blocks)).toContain("https://example.test/");
  }, 150_000);
});
