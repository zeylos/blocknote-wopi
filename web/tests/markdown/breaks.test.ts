// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { checkDoc, key, openCollab, select, textPos, tick } from "./support/editor";
import type { OpenedEditor } from "./support/editor";
import { classify, render } from "./support/markdown-it";
import { open, roundtrip, save, viaYjs } from "./support/pipeline";

type Editor = OpenedEditor["editor"];

const shiftEnter = (editor: Editor) => key(editor, "Enter", { shiftKey: true });

interface ShiftCase {
  name: string;
  input: string;
  cursor: (editor: Editor) => number;
  out: string;
  same: string;
  rendered: string;
}

const insideWord = (editor: Editor) => textPos(editor, "one", 3);

describe("Shift+Enter in a real editor", () => {
  const cases: ShiftCase[] = [
    { name: "paragraph", input: "onetwo\n", cursor: insideWord, out: "one\\\ntwo\n", same: "one  \ntwo\n", rendered: "<p>one<br>\ntwo</p>\n" },
    { name: "bold run", input: "**onetwo**\n", cursor: insideWord, out: "**one\\\ntwo**\n", same: "**one  \ntwo**\n", rendered: "<p><strong>one<br>\ntwo</strong></p>\n" },
    { name: "list item", input: "- onetwo\n", cursor: insideWord, out: "- one\\\n  two\n", same: "- one  \n  two\n", rendered: "<ul>\n<li>one<br>\ntwo</li>\n</ul>\n" },
    { name: "quote", input: "> onetwo\n", cursor: insideWord, out: "> one\\\n> two\n", same: "> one  \n> two\n", rendered: "<blockquote>\n<p>one<br>\ntwo</p>\n</blockquote>\n" },
    { name: "paragraph before a space", input: "one two\n", cursor: insideWord, out: "one\\\ntwo\n", same: "one  \ntwo\n", rendered: "<p>one<br>\ntwo</p>\n" },
    { name: "paragraph after a space", input: "one two\n", cursor: (e) => textPos(e, "two"), out: "one\\\ntwo\n", same: "one  \ntwo\n", rendered: "<p>one<br>\ntwo</p>\n" },
    { name: "list item before a space", input: "- one two\n", cursor: insideWord, out: "- one\\\n  two\n", same: "- one  \n  two\n", rendered: "<ul>\n<li>one<br>\ntwo</li>\n</ul>\n" },
    { name: "quote after a space", input: "> one two\n", cursor: (e) => textPos(e, "two"), out: "> one\\\n> two\n", same: "> one  \n> two\n", rendered: "<blockquote>\n<p>one<br>\ntwo</p>\n</blockquote>\n" },
    { name: "wrapped paragraph", input: "one\ntwo\n", cursor: (e) => textPos(e, "two"), out: "one\\\ntwo\n", same: "one  \ntwo\n", rendered: "<p>one<br>\ntwo</p>\n" },
    { name: "bold run before a space", input: "**one two**\n", cursor: insideWord, out: "**one\\\ntwo**\n", same: "**one  \ntwo**\n", rendered: "<p><strong>one<br>\ntwo</strong></p>\n" },
    { name: "bold run after a space", input: "**one two**\n", cursor: (e) => textPos(e, "two"), out: "**one\\\ntwo**\n", same: "**one  \ntwo**\n", rendered: "<p><strong>one<br>\ntwo</strong></p>\n" },
    { name: "italic run before a space", input: "a *one two* b\n", cursor: insideWord, out: "a *one\\\ntwo* b\n", same: "a *one  \ntwo* b\n", rendered: "<p>a <em>one<br>\ntwo</em> b</p>\n" },
  ];

  describe.each(cases)("$name", (c) => {
    const edited = async () => {
      const opened = await openCollab(c.input);
      select(opened.editor, c.cursor(opened.editor));
      shiftEnter(opened.editor);
      await tick(5);
      checkDoc(opened.editor);
      return opened.save();
    };
    it("writes a backslash and a newline", async () => {
      expect(await edited()).toBe(c.out);
    }, 30_000);
    it("renders a br element", async () => {
      expect(render(await edited())).toBe(c.rendered);
    }, 30_000);
    it("reads the same as the expected hard break", async () => {
      expect(classify(await edited(), c.same)).toBe("same");
    }, 30_000);
    it("saves the same string a second time", async () => {
      const out = await edited();
      expect(roundtrip(out)).toBe(out);
    }, 30_000);
  });
});

