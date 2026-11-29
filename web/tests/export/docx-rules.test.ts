import { strFromU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { all, attr, block, cell, documentText, fakeResources, GIF_BYTES, kids, para, runExport, table, text, xmlOf, type Files } from "./docxSupport";
import { validateDocx } from "./docxValidate";

const run = async (blocks: unknown[], resources = fakeResources()) => {
  const out = await runExport(blocks, resources);
  expect(validateDocx(out.files)).toEqual([]);
  return out;
};

const paragraphs = (doc: Document) => all(doc, "w:p");
const styleOf = (p: Element) => kids(p, "w:pPr")[0] && kids(kids(p, "w:pPr")[0]!, "w:pStyle")[0]?.getAttribute("w:val");
const rel = (files: Files) => all(xmlOf(files, "word/_rels/document.xml.rels"), "Relationship");

describe("page and styles", () => {
  it("writes an A4 page with margins of 2.5 cm and the language", async () => {
    const { files, document } = await run([para("x")], fakeResources());
    const pgSz = all(document, "w:pgSz")[0]!;
    expect([attr(pgSz, "w:w"), attr(pgSz, "w:h")]).toEqual(["11906", "16838"]);
    const mar = all(document, "w:pgMar")[0]!;
    for (const side of ["top", "right", "bottom", "left"]) expect(attr(mar, `w:${side}`)).toBe("1417");
    expect(strFromU8(files["word/styles.xml"]!)).toContain('w:val="en-GB"');
    const fr = await runExport([para("x")], fakeResources(), "fr");
    expect(strFromU8(fr.files["word/styles.xml"]!)).toContain('w:val="fr-FR"');
  });

  it("puts the title in the core properties and no author name", async () => {
    const { files } = await run([para("x")]);
    const core = strFromU8(files["docProps/core.xml"]!);
    expect(core).toContain("<dc:title>Test title</dc:title>");
    expect(core).not.toContain("Un-named");
  });

  it("defines the named styles", async () => {
    const { files } = await run([para("x")]);
    const ids = all(xmlOf(files, "word/styles.xml"), "w:style").map((s) => s.getAttribute("w:styleId"));
    for (const id of ["Heading1", "Heading2", "Heading3", "Heading4", "Heading5", "Heading6", "Code", "Quote", "Callout", "Caption", "InlineCode", "Hyperlink", "ListParagraph"]) expect(ids).toContain(id);
  });

  it("gives each heading style an outline level", async () => {
    const { files } = await run([para("x")]);
    const styles = xmlOf(files, "word/styles.xml");
    const h3 = all(styles, "w:style").find((s) => s.getAttribute("w:styleId") === "Heading3")!;
    expect(all(h3, "w:outlineLvl")[0]?.getAttribute("w:val")).toBe("2");
  });

  it("writes an empty document as one paragraph", async () => {
    const { document } = await run([]);
    expect(paragraphs(document).length).toBe(1);
  });
});

describe("paragraph, heading, quote", () => {
  it("uses a heading style for each level", async () => {
    const blocks = [1, 2, 3, 4, 5, 6].map((level) => block("heading", [text(`H${level}`)], { level }));
    const { document } = await run(blocks);
    expect(paragraphs(document).map(styleOf)).toEqual(["Heading1", "Heading2", "Heading3", "Heading4", "Heading5", "Heading6"]);
  });

  it("writes the inline styles as run properties", async () => {
    const { document } = await run([
      block("paragraph", [
        text("b", { bold: true }),
        text("i", { italic: true }),
        text("u", { underline: true }),
        text("s", { strike: true }),
        text("c", { code: true }),
        text("r", { textColor: "red", backgroundColor: "blue" }),
      ]),
    ]);
    const runs = all(document, "w:r");
    const pr = (n: number) => kids(runs[n]!, "w:rPr")[0]!;
    expect(kids(pr(0), "w:b").length).toBe(1);
    expect(kids(pr(1), "w:i").length).toBe(1);
    expect(kids(pr(2), "w:u")[0]?.getAttribute("w:val")).toBe("single");
    expect(kids(pr(3), "w:strike").length).toBe(1);
    expect(kids(pr(4), "w:rStyle")[0]?.getAttribute("w:val")).toBe("InlineCode");
    expect(kids(pr(5), "w:color")[0]?.getAttribute("w:val")).toBe("E03E3E");
    expect(kids(pr(5), "w:shd")[0]?.getAttribute("w:fill")).toBe("DDEBF1");
  });

  it("writes block colour as paragraph shade and alignment as jc", async () => {
    const { document } = await run([para("x", { backgroundColor: "green", textColor: "purple", textAlignment: "center" })]);
    const ppr = kids(paragraphs(document)[0]!, "w:pPr")[0]!;
    expect(kids(ppr, "w:shd")[0]?.getAttribute("w:fill")).toBe("DDEDEA");
    expect(kids(ppr, "w:jc")[0]?.getAttribute("w:val")).toBe("center");
    expect(all(document, "w:color")[0]?.getAttribute("w:val")).toBe("6940A5");
  });

  it("writes a hard line break as w:br and keeps tabs", async () => {
    const { document } = await run([block("paragraph", [text("a\nb\tc")])]);
    expect(all(document, "w:br").length).toBe(1);
    expect(all(document, "w:tab").length).toBe(1);
    expect(documentText(document)).toBe("abc");
  });

  it("uses the Quote style", async () => {
    const { document } = await run([block("quote", [text("q")])]);
    expect(styleOf(paragraphs(document)[0]!)).toBe("Quote");
  });

  it("indents the children of a paragraph", async () => {
    const { document } = await run([para("p", undefined, [para("c", undefined, [para("d")])])]);
    const left = paragraphs(document).map((p) => all(p, "w:ind")[0]?.getAttribute("w:left") ?? null);
    expect(left).toEqual([null, "567", "1134"]);
  });

  it("removes characters that XML forbids and counts the loss", async () => {
    const { document, losses } = await run([para("a\u0001b")]);
    expect(documentText(document)).toBe("ab");
    expect(losses).toEqual(["text-control"]);
  });

  it("writes the kind, the name, and the caption of a video, an audio, and a file block, with one loss each", async () => {
    const { document, losses } = await run([block("video", undefined, { url: `asset:${"a".repeat(32)}`, name: "clip.mp4", caption: "The demo" }), block("audio", undefined, { url: "x", name: "" }), block("file", undefined, { name: "paper.pdf" })]);
    expect(documentText(document)).toBe("Video: clip.mp4The demo[Audio]File: paper.pdf");
    expect(losses).toEqual(["media", "media", "media"]);
  });

  it("keeps the text of an unknown block and counts it", async () => {
    const { document, losses } = await run([block("mystery", [text("still here")])]);
    expect(documentText(document)).toBe("still here");
    expect(losses).toEqual(["block-unknown"]);
  });
});

describe("links", () => {
  const link = (href: string) => block("paragraph", [{ type: "link", href, content: [text("go")] }]);

  it("writes http, https, and mailto links as hyperlinks with a relation", async () => {
    const { files, document } = await run([link("https://example.org/a?b=1"), link("http://example.org"), link("mailto:a@example.org")]);
    const links = all(document, "w:hyperlink");
    expect(links.length).toBe(3);
    const targets = new Map(rel(files).map((r) => [r.getAttribute("Id"), r]));
    const found = links.map((l) => targets.get(l.getAttribute("r:id"))!);
    expect(found.map((r) => r.getAttribute("Target"))).toEqual(["https://example.org/a?b=1", "http://example.org", "mailto:a@example.org"]);
    for (const r of found) expect(r.getAttribute("TargetMode")).toBe("External");
  });

  it("writes any other address as text and counts it", async () => {
    const { document, losses } = await run([link("javascript:alert(1)"), link("file:///etc/passwd"), link("asset:abc")]);
    expect(all(document, "w:hyperlink").length).toBe(0);
    expect(documentText(document)).toContain("go (javascript:alert(1))");
    expect(losses).toEqual(["link-text", "link-text", "link-text"]);
  });
});

describe("lists", () => {
  const item = (type: string, value: string, props?: Record<string, unknown>, children?: unknown[]) => block(type, [text(value)], props, children);
  const numbering = (p: Element) => {
    const n = all(p, "w:numPr")[0];
    return n ? [kids(n, "w:ilvl")[0]!.getAttribute("w:val"), kids(n, "w:numId")[0]!.getAttribute("w:val")] : null;
  };

  it("writes bullets with real numbering and a different mark for each level", async () => {
    const { files, document } = await run([item("bulletListItem", "a", undefined, [item("bulletListItem", "b", undefined, [item("bulletListItem", "c")])])]);
    const levels = paragraphs(document).map((p) => numbering(p)![0]);
    expect(levels).toEqual(["0", "1", "2"]);
    const marks = all(xmlOf(files, "word/numbering.xml"), "w:abstractNum")[0] && all(all(xmlOf(files, "word/numbering.xml"), "w:abstractNum")[0]!, "w:lvlText").map((l) => l.getAttribute("w:val"));
    expect(new Set(marks?.slice(0, 3)).size).toBe(3);
    expect(marks?.length).toBe(9);
  });

  it("keeps level 8 for deeper levels", async () => {
    let tree: unknown = item("bulletListItem", "leaf");
    for (let i = 0; i < 11; i++) tree = item("bulletListItem", `n${i}`, undefined, [tree]);
    const { document } = await run([tree]);
    const levels = paragraphs(document).map((p) => numbering(p)![0]);
    expect(levels.length).toBe(12);
    expect(Math.max(...levels.map(Number))).toBe(8);
    expect(levels.slice(8)).toEqual(["8", "8", "8", "8"]);
  });

  it("starts each numbered list again, and at the start value", async () => {
    const { files, document } = await run([
      item("numberedListItem", "one"),
      item("numberedListItem", "two"),
      para("break"),
      item("numberedListItem", "again"),
      item("numberedListItem", "five", { start: 5 }),
      item("numberedListItem", "six"),
    ]);
    const ids = paragraphs(document).map((p) => numbering(p)?.[1] ?? null);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[3]).not.toBe(ids[0]);
    expect(ids[4]).not.toBe(ids[3]);
    expect(ids[5]).toBe(ids[4]);
    const nums = xmlOf(files, "word/numbering.xml");
    const five = all(nums, "w:num").find((n) => n.getAttribute("w:numId") === ids[4])!;
    expect(all(five, "w:startOverride")[0]?.getAttribute("w:val")).toBe("5");
    const one = all(nums, "w:num").find((n) => n.getAttribute("w:numId") === ids[0])!;
    expect(all(one, "w:startOverride")[0]?.getAttribute("w:val")).toBe("1");
  });

  it("writes a check box character in front of a check list item", async () => {
    const { document } = await run([item("checkListItem", "todo"), item("checkListItem", "done", { checked: true })]);
    const texts = paragraphs(document).map((p) => all(p, "w:t").map((t) => t.textContent).join(""));
    expect(texts).toEqual(["☐todo", "☑done"]);
    expect(all(document, "w:numPr").length).toBe(0);
  });

  it("writes a toggle list item as a bullet", async () => {
    const { document } = await run([item("toggleListItem", "t")]);
    expect(numbering(paragraphs(document)[0]!)?.[0]).toBe("0");
  });

  it("indents the children of a list item that are not list items", async () => {
    const { document } = await run([item("bulletListItem", "a", undefined, [para("plain"), item("bulletListItem", "sub")])]);
    const ps = paragraphs(document);
    expect(all(ps[1]!, "w:numPr").length).toBe(0);
    expect(all(ps[1]!, "w:ind")[0]?.getAttribute("w:left")).toBe("720");
    expect(numbering(ps[2]!)?.[0]).toBe("1");
  });
});

