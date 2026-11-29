import { describe, expect, it } from "vitest";
import { ExportTooLarge, MAX_OUTPUT_BYTES, calloutKind, exportMarkdown, exportMarkdownWithLosses } from "../../src/export/markdown";
import type { ExportImage, ExportResources } from "../../src/export/types";
import { JPEG_BASE64, PNG_BASE64, block, fakeResources, options, para, text } from "./support/resources";

const md = (blocks: unknown[], resources: ExportResources = fakeResources()) => exportMarkdown(blocks, resources, options);
const one = (...content: unknown[]) => md([para(...content)]);
const cell = (value: string, props?: Record<string, unknown>) => ({ type: "tableCell", content: [text(value)], ...(props ? { props } : {}) });
const table = (rows: unknown[][], extra: Record<string, unknown> = {}) => ({
  type: "table",
  content: { type: "tableContent", ...extra, rows: rows.map((cells) => ({ cells })) },
});
const IMG1 = "asset:00000000000000000000000000000001";
const IMG2 = "asset:00000000000000000000000000000002";

describe("text escapes", () => {
  it("escapes the characters that Markdown reads", async () => {
    expect(await one(text("*a* _b_ `c` [d] <e> &f ~g $h \\i"))).toBe("\\*a\\* \\_b\\_ \\`c\\` \\[d\\] \\<e> \\&f \\~g \\$h \\\\i\n");
  });

  it("keeps a word with inner underscores, a lone ampersand, and a pipe outside a table", async () => {
    expect(await one(text("snake_case_name & a|b"))).toBe("snake_case_name & a|b\n");
  });

  it("escapes a text that would open a block at a line start", async () => {
    const cases: Record<string, string> = {
      "# title": "\\# title",
      "###### six": "\\###### six",
      "#hash": "#hash",
      "> quote": "\\> quote",
      "- item": "\\- item",
      "+ item": "\\+ item",
      "+++": "\\+++",
      "1. item": "1\\. item",
      "12) item": "12\\) item",
      "===": "\\===",
      "---": "\\---",
      "- - -": "\\- - -",
      "|-|-|": "\\|-|-|",
      "***": "\\*\\*\\*",
      "___": "\\_\\_\\_",
      "```js": "\\`\\`\\`js",
      "    four spaces": "&#32;   four spaces",
      "\tTab": "&#9;Tab",
    };
    for (const [input, output] of Object.entries(cases)) expect(await one(text(input)), input).toBe(`${output}\n`);
  });

  it("escapes a line start after a hard break", async () => {
    expect(await one(text("a\n# b"))).toBe("a\\\n\\# b\n");
  });

  it("writes a hard break as a backslash and keeps a blank line inside a paragraph", async () => {
    expect(await one(text("a\nb\n\nc"))).toBe("a\\\nb\\\n\\\nc\n");
  });

  it("drops a line end at the edge of a paragraph and counts it", async () => {
    const result = await exportMarkdownWithLosses([para(text("\na\n"))], fakeResources(), options);
    expect(result.text).toBe("a\n");
    expect(result.losses).toContainEqual({ key: "edge-break", count: 2 });
  });

  it("writes the spaces at the edge of a paragraph as character references", async () => {
    expect(await one(text("  a  "))).toBe("&#32; a &#32;\n");
  });

  it("moves the spaces of a styled run out of the delimiters", async () => {
    expect(await one(text("x"), text(" a ", { bold: true }), text("y"))).toBe("x **a** y\n");
  });

  it("writes a run that holds only spaces with no style", async () => {
    expect(await one(text("a"), text("  ", { bold: true }), text("b"))).toBe("a  b\n");
  });

  it("nests styles and keeps one span over a longer run", async () => {
    expect(await one(text("a ", { bold: true }), text("b", { bold: true, italic: true }), text(" c", { bold: true }))).toBe("**a *b* c**\n");
  });

  it("writes bold and italic of one run together", async () => {
    expect(await one(text("x", { bold: true, italic: true }))).toBe("***x***\n");
  });

  it("writes underline as an HTML tag and strike as two tildes", async () => {
    expect(await one(text("u", { underline: true }), text(" "), text("s", { strike: true }))).toBe("<u>u</u> ~~s~~\n");
  });

  it("uses an HTML tag where the delimiters would not open a span", async () => {
    expect(await one(text("(a)", { bold: true }), text("b"))).toBe("<strong>(a)</strong>b\n");
    expect(await one(text("a"), text("(b)", { italic: true }))).toBe("a<em>(b)</em>\n");
    expect(await one(text("x", { italic: true }), text("y", { bold: true }))).toBe("*x*<strong>y</strong>\n");
  });

  it("writes a link with a styled content", async () => {
    expect(await one({ type: "link", href: "https://a.org/x", content: [text("see "), text("this", { bold: true })] })).toBe("[see **this**](https://a.org/x)\n");
  });

  it("writes a bold span over a link and its neighbour", async () => {
    expect(await one(text("a ", { bold: true }), { type: "link", href: "https://a.org", content: [text("b", { bold: true })] })).toBe("**a [b](https://a.org)**\n");
  });

  it("wraps an address with a bracket in angle brackets", async () => {
    expect(await one({ type: "link", href: "https://a.org/a(b)", content: [text("x")] })).toBe("[x](<https://a.org/a(b)>)\n");
  });

  it("writes a link with a refused address as its plain text", async () => {
    for (const href of ["javascript:alert(1)", " JavaScript:alert(1)", "data:text/html,x", "vbscript:x", "/relative", "a b(c)", ""]) {
      expect(await one({ type: "link", href, content: [text("x", { bold: true }), text(" y")] })).toBe("**x** y\n");
    }
    expect(await one({ type: "link", href: "mailto:a@b.org", content: [text("x")] })).toBe("[x](mailto:a@b.org)\n");
  });

  it("writes a code span with a fence that fits the text", async () => {
    expect(await one(text("a`b", { code: true }))).toBe("``a`b``\n");
    expect(await one(text("`a", { code: true }))).toBe("`` `a ``\n");
    expect(await one(text(" a ", { code: true }))).toBe("`  a  `\n");
    expect(await one(text("a``b`c", { code: true }))).toBe("```a``b`c```\n");
  });

  it("writes the code style inside bold and counts the colours that it drops", async () => {
    const result = await exportMarkdownWithLosses([para(text("c", { code: true, bold: true, textColor: "red", backgroundColor: "blue" }))], fakeResources(), options);
    expect(result.text).toBe("**`c`**\n");
    expect(result.losses).toEqual([{ key: "colour", count: 2 }]);
  });

  it("writes a hard break inside a bold run as one bold span", async () => {
    expect(await one(text("a\nb", { bold: true }))).toBe("**a\\\nb**\n");
  });

  it("replaces a null character and writes a carriage return as a line end", async () => {
    expect(await one(text("a\0b\r\nc"))).toBe("a\uFFFDb\\\nc\n");
  });

  it("does not drop the text of an unknown inline type", async () => {
    expect(await one({ type: "mention", content: [text("who")] })).toBe("who\n");
  });
});