const text = (value: string, styles: object = {}) => ({ type: "text", text: value, styles });
const holder = (type: string, content: unknown[], props: object = {}) => ({ type, props, content, children: [] });
const atom = (value: string, props: object = {}) => ({ type: "htmlInline", props: { value, ...props } });
const cell = (content: unknown[]) => ({ type: "tableCell", props: {}, content });
const table = (content: unknown[]) => ({ type: "table", content: { type: "tableContent", headerRows: 1, rows: [{ cells: [cell(content)] }] }, children: [] });
const meta = open("x\n").meta;
const saved = (blocks: unknown[]) => save(viaYjs(blocks as never), meta);

describe("a newline in the block text", () => {
  const cases: [string, unknown[], string, string][] = [
    ["in a paragraph", [holder("paragraph", [text("a\nb")])], "a\\\nb\n", "<p>a<br>\nb</p>\n"],
    ["in a level 2 heading", [holder("heading", [text("a\nb")], { level: 2 })], "a\\\nb\n-\n", "<h2>a<br>\nb</h2>\n"],
    ["in a level 3 heading", [holder("heading", [text("a\nb")], { level: 3 })], "### a b\n", "<h3>a b</h3>\n"],
    ["in a quote", [holder("quote", [text("a\nb")])], "> a\\\n> b\n", "<blockquote>\n<p>a<br>\nb</p>\n</blockquote>\n"],
    ["in a list item", [holder("bulletListItem", [text("a\nb")])], "- a\\\n  b\n", "<ul>\n<li>a<br>\nb</li>\n</ul>\n"],
    [
      "before inline HTML",
      [holder("paragraph", [text("a\n"), atom("<kbd>"), text("K"), atom("</kbd>")])],
      "a\\\n<kbd>K</kbd>\n",
      "<p>a<br>\n<kbd>K</kbd></p>\n",
    ],
    ["in a table cell", [table([text("a\nb")])], "| a<br>b |\n| - |\n", "<table>\n<thead>\n<tr>\n<th>a<br>b</th>\n</tr>\n</thead>\n</table>\n"],
  ];

  it.each(cases)("%s: writes the expected Markdown", (_name, blocks, markdown) => {
    expect(saved(blocks)).toBe(markdown);
  });
  it.each(cases)("%s: reopens to the same string", (_name, blocks) => {
    const markdown = saved(blocks);
    expect(roundtrip(markdown)).toBe(markdown);
  });
  it.each(cases)("%s: renders as markdown-it does", (_name, blocks, _markdown, html) => {
    expect(render(saved(blocks))).toBe(html);
  });

  describe("at a position without a Markdown form", () => {
    const positions: [string, unknown[], string][] = [
      ["at the start of a paragraph", [holder("paragraph", [text("\na")])], "a\n"],
      ["at the end of a paragraph", [holder("paragraph", [text("a\n")])], "a\n"],
      ["alone in a paragraph", [holder("paragraph", [text("\n")])], ""],
      ["at the start of a quote", [holder("quote", [text("\na")])], "> a\n"],
      ["at the end of a list item", [holder("bulletListItem", [text("a\n")])], "- a\n"],
      ["several at the start and the end", [holder("paragraph", [text("\n\na\n\n")])], "a\n"],
    ];
    it.each(positions)("%s: drops the break", (_name, blocks, markdown) => {
      expect(saved(blocks)).toBe(markdown);
    });
    it.each(positions)("%s: writes no stray backslash", (_name, blocks) => {
      expect(saved(blocks)).not.toContain("\\");
    });
    it.each(positions)("%s: reopens to the same string", (_name, blocks) => {
      const markdown = saved(blocks);
      expect(roundtrip(markdown)).toBe(markdown);
    });
  });

  describe("before an HTML line that would start a block", () => {
    const cases: [string, unknown[], string][] = [
      ["a comment", [holder("paragraph", [text("a\n"), atom("<!-- c -->"), text(" b")])], "a\\\n    <!-- c --> b\n"],
      ["a block tag", [holder("paragraph", [text("a\n"), atom("<div>"), text("x"), atom("</div>")])], "a\\\n    <div>x</div>\n"],
      ["an instruction", [holder("paragraph", [text("a\n"), atom("<?php x ?>")])], "a\\\n    <?php x ?>\n"],
      ["a comment in a quote", [holder("quote", [text("a\n"), atom("<!-- c -->")])], "> a\\\n>     <!-- c -->\n"],
      ["a comment in a list item", [holder("bulletListItem", [text("a\n"), atom("<!-- c -->")])], "- a\\\n      <!-- c -->\n"],
      ["a comment in bold", [holder("paragraph", [text("a\n", { bold: true }), atom("<!-- c -->", { bold: true })])], "**a\\\n    <!-- c -->**\n"],
    ];
    it.each(cases)("%s: keeps the break", (_name, blocks, markdown) => {
      expect(saved(blocks)).toBe(markdown);
    });
    it.each(cases)("%s: reopens to the same string", (_name, blocks) => {
      const markdown = saved(blocks);
      expect(roundtrip(markdown)).toBe(markdown);
    });
    it.each(cases)("%s: renders the break", (_name, blocks) => {
      expect(render(saved(blocks))).toContain("<br>");
    });
    it("keeps the break of a source with two trailing spaces", () => {
      expect(roundtrip("a  \n    <!-- c -->\n")).toBe("a\\\n    <!-- c -->\n");
    });
  });

  describe("next to an inline atom", () => {
    const image = { type: "inlineImage", props: { url: "u", alt: "x" } };
    const boldImage = { type: "inlineImage", props: { url: "u", alt: "x", bold: true } };
    const cases: [string, unknown[], string][] = [
      ["an image after a break", [holder("paragraph", [text("a\n"), image])], "a\\\n![x](u)\n"],
      ["an image before a break", [holder("paragraph", [image, text("\na")])], "![x](u)\\\na\n"],
      ["a footnote reference after a break", [holder("paragraph", [text("a\n"), { type: "footnoteReference", props: { identifier: "1", label: "1" } }])], "a\\\n[^1]\n"],
      ["an inline tag before a break", [holder("paragraph", [atom("<kbd>"), text("K"), atom("</kbd>"), text("\na")])], "<kbd>K</kbd>\\\na\n"],
      ["a break between two images", [holder("paragraph", [image, text("\n"), image])], "![x](u)\\\n![x](u)\n"],
      ["a break between two bold images", [holder("paragraph", [boldImage, text("\n"), boldImage])], "**![x](u)\\\n![x](u)**\n"],
    ];
    it.each(cases)("%s: keeps the break", (_name, blocks, markdown) => {
      expect(saved(blocks)).toBe(markdown);
    });
    it.each(cases)("%s: renders the break", (_name, blocks) => {
      expect(render(saved(blocks))).toContain("<br>");
    });
  });
});

