// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { installDomPolyfills } from "../markdown/support/dom";
import { bytesOf, documentText } from "./support/profile";
import { sound, throughProduct } from "./support/product";

installDomPolyfills();

const t = (text: string, styles?: object) => (styles ? { type: "text", text, styles } : { type: "text", text });

const cell = (text = "c", props?: object) => ({ type: "tableCell", content: [t(text)], ...(props ? { props } : {}) });
const table = (rows: unknown[][], extra: object = {}) => ({ type: "table", content: { type: "tableContent", rows: rows.map((cells) => ({ cells })), ...extra } });

const cases: Record<string, unknown[]> = {
  "row of zero cells under a rowspan": [table([[cell("a", { rowspan: 2 }), cell("b", { rowspan: 2 })], []])],
  "rowspan 2 with headerRows 1": [table([[cell("a", { rowspan: 2 }), cell("b")], [cell("c")]], { headerRows: 1 })],
  "colspan 2 with headerCols 1": [table([[cell("a", { colspan: 2 })], [cell("b"), cell("c")]], { headerCols: 1 })],
  "merged cell with columnWidths": [table([[cell("a", { colspan: 2 }), cell("x")], [cell("b"), cell("c"), cell("d")]], { columnWidths: [100, 200, null] })],
  "headerRows equal row count": [table([[cell("a")], [cell("b")]], { headerRows: 2 })],
  "headerCols equal width": [table([[cell("a"), cell("b")]], { headerCols: 2 })],
  "empty cell": [table([[{ type: "tableCell", content: [] }, cell("b")]])],
  "cell as plain array": [{ type: "table", content: { type: "tableContent", rows: [{ cells: [[t("a")], [t("b")]] }] } }],
  "cell colour props": [table([[cell("a", { backgroundColor: "red", textColor: "blue", textAlignment: "justify" })]])],
  "table textColor": [{ ...table([[cell("a")]]), props: { textColor: "red" } }],
  "table with children": [{ ...table([[cell("a")]]), children: [{ type: "paragraph", content: [t("child")] }] }],
  "pageBreak with children": [{ type: "pageBreak", children: [{ type: "paragraph", content: [t("child")] }] }],
  "divider with children": [{ type: "divider", children: [{ type: "paragraph", content: [t("child")] }] }],
  "image with children": [{ type: "image", props: { url: "x" }, children: [{ type: "paragraph", content: [t("child")] }] }],
  "codeBlock with children": [{ type: "codeBlock", content: [t("x")], children: [{ type: "paragraph", content: [t("child")] }] }],
  "mathBlock with children": [{ type: "mathBlock", content: [t("x")], children: [{ type: "paragraph", content: [t("child")] }] }],
  "diagram with children": [{ type: "diagram", content: [t("graph TD\nA-->B")], children: [{ type: "paragraph", content: [t("child")] }] }],
  "callout with children": [{ type: "callout", content: [t("x")], children: [{ type: "paragraph", content: [t("child")] }] }],
  "toggle heading closed with children": [{ type: "heading", props: { isToggleable: true, level: 3 }, content: [t("h")], children: [{ type: "paragraph", content: [t("c")] }] }],
  "nested toggles": [{ type: "toggleListItem", content: [t("a")], children: [{ type: "toggleListItem", content: [t("b")], children: [{ type: "paragraph", content: [t("c")] }] }] }],
  "numbered start 0": [{ type: "numberedListItem", props: { start: 0 }, content: [t("a")] }],
  "numbered start 5 twice": [{ type: "numberedListItem", props: { start: 5 }, content: [t("a")] }, { type: "numberedListItem", props: { start: 9 }, content: [t("b")] }],
  "numbered start 1": [{ type: "numberedListItem", props: { start: 1 }, content: [t("a")] }],
  "checked item": [{ type: "checkListItem", props: { checked: true }, content: [t("a")] }],
  "image previewWidth float": [{ type: "image", props: { url: "x", previewWidth: 0.5 } }],
  "image previewWidth 1e5": [{ type: "image", props: { url: "x", previewWidth: 100000 } }],
  "image empty url": [{ type: "image" }],
  "image showPreview false": [{ type: "image", props: { url: "x", showPreview: false, name: "n", caption: "c" } }],
  "code language empty": [{ type: "codeBlock", props: { language: "" }, content: [t("x")] }],
  "code language with spaces": [{ type: "codeBlock", props: { language: "a b\"><img src=x>" }, content: [t("x")] }],
  "code with tab and CR": [{ type: "codeBlock", content: [t("a\tb\r\nc\rd")] }],
  "paragraph with CR": [{ type: "paragraph", content: [t("a\rb")] }],
  "paragraph with CRLF": [{ type: "paragraph", content: [t("a\r\nb")] }],
  "paragraph with NUL": [{ type: "paragraph", content: [t("a\u0000b")] }],
  "paragraph with U+2028": [{ type: "paragraph", content: [t("a b")] }],
  "paragraph with FEFF": [{ type: "paragraph", content: [t("﻿a")] }],
  "heading with hard break": [{ type: "heading", content: [t("a\nb")] }],
  "trailing newline in paragraph": [{ type: "paragraph", content: [t("a\n")] }],
  "only newline": [{ type: "paragraph", content: [t("\n")] }],
  "code style and bold": [{ type: "paragraph", content: [t("a", { code: true, bold: true })] }],
  "code style and colour": [{ type: "paragraph", content: [t("a", { code: true, textColor: "red" })] }],
  "code style in link": [{ type: "paragraph", content: [{ type: "link", href: "https://a", content: [t("a", { code: true })] }] }],
  "link javascript": [{ type: "paragraph", content: [{ type: "link", href: "javascript:alert(1)", content: [t("a")] }] }],
  "link with spaces": [{ type: "paragraph", content: [{ type: "link", href: " https://a b ", content: [t("a")] }] }],
  "link with quote": [{ type: "paragraph", content: [{ type: "link", href: "https://a\"b<c>", content: [t("a")] }] }],
  "two links same href split by text": [{ type: "paragraph", content: [{ type: "link", href: "u", content: [t("a")] }, t(""), { type: "link", href: "u", content: [t("b", { bold: true })] }] }],
  "link next to text equal": [{ type: "paragraph", content: [t("a"), { type: "link", href: "u", content: [t("b")] }, t("c")] }],
  "math empty": [{ type: "paragraph", content: [{ type: "math", content: "" }] }],
  "math with newline": [{ type: "paragraph", content: [{ type: "math", content: "a\nb" }] }],
  "math props empty": [{ type: "paragraph", content: [{ type: "math", props: {}, content: "x" }] }],
  "math in table cell": [table([[{ type: "tableCell", content: [{ type: "math", content: "x^2" }] }]])],
  "math in heading": [{ type: "heading", content: [{ type: "math", content: "x" }] }],
  "math in code block (plain)": [{ type: "codeBlock", content: [{ type: "math", content: "x" }] }],
  "mathBlock newline": [{ type: "mathBlock", content: [t("a\nb")] }],
  "diagram tab": [{ type: "diagram", content: [t("graph TD\n\tA-->B")] }],
  "callout long emoji": [{ type: "callout", props: { emoji: "x".repeat(32) } }],
  "callout markup emoji": [{ type: "callout", props: { emoji: "<img src=x onerror=alert(1)>" } }],
  "callout emoji control char": [{ type: "callout", props: { emoji: "a\u0001" } }],
  "callout emoji empty": [{ type: "callout", props: { emoji: "" } }],
  "callout justify": [{ type: "callout", props: { textAlignment: "justify" }, content: [t("x")] }],
  "quote textAlignment": [{ type: "quote", props: { textAlignment: "center" }, content: [t("x")] }],
  "id number": [{ id: 5, type: "paragraph" }],
  "duplicate ids": [{ id: "a", type: "paragraph", content: [t("1")] }, { id: "a", type: "paragraph", content: [t("2")] }],
  "id initialBlockId": [{ id: "initialBlockId", type: "paragraph", content: [t("1")] }],
  "__proto__ key in props": JSON.parse('[{"type":"paragraph","props":{"__proto__":{"textColor":"red"}}}]'),
  "constructor prop": [{ type: "paragraph", props: { constructor: "x" } }],
  "toString block type": [{ type: "toString" }],
  "__proto__ block type": [{ type: "__proto__" }],
  "hasOwnProperty style": [{ type: "paragraph", content: [{ type: "text", text: "a", styles: { hasOwnProperty: true } }] }],
  "text number": [{ type: "paragraph", content: [{ type: "text", text: 5 }] }],
  "lone surrogate": [{ type: "paragraph", content: [t("a\ud800")] }],
  "styles null": [{ type: "paragraph", content: [{ type: "text", text: "a", styles: null }] }],
  "props null": [{ type: "paragraph", props: null }],
  "content null on divider": [{ type: "divider", content: null }],
  "children null": [{ type: "paragraph", children: null }],
  "inline in pageBreak": [{ type: "pageBreak", content: [t("x")] }],
  "inline string content": [{ type: "paragraph", content: "hello" }],
  "level 7": [{ type: "heading", props: { level: 7 } }],
  "level string": [{ type: "heading", props: { level: "2" } }],
  "colspan 0": [table([[cell("a", { colspan: 0 })]])],
  "colspan 1.5": [table([[cell("a", { colspan: 1.5 })]])],
  "rowspan beyond": [table([[cell("a", { rowspan: 2 })]])],
  "ragged rows": [table([[cell("a"), cell("b")], [cell("c")]])],
  "zero rows": [{ type: "table", content: { type: "tableContent", rows: [] } }],
  "columnWidths NaN-like": [table([[cell("a")]], { columnWidths: [-1] })],
  "headerRows 3 of 2": [table([[cell("a")], [cell("b")]], { headerRows: 3 })],
  "only a page break": [{ type: "pageBreak" }],
  "only an image": [{ type: "image", props: { url: "asset:00000000000000000000000000000000" } }],
  "last block table": [{ type: "paragraph", content: [t("a")] }, table([[cell("a")]])],
  "empty paragraphs trailing": [{ type: "paragraph", content: [t("a")] }, { type: "paragraph" }, { type: "paragraph" }],
  "only empty paragraph": [{ type: "paragraph" }],
  "background colour on table cell text": [table([[{ type: "tableCell", content: [t("a", { backgroundColor: "red" })] }]])],
  "link inside link": [{ type: "paragraph", content: [{ type: "link", href: "u", content: [{ type: "link", href: "v", content: [t("x")] }] }] }],
};


describe("crafted documents through the product path", () => {
  for (const [name, blocks] of Object.entries(cases)) {
    it(name, { timeout: 60_000 }, async () => {
      const outcome = await throughProduct(bytesOf(documentText(blocks)));
      expect(sound(outcome), JSON.stringify(outcome)).toBe(true);
    });
  }
});
