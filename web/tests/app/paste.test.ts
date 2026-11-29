// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { flattenTable, prepareHtml, sanitise } from "../../src/app/paste";
import { markdownProfile } from "../../src/profiles/markdown";
import { select, textPos } from "../markdown/support/editor";
import { blocksJson as JSON_BLOCKS, expectRoundTrip, open, paste, types, type Opened } from "./support/paste";

const features = markdownProfile.features;
const schemaTypes = new Set(Object.keys(markdownProfile.schema.blockSchema));

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});
async function start(markdown = "first\n"): Promise<Opened> {
  current = await open(markdown);
  current.editor.setTextCursorPosition(current.editor.document[0]!, "end");
  return current;
}

describe("sanitise", () => {
  const cell = (text: string, props: Record<string, unknown> = {}) => ({ type: "tableCell" as const, content: [{ type: "text", text, styles: {} }], props });

  it("removes colours, alignment, and toggle headings and keeps the text", () => {
    const out = sanitise(
      [
        { type: "paragraph", props: { textColor: "red", backgroundColor: "yellow", textAlignment: "center" }, content: [{ type: "text", text: "a", styles: {} }], children: [] },
        { type: "heading", props: { level: 2, isToggleable: true }, content: [{ type: "text", text: "h", styles: {} }], children: [] },
      ],
      features,
      schemaTypes,
    );
    expect(out[0]!.props).toEqual({});
    expect(out[1]!.props).toEqual({ level: 2 });
  });

  it("makes a paragraph of a block type that the file type lacks", () => {
    const report = { media: false };
    const out = sanitise(
      [
        { type: "toggleListItem", props: {}, content: [{ type: "text", text: "t", styles: {} }], children: [{ type: "paragraph", content: [], children: [] }] },
        { type: "image", props: { url: "x" }, children: [] },
      ],
      features,
      schemaTypes,
      report,
    );
    expect(out.map((b) => b.type)).toEqual(["paragraph", "paragraph"]);
    expect(report.media).toBe(true);
  });

  it("flattens the children of a block that cannot hold children, and keeps the children of a list item", () => {
    const child = { type: "paragraph", content: [{ type: "text", text: "c", styles: {} }], children: [] };
    const out = sanitise(
      [
        { type: "paragraph", content: [], children: [child] },
        { type: "bulletListItem", content: [], children: [child] },
      ],
      features,
      schemaTypes,
    );
    expect(out.map((b) => [b.type, (b.children ?? []).length])).toEqual([["paragraph", 0], ["paragraph", 0], ["bulletListItem", 1]]);
  });

  it("expands merged cells and loses no text", () => {
    const table = flattenTable({
      type: "tableContent",
      rows: [
        { cells: [cell("h", { colspan: 2 }), cell("c")] },
        { cells: [cell("a", { rowspan: 2, textColor: "red" }), cell("b"), cell("c2")] },
        { cells: [cell("d"), cell("e")] },
      ],
    });
    const texts = table.rows.map((row) => row.cells.map((c) => (c.content as { text: string }[]).map((t) => t.text).join("")));
    expect(texts).toEqual([["h", "", "c"], ["a", "b", "c2"], ["", "d", "e"]]);
    for (const row of table.rows) for (const c of row.cells) expect(Object.keys(c.props ?? {})).toEqual(["textAlignment"]);
  });

  it("strips media from HTML", () => {
    expect(prepareHtml('<p>a</p><img src="data:image/png;base64,AAAA">')).toEqual({ html: "<p>a</p>", media: true });
    expect(prepareHtml("<p>a</p>")).toEqual({ html: "<p>a</p>", media: false });
  });
});