describe("formulas", () => {
  const math = (content: string) => ({ type: "math", content });

  it("writes an inline formula with one dollar sign", async () => {
    expect(await one(text("a "), math("x^2"), text(" b"))).toBe("a $x^2$ b\n");
  });

  it("uses a longer fence for a formula that holds a dollar sign", async () => {
    expect(await one(text("a "), math("\\$5"), text(" b"))).toBe("a $$\\$5$$ b\n");
    expect(await one(text("a "), math("$x"), text(" b"))).toBe("a $$ $x $$ b\n");
  });

  it("separates a formula from a letter or a digit with an empty comment", async () => {
    expect(await one(text("a"), math("x"), text("1"))).toBe("a<!-- -->$x$<!-- -->1\n");
    expect(await one(math("x"), math("y"))).toBe("$x$<!-- -->$y$\n");
  });

  it("escapes a dollar sign of a text next to a formula", async () => {
    expect(await one(text("$"), math("x"))).toBe("\\$<!-- -->$x$\n");
  });

  it("trims the white space of a formula and drops an empty formula", async () => {
    const result = await exportMarkdownWithLosses([para(text("a "), math("  x \n y "), text(" "), math(" "))], fakeResources(), options);
    expect(result.text).toBe("a $x y$&#32;\n");
    expect(result.losses).toEqual([{ key: "empty-formula", count: 1 }]);
  });

  it("writes a math block with two dollar signs and a longer fence around a double dollar line", async () => {
    expect(await md([block("mathBlock", [text("E = mc^2")])])).toBe("$$\nE = mc^2\n$$\n");
    expect(await md([block("mathBlock", [text("a\n$$\nb")])])).toBe("$$$\na\n$$\nb\n$$$\n");
    expect(await md([block("mathBlock", [])])).toBe("$$\n$$\n");
  });

  it("writes a bracket of a formula as a TeX command", async () => {
    expect(await one(math("<javascript:alert(1)>"))).toBe("$\\lt javascript:alert(1)\\gt$\n");
    expect(await one(math("<img src=x onerror=alert(1)>"))).toBe("$\\lt img src=x onerror=alert(1)\\gt$\n");
    expect(await md([block("mathBlock", [text("a<b>c")])])).toBe("$$\na\\lt b\\gt c\n$$\n");
    expect(await md([table([[{ type: "tableCell", content: [math("a<b")] }]])])).toBe("| $a\\lt b$ |\n| --- |\n");
  });

  it("replaces a pipe in a formula of a table cell", async () => {
    expect(await md([table([[{ type: "tableCell", content: [math("|x| + \\| + \\\\")] }]])])).toBe("| $\\vert x\\vert + \\Vert + \\\\$ |\n| --- |\n");
  });
});