const inlineText = (blocks: readonly unknown[]) =>
  blocks
    .map((block) =>
      ((block as { content?: unknown[] }).content ?? [])
        .map((item) => {
          const i = item as { type: string; text?: string; props?: { value?: string } };
          return i.type === "text" ? i.text : i.type === "inlineImage" ? "<img>" : (i.props?.value ?? "");
        })
        .join(""),
    )
    .join("|");

describe("a break before inline HTML in each block type", () => {
  const body = [text("a\n"), atom("<!-- c -->"), text(" more")];
  const footnote = (content: unknown[]) => holder("footnoteDefinition", content, { identifier: "1", label: "1" });
  // The last field is the text that the reopened block must hold: an ATX heading has no hard break, so it reads a space.
  const cases: [string, unknown[], string, string][] = [
    ["a paragraph", [holder("paragraph", body)], "a\\\n    <!-- c --> more\n", "a\n<!-- c --> more"],
    ["a setext heading of level 1", [holder("heading", body, { level: 1 })], "a\\\n    <!-- c --> more\n===================\n", "a\n<!-- c --> more"],
    ["a setext heading of level 2", [holder("heading", body, { level: 2 })], "a\\\n    <!-- c --> more\n-------------------\n", "a\n<!-- c --> more"],
    ["an ATX heading of level 3", [holder("heading", body, { level: 3 })], "### a <!-- c --> more\n", "a <!-- c --> more"],
    ["an ATX heading of level 6", [holder("heading", body, { level: 6 })], "###### a <!-- c --> more\n", "a <!-- c --> more"],
    ["an ATX heading before a block tag", [holder("heading", [text("a\n"), atom("<div>"), text("x"), atom("</div>")], { level: 4 })], "#### a <div>x</div>\n", "a <div>x</div>"],
    ["a quote", [holder("quote", body)], "> a\\\n>     <!-- c --> more\n", "a\n<!-- c --> more"],
    ["an alert", [holder("quote", body, { alert: "NOTE" })], "> [!NOTE]\n> a\\\n>     <!-- c --> more\n", "a\n<!-- c --> more"],
    ["a bullet item", [holder("bulletListItem", body)], "- a\\\n      <!-- c --> more\n", "a\n<!-- c --> more"],
    ["a numbered item", [holder("numberedListItem", body)], "1. a\\\n       <!-- c --> more\n", "a\n<!-- c --> more"],
    ["a task item", [holder("checkListItem", body)], "- [ ] a\\\n      <!-- c --> more\n", "a\n<!-- c --> more"],
    ["a footnote definition", [footnote(body)], "[^1]: a\\\n        <!-- c --> more\n", "a\n<!-- c --> more"],
  ];

  it.each(cases)("%s: writes the expected Markdown", (_name, blocks, markdown) => {
    expect(saved(blocks)).toBe(markdown);
  });
  it.each(cases)("%s: reopens to the same string", (_name, blocks) => {
    const markdown = saved(blocks);
    expect(roundtrip(markdown)).toBe(markdown);
  });
  it.each(cases)("%s: reopens to the expected text", (_name, blocks, _markdown, reopened) => {
    expect(inlineText(open(saved(blocks)).blocks)).toBe(reopened);
  });
  it("keeps the content of a heading of level 3 in one heading", () => {
    expect(open(saved([holder("heading", body, { level: 3 })])).blocks.map((block) => block.type)).toEqual(["heading"]);
  });

  it("writes a break before inline HTML in a table cell as an element", () => {
    const markdown = saved([table([text("a\n"), atom("<!-- c -->"), text(" more")])]);
    expect(markdown).toBe("| a<br><!-- c --> more |\n| - |\n");
    expect(roundtrip(markdown)).toBe(markdown);
  });
});

