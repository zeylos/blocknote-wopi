// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { markdownProfile } from "../../src/profiles/markdown";
import { txtProfile } from "../../src/profiles/txt";
import { select, textPos } from "../markdown/support/editor";
import { profile } from "../docs/support/profile";
import { open, paste, texts, types, type Opened } from "./support/paste";

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

// The internal HTML of a copy in BlockNote, as the editor writes it (see the dump of a real copy in e2e/docs-paste-targets.spec.ts).
const outer = (content: string, children = "") =>
  `<div class="bn-block-outer" data-node-type="blockOuter"><div class="bn-block" data-node-type="blockContainer">${content}${children ? `<div class="bn-block-group" data-node-type="blockGroup">${children}</div>` : ""}</div></div>`;
const textBlock = (type: string, inner: string, attrs = "") => outer(`<div class="bn-block-content" data-content-type="${type}"${attrs}><div class="bn-inline-content">${inner}</div></div>`);
const group = (...blocks: string[]) => `<div class="bn-block-group" data-node-type="blockGroup">${blocks.join("")}</div>`;
const MATH = '<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline" alttext="x^2" data-inline-content-type="math"><semantics><mrow><msup><mi>x</mi><mn>2</mn></msup></mrow><annotation encoding="application/x-tex">x^2</annotation></semantics></math>';
const IMAGE = outer('<div data-name="one.png" data-url="asset:d3ed24059ef67b9c605063db2e70eb33" class="bn-block-content" data-content-type="image" data-file-block=""><div></div></div>');
const TABLE = outer('<div class="bn-block-content" data-content-type="table"><table class="bn-inline-content"><colgroup><col><col></colgroup><tr><td colspan="1" rowspan="1"><p>c1</p></td><td colspan="1" rowspan="1"><p>c2</p></td></tr></table></div>');
const MARKDOWN_EXPORT = "plain **bold**\n\n<figure><img alt=\"one.png\" src=\"asset:d3ed24059ef67b9c605063db2e70eb33\"></figure>\n";

const CASES: { name: string; html: string; cell: unknown[]; source: string; notice?: "dropped" | "plain" }[] = [
  {
    name: "bold text",
    html: group(textBlock("paragraph", "plain <strong>bold</strong>")),
    cell: [{ type: "text", text: "xplain ", styles: {} }, { type: "text", text: "bold", styles: { bold: true } }],
    source: "xplain bold",
  },
  {
    name: "a link",
    html: group(textBlock("paragraph", '<a href="https://a.example/" data-inline-content-type="link">lnk</a>')),
    cell: [{ type: "text", text: "x", styles: {} }, { type: "link", href: "https://a.example/", content: [{ type: "text", text: "lnk", styles: {} }] }],
    source: "xlnk",
  },
  {
    name: "two paragraphs",
    html: group(textBlock("paragraph", "one"), textBlock("paragraph", "two")),
    cell: [{ type: "text", text: "xone\ntwo", styles: {} }],
    source: "xone\ntwo",
  },
  {
    name: "a heading",
    html: group(textBlock("heading", "head", ' data-level="2"')),
    cell: [{ type: "text", text: "xhead", styles: {} }],
    source: "xhead",
  },
  {
    name: "a list",
    html: group(textBlock("bulletListItem", "a"), textBlock("bulletListItem", "b")),
    cell: [{ type: "text", text: "xa\nb", styles: {} }],
    source: "xa\nb",
  },
  {
    name: "a paragraph and an image block",
    html: group(textBlock("paragraph", "text"), IMAGE),
    cell: [{ type: "text", text: "xtext", styles: {} }],
    source: "xtext",
    notice: "dropped",
  },
  {
    name: "a table",
    html: group(TABLE),
    cell: [{ type: "text", text: "xc1\tc2", styles: {} }],
    source: "xc1\tc2",
    notice: "plain",
  },
  {
    name: "inline math",
    html: group(textBlock("paragraph", `a ${MATH}`)),
    cell: [{ type: "text", text: "xa ", styles: {} }, { type: "math", content: "x^2", props: {} }],
    source: "xa x^2",
  },
];