describe("code, divider, page break, callout", () => {
  it("writes one paragraph for each line of code with the Code style", async () => {
    const { document, files } = await run([block("codeBlock", "line1\n  indented\n\nlast", { language: "ts" })]);
    const ps = paragraphs(document);
    expect(ps.length).toBe(4);
    for (const p of ps) expect(styleOf(p)).toBe("Code");
    expect(ps.map((p) => all(p, "w:t").map((t) => t.textContent).join(""))).toEqual(["line1", "  indented", "", "last"]);
    expect(all(ps[1]!, "w:t")[0]?.getAttribute("xml:space")).toBe("preserve");
    expect(documentText(document)).not.toContain("ts");
    const styles = xmlOf(files, "word/styles.xml");
    const code = all(styles, "w:style").find((s) => s.getAttribute("w:styleId") === "Code")!;
    expect(all(code, "w:shd").length).toBe(1);
    expect(all(code, "w:rFonts")[0]?.getAttribute("w:ascii")).toBe("Courier New");
  });

  it("writes a divider as a paragraph with a bottom border", async () => {
    const { document } = await run([block("divider")]);
    expect(all(paragraphs(document)[0]!, "w:bottom").length).toBe(1);
  });

  it("writes a real page break", async () => {
    const { document } = await run([para("a"), block("pageBreak"), para("b")]);
    expect(all(document, "w:br").filter((b) => b.getAttribute("w:type") === "page").length).toBe(1);
  });

  it("writes a callout with the emoji, a shade, and a left border", async () => {
    const { document } = await run([block("callout", [text("note")], { emoji: "⚠️", backgroundColor: "yellow" })]);
    const p = paragraphs(document)[0]!;
    expect(styleOf(p)).toBe("Callout");
    expect(kids(all(p, "w:pPr")[0]!, "w:shd")[0]?.getAttribute("w:fill")).toBe("FBF3DB");
    expect(all(p, "w:left").length).toBe(1);
    expect(all(p, "w:t").map((t) => t.textContent).join("")).toBe("⚠️ note");
  });
});