describe("lists", () => {
  const item = (type: string, value: string, props?: Record<string, unknown>, children?: unknown[]) => block(type, [text(value)], props, children);

  it("writes nested lists of three kinds", async () => {
    expect(
      await md([
        item("bulletListItem", "a", undefined, [item("numberedListItem", "b", undefined, [item("checkListItem", "c", { checked: true })]), item("bulletListItem", "d")]),
        item("bulletListItem", "e"),
      ]),
    ).toBe("- a\n  1. b\n     - [x] c\n  - d\n- e\n");
  });

  it("writes the start number of a numbered list and counts on from it", async () => {
    expect(await md([item("numberedListItem", "a", { start: 7 }), item("numberedListItem", "b")])).toBe("7. a\n8. b\n");
    expect(await md([item("numberedListItem", "a", { start: 0 })])).toBe("0. a\n");
  });

  it("keeps a start number inside the limit of nine digits of CommonMark", async () => {
    const result = await exportMarkdownWithLosses([item("numberedListItem", "a", { start: 1_000_000_000 })], fakeResources(), options);
    expect(result.text).toBe("999999999. a\n");
    expect(result.losses).toContainEqual({ key: "list-number", count: 1 });
  });

  it("writes check boxes", async () => {
    expect(await md([item("checkListItem", "a"), item("checkListItem", "b", { checked: true })])).toBe("- [ ] a\n- [x] b\n");
  });

  it("writes an empty check item with a character reference", async () => {
    expect(await md([block("checkListItem", [], { checked: true })])).toBe("- [x] &#x20;\n");
  });

  it("writes a toggle list item as a list item and counts it", async () => {
    const result = await exportMarkdownWithLosses([item("toggleListItem", "t", undefined, [item("bulletListItem", "u")])], fakeResources(), options);
    expect(result.text).toBe("- t\n  - u\n");
    expect(result.losses).toEqual([{ key: "toggle", count: 1 }]);
  });

  it("writes children that are no list items as indented blocks", async () => {
    expect(
      await md([
        item("bulletListItem", "a", undefined, [
          para(text("more")),
          block("codeBlock", [text("x = 1")], { language: "py" }),
          table([[cell("h")], [cell("v")]], { headerRows: 1 }),
          item("bulletListItem", "n"),
        ]),
      ]),
    ).toBe("- a\n\n  more\n\n  ```py\n  x = 1\n  ```\n\n  | h |\n  | --- |\n  | v |\n\n  - n\n");
  });

  it("writes a hard break of an item with an indent", async () => {
    expect(await md([item("numberedListItem", "a\nb")])).toBe("1. a\\\n   b\n");
  });

  it("writes an item with no content and a child", async () => {
    expect(await md([block("bulletListItem", [], undefined, [para(text("c"))])])).toBe("-\n  c\n");
    expect(await md([block("bulletListItem", undefined, undefined, [item("bulletListItem", "c")])])).toBe("-\n  - c\n");
  });

  it("puts a blank line before a child list that cannot interrupt a paragraph", async () => {
    const empty = block("numberedListItem", []);
    expect(await md([block("checkListItem", [], { checked: false }, [empty])])).toBe("- [ ] &#x20;\n\n  1.\n");
    expect(await md([item("bulletListItem", "a", undefined, [item("numberedListItem", "b", { start: 8 })])])).toBe("- a\n\n  8. b\n");
    expect(await md([item("bulletListItem", "a", undefined, [item("numberedListItem", "b", { start: 1 })])])).toBe("- a\n  1. b\n");
  });

  it("writes an item that starts like a block with an escape", async () => {
    expect(await md([item("bulletListItem", "# a"), item("bulletListItem", "1. b")])).toBe("- \\# a\n- 1\\. b\n");
  });

  it("starts a new list with another marker when two lists of one kind follow each other", async () => {
    expect(await md([item("numberedListItem", "a"), item("numberedListItem", "b", { start: 5 }), item("numberedListItem", "c", { start: 1 })])).toBe("1. a\n\n5) b\n\n1. c\n");
    expect(await md([block("paragraph", [text("p")], undefined, [item("bulletListItem", "a")]), item("bulletListItem", "b")])).toBe("p\n\n- a\n\n* b\n");
  });

  it("starts a list after a paragraph and after a list of another kind", async () => {
    expect(await md([item("bulletListItem", "a"), item("numberedListItem", "b"), para(text("p")), item("numberedListItem", "c")])).toBe("- a\n\n1. b\n\np\n\n1. c\n");
  });
});