describe("paste handler in a real editor", () => {
  it("pastes Markdown text through the codec", async () => {
    const o = await start("");
    paste(o, { "text/plain": "# Title\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n> q\n\n```js\ncode\n```\n" });
    expect(types(o)).toEqual(["heading", "bulletListItem", "bulletListItem", "table", "quote", "codeBlock"]);
    expectRoundTrip(o);
  });

  it("uses text/markdown before the plain text", async () => {
    const o = await start("");
    paste(o, { "text/markdown": "## Two", "text/plain": "ignored" });
    expect(types(o)).toEqual(["heading"]);
  });

  it("puts one Markdown line into the text of the current block", async () => {
    const o = await start("first\n");
    paste(o, { "text/plain": "some **bold** text, see [a](https://x.y)" });
    expect(types(o)).toEqual(["paragraph"]);
    expect(JSON_BLOCKS(o)).toContain('"bold":true');
    expect(JSON_BLOCKS(o)).toContain("first");
    expectRoundTrip(o);
  });

  it("keeps a plain text paste when the text has no Markdown syntax", async () => {
    const o = await start("first\n");
    paste(o, { "text/plain": "just *words* here" });
    expect(JSON_BLOCKS(o)).toContain("firstjust *words* here");
    expect(JSON_BLOCKS(o)).not.toContain("italic");
    expect(o.onNotice).not.toHaveBeenCalled();
  });

  it("keeps a plain text paste in a code block", async () => {
    const o = await start("```\ncode\n```\n");
    paste(o, { "text/plain": "# not a heading [a](https://x.y)" });
    expect(JSON_BLOCKS(o)).toContain("code# not a heading [a](https://x.y)");
    expect(types(o)).toEqual(["codeBlock"]);
  });

  it("keeps a plain text paste in a table cell", async () => {
    const o = await start("intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n");
    select(o.editor as never, textPos(o.editor as never, "b", 1));
    paste(o, { "text/plain": "- item [a](https://x.y)" });
    expect(JSON_BLOCKS(o)).toContain("b- item [a](https://x.y)");
    expect(types(o)).toEqual(["paragraph", "table"]);
  });

  it("does a plain text paste with a notice when the codec refuses the text", async () => {
    const o = await start("first\n");
    const text = `${"> ".repeat(150)}x`;
    paste(o, { "text/markdown": text, "text/plain": text });
    expect(JSON_BLOCKS(o)).toContain(`first${text}`);
    expect(o.onNotice).toHaveBeenCalledWith("plain");
  });

  it("pastes HTML with no colour, alignment, underline, or merged cell, and keeps the text", async () => {
    const o = await start("");
    paste(o, {
      "text/html": [
        '<p style="color:red;background-color:yellow;text-align:center">a <u>under</u> <span style="color:red">red</span></p>',
        "<h2>head</h2><ul><li>x<p>child</p><ul><li>y</li></ul></li></ul>",
        '<table><tr><th colspan="2">h</th><th>c</th></tr><tr><td rowspan="2">a</td><td>b</td><td>c2</td></tr><tr><td>d</td><td>e</td></tr></table>',
        "<blockquote><p>q1</p><p>q2</p></blockquote><pre><code>x</code></pre><hr>",
      ].join(""),
    });
    const json = JSON_BLOCKS(o);
    for (const banned of ['"textColor":"red"', '"backgroundColor":"yellow"', '"textAlignment":"center"', "underline", "colspan\":2", "rowspan\":2", "isToggleable\":true"]) {
      expect(json, banned).not.toContain(banned);
    }
    const text = [...json.matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join("|");
    for (const word of ["a under red", "head", "child", "y", "h", "c2", "e", "q1"]) expect(text, word).toContain(word);
    expectRoundTrip(o);
  });

  it("drops an image from HTML, keeps the text, and reports it", async () => {
    const o = await start("first\n");
    paste(o, { "text/html": '<p>before</p><img src="data:image/png;base64,AAAA" alt="x"><p>after</p>' });
    expect(o.onMedia).toHaveBeenCalledTimes(1);
    expect(JSON_BLOCKS(o)).toContain("before");
    expect(JSON_BLOCKS(o)).toContain("after");
    expect(JSON_BLOCKS(o)).not.toContain("image");
    expectRoundTrip(o);
  });

  it("reports a clipboard that holds only a file", async () => {
    const o = await start("first\n");
    paste(o, {}, true);
    expect(o.onMedia).toHaveBeenCalledTimes(1);
    expect(types(o)).toEqual(["paragraph"]);
  });

  it("pastes the internal HTML of a copy and gives the same blocks", async () => {
    const o = await start("# H\n\n- a\n  - b\n\n> q\n");
    const html = o.editor.blocksToFullHTML(o.editor.document);
    const before = JSON_BLOCKS(o);
    const doc = await open("");
    current = doc;
    doc.editor.setTextCursorPosition(doc.editor.document[0]!, "end");
    paste(doc, { "blocknote/html": html, "text/html": html });
    const json = JSON_BLOCKS(doc);
    const shape = (blocks: { type: string; children?: unknown[] }[]): unknown[] => blocks.map((b) => [b.type, shape((b.children ?? []) as never)]);
    expect(shape(JSON.parse(json))).toEqual(shape(JSON.parse(before)));
    expect(JSON.stringify(shape(JSON.parse(json)))).toContain('["bulletListItem",[["bulletListItem",[]]]]');
    expectRoundTrip(doc);
    o.el.remove();
  });
});