describe("table", () => {
  it("writes borders, a grid, equal widths, and bold repeated header rows", async () => {
    const { document } = await run([table([[cell("A"), cell("B")], [cell("1"), cell("2")]], { headerRows: 1 })]);
    const tbl = all(document, "w:tbl")[0]!;
    expect(all(tbl, "w:tblBorders").length).toBe(1);
    const cols = all(tbl, "w:gridCol").map((c) => Number(c.getAttribute("w:w")));
    expect(cols.length).toBe(2);
    expect(cols[0]).toBe(cols[1]);
    const rows = kids(tbl, "w:tr");
    expect(all(rows[0]!, "w:tblHeader").length).toBe(1);
    expect(all(rows[1]!, "w:tblHeader").length).toBe(0);
    expect(all(rows[0]!, "w:b").length).toBe(2);
    expect(all(rows[1]!, "w:b").length).toBe(0);
  });

  it("takes the column widths and scales a wide table to the page", async () => {
    const small = await run([table([[cell("a"), cell("b")]], { columnWidths: [100, 200] })]);
    expect(all(small.document, "w:gridCol").map((c) => c.getAttribute("w:w"))).toEqual(["1500", "3000"]);
    const wide = await run([table([[cell("a"), cell("b")]], { columnWidths: [900, 900] })]);
    const sum = all(wide.document, "w:gridCol").reduce((n, c) => n + Number(c.getAttribute("w:w")), 0);
    expect(sum).toBeLessThanOrEqual(9072);
    expect(sum).toBeGreaterThan(9000);
  });

  it("writes colspan and rowspan as real merges", async () => {
    const { document } = await run([table([[cell("wide", { colspan: 2 }), cell("tall", { rowspan: 2 })], [cell("a"), cell("b")]])]);
    const tbl = all(document, "w:tbl")[0]!;
    expect(all(tbl, "w:gridCol").length).toBe(3);
    expect(all(tbl, "w:gridSpan")[0]?.getAttribute("w:val")).toBe("2");
    const merges = all(tbl, "w:vMerge").map((m) => m.getAttribute("w:val"));
    expect(merges).toEqual(["restart", "continue"]);
    expect(kids(tbl, "w:tr").map((r) => kids(r, "w:tc").length)).toEqual([2, 3]);
  });

  it("writes the cell colour, the text colour, and the alignment", async () => {
    const { document } = await run([table([[cell("x", { backgroundColor: "pink", textColor: "red", textAlignment: "right" })]])]);
    const tc = all(document, "w:tc")[0]!;
    expect(kids(kids(tc, "w:tcPr")[0]!, "w:shd")[0]?.getAttribute("w:fill")).toBe("F4DFEB");
    expect(all(tc, "w:color")[0]?.getAttribute("w:val")).toBe("E03E3E");
    expect(all(tc, "w:jc")[0]?.getAttribute("w:val")).toBe("right");
  });

  it("puts a paragraph between two tables", async () => {
    const { document } = await run([table([[cell("a")]]), table([[cell("b")]])]);
    const names = kids(document.getElementsByTagName("w:body")[0]!).map((e) => e.tagName);
    expect(names).toEqual(["w:tbl", "w:p", "w:tbl", "w:p", "w:sectPr"]);
  });
});