const doc = (blocks: unknown[]) => JSON.stringify({ format: 1, schema: 1, blocks });
const t = (text: string) => ({ type: "text", text, styles: {} });
const cellDoc = () => [{ type: "table", content: { type: "tableContent", rows: [{ cells: [{ type: "tableCell", content: [t("x")] }] }] } }];

async function start(blocks: unknown[]) {
  current = await open(doc(blocks), profile);
  const notices: string[] = [];
  const send = (items: Record<string, string>) => paste(current!, items, false, profile, { onImageNotice: (notice) => notices.push(notice) });
  return { o: current, send, notices };
}

const cellOf = (o: Opened) => (o.editor.document as unknown as { content: { rows: { cells: { content: unknown[] }[] }[] } }[])[0]!.content.rows[0]!.cells[0]!.content;
const sourceOf = (o: Opened) => texts(o)[0];

describe("a paste of blocks into a table cell of a docs file", () => {
  for (const item of CASES) {
    it(`keeps the inline content of ${item.name}`, async () => {
      const { o, send, notices } = await start(cellDoc());
      select(o.editor as never, textPos(o.editor as never, "x", 1));
      send({ "blocknote/html": item.html, "text/plain": MARKDOWN_EXPORT });
      expect(cellOf(o)).toEqual(item.cell);
      expect(JSON.stringify(cellOf(o))).not.toMatch(/\*\*|<figure|<img/);
      if (item.notice === "dropped") expect(notices).toContain("dropped");
      else expect(notices).toEqual([]);
      expect(o.onNotice.mock.calls.map((call) => call[0])).toEqual(item.notice === "plain" ? ["plain"] : []);
    });
  }

  it("drops an image block with no text, shows the notice, and leaves the cell as it was", async () => {
    const { o, send, notices } = await start(cellDoc());
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    send({ "blocknote/html": group(IMAGE), "text/plain": MARKDOWN_EXPORT });
    expect(cellOf(o)).toEqual([t("x")]);
    expect(notices).toEqual(["dropped"]);
  });

  it("takes the HTML of a web page, and not its text", async () => {
    const { o, send } = await start(cellDoc());
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    send({ "text/html": "<p>one <i>two</i></p>", "text/plain": "one two" });
    expect(cellOf(o)).toEqual([t("xone "), { type: "text", text: "two", styles: { italic: true } }]);
  });

  it("takes text with no HTML as it is, with its lines joined by hard breaks and no break at the end", async () => {
    const { o, send } = await start(cellDoc());
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    send({ "text/plain": "a\r\nb\n" });
    expect(cellOf(o)).toEqual([t("xa\nb")]);
  });

  it("is one undo step", async () => {
    const { o, send } = await start(cellDoc());
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    send({ "blocknote/html": group(textBlock("paragraph", "plain <strong>bold</strong>"), textBlock("paragraph", "two")) });
    expect(JSON.stringify(cellOf(o))).toContain("two");
    o.editor.undo();
    expect(cellOf(o)).toEqual([t("x")]);
  });

  it("refuses a paste that makes a cell with too many inline nodes, and shows the notice", async () => {
    const { o, send } = await start(cellDoc());
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    send({ "blocknote/html": group(textBlock("paragraph", "<strong>a</strong>-".repeat(4_001))) });
    expect(cellOf(o)).toEqual([t("x")]);
    expect(o.onNotice).toHaveBeenCalledWith("refused");
  });
});

const sourceCases = [
  { label: "a code block", blocks: () => [{ type: "codeBlock", content: [t("x")] }] },
  { label: "a math block", blocks: () => [{ type: "mathBlock", content: [t("x")] }] },
  { label: "a diagram", blocks: () => [{ type: "diagram", content: [t("x")] }] },
];

