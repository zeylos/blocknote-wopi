// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { strToU8 } from "fflate";
import { importDocx } from "../../src/import/docx";
import { checkDocx, verifyEntries } from "../../src/import/docx-bounds";
import { convertDocx } from "../../src/import/docx-convert";
import { ImportRefused } from "../../src/import/errors";
import { PNG, SVG, JPEG, expectParsed, lossesOf, textOf, types, walk, type Loose } from "./support/check";
import { documentXml, visible, zipWithUncounted } from "./support/zip";
import { FOOTNOTES, STYLES, cell, footnoteRef, hyperlink, image, item, makeDocx, p, pageBreak, para, row, run, table } from "./support/docx";

const read = async (bytes: Uint8Array) => {
  const result = await importDocx(bytes);
  expectParsed(result);
  return result;
};
const body = (xml: string, extra: Parameters<typeof makeDocx>[0] extends infer S ? Partial<S> : never = {}) => read(makeDocx({ body: xml, ...extra }));
const first = (result: { blocks: unknown[] }): Loose => result.blocks[0] as Loose;

describe("importDocx: rules", () => {
  it("maps headings, Title, Subtitle, and a localised heading name", async () => {
    const result = await body(para("A", "Heading1") + para("B", "Heading3") + para("T", "Title") + para("S", "Subtitle") + para("F", "Titre1") + para("plain"));
    expect(result.blocks.map((b) => (b as Loose).type + ((b as Loose).props?.["level"] ?? ""))).toEqual(["heading", "heading3", "heading", "heading2", "heading", "paragraph"]);
  });

  it("maps bold, italic, underline, strike, a link, and sup as text", async () => {
    const result = await body(
      p(run("b", "<w:b/>") + run("i", "<w:i/>") + run("u", '<w:u w:val="single"/>') + run("s", "<w:strike/>") + hyperlink("rIdL", "link") + run("up", '<w:vertAlign w:val="superscript"/>')),
      { rels: [{ id: "rIdL", type: "hyperlink", target: "https://example.test/a", external: true }] },
    );
    const runs = first(result).content as { type: string; text?: string; styles?: Record<string, boolean>; href?: string }[];
    const styleOf = (text: string) => runs.find((r) => r.text === text)?.styles;
    expect(styleOf("b")).toEqual({ bold: true });
    expect(styleOf("i")).toEqual({ italic: true });
    expect(styleOf("u")).toEqual({ underline: true });
    expect(styleOf("s")).toEqual({ strike: true });
    expect(runs.find((r) => r.type === "link")).toMatchObject({ href: "https://example.test/a" });
    expect(styleOf("up")).toBeUndefined();
  });

  it("maps nested bullet and numbered lists", async () => {
    const result = await body(item("a", 1) + item("b", 1, 1) + item("c", 1) + item("one", 2) + item("two", 2));
    expect(result.blocks.map((b) => (b as Loose).type)).toEqual(["bulletListItem", "bulletListItem", "numberedListItem", "numberedListItem"]);
    const top = result.blocks[0] as Loose;
    expect(textOf(top.content)).toBe("a");
    expect(top.children?.[0]).toMatchObject({ type: "bulletListItem" });
    expect(textOf(top.children![0]!.content)).toBe("b");
    expect([...walk(result.blocks)].filter((b) => b.type === "numberedListItem")).toHaveLength(2);
  });

  it("counts a numbered list that starts at a number other than 1 as a loss", async () => {
    const result = await body(item("five", 3) + item("six", 3));
    expect(lossesOf(result)).toEqual({ "docx-list-start": 1 });
  });

  it("maps a table with merged cells and a header row", async () => {
    const result = await body(
      table([
        row([cell(para("H"), '<w:gridSpan w:val="2"/>')], true),
        row([cell(para("a"), '<w:vMerge w:val="restart"/>'), cell(para("b"))]),
        row([cell("", "<w:vMerge/>"), cell(para("c"))]),
      ]),
    );
    const content = first(result).content as { headerRows?: number; rows: { cells: { props?: Record<string, unknown>; content: unknown[] }[] }[] };
    expect(content.headerRows).toBe(1);
    expect(content.rows[0]!.cells[0]!.props).toEqual({ colspan: 2 });
    expect(content.rows[1]!.cells[0]!.props).toEqual({ rowspan: 2 });
    expect(content.rows).toHaveLength(3);
  });

  it("puts the text of a table inside a cell into the cell and counts a loss", async () => {
    const inner = table([row([cell(para("x")), cell(para("y"))])]);
    const result = await body(table([row([cell(para("outer") + inner)])]));
    const cellContent = ((first(result).content as { rows: { cells: { content: unknown[] }[] }[] }).rows[0]!.cells[0]!.content);
    expect(textOf(cellContent)).toContain("outer");
    expect(textOf(cellContent)).toContain("x y");
    expect(lossesOf(result)).toEqual({ "nested-table": 1 });
  });

  it("maps a page break", async () => {
    const result = await body(para("a") + pageBreak() + para("b"));
    expect(types(result)).toContain("pageBreak");
    expect(types(result).filter((t) => t === "paragraph")).toHaveLength(2);
  });

  it("maps a code style and a quote style", async () => {
    const result = await body(para("line one", "Code") + para("line two", "Code") + para("said", "Quote"));
    expect(result.blocks[0]).toMatchObject({ type: "codeBlock" });
    expect(textOf((result.blocks[0] as Loose).content)).toBe("line one\nline two");
    expect(result.blocks[1]).toMatchObject({ type: "quote" });
  });

  it("keeps footnote text as a numbered list at the end, with no dead link", async () => {
    const result = await body(p(run("Text") + footnoteRef(2) + run(".")), {
      rels: [{ id: "rIdF", type: "footnotes", target: "footnotes.xml" }],
      files: { "word/footnotes.xml": FOOTNOTES({ 2: "The note." }) },
    });
    expect(JSON.stringify(result.blocks)).not.toContain("#footnote");
    expect(JSON.stringify(result.blocks)).not.toContain("\u2191");
    const last = result.blocks[result.blocks.length - 1] as Loose;
    expect(last.type).toBe("numberedListItem");
    expect(textOf(last.content)).toContain("The note.");
    expect(lossesOf(result)["docx-notes"]).toBe(1);
  });

  it("counts comments, equations, and text boxes as losses", async () => {
    const comments = `<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="0"><w:p><w:r><w:t>c1</w:t></w:r></w:p></w:comment><w:comment w:id="1"><w:p><w:r><w:t>c2</w:t></w:r></w:p></w:comment></w:comments>`;
    const math = p("<m:oMathPara><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></m:oMathPara>") + p("<m:oMath><m:r><m:t>y</m:t></m:r></m:oMath>");
    const box = p("<w:r><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>in a box</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r>");
    const result = await body(para("t") + math + box, { rels: [{ id: "rIdC", type: "comments", target: "comments.xml" }], files: { "word/comments.xml": comments } });
    expect(lossesOf(result)).toMatchObject({ "docx-comments": 2, "docx-equations": 2, "docx-text-boxes": 1 });
    expect(JSON.stringify(result.blocks)).not.toContain("c1");
  });
});

