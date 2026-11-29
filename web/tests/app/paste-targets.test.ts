// @vitest-environment jsdom
import { TextSelection } from "prosemirror-state";
import { CellSelection } from "prosemirror-tables";
import { afterEach, describe, expect, it } from "vitest";
import { markdownProfile } from "../../src/profiles/markdown";
import { txtProfile } from "../../src/profiles/txt";
import { select, textPos } from "../markdown/support/editor";
import { profile } from "../docs/support/profile";
import { open, paste, texts, type Opened } from "./support/paste";

const opened: Opened[] = [];
afterEach(() => {
  for (const o of opened.splice(0)) o.el.remove();
});

const t = (text: string) => ({ type: "text", text, styles: {} });
const docText = (blocks: unknown[]) => JSON.stringify({ format: 1, schema: 1, blocks });
async function docs(blocks: unknown[]) {
  const o = await open(docText(blocks), profile);
  opened.push(o);
  return o;
}

const outer = (content: string, children = "") =>
  `<div class="bn-block-outer" data-node-type="blockOuter"><div class="bn-block" data-node-type="blockContainer">${content}${children ? `<div class="bn-block-group" data-node-type="blockGroup">${children}</div>` : ""}</div></div>`;
const textBlock = (type: string, inner: string) => outer(`<div class="bn-block-content" data-content-type="${type}"><div class="bn-inline-content">${inner}</div></div>`);
const group = (...blocks: string[]) => `<div class="bn-block-group" data-node-type="blockGroup">${blocks.join("")}</div>`;

describe("a paste into a code block or a source keeps text/plain", () => {
  const CODE = "def f(x):\n    if x:\n\treturn  1\n    return 0";
  const forms: Record<string, string> = {
    divs: `<div><span>def f(x):</span></div><div><span>    if x:</span></div><div><span>\treturn  1</span></div><div><span>    return 0</span></div>`,
    brs: `<span>def f(x):<br>    if x:<br>\treturn  1<br>    return 0</span>`,
    rows: `<table><tbody><tr><td>def f(x):</td></tr><tr><td>    if x:</td></tr><tr><td>\treturn  1</td></tr><tr><td>    return 0</td></tr></tbody></table>`,
    paragraphs: `<p>def f(x):</p><p>&nbsp;&nbsp;&nbsp; if x:</p><p>\treturn&nbsp; 1</p><p>&nbsp;&nbsp;&nbsp; return 0</p>`,
  };
  const targets: [string, unknown][] = [
    ["a code block", { type: "codeBlock", content: [t("#")] }],
    ["a math block", { type: "mathBlock", content: [t("#")] }],
    ["a diagram", { type: "diagram", content: [t("#")] }],
  ];

  for (const [target, block] of targets) {
    for (const [name, html] of Object.entries(forms)) {
      it(`${target}: HTML of ${name} gives text/plain byte for byte`, async () => {
        const o = await docs([block]);
        select(o.editor as never, textPos(o.editor as never, "#", 1));
        paste(o, { "text/html": html, "text/plain": CODE });
        expect(texts(o)[0]!.slice(1)).toBe(CODE);
      });
    }
  }

  it("normalises the line ends of text/plain", async () => {
    const o = await docs([{ type: "codeBlock", content: [t("#")] }]);
    select(o.editor as never, textPos(o.editor as never, "#", 1));
    paste(o, { "text/html": "<p>x</p>", "text/plain": "a\r\n  b\rc" });
    expect(texts(o)[0]).toBe("#a\n  b\nc");
  });

  it("uses the text of the HTML only when text/plain is absent", async () => {
    const o = await docs([{ type: "codeBlock", content: [t("#")] }]);
    select(o.editor as never, textPos(o.editor as never, "#", 1));
    paste(o, { "text/html": "<p>one</p><p>two</p>" });
    expect(texts(o)[0]).toBe("#one\ntwo");
  });

  it("uses the text of the blocks for the internal type of BlockNote", async () => {
    const o = await docs([{ type: "codeBlock", content: [t("#")] }]);
    select(o.editor as never, textPos(o.editor as never, "#", 1));
    paste(o, { "blocknote/html": group(textBlock("paragraph", "alpha  two"), textBlock("paragraph", "beta")), "text/plain": "**alpha**\n\nbeta" });
    expect(texts(o)[0]).toBe("#alpha  two\nbeta");
  });
});