describe("a paste of blocks into a code block and into a source of a docs file", () => {
  for (const target of sourceCases) {
    for (const item of CASES) {
      it(`gives the text of ${item.name} in ${target.label}`, async () => {
        const { o, send, notices } = await start(target.blocks());
        select(o.editor as never, textPos(o.editor as never, "x", 1));
        send({ "blocknote/html": item.html, "text/plain": MARKDOWN_EXPORT });
        expect(sourceOf(o)).toBe(item.source);
        if (item.notice === "dropped") expect(notices).toContain("dropped");
        expect(o.onNotice).not.toHaveBeenCalled();
      });
    }

    it(`takes text with no HTML as it is in ${target.label}`, async () => {
      const { o, send } = await start(target.blocks());
      select(o.editor as never, textPos(o.editor as never, "x", 1));
      send({ "text/plain": "a\nb\n" });
      expect(sourceOf(o)).toBe("xa\nb\n");
    });
  }

  it("puts the text of a clipboard with only an image block in no source and shows the notice", async () => {
    const { o, send, notices } = await start([{ type: "codeBlock", content: [t("x")] }]);
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    send({ "blocknote/html": group(IMAGE), "text/plain": MARKDOWN_EXPORT });
    expect(sourceOf(o)).toBe("x");
    expect(notices).toEqual(["dropped"]);
  });

  it("keeps the spaces and the line breaks of a code block", async () => {
    const { o, send } = await start([{ type: "codeBlock", content: [t("x")] }]);
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    send({ "blocknote/html": group(textBlock("codeBlock", "if (a) {\n    b();\n}"), textBlock("paragraph", "end")) });
    expect(sourceOf(o)).toBe("xif (a) {\n    b();\n}\nend");
  });

  it("keeps the code of an editor of code as it is", async () => {
    const { o, send } = await start([{ type: "codeBlock", content: [t("x")] }]);
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    send({ "text/plain": "a  b", "text/html": "<div><span>a</span> <span>b</span></div>", "vscode-editor-data": '{"mode":"ts"}' });
    expect(sourceOf(o)).toBe("xa  b");
  });

  it("refuses a text that breaks the length of a math block, of a formula, or of a diagram, and shows the notice", async () => {
    for (const [block, size] of [["mathBlock", 2_049], ["diagram", 4_097]] as const) {
      const { o, send } = await start([{ type: block, content: [t("x")] }]);
      select(o.editor as never, textPos(o.editor as never, "x", 1));
      send({ "text/plain": "y".repeat(size) });
      expect(sourceOf(o)).toBe("x");
      expect(o.onNotice).toHaveBeenCalledWith("refused");
      o.el.remove();
    }
    const { o, send } = await start([{ type: "mathBlock", content: [t("x")] }]);
    select(o.editor as never, textPos(o.editor as never, "x", 1));
    send({ "blocknote/html": group(textBlock("paragraph", "y".repeat(2_049))) });
    expect(sourceOf(o)).toBe("x");
    expect(o.onNotice).toHaveBeenCalledWith("refused");
  });
});