describe("code blocks and diagrams", () => {
  it("writes the language", async () => {
    expect(await md([block("codeBlock", [text("let a = 1;")], { language: "typescript" })])).toBe("```typescript\nlet a = 1;\n```\n");
  });

  it("writes no language for the default", async () => {
    expect(await md([block("codeBlock", [text("a")])])).toBe("```\na\n```\n");
    expect(await md([block("codeBlock", [text("a")], { language: "text" })])).toBe("```\na\n```\n");
  });

  it("uses a fence that is longer than each fence in the code", async () => {
    expect(await md([block("codeBlock", [text("```\n````\nx")])])).toBe("`````\n```\n````\nx\n`````\n");
  });

  it("keeps the text of a code block as it is", async () => {
    expect(await md([block("codeBlock", [text("# a\n\n  - b *c* <d>\n")])])).toBe("```\n# a\n\n  - b *c* <d>\n\n```\n");
  });

  it("writes an empty code block", async () => {
    expect(await md([block("codeBlock", [])])).toBe("```\n```\n");
  });

  it("removes a character from the language that would end the info string", async () => {
    expect(await md([block("codeBlock", [text("a")], { language: "c`x y" })])).toBe("```cx\na\n```\n");
  });

  it("writes a diagram as a mermaid block", async () => {
    expect(await md([block("diagram", [text("graph TD\n  A --> B")])])).toBe("```mermaid\ngraph TD\n  A --> B\n```\n");
  });
});