describe("images", () => {
  const image = (url: string, props: Record<string, unknown> = {}) => block("image", undefined, { url, name: "pic", ...props });

  it("embeds PNG, JPEG, and GIF with the right relation and content type", async () => {
    const out = await run([image("asset:png"), image("asset:jpg"), image("asset:gif")]);
    expect(all(out.document, "w:drawing").length).toBe(3);
    const media = Object.keys(out.files).filter((n) => n.startsWith("word/media/"));
    expect(media.map((n) => n.split(".").pop()).sort()).toEqual(["gif", "jpg", "png"]);
    const types = all(xmlOf(out.files, "[Content_Types].xml"), "Default").map((d) => d.getAttribute("Extension"));
    for (const ext of ["png", "jpg", "gif"]) expect(types).toContain(ext);
    expect(out.files[media.find((n) => n.endsWith("gif"))!]).toEqual(GIF_BYTES);
    expect(out.losses).toEqual([]);
  });

  it("uses previewWidth, limits the width to the text width, and writes the caption", async () => {
    const out = await run([image("asset:png", { previewWidth: 200, caption: "Cap", textAlignment: "center" }), image("asset:png", { previewWidth: 5000 })]);
    const extents = all(out.document, "wp:extent");
    expect(Number(extents[0]!.getAttribute("cx"))).toBe(200 * 9525);
    expect(Number(extents[0]!.getAttribute("cy"))).toBe(100 * 9525);
    expect(Number(extents[1]!.getAttribute("cx"))).toBeLessThanOrEqual(9072 * 635);
    const ps = paragraphs(out.document);
    expect(styleOf(ps[1]!)).toBe("Caption");
    expect(all(ps[0]!, "w:jc")[0]?.getAttribute("w:val")).toBe("center");
    expect(documentText(out.document)).toBe("Cap");
  });

  it("writes the caption or the name in italics for a missing image and counts it", async () => {
    const out = await run([image("asset:missing", { caption: "Lost" }), image("asset:missing")]);
    expect(all(out.document, "w:drawing").length).toBe(0);
    expect(documentText(out.document)).toBe("Lostpic");
    expect(all(out.document, "w:i").length).toBe(2);
    expect(out.losses).toEqual(["image-missing", "image-missing"]);
  });

  it("writes a WebP as its caption and counts it", async () => {
    const out = await run([image("asset:webp", { caption: "Web" })]);
    expect(all(out.document, "w:drawing").length).toBe(0);
    expect(documentText(out.document)).toBe("Web");
    expect(out.losses).toEqual(["image-webp"]);
  });
});