describe("several breaks before inline HTML", () => {
  const image = { type: "inlineImage", props: { url: "i", alt: "x" } };
  const cases: [string, unknown[], string, string][] = [
    ["two breaks", [holder("paragraph", [text("a\n\n"), atom("<!-- c -->")])], "a\\\n\\\n    <!-- c -->\n", "a\n\n<!-- c -->"],
    ["three breaks before a block tag", [holder("paragraph", [text("a\n\n\n"), atom("<div>"), text("x"), atom("</div>")])], "a\\\n\\\n\\\n    <div>x</div>\n", "a\n\n\n<div>x</div>"],
    ["two breaks before an inline tag", [holder("paragraph", [text("a\n\n"), atom("<kbd>"), text("K"), atom("</kbd>")])], "a\\\n\\\n<kbd>K</kbd>\n", "a\n\n<kbd>K</kbd>"],
    ["two breaks in a quote", [holder("quote", [text("a\n\n"), atom("<!-- c -->")])], "> a\\\n> \\\n>     <!-- c -->\n", "a\n\n<!-- c -->"],
    ["two breaks in a list item", [holder("bulletListItem", [text("a\n\n"), atom("<!-- c -->")])], "- a\\\n  \\\n      <!-- c -->\n", "a\n\n<!-- c -->"],
    ["two breaks in a setext heading", [holder("heading", [text("a\n\n"), atom("<!-- c -->")], { level: 2 })], "a\\\n\\\n    <!-- c -->\n--------------\n", "a\n\n<!-- c -->"],
    ["two breaks after an image", [holder("paragraph", [image, text("\n\n"), atom("<!-- c -->"), text("t")])], "![x](i)\\\n\\\n    <!-- c -->t\n", "<img>\n\n<!-- c -->t"],
    ["two breaks in bold", [holder("paragraph", [text("a\n\n", { bold: true }), atom("<!-- c -->", { bold: true }), text("z", { bold: true })])], "**a\\\n\\\n    <!-- c -->z**\n", "a\n\n<!-- c -->z"],
    ["a break at the start of bold", [holder("paragraph", [text("a"), text("\n", { bold: true }), atom("<!-- c -->", { bold: true }), text("z", { bold: true })])], "a\\\n**<!-- c -->z**\n", "a\n<!-- c -->z"],
  ];

  it.each(cases)("%s: writes every break", (_name, blocks, markdown) => {
    expect(saved(blocks)).toBe(markdown);
  });
  it.each(cases)("%s: reopens to the same string", (_name, blocks) => {
    const markdown = saved(blocks);
    expect(roundtrip(markdown)).toBe(markdown);
  });
  it.each(cases)("%s: reopens to the same text", (_name, blocks, _markdown, reopened) => {
    expect(inlineText(open(saved(blocks)).blocks)).toBe(reopened);
  });
  it("writes no backslash next to a space", () => {
    expect(saved([holder("paragraph", [text("a\n\n"), atom("<!-- c -->")])])).not.toContain("\\ ");
  });
});