describe("tables", () => {
  it("writes a GFM table with the first row as the header", async () => {
    expect(await md([table([[cell("a"), cell("b")], [cell("c"), cell("d")]], { headerRows: 1 })])).toBe("| a | b |\n| --- | --- |\n| c | d |\n");
  });

  it("writes the alignment of the first row as the alignment of the column", async () => {
    expect(await md([table([[cell("a", { textAlignment: "center" }), cell("b", { textAlignment: "right" }), cell("c")]], { headerRows: 1 })])).toBe("| a | b | c |\n| :---: | ---: | --- |\n");
  });

  it("counts a header that Markdown cannot hold", async () => {
    const result = await exportMarkdownWithLosses([table([[cell("a")], [cell("b")]], { headerRows: 2, headerCols: 1, columnWidths: [120] })], fakeResources(), options);
    expect(result.text).toBe("| a |\n| --- |\n| b |\n");
    expect(result.losses).toEqual([
      { key: "column-width", count: 1 },
      { key: "table-header", count: 2 },
    ]);
  });

  it("escapes a pipe and writes a line end in a cell as a break tag", async () => {
    expect(await md([table([[cell("a|b\nc"), { type: "tableCell", content: [text("x|y", { code: true })] }]])])).toBe("| a\\|b<br>c | `x\\|y` |\n| --- | --- |\n");
  });

  it("pads a short row", async () => {
    expect(await md([table([[cell("a"), cell("b")], [cell("c")]], { headerRows: 1 })])).toBe("| a | b |\n| --- | --- |\n| c |  |\n");
  });

  it("writes styles in a cell", async () => {
    expect(await md([table([[{ type: "tableCell", content: [text("a", { bold: true }), text(" "), text("b", { underline: true })] }]])])).toBe("| **a** <u>b</u> |\n| --- |\n");
  });

  it("writes an HTML table for a merged cell", async () => {
    expect(await md([table([[cell("a", { colspan: 2 }), cell("b", { rowspan: 2 })], [cell("c"), cell("d")]], { headerRows: 1 })])).toBe(
      '<table>\n<thead>\n<tr><th scope="col" colspan="2">a</th><th scope="col" rowspan="2">b</th></tr>\n</thead>\n<tbody>\n<tr><td>c</td><td>d</td></tr>\n</tbody>\n</table>\n',
    );
  });

  it("writes an HTML table for a cell colour, with the colour and the alignment", async () => {
    expect(await md([table([[cell("a", { backgroundColor: "red", textColor: "blue", textAlignment: "center" })]])])).toBe(
      '<table>\n<tbody>\n<tr><td style="background-color:#fbe4e4;color:#0b6e99;text-align:center">a</td></tr>\n</tbody>\n</table>\n',
    );
  });

  it("writes header columns as row headers in an HTML table", async () => {
    expect(await md([table([[cell("h", { colspan: 1, backgroundColor: "gray" }), cell("v")]], { headerCols: 1 })])).toBe(
      '<table>\n<tbody>\n<tr><th scope="row" style="background-color:#ebeced">h</th><td>v</td></tr>\n</tbody>\n</table>\n',
    );
  });

  it("writes a link with a refused address in an HTML table cell as its plain text", async () => {
    const out = await md([table([[{ type: "tableCell", content: [{ type: "link", href: "javascript:alert(1)", content: [text("l")] }, text("<b>")], props: { colspan: 2 } }]])]);
    expect(out).toContain("<td colspan=\"2\">l&lt;b&gt;</td>");
    expect(out).not.toContain("javascript");
  });

  it("writes the cell content of an HTML table as inline HTML, with no blank line", async () => {
    const out = await md([
      table([
        [
          {
            type: "tableCell",
            content: [text("a & <b>\n\nc", { bold: true }), text(" "), text("k", { code: true }), { type: "link", href: 'https://a.org/x"y', content: [text("l")] }, { type: "math", content: "a<b" }],
            props: { colspan: 2 },
          },
        ],
      ]),
    ]);
    expect(out).toBe('<table>\n<tbody>\n<tr><td colspan="2"><strong>a &amp; &lt;b&gt;<br><br>c</strong> <code>k</code><a href="https://a.org/x&quot;y">l</a>$a&lt;b$</td></tr>\n</tbody>\n</table>\n');
    expect(out).not.toMatch(/\n\n</);
  });

  it("writes nothing for a table with no cell and counts it", async () => {
    const result = await exportMarkdownWithLosses([table([])], fakeResources(), options);
    expect(result.text).toBe("");
    expect(result.losses).toEqual([{ key: "empty-table", count: 1 }]);
  });
});