describe("a copy from a docs file into a Markdown page", () => {
  const callout = outer('<div data-background-color="yellow" class="bn-block-content" data-content-type="callout"><div class="bn-inline-content">call</div></div>');
  const pageBreak = outer('<div class="bn-block-content" data-content-type="pageBreak"><div></div></div>');
  const mathBlock = textBlock("mathBlock", "a+b");
  const diagram = textBlock("diagram", "graph TD;A-->B");

  async function paste2(html: string) {
    current = await open("start\n", markdownProfile);
    paste(current, { "blocknote/html": html, "text/plain": MARKDOWN_EXPORT });
    return current;
  }
  const kinds = (o: Opened) => (o.editor.document as unknown as { type: string; props: { language?: string } }[]).map((b) => (b.type === "codeBlock" ? `codeBlock:${b.props.language}` : b.type));

  it("removes an image block with no empty paragraph and shows the media notice", async () => {
    const o = await paste2(group(textBlock("paragraph", "head"), IMAGE, textBlock("paragraph", "middle <strong>bold</strong>")));
    expect(texts(o)).toEqual(["head", "middle bold", "start"]);
    expect(o.onMedia).toHaveBeenCalledTimes(1);
  });

  it("keeps the children of an image block", async () => {
    const o = await paste2(group(outer('<div data-url="asset:aa" class="bn-block-content" data-content-type="image" data-file-block=""><div></div></div>', textBlock("paragraph", "child"))));
    expect(texts(o)).toEqual(["childstart"]);
    expect(o.onMedia).toHaveBeenCalled();
  });

  it("turns a callout into a paragraph, removes a page break, and turns a diagram into a mermaid code block", async () => {
    const o = await paste2(group(callout, pageBreak, diagram, mathBlock));
    expect(kinds(o)).toEqual(["paragraph", "codeBlock:mermaid", "mathBlock", "paragraph"]);
    expect(texts(o)[0]).toBe("call");
    expect(o.onMedia).not.toHaveBeenCalled();
  });

  it("keeps the spaces and the line breaks of a code block and of a diagram", async () => {
    const o = await paste2(group(textBlock("codeBlock", "if (a) {\n    b();\n}"), textBlock("diagram", "graph TD\n  A-->B")));
    const blocks = o.editor.document as unknown as { type: string; props: { language?: string }; content: { text: string }[] }[];
    expect(blocks.slice(0, 2).map((block) => block.content.map((part) => part.text).join(""))).toEqual(["if (a) {\n    b();\n}", "graph TD\n  A-->B"]);
    expect(blocks[1]!.props.language).toBe("mermaid");
  });

  it("keeps inline math as the math style, with the source once", async () => {
    const o = await paste2(group(textBlock("paragraph", `a ${MATH} end`)));
    expect(JSON.stringify(o.editor.document[0])).toContain('"inlineMath":true');
    expect(texts(o)[0]).toBe("a x^2 endstart");
  });

  it("pastes nothing and shows the notice for a clipboard with only an image block", async () => {
    const o = await paste2(group(IMAGE));
    expect(texts(o)).toEqual(["start"]);
    expect(o.onMedia).toHaveBeenCalled();
  });
});

describe("a copy from a docs file into a text file", () => {
  async function pasteText(items: Record<string, string>) {
    current = await open("start", txtProfile);
    paste(current, items);
    return current;
  }

  it("takes text/plain as it is when the clipboard has both types, with the marks and the empty lines", async () => {
    const o = await pasteText({
      "blocknote/html": group(textBlock("paragraph", "head"), IMAGE, textBlock("paragraph", "middle <strong>bold</strong>")),
      "text/plain": MARKDOWN_EXPORT,
    });
    expect(texts(o)).toEqual(["plain **bold**", "", '<figure><img alt="one.png" src="asset:d3ed24059ef67b9c605063db2e70eb33"></figure>', "start"]);
    expect(types(o).every((type) => type === "paragraph")).toBe(true);
  });

  it("takes the text of the blocks only when text/plain is absent, with no line for an image and the media notice", async () => {
    const o = await pasteText({ "blocknote/html": group(textBlock("paragraph", "head"), IMAGE, textBlock("paragraph", "middle <strong>bold</strong>")) });
    expect(texts(o).join("|")).toContain("head");
    expect(texts(o).join("|")).toContain("middle bold");
    expect(texts(o).join("|")).not.toContain("figure");
    expect(o.onMedia).toHaveBeenCalledTimes(1);
  });

  it("keeps the plain text of a clipboard that has no internal type", async () => {
    const o = await pasteText({ "text/plain": "**a**\nb", "text/html": "<p>x</p>" });
    expect(texts(o)).toEqual(["**a**", "bstart"]);
  });

  it("pastes nothing for an image block alone with no text/plain and shows the media notice", async () => {
    const o = await pasteText({ "blocknote/html": group(IMAGE) });
    expect(texts(o)).toEqual(["start"]);
    expect(o.onMedia).toHaveBeenCalled();
  });
});