describe("importDocx: images", () => {
  const withImages = (media: Record<string, Uint8Array>, ids: string[]) =>
    body(ids.map((id) => p(image(id, `alt ${id}`))).join(""), {
      rels: ids.map((id) => ({ id, type: "image", target: `media/${id}.${media[id]![0] === 0x89 ? "png" : media[id]![0] === 0xff ? "jpeg" : "svg"}` })),
      files: Object.fromEntries(ids.map((id) => [`word/media/${id}.${media[id]![0] === 0x89 ? "png" : media[id]![0] === 0xff ? "jpeg" : "svg"}`, media[id]!])),
    });

  it("keeps a PNG and a JPEG with their bytes and alt text, and sniffs the type from the bytes", async () => {
    const result = await withImages({ a: PNG, b: JPEG }, ["a", "b"]);
    expect([...result.images.values()].map((i) => i.type)).toEqual(["image/png", "image/jpeg"]);
    expect(result.blocks[0]).toMatchObject({ type: "image", props: { url: "import:img1", caption: "alt a" } });
    expect([...result.images.values()][0]!.bytes).toEqual(PNG);
    expect(result.losses).toEqual([]);
  });

  it("counts an SVG and bytes that are no raster image as losses", async () => {
    const result = await withImages({ a: SVG, b: PNG }, ["a", "b"]);
    expect(result.images.size).toBe(1);
    expect(lossesOf(result)).toEqual({ "image-type": 1 });
  });

  it("counts an image above 10 MiB as a loss", async () => {
    const big = new Uint8Array(11 * 1024 * 1024);
    big.set(PNG);
    const result = await withImages({ a: big }, ["a"]);
    expect(result.images.size).toBe(0);
    expect(lossesOf(result)).toEqual({ "image-size": 1 });
  }, 60_000);
});