describe("callouts", () => {
  const callout = (emoji: string | undefined, content: string, children?: unknown[]) => block("callout", [text(content)], emoji === undefined ? undefined : { emoji }, children);

  it("writes the five alert kinds for their emoji", async () => {
    const cases: Array<[string, string]> = [["ℹ️", "NOTE"], ["💡", "TIP"], ["📌", "IMPORTANT"], ["⚠️", "WARNING"], ["❌", "CAUTION"]];
    for (const [emoji, kind] of cases) expect(await md([callout(emoji, "x")]), emoji).toBe(`> [!${kind}]\n> x\n`);
  });

  it("uses the tip kind for the default emoji", async () => {
    expect(await md([callout(undefined, "x")])).toBe("> [!TIP]\n> x\n");
  });

  it("uses the note kind and keeps an emoji that has no kind", async () => {
    expect(await md([callout("🚀", "go")])).toBe("> [!NOTE]\n> 🚀 go\n");
    expect(await md([block("callout", [], { emoji: "🚀" })])).toBe("> [!NOTE]\n> 🚀\n");
  });

  it("writes an empty callout", async () => {
    expect(await md([block("callout", [])])).toBe("> [!TIP]\n");
  });

  it("writes content of more than one line and children", async () => {
    expect(await md([callout("⚠️", "a\nb", [para(text("c")), block("bulletListItem", [text("d")])])])).toBe("> [!WARNING]\n> a\\\n> b\n>\n> c\n>\n> - d\n");
  });

  it("counts the emoji that the kind replaces and not the canonical emoji", async () => {
    const result = await exportMarkdownWithLosses([callout("💡", "a"), callout("🔥", "b"), callout("🚀", "c")], fakeResources(), options);
    expect(result.losses).toEqual([{ key: "callout-emoji", count: 1 }]);
  });

  it("maps each emoji of the table to one kind", () => {
    expect(calloutKind("✅")).toBe("TIP");
    expect(calloutKind("🛑")).toBe("CAUTION");
    expect(calloutKind("❗")).toBe("IMPORTANT");
    expect(calloutKind("🎉")).toBeNull();
    expect(calloutKind("")).toBeNull();
  });

  it("does not read an alert tag in the text of a callout", async () => {
    expect(await md([callout("💡", "[!NOTE] x")])).toBe("> [!TIP]\n> \\[!NOTE\\] x\n");
  });
});

describe("quotes", () => {
  it("writes a quote with a nested quote and a list as children", async () => {
    expect(
      await md([block("quote", [text("a")], undefined, [block("quote", [text("b")]), block("bulletListItem", [text("c")]), block("paragraph", [text("d")])])]),
    ).toBe("> a\n>\n> > b\n>\n> - c\n>\n> d\n");
  });

  it("writes an empty quote and drops the colour", async () => {
    const result = await exportMarkdownWithLosses([block("quote", [], { textColor: "red" })], fakeResources(), options);
    expect(result.text).toBe(">\n");
    expect(result.losses).toEqual([{ key: "colour", count: 1 }]);
  });

  it("writes a blank line of a code block in a quote", async () => {
    expect(await md([block("quote", [], undefined, [block("codeBlock", [text("a\n\nb")])])])).toBe("> ```\n> a\n>\n> b\n> ```\n");
  });
});

