import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Writes the feature documents of the `docs` profile: one `document.json` for each feature. MIT, written for this project.
const out = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "tests", "corpus", "docs-features");
mkdirSync(out, { recursive: true });

const COLOURS = ["default", "gray", "brown", "red", "orange", "yellow", "green", "blue", "purple", "pink"];
const t = (text, styles) => (styles ? { type: "text", text, styles } : { type: "text", text });
const block = (type, content, props, children) => ({
  type,
  ...(props ? { props } : {}),
  ...(content === undefined ? {} : { content: typeof content === "string" ? [t(content)] : content }),
  ...(children ? { children } : {}),
});
const p = (content, props, children) => block("paragraph", content, props, children);
const cell = (content, props) => ({ type: "tableCell", content: typeof content === "string" ? [t(content)] : content, ...(props ? { props } : {}) });
const table = (rows, extra = {}) => ({ type: "table", content: { type: "tableContent", ...extra, rows: rows.map((cells) => ({ cells })) } });
const hex = (n) => n.toString(16).padStart(32, "0");

const files = {};
const add = (name, blocks, pretty = true) => {
  files[name] = { blocks, pretty };
};

add("01-paragraphs", [p("A plain paragraph."), p(""), p("A second paragraph with a tab\tand a hard break\nafter it."), p([])]);
add("02-headings-1-6", [1, 2, 3, 4, 5, 6].map((level) => block("heading", `Heading ${level}`, { level })));
add("03-toggle-headings", [1, 2, 3].map((level) => block("heading", `Toggle heading ${level}`, { level, isToggleable: true }, [p(`Hidden under ${level}`)])));
add("04-bullet-lists", [
  block("bulletListItem", "One", undefined, [block("bulletListItem", "One A", undefined, [block("bulletListItem", "One A i")]), block("bulletListItem", "One B")]),
  block("bulletListItem", "Two"),
]);
add("05-numbered-lists", [
  block("numberedListItem", "First", { start: 3 }, [block("numberedListItem", "Nested first"), block("numberedListItem", "Nested second")]),
  block("numberedListItem", "Second"),
  p("Break"),
  block("numberedListItem", "New list"),
]);
add("06-check-lists", [
  block("checkListItem", "Done", { checked: true }, [block("checkListItem", "Nested open"), block("checkListItem", "Nested done", { checked: true })]),
  block("checkListItem", "Open"),
]);
add("07-toggle-lists", [block("toggleListItem", "Toggle", undefined, [block("toggleListItem", "Inner toggle", undefined, [p("Body")]), block("bulletListItem", "A bullet in a toggle")])]);
add("08-quotes", [
  block("quote", "A quote"),
  block("quote", [t("A coloured quote ", { bold: true }), t("with text")], { textColor: "blue", backgroundColor: "yellow" }, [block("quote", "A nested quote")]),
]);
add("09-code-blocks", [
  block("codeBlock", "const x = 1;\nconsole.log(x);\n\n\tindented", { language: "typescript" }),
  block("codeBlock", "no language set\n<b>not html</b> [not](a link) **not bold**"),
  block("codeBlock", ""),
]);
add("10-dividers", [p("Above"), block("divider"), p("Below"), block("divider")]);
add("11-table-headers", [
  table(
    [
      [cell("H1"), cell("H2"), cell("H3")],
      [cell("a"), cell("b"), cell("c")],
      [cell("d"), cell([t("e", { bold: true })]), cell("")],
    ],
    { columnWidths: [120, null, 200], headerRows: 1, headerCols: 1 },
  ),
]);
add("12-table-merged-cells", [
  table([
    [cell("wide", { colspan: 2 }), cell("tall", { rowspan: 2 })],
    [cell("a"), cell("b")],
    [cell("big", { colspan: 2, rowspan: 2 }), cell("x")],
    [cell("y")],
  ]),
]);
add("13-table-cell-props", [
  table(
    [
      [cell("red", { backgroundColor: "red" }), cell("blue text", { textColor: "blue", textAlignment: "center" }), cell("right", { textAlignment: "right" })],
      [cell("justify", { textAlignment: "justify" }), cell("both", { backgroundColor: "green", textColor: "purple" }), cell("plain")],
    ],
    { headerRows: 1 },
  ),
  { type: "table", props: { textColor: "red" }, content: { type: "tableContent", rows: [{ cells: [cell("table text colour")] }] } },
]);
add("14-images", [
  block("image", undefined, { url: `asset:${hex(1)}`, caption: "A caption", name: "photo.png", previewWidth: 300, textAlignment: "center" }),
  block("image", undefined, { url: `asset:${hex(2)}`, showPreview: false, backgroundColor: "gray", textAlignment: "right" }),
  block("image", undefined, { url: `asset:${hex(255)}` }),
  block("image"),
]);
add(
  "15-callouts",
  COLOURS.map((colour, i) => block("callout", `Callout ${colour}`, { backgroundColor: colour, emoji: ["💡", "⚠️", "📌", "✅", "❌", "ℹ️", "🔥", "⭐", "🎯", "🚀"][i], ...(i === 1 ? { textAlignment: "center" } : {}) }, i === 2 ? [p("Child")] : undefined)),
);
// An empty callout with the default colour: the timer of Docs would set it to yellow at render time. Ours must not.
add("15b-callouts-empty", [block("callout"), block("callout", undefined, { emoji: "🔥" }), block("callout", [], { backgroundColor: "default", emoji: "💡" })]);
add("16-page-breaks", [p("Page one"), block("pageBreak"), p("Page two"), block("pageBreak")]);
add("17-math", [
  block("mathBlock", "E = mc^2"),
  p([t("Inline "), { type: "math", content: "x^2 + y^2 = z^2" }, t(" in a sentence, and "), { type: "math", content: "" }, t(".")]),
  block("mathBlock", "\\frac{a}{b} \\sum_{i=0}^{n} i"),
]);
add("18-diagrams", [block("diagram", "graph TD\n    A[Start] --> B{Choice}\n    B -->|yes| C[Done]\n    B -->|no| A"), block("diagram", "sequenceDiagram\n    Alice->>Bob: Hello")]);
add("19-styles", [
  p([t("bold", { bold: true }), t(" "), t("italic", { italic: true }), t(" "), t("underline", { underline: true }), t(" "), t("strike", { strike: true }), t(" "), t("code", { code: true })]),
  p([t("all together", { bold: true, italic: true, underline: true, strike: true, code: true }), t(" and "), t("bold code", { bold: true, code: true })]),
]);
add("20-colours", [
  ...COLOURS.slice(1).map((colour) => p([t(`${colour} text`, { textColor: colour }), t(" on "), t(`${colour} background`, { backgroundColor: colour })])),
  ...COLOURS.slice(1).map((colour) => p(`block ${colour}`, { textColor: colour, backgroundColor: colour })),
]);
add("21-links", [
  p([t("See "), { type: "link", href: "https://example.org/a?b=c&d=e#f", content: [t("a link"), t(" with bold", { bold: true })] }, t(" and "), { type: "link", href: "mailto:a@example.org", content: [t("a mail address")] }, t(".")]),
  p([{ type: "link", href: "https://example.org/", content: [t("only a link")] }]),
  block("heading", [{ type: "link", href: "https://example.org/h", content: [t("a link in a heading")] }], { level: 2 }),
]);
add("22-alignment", [
  ...["left", "center", "right", "justify"].flatMap((textAlignment) => [
    p(`Paragraph ${textAlignment}`, { textAlignment }),
    block("heading", `Heading ${textAlignment}`, { level: 3, textAlignment }),
    block("bulletListItem", `Item ${textAlignment}`, { textAlignment }),
  ]),
  block("callout", "Callout right", { textAlignment: "right" }),
]);
const nested = (depth) => (depth === 0 ? undefined : [block(["bulletListItem", "numberedListItem", "checkListItem", "toggleListItem", "quote", "paragraph"][depth % 6], `Level ${depth}`, undefined, nested(depth - 1))]);
add("23-nesting", [block("paragraph", "Level 12", undefined, nested(11))]);
add("24-empty-document", []);
add("25-unicode", [
  p("emoji 😀 👨‍👩‍👧 and astral 𝕏 𠀀"),
  p("combining é ä ç नि"),
  p("שלום עולם مرحبا بالعالم mixed abc אבג 123"),
  p("control \u0001 \u0008 \u001b and no-break space   and zero width ​ and  "),
  p("quotes \" and backslash \\ and </script> and <!-- --> and \u0000"),
]);
add("26-hard-breaks", [p([t("line one\nline two\n\nline four", { bold: true })]), block("quote", "a\nb")]);
add("27-all-in-one", [
  block("heading", "Report", { level: 1, textAlignment: "center" }),
  p([t("Intro with "), t("bold", { bold: true }), t(", a "), { type: "link", href: "https://example.org/", content: [t("link")] }, t(" and "), { type: "math", content: "a+b" }, t(".")]),
  block("callout", "Read this first", { backgroundColor: "yellow" }),
  table([[cell("A", { backgroundColor: "gray" }), cell("B")], [cell("1"), cell("2")]], { headerRows: 1 }),
  block("checkListItem", "Task", { checked: true }),
  block("toggleListItem", "Details", undefined, [p("More")]),
  block("codeBlock", "x = 1", { language: "python" }),
  block("mathBlock", "x = 1"),
  block("diagram", "graph LR\n  A --> B"),
  block("image", undefined, { url: `asset:${hex(7)}`, caption: "Figure" }),
  block("pageBreak"),
  block("divider"),
  p("The end."),
]);
add("28-reformatted-by-another-tool", [
  { id: "a1", type: "paragraph", props: { backgroundColor: "default", textColor: "default", textAlignment: "left" }, content: [t("Split "), t("runs", {}), t(" with ids"), t(" and defaults", { bold: false })], children: [] },
  { id: "a2", type: "heading", props: { level: 1, isToggleable: false }, content: [], children: [] },
  { id: "a3", type: "divider", props: {}, children: [] },
]);

// A large document near the count limits of the profile (10 700 blocks of 17 000, 14 000 elements of 40 000).
const large = [];
for (let i = 0; i < 5_000; i++) large.push(p(`P${i}`));
for (let i = 0; i < 2_000; i++) large.push(p([t(`S${i} `), t("b", { bold: true })]));
for (let i = 0; i < 2_500; i++) large.push(block("bulletListItem", `I${i}`, undefined, i % 500 === 0 ? [block("bulletListItem", "C")] : undefined));
for (let i = 0; i < 1_200; i++) large.push(block("heading", `H${i}`, { level: (i % 6) + 1 }));
for (let i = 0; i < 6; i++) large.push(table(Array.from({ length: 20 }, (_, r) => Array.from({ length: 10 }, (_, c) => cell(`${r}${c}`, r === 0 ? { backgroundColor: "gray" } : undefined))), { headerRows: 1 }));
add("99-large", large, false);

for (const [name, { blocks, pretty }] of Object.entries(files)) {
  const text = JSON.stringify({ format: 1, schema: 1, blocks }, null, pretty ? 2 : undefined);
  writeFileSync(join(out, `${name}.json`), `${text}\n`);
}
console.log(`wrote ${Object.keys(files).length} files to ${out}`);