describe("importDocx: the HTML allow list (mock conversion)", () => {
  const html = (markup: string, images: { bytes: Uint8Array; type: string }[] = []) =>
    importDocx(makeDocx({ body: para("x") }), { convert: () => Promise.resolve({ html: markup, images, counts: {} }) });

  it("never keeps a script, an event attribute, or a javascript link", async () => {
    const result = await html('<p onclick="x()">a <script>alert(1)</script><a href="javascript:alert(1)">bad</a> <a href=" JavaScript:x">bad2</a> <a href="https://ok.test">ok</a> <a href="data:text/html,x">bad3</a> <a href="mailto:a@b.test">m</a></p><style>p{}</style>');
    const json = JSON.stringify(result.blocks);
    expect(json).not.toContain("alert");
    expect(json).not.toContain("javascript");
    expect(json).not.toContain("onclick");
    const links = ((first(result).content as { type: string; href?: string }[]).filter((i) => i.type === "link")).map((i) => i.href);
    expect(links).toEqual(["https://ok.test", "mailto:a@b.test"]);
    expect(textOf(first(result).content)).toContain("bad2");
    expect(lossesOf(result)).toMatchObject({ "link-dropped": 3, "docx-element": 2 });
  });

  it("makes an img with a remote address a link, loads nothing, and counts a loss", async () => {
    const result = await html('<p><img src="https://evil.test/track.png" alt="pixel"></p><p><img src="file:///etc/passwd"></p>');
    expect(result.images.size).toBe(0);
    expect(types(result)).not.toContain("image");
    expect(JSON.stringify(result.blocks)).toContain("https://evil.test/track.png");
    expect(lossesOf(result)).toEqual({ "image-remote": 2 });
  });

  it("reads a data: image of a raster type and refuses to keep an SVG data: image", async () => {
    const b64 = Buffer.from(PNG).toString("base64");
    const svg = Buffer.from(SVG).toString("base64");
    const result = await html(`<p><img src="data:image/png;base64,${b64}" alt="a"></p><p><img src="data:image/svg+xml;base64,${svg}"></p>`);
    expect(result.images.size).toBe(1);
    expect(lossesOf(result)).toEqual({ "image-type": 1 });
  });

  it("gives the text of an element that is not in the list and reads no other attribute", async () => {
    const result = await html('<div style="color:red"><custom-tag data-x="1">kept <font color="red">text</font></custom-tag></div><h2 id="h" class="c">Head</h2>');
    expect(JSON.stringify(result.blocks)).not.toContain("red");
    expect(types(result)).toEqual(["paragraph", "heading"]);
    expect(textOf(first(result).content)).toBe("kept text");
  });

  it("reads colspan and rowspan and clamps a wrong value", async () => {
    const result = await html('<table><tr><td colspan="2">a</td></tr><tr><td colspan="9999999">b</td></tr></table>');
    const rows = (first(result).content as { rows: { cells: { props?: Record<string, number> }[] }[] }).rows;
    expect(rows[0]!.cells[0]!.props).toEqual({ colspan: 2 });
    expect(rows[1]!.cells[0]!.props!["colspan"]).toBeLessThanOrEqual(100);
  });

  it("turns a ragged table into a grid that the parser accepts", async () => {
    const result = await html("<table><tr><td>a</td><td>b</td><td>c</td></tr><tr><td>d</td></tr></table>");
    const rows = (first(result).content as { rows: { cells: unknown[] }[] }).rows;
    expect(rows.map((r) => r.cells.length)).toEqual([3, 3]);
  });

  it("falls back when a rowspan leaves a row with no cell", async () => {
    const result = await html('<table><tr><td rowspan="2">a</td></tr><tr></tr></table>');
    expectParsed(result);
    expect(lossesOf(result)["table-merge"] ?? lossesOf(result)["table-flat"]).toBeGreaterThan(0);
  });

  it("refuses a table above 10 000 cells", async () => {
    const cells = "<td>x</td>".repeat(101);
    const rows = `<tr>${cells}</tr>`.repeat(100);
    const error = await html(`<table>${rows}</table>`).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ImportRefused);
    expect((error as ImportRefused).reason).toBe("too-complex");
  });

  it("refuses a nesting above 100 levels and more than 17 000 blocks", async () => {
    const deep = await html(`${"<blockquote>".repeat(150)}x${"</blockquote>".repeat(150)}`).then(() => null, (e: unknown) => e);
    expect((deep as ImportRefused).reason).toBe("too-deep");
    const many = await html("<p>x</p>".repeat(17_001)).then(() => null, (e: unknown) => e);
    expect((many as ImportRefused).reason).toBe("too-complex");
    expect((many as ImportRefused).limit).toContain("17000");
  });

  it("reads the start of an ordered list and the content of a quote", async () => {
    const result = await html('<ol start="4"><li>a</li><li>b</li></ol><blockquote><p>q1</p><p>q2</p></blockquote><pre>x\ny</pre>');
    expect(result.blocks[0]).toMatchObject({ type: "numberedListItem", props: { start: 4 } });
    expect(result.blocks[2]).toMatchObject({ type: "quote" });
    expect(textOf((result.blocks[2] as Loose).content)).toBe("q1");
    expect(textOf((result.blocks[3] as Loose).content)).toBe("x\ny");
  });

  it("counts the messages of the converter that the mock gives", async () => {
    const result = await importDocx(makeDocx({ body: para("x") }), { convert: () => Promise.resolve({ html: "<p>x</p>", images: [], counts: { "docx-other": 2 } }) });
    expect(lossesOf(result)).toEqual({ "docx-other": 2 });
  });
});