describe("headings and paragraphs", () => {
  it("writes the level and counts a toggle heading and its children", async () => {
    const result = await exportMarkdownWithLosses([block("heading", [text("T")], { level: 3, isToggleable: true }, [para(text("under"))])], fakeResources(), options);
    expect(result.text).toBe("### T\n\nunder\n");
    expect(result.losses).toEqual([
      { key: "toggle", count: 1 },
      { key: "nesting", count: 1 },
    ]);
  });

  it("writes a line end of a heading as a space and escapes a closing hash", async () => {
    expect(await md([block("heading", [text("a\nb #")], { level: 2 })])).toBe("## a b \\#\n");
  });

  it("writes an empty heading", async () => {
    expect(await md([block("heading", [], { level: 2 })])).toBe("##\n");
  });

  it("drops an empty paragraph and counts it", async () => {
    const result = await exportMarkdownWithLosses([para(), para(text("a"))], fakeResources(), options);
    expect(result.text).toBe("a\n");
    expect(result.losses).toEqual([{ key: "empty-paragraph", count: 1 }]);
  });

  it("writes the children of a paragraph as the next blocks", async () => {
    expect(await md([block("paragraph", [text("a")], undefined, [para(text("b"))]), para(text("c"))])).toBe("a\n\nb\n\nc\n");
  });

  it("counts the colour and the alignment of a block", async () => {
    const result = await exportMarkdownWithLosses([block("paragraph", [text("a")], { textColor: "red", backgroundColor: "default", textAlignment: "right" })], fakeResources(), options);
    expect(result.losses).toEqual([
      { key: "colour", count: 1 },
      { key: "alignment", count: 1 },
    ]);
  });

  it("writes an empty document as an empty text", async () => {
    expect(await md([])).toBe("");
  });

  it("writes a video, an audio, and a file block as an italic line and a caption, and counts one loss each", async () => {
    const result = await exportMarkdownWithLosses([block("video", undefined, { url: "asset:x", name: "clip.mp4", caption: "The demo" }), block("audio", undefined, { name: "tone.wav" }), block("file", undefined, { name: "" })], fakeResources(), options);
    expect(result.text).toBe("*\\[Video: clip.mp4\\]*\n\nThe demo\n\n*\\[Audio: tone.wav\\]*\n\n*\\[File\\]*\n");
    expect(result.losses).toEqual([{ key: "media", count: 3 }]);
  });

  it("writes the text of an unknown block and counts it", async () => {
    const result = await exportMarkdownWithLosses([block("hologram", [text("v")]), { type: "diagram2" }, 5, null], fakeResources(), options);
    expect(result.text).toBe("v\n");
    expect(result.losses).toEqual([{ key: "unknown-block", count: 2 }]);
  });
});

describe("dividers and page breaks", () => {
  it("writes a divider and a page break", async () => {
    expect(await md([para(text("a")), block("divider", undefined), block("pageBreak", undefined), para(text("b"))])).toBe("a\n\n---\n\n<!-- pagebreak -->\n\nb\n");
  });

  it("writes a divider at the start as stars, as three dashes there start front matter", async () => {
    expect(await md([block("divider", undefined), para(text("a")), block("divider", undefined)])).toBe("***\n\na\n\n---\n");
  });
});