describe("diagram", () => {
  it("writes the drawn diagram as a PNG", async () => {
    const out = await run([block("diagram", "graph TD; A-->B")]);
    expect(all(out.document, "w:drawing").length).toBe(1);
    expect(out.losses).toEqual([]);
  });

  it("writes the source as a code block with mermaid on the first line", async () => {
    const out = await run([block("diagram", "graph TD\nA-->B")], fakeResources({ noDiagram: true }));
    const ps = paragraphs(out.document);
    expect(ps.map((p) => all(p, "w:t").map((t) => t.textContent).join(""))).toEqual(["mermaid", "graph TD", "A-->B"]);
    for (const p of ps) expect(styleOf(p)).toBe("Code");
    expect(out.losses).toEqual(["diagram-source"]);
  });
});

describe("formulas", () => {
  it("writes an inline formula as m:oMath and a math block as m:oMathPara", async () => {
    const out = await run([block("paragraph", [text("x "), { type: "math", content: "\\frac{a}{b}" }]), block("mathBlock", "x^2")]);
    expect(all(out.document, "m:oMath").length).toBe(2);
    expect(all(out.document, "m:oMathPara").length).toBe(1);
    expect(all(out.document, "m:f").length).toBe(1);
    expect(out.losses).toEqual([]);
  });

  it("falls back to the TeX source in monospace and counts it", async () => {
    const out = await run([block("paragraph", [{ type: "math", content: "x^2" }]), block("mathBlock", "\\badmacro{x}")], fakeResources({ noMathFor: ["x^2"] }));
    expect(all(out.document, "m:oMath").length).toBe(0);
    expect(documentText(out.document)).toBe("x^2\\badmacro{x}");
    expect(out.losses).toEqual(["formula-source", "formula-source"]);
    const centred = paragraphs(out.document)[1]!;
    expect(all(centred, "w:jc")[0]?.getAttribute("w:val")).toBe("center");
  });

  it("asks the service one time for a formula that repeats", async () => {
    const resources = fakeResources();
    await run([block("paragraph", [{ type: "math", content: "a+b" }, { type: "math", content: "a+b" }])], resources);
    expect(resources.calls.mathml.length).toBe(1);
  });
});