describe("importDocx: bounds", () => {
  const refused = async (bytes: Uint8Array): Promise<ImportRefused> => {
    const error = await importDocx(bytes).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ImportRefused);
    return error as ImportRefused;
  };

  it("refuses a file that is not a ZIP, and an empty file", async () => {
    expect((await refused(new TextEncoder().encode("This is not a ZIP file at all, just text."))).reason).toBe("not-a-docx");
    expect((await refused(new Uint8Array(0))).reason).toBe("not-a-docx");
    expect((await refused(Uint8Array.from([0x50, 0x4b, 3, 4, ...new Array(40).fill(7)]))).reason).toBe("not-a-docx");
  });

  it("refuses a ZIP with no word/document.xml", async () => {
    const { zipSync, strToU8 } = await import("fflate");
    expect((await refused(zipSync({ "a.txt": strToU8("x") }))).reason).toBe("not-a-docx");
  });

  it("refuses a ZIP with 5 000 entries", async () => {
    const { zipSync, strToU8 } = await import("fflate");
    const files: Record<string, Uint8Array> = { "word/document.xml": strToU8("<w:document/>") };
    for (let i = 0; i < 5_000; i++) files[`f/${i}.txt`] = strToU8("x");
    const error = await refused(zipSync(files, { level: 0 }));
    expect(error.reason).toBe("too-complex");
    expect(error.limit).toContain("2000");
  });

  it("refuses a directory that declares 10 GiB, without unpacking", async () => {
    const bytes = makeDocx({ body: para("x") });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Central directory entry: signature 0x02014b50, the uncompressed size is at offset 24.
    let patched = 0;
    for (let i = 0; i < bytes.length - 28; i++) {
      if (view.getUint32(i, true) === 0x02014b50) {
        view.setUint32(i + 24, 0xfffffff0, true);
        patched++;
      }
    }
    expect(patched).toBeGreaterThan(3);
    const error = await refused(bytes);
    expect(error.reason).toBe("too-large");
    expect(error.limit).toContain("100 MiB");
  });

  it("refuses a word/document.xml of 30 MiB of spaces", async () => {
    const { zipSync, strToU8 } = await import("fflate");
    const xml = `<w:document xmlns:w="x"><w:body><w:p><w:r><w:t>${" ".repeat(30 * 1024 * 1024)}</w:t></w:r></w:p></w:body></w:document>`;
    const bytes = zipSync({ "word/document.xml": strToU8(xml) });
    expect(bytes.length).toBeLessThan(1024 * 1024);
    const error = await refused(bytes);
    expect(error.reason).toBe("too-large");
    expect(error.limit).toContain("word/document.xml");
  });

  it("refuses an entry name with `..` or an absolute path", async () => {
    const { zipSync, strToU8 } = await import("fflate");
    for (const name of ["../evil.txt", "/etc/passwd", "word/../../x", "C:/x.txt"]) {
      const error = await refused(zipSync({ "word/document.xml": strToU8("<w:document/>"), [name]: strToU8("x") }));
      expect(error.reason, name).toBe("unsafe");
    }
  });

  it("refuses a file above 20 MiB", async () => {
    const error = await refused(new Uint8Array(21 * 1024 * 1024));
    expect(error.reason).toBe("too-large");
  });

  it("refuses a ZIP whose declared size is wrong, as an unreadable file", async () => {
    const bytes = makeDocx({ body: para("x") });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < bytes.length - 28; i++) if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, view.getUint32(i + 24, true) + 5, true);
    expect((await refused(bytes)).reason).toBe("unsafe");
  });

  it("refuses a ZIP whose entry holds more than the directory declares, before mammoth unpacks it", async () => {
    const { zipSync, strToU8 } = await import("fflate");
    const bytes = zipSync({ "word/document.xml": strToU8(" ".repeat(2 * 1024 * 1024)) });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < bytes.length - 30; i++) {
      if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 100, true);
      if (view.getUint32(i, true) === 0x04034b50) view.setUint32(i + 22, 100, true);
    }
    expect((await refused(bytes)).reason).toBe("unsafe");
  });

  it("reads a file that is a normal DOCX (the styles part is the one of the helper)", async () => {
    expect(STYLES).toContain("heading 1");
    expect((await read(makeDocx({ body: para("ok") }))).blocks).toHaveLength(1);
  });
});