describe("images", () => {
  const image = (props: Record<string, unknown>, children?: unknown[]) => block("image", undefined, props, children);

  it("writes a reference with the definition at the end of the file", async () => {
    expect(await md([image({ url: IMG1, caption: "A [cap]", name: "p.png" }), para(text("after")), image({ url: IMG2 })])).toBe(
      `![A \\[cap\\]][img-1]\n\nafter\n\n![][img-2]\n\n[img-1]: data:image/png;base64,${PNG_BASE64} "p.png"\n[img-2]: data:image/jpeg;base64,${JPEG_BASE64}\n`,
    );
  });

  it("uses the name when there is no caption, and shares a definition between equal addresses", async () => {
    expect(await md([image({ url: IMG1, name: "n.png" }), image({ url: IMG1, caption: "again" })])).toBe(
      `![n.png][img-1]\n\n![again][img-1]\n\n[img-1]: data:image/png;base64,${PNG_BASE64}\n`,
    );
  });

  it("writes the caption in italics when the image is not available and counts it", async () => {
    const result = await exportMarkdownWithLosses([image({ url: "asset:ff", caption: "Lost", previewWidth: 100, textAlignment: "center" }), image({ url: "asset:ee", name: "n.png" }), image({})], fakeResources(), options);
    expect(result.text).toBe("*Lost*\n\n*n.png*\n\n*image*\n");
    expect(result.losses).toEqual([
      { key: "alignment", count: 1 },
      { key: "image-width", count: 1 },
      { key: "image-missing", count: 3 },
    ]);
  });

  it("treats an error of the resource as a missing image", async () => {
    const resources: ExportResources = { ...fakeResources(), image: async () => Promise.reject(new Error("no")) };
    expect(await md([image({ url: IMG1, caption: "c" })], resources)).toBe("*c*\n");
    const sync: ExportResources = {
      ...fakeResources(),
      image: () => {
        throw new Error("no");
      },
    };
    expect(await md([image({ url: IMG1, caption: "c" })], sync)).toBe("*c*\n");
  });

  it("treats an image of an unknown type as missing", async () => {
    const bad = { bytes: Uint8Array.of(1), type: 'image/svg+xml" onload="x', width: 1, height: 1 } as unknown as ExportImage;
    expect(await md([image({ url: "asset:aa", caption: "c" })], fakeResources({ "asset:aa": bad }))).toBe("*c*\n");
  });

  it("writes the children of an image as the next blocks", async () => {
    expect(await md([image({ url: "asset:ff" }, [para(text("child"))])])).toBe("*image*\n\nchild\n");
  });

  it("writes an image in a list item with the definition at the end", async () => {
    expect(await md([block("bulletListItem", [text("a")], undefined, [image({ url: IMG1, caption: "c" })])])).toBe(`- a\n\n  ![c][img-1]\n\n[img-1]: data:image/png;base64,${PNG_BASE64}\n`);
  });

  it("encodes a large image in one piece", async () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 251);
    const out = await md([image({ url: "asset:aa" })], fakeResources({ "asset:aa": { bytes, type: "image/png", width: 1, height: 1 } }));
    const data = /base64,([^\n]+)\n$/.exec(out)?.[1] ?? "";
    expect(Buffer.from(data, "base64").equals(Buffer.from(bytes))).toBe(true);
  });

  it("stops with an error type when the images are larger than 50 MiB", async () => {
    const bytes = new Uint8Array(20 * 1024 * 1024);
    const big: ExportImage = { bytes, type: "image/png", width: 1, height: 1 };
    const resources = fakeResources({ "asset:a1": big, "asset:a2": big });
    const first = await md([image({ url: "asset:a1" })], resources);
    expect(first.length).toBeGreaterThan(27_000_000);
    expect(first.length).toBeLessThan(MAX_OUTPUT_BYTES);
    await expect(md([image({ url: "asset:a1" }), image({ url: "asset:a2" })], resources)).rejects.toBeInstanceOf(ExportTooLarge);
  }, 60_000);
});

describe("limit of the output", () => {
  it("stops when the text alone is larger than 50 MiB", async () => {
    await expect(one(text("x".repeat(MAX_OUTPUT_BYTES + 1)))).rejects.toBeInstanceOf(ExportTooLarge);
  }, 60_000);

  it("exports the type of the error with its limit", () => {
    const error = new ExportTooLarge(MAX_OUTPUT_BYTES + 1);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ExportTooLarge");
    expect(error.limit).toBe(50 * 1024 * 1024);
  });
});