describe("a paste over a selection of cells", () => {
  const cell = (text: string) => ({ type: "tableCell", content: text ? [t(text)] : [] });
  const table = (rows: unknown[][]) => ({ type: "table", content: { type: "tableContent", rows: rows.map((cells) => ({ cells })) } });
  type Pm = { state: { doc: never; tr: { setSelection(s: unknown): unknown } }; dispatch(tr: unknown): void };
  const view = (o: Opened) => o.editor.prosemirrorView as unknown as Pm;
  const inline = (items: { text?: string; content?: unknown[] }[]): string => items.map((i) => i.text ?? (i.content ? inline(i.content as never) : "")).join("");
  const cells = (o: Opened) =>
    (o.editor.document as unknown as { type: string; content: { rows: { cells: { content: never }[] }[] } }[])
      .find((b) => b.type === "table")!
      .content.rows.map((r) => r.cells.map((c) => inline(c.content)));
  function cellPos(o: Opened, index: number): number {
    const positions: number[] = [];
    (view(o).state.doc as { descendants(f: (n: { type: { name: string } }, pos: number) => void): void }).descendants((node, pos) => {
      if (node.type.name === "tableCell" || node.type.name === "tableHeader") positions.push(pos);
    });
    return positions[index]!;
  }
  const HTML = "<p>PASTED <b>bold</b></p><p>second</p>";

  it("puts the paste in the first cell of a selection of cells, and the other cells keep their content", async () => {
    const o = await docs([table([[cell("alpha"), cell("beta")], [cell("gamma"), cell("delta")]])]);
    view(o).dispatch(view(o).state.tr.setSelection(CellSelection.create(view(o).state.doc as never, cellPos(o, 0), cellPos(o, 3))));
    paste(o, { "text/html": HTML, "text/plain": "PASTED bold\nsecond" });
    expect(cells(o)).toEqual([["PASTED bold\nsecond", "beta"], ["gamma", "delta"]]);
    expect(o.onNotice).not.toHaveBeenCalled();
  });

  it("undoes the paste in one step", async () => {
    const o = await docs([table([[cell("alpha"), cell("beta")]])]);
    view(o).dispatch(view(o).state.tr.setSelection(CellSelection.create(view(o).state.doc as never, cellPos(o, 0), cellPos(o, 1))));
    await new Promise((resolve) => setTimeout(resolve, 600));
    paste(o, { "text/html": HTML });
    expect(cells(o)[0]![0]).toContain("PASTED");
    o.editor.undo();
    expect(cells(o)).toEqual([["alpha", "beta"]]);
  });

  it("does the same for a plain text paste", async () => {
    const o = await docs([table([[cell("alpha"), cell("beta")]])]);
    view(o).dispatch(view(o).state.tr.setSelection(CellSelection.create(view(o).state.doc as never, cellPos(o, 0), cellPos(o, 1))));
    paste(o, { "text/plain": "one" });
    expect(cells(o)).toEqual([["one", "beta"]]);
  });

  it("puts the paste in the first cell for a selection from a cell to a paragraph after the table", async () => {
    const o = await docs([table([[cell("abc"), cell("def")]]), { type: "paragraph", content: [t("after text")] }]);
    const from = cellPos(o, 0) + 3;
    const to = textPos(o.editor as never, "after text", 5);
    view(o).dispatch(view(o).state.tr.setSelection(TextSelection.create(view(o).state.doc as never, from, to)));
    paste(o, { "text/html": "<p>X</p>" });
    expect(cells(o)).toEqual([["aX", "def"]]);
    expect(texts(o).at(-1)).toBe("after text");
  });

  it("refuses a selection from a paragraph before the table into a cell, and changes nothing", async () => {
    const o = await docs([{ type: "paragraph", content: [t("before text")] }, table([[cell("abc"), cell("def")]])]);
    const from = textPos(o.editor as never, "before text", 3);
    const to = cellPos(o, 0) + 3;
    view(o).dispatch(view(o).state.tr.setSelection(TextSelection.create(view(o).state.doc as never, from, to)));
    const before = JSON.stringify(o.editor.document);
    paste(o, { "text/html": "<p>X</p>" });
    expect(JSON.stringify(o.editor.document)).toBe(before);
    expect(o.onNotice).toHaveBeenCalledWith("selection");
    expect(o.onNotice).not.toHaveBeenCalledWith("refused");
  });
});

describe("a txt page takes text/plain as it is", () => {
  const html = group(textBlock("paragraph", "<strong>bold</strong> by markdown"), textBlock("paragraph", ""), textBlock("paragraph", "end"));
  const PLAIN = "**bold** by markdown\n\n- [x] done\n1. one\n\nend";

  async function txt() {
    const o = await open("start", txtProfile);
    opened.push(o);
    select(o.editor as never, textPos(o.editor as never, "start", 5));
    return o;
  }

  it("keeps the marks, the empty lines, and the check state when the clipboard has both types", async () => {
    const o = await txt();
    paste(o, { "blocknote/html": html, "text/html": html, "text/plain": PLAIN });
    expect(texts(o)).toEqual(["start**bold** by markdown", "", "- [x] done", "1. one", "", "end"]);
  });

  it("uses the text of the HTML only when text/plain is absent", async () => {
    const o = await txt();
    paste(o, { "blocknote/html": group(textBlock("paragraph", "one"), textBlock("paragraph", "two")) });
    expect(texts(o).join("|")).toContain("one");
    expect(texts(o).join("|")).toContain("two");
  });
});

describe("a foreign wrapper that carries a media type keeps its text", () => {
  it.each([
    ["a markdown file", markdownProfile, "x\n"],
    ["a text file", txtProfile, "x"],
  ] as const)("in %s", async (_name, prof, start) => {
    const o = await open(start, prof);
    opened.push(o);
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    paste(o, { "text/html": '<div data-content-type="image"><p>A CMS wrapper</p></div><div data-file-block>file text</div><img src="data:image/png;base64,AAAA">' }, false, prof);
    expect(texts(o).join("|")).toContain("A CMS wrapper");
    expect(texts(o).join("|")).toContain("file text");
  });

  it("keeps the caption of an internal image block as a paragraph, and reports the medium", async () => {
    const o = await open("x\n", markdownProfile);
    opened.push(o);
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    const image = outer('<div data-name="a.png" data-url="asset:d3ed24059ef67b9c605063db2e70eb33" data-caption="the caption" class="bn-block-content" data-content-type="image" data-file-block=""><div></div></div>');
    paste(o, { "blocknote/html": group(textBlock("paragraph", "before"), image, textBlock("paragraph", "after")) });
    expect(texts(o).join("|")).toContain("the caption");
    expect(o.onMedia).toHaveBeenCalled();
  });
});