describe("importDocx: the ZIP that mammoth reads is the ZIP that the checks verified", () => {
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

  it("does not read a central record after the counted records", async () => {
    const entries = visible(para("VISIBLE"));
    const counted = entries.length;
    entries.push({ name: "word/document.xml", data: strToU8(documentXml(para("HIDDEN"))) });
    const zip = zipWithUncounted(entries, counted);
    expect(() => checkDocx(zip)).not.toThrow();
    const output = await convertDocx(zip);
    expect(output.html).toContain("VISIBLE");
    expect(output.html).not.toContain("HIDDEN");
  });

  it("does not inflate an uncounted image of 300 MiB", async () => {
    const big = new Uint8Array(300 * 1024 * 1024);
    big.set(PNG);
    const entries = visible(para("x") + `<w:p>${image("rImg", "alt")}</w:p>`, `<Relationship Id="rImg" Type="${REL}/image" Target="media/big.png"/>`);
    const counted = entries.length;
    entries.push({ name: "word/media/big.png", data: big });
    const zip = zipWithUncounted(entries, counted);
    const before = process.memoryUsage().arrayBuffers;
    const result = await importDocx(zip);
    expect(result.images.size).toBe(0);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(150 * 1024 * 1024);
  }, 60_000);

  it("refuses two entries with the same name", () => {
    const entries = visible(para("A"));
    entries.push({ name: "word/document.xml", data: strToU8(documentXml(para("B"))) });
    const zip = zipWithUncounted(entries, entries.length);
    expect(() => verifyEntries(zip)).toThrow(ImportRefused);
  });

  it("refuses a document.xml above its bound before it allocates it", () => {
    const entries = visible(para("A"));
    entries[entries.length - 1] = { name: "word/document.xml", data: new Uint8Array(21 * 1024 * 1024) };
    expect(() => verifyEntries(zipWithUncounted(entries, entries.length))).toThrow(ImportRefused);
  });
});

describe("importDocx: image bounds and main thread bounds", () => {
  const html = (markup: string, images: { bytes: Uint8Array; type: string }[] = []) =>
    importDocx(makeDocx({ body: para("x") }), { convert: () => Promise.resolve({ html: markup, images, counts: {} }) });
  const refused = async (promise: Promise<unknown>): Promise<ImportRefused> => {
    const error = await promise.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ImportRefused);
    return error as ImportRefused;
  };

  it("refuses more than 200 images with a limit text", async () => {
    const images = Array.from({ length: 201 }, (_, i) => ({ bytes: Uint8Array.from([...PNG, i]), type: "image/png" }));
    const error = await refused(html(images.map((_, i) => `<p><img src="docx-image:${i}"></p>`).join(""), images));
    expect(error.reason).toBe("too-complex");
    expect(error.limit).toBe("200 images");
  });

  it("refuses images above 100 MiB in all", async () => {
    const images = Array.from({ length: 11 }, (_, i) => {
      const bytes = new Uint8Array(9.5 * 1024 * 1024);
      bytes.set(PNG);
      bytes[100] = i;
      return { bytes, type: "image/png" };
    });
    const error = await refused(html(images.map((_, i) => `<p><img src="docx-image:${i}"></p>`).join(""), images));
    expect(error.reason).toBe("too-large");
    expect(error.limit).toBe("100 MiB of images in all");
  }, 60_000);

  it("refuses HTML above 4 MiB", async () => {
    const error = await refused(html(`<p>${"a".repeat(4 * 1024 * 1024 + 1)}</p>`));
    expect(error.reason).toBe("too-large");
    expect(error.limit).toBe("4 MiB of converted text");
  });

  it("stops at the block limit before it maps the rest, with the nodes bound far above", async () => {
    const markup = "<p>a</p>".repeat(17_001);
    const started = performance.now();
    const error = await refused(html(markup));
    expect(error.reason).toBe("too-complex");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("refuses HTML above 120 000 nodes", async () => {
    const error = await refused(html("<p><b>a</b></p>".repeat(30_000)));
    expect(error.reason).toBe("too-complex");
  });
});
