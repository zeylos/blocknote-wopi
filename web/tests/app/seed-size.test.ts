// @vitest-environment jsdom
import { expect, test } from "vitest";
import * as Y from "yjs";
import { seedDocument } from "../../src/app/model";
import type { Profile } from "../../src/profiles";
import { docsProfile } from "../../src/profiles/docs";
import { markdownProfile } from "../../src/profiles/markdown";
import { txtProfile } from "../../src/profiles/txt";
import { DEFAULT_MAX_UPDATE_BYTES } from "../../src/relay/client";
import { installDomPolyfills } from "../markdown/support/dom";

installDomPolyfills();

await docsProfile.load?.();

const rep = (n: number, f: (i: number) => string): string => Array.from({ length: n }, (_, i) => f(i)).join("");

const table = (cols: number, rows: number, cell: (r: number, c: number) => string): string => {
  const line = (r: number) => `|${rep(cols, (c) => `${cell(r, c)}|`)}\n`;
  return `${line(0)}|${rep(cols, () => "-|")}\n${rep(rows - 1, (r) => line(r + 1))}\n`;
};

// The fixed cost of one node is about 270 bytes. This file has 16 999 headings with one or two image references each.
const atomHeadings = rep(16_999, (i) => (i < 6_001 ? "# ![rrrr][]![rrrr][]\n" : "# ![rrrr][]\n")) + "\n[rrrr]: u\n";
const link = (atoms: number, address: number) => `[${"![r][]".repeat(atoms)}](${"p".repeat(address)})\n\n`;
const label = "l".repeat(990);

// The `docs` profile reads JSON. Each shape is inside its limits: 2 MiB, 17 000 blocks, 40 000 elements, 4000 inline elements in a block, 10 000 cells in a table, nesting 100, and the limits of formulas and diagrams.
const t = (text: string, styles?: object) => (styles ? { type: "text", text, styles } : { type: "text", text });
const cells = (rows: number, columns: number, make: (r: number, c: number) => object) => Array.from({ length: rows }, (_, r) => ({ cells: Array.from({ length: columns }, (_c, c) => make(r, c)) }));
const tableOf = (rows: number, columns: number, make: (r: number, c: number) => object) => ({ type: "table", content: { type: "tableContent", rows: cells(rows, columns, make) } });
const docsText = (blocks: object[]): string => JSON.stringify({ format: 1, schema: 1, blocks });
const many = (n: number, make: (i: number) => object): object[] => Array.from({ length: n }, (_, i) => make(i));
const nestedList = (depth: number): object => (depth === 0 ? { type: "bulletListItem", content: [t("x")] } : { type: "bulletListItem", content: [t("x")], children: [nestedList(depth - 1)] });
const fullCell = { type: "tableCell", props: { backgroundColor: "red", textColor: "blue", textAlignment: "right", colspan: 1 }, content: [t("x", { bold: true, textColor: "red" })] };

interface Shape {
  name: string;
  profile: Profile;
  text: string;
}

// Each shape is inside the limits of its profile (1 MiB for md, 256 KiB for txt; md: 17 000 blocks, 40 000 nodes, 4000 inline nodes in a block, 10 000 cells in a table, nesting 100).
const shapes: Shape[] = [
  { name: "txt 17000 lines of 14 characters", profile: txtProfile, text: rep(17_000, (i) => `l${String(i).padStart(13, "0")}\n`) },
  { name: "txt 17000 empty lines", profile: txtProfile, text: rep(17_000, () => "\n") },
  { name: "txt 17000 lines with CRLF", profile: txtProfile, text: rep(17_000, (i) => `l${String(i).padStart(12, "0")}\r\n`) },
  { name: "txt 3 very long lines", profile: txtProfile, text: rep(3, () => `${"x".repeat(87_000)}\n`) },
  { name: "md 17000 short headings", profile: markdownProfile, text: rep(17_000, () => "# h\n") },
  { name: "md 17000 level-6 headings", profile: markdownProfile, text: rep(17_000, (i) => `###### h${i}\n`) },
  { name: "md 17000 paragraphs", profile: markdownProfile, text: rep(17_000, () => "x\n\n") },
  { name: "md 8500 list items", profile: markdownProfile, text: rep(8_500, (i) => `- i${i}\n`) },
  { name: "md 8500 task items", profile: markdownProfile, text: rep(8_500, (i) => `- [x] i${i}\n`) },
  { name: "md 11500 headings with 2 styled runs and 5500 plain", profile: markdownProfile, text: rep(11_500, (i) => `###### **a** *${i % 10}*\n`) + rep(5_500, () => "# h\n") },
  { name: "md 10 paragraphs of 3900 styled runs", profile: markdownProfile, text: rep(10, () => `${rep(3_900, () => "**a**")}\n\n`) },
  { name: "md 17000 headings with one link each", profile: markdownProfile, text: rep(17_000, (i) => `###### [${i % 10}](u)\n`) },
  { name: "md 1 table of 100x100 cells", profile: markdownProfile, text: table(100, 100, () => "b") },
  { name: "md 1 table of 10000 cells with long text", profile: markdownProfile, text: table(100, 100, () => "x".repeat(20)) },
  { name: "md 4 tables of 100x98 cells", profile: markdownProfile, text: rep(4, () => table(100, 98, () => "b")) },
  { name: "md 16997 headings and 3 tables of 100x75 cells", profile: markdownProfile, text: rep(16_997, () => "# h\n") + rep(3, () => table(100, 75, () => "b")) },
  { name: "md 340 tables of 10x10 cells", profile: markdownProfile, text: rep(340, () => table(10, 10, () => "b")) },
  { name: "md 16990 headings and 2 tables of 100x100 cells", profile: markdownProfile, text: rep(16_990, () => "# h\n") + rep(2, () => table(100, 100, () => "b")) },
  { name: "md 16000 headings and 4 tables of 100x55 cells", profile: markdownProfile, text: rep(16_000, () => "# h\n") + rep(4, () => table(100, 55, () => "b")) },
  { name: "md 17000 code blocks and dividers", profile: markdownProfile, text: rep(8_500, () => "```js\nx\n```\n\n---\n\n") },
  { name: "md 16997 headings of 9 bytes and 3 tables of 100x75 cells with text", profile: markdownProfile, text: rep(16_997, () => "### hhhh\n") + rep(3, () => table(100, 75, () => "bbb")) },
  { name: "md 165 stacks of 100 nested quotes", profile: markdownProfile, text: rep(165, () => `${"> ".repeat(100)}q\n\n`) },
  { name: "md 24 stacks of 100 nested lists", profile: markdownProfile, text: rep(24, () => rep(100, (i) => `${"  ".repeat(i)}- x\n`) + "\n") },
  { name: "md 16999 headings with image references", profile: markdownProfile, text: atomHeadings },
  // The address is as long as the byte budget allows: the sum of the leaves stays just below `maxInlineBytes`.
  {
    name: "md 16996 headings with an image reference and 2 links of 2998 image references",
    profile: markdownProfile,
    text: `${rep(16_996, () => "# ![rrrr][]\n")}\n${link(2_998, 46)}${link(2_998, 46)}[rrrr]: u\n[r]: u\n`,
  },
  { name: "md 3000 notes", profile: markdownProfile, text: rep(3_000, () => "> [!NOTE]\n> x\n\n") },
  { name: "md 8000 paragraphs with a soft break", profile: markdownProfile, text: rep(8_000, () => "a\nb\n\n") },
  { name: "md 8000 list items with a soft break", profile: markdownProfile, text: rep(8_000, () => "- a\n  b\n") },
  { name: "md 200 footnote references with a label of 990 characters", profile: markdownProfile, text: `${rep(200, () => `[^${label}]`)}\n\n[^${label}]: x\n` },
  { name: "md 200 image references with a label of 990 characters", profile: markdownProfile, text: `${rep(200, () => `![a][${label}]`)}\n\n[${label}]: x\n` },
  { name: "md 1 table of 10 rows with a link and an image reference in each", profile: markdownProfile, text: `|a|b|\n|-|-|\n${rep(10, () => `|[x](${"p".repeat(2_000)})|![r][]|\n`)}\n[r]: u\n` },
  { name: "md 100 nested quotes and 16000 headings", profile: markdownProfile, text: `${"> ".repeat(100)}q\n\n${rep(16_000, () => "# h\n")}` },
];

const docsShapes: Shape[] = [
  { name: "docs 17000 empty paragraphs", profile: docsProfile, text: docsText(many(17_000, () => ({ type: "paragraph" }))) },
  { name: "docs 17000 coloured toggle headings", profile: docsProfile, text: docsText(many(17_000, () => ({ type: "heading", props: { level: 6, isToggleable: true, textColor: "red" }, content: [t("x")] }))) },
  { name: "docs 17000 checked list items", profile: docsProfile, text: docsText(many(17_000, () => ({ type: "checkListItem", props: { checked: true }, content: [t("x")] }))) },
  { name: "docs 17000 dividers", profile: docsProfile, text: docsText(many(17_000, () => ({ type: "divider" }))) },
  { name: "docs 17000 callouts", profile: docsProfile, text: docsText(many(17_000, () => ({ type: "callout", props: { backgroundColor: "yellow" }, content: [t("x")] }))) },
  { name: "docs 1000 math blocks", profile: docsProfile, text: docsText(many(1_000, () => ({ type: "mathBlock", content: [t("x")] }))) },
  { name: "docs 900 math blocks of 2000 characters", profile: docsProfile, text: docsText(many(900, () => ({ type: "mathBlock", content: [t("x".repeat(2_000))] }))) },
  { name: "docs 200 diagrams of 100 lines", profile: docsProfile, text: docsText(many(200, () => ({ type: "diagram", content: [t(`graph TD\n${Array.from({ length: 99 }, (_, i) => `N${i % 40} --> N${(i * 7 + 13) % 40}`).join("\n")}`)] }))) },
  { name: "docs 3 tables of 100x100 empty cells", profile: docsProfile, text: docsText(many(3, () => tableOf(100, 100, () => ({ type: "tableCell" })))) },
  { name: "docs 3 tables of 100x100 cells with text", profile: docsProfile, text: docsText(many(3, () => tableOf(100, 100, () => ({ type: "tableCell", content: [t("x")] })))) },
  { name: "docs 2 tables of 100x50 cells with every prop", profile: docsProfile, text: docsText(many(2, () => tableOf(100, 50, () => fullCell))) },
  { name: "docs 16997 empty paragraphs and 22000 empty table cells", profile: docsProfile, text: docsText([...many(16_997, () => ({ type: "paragraph" })), ...many(2, () => tableOf(100, 100, () => ({ type: "tableCell" }))), tableOf(10, 200, () => ({ type: "tableCell" }))]) },
  { name: "docs 10 paragraphs of 3999 inline elements", profile: docsProfile, text: docsText(many(10, () => ({ type: "paragraph", content: many(1_333, (i) => t("a", { bold: true, italic: i % 2 === 0 })).flatMap((run) => [run, t("b")]) }))) },
  { name: "docs 10 paragraphs of 250 formulas", profile: docsProfile, text: docsText(many(10, () => ({ type: "paragraph", content: many(250, () => ({ type: "math", content: "x" })) }))) },
  { name: "docs 1 link with an address of 4096 characters and 120 runs", profile: docsProfile, text: docsText([{ type: "paragraph", content: [{ type: "link", href: "h".repeat(4_096), content: many(120, (i) => t("a", i % 2 ? { bold: true } : undefined)) }] }]) },
  { name: "docs 5 links with an address of 100 characters and 990 runs", profile: docsProfile, text: docsText(many(5, () => ({ type: "paragraph", content: [{ type: "link", href: "h".repeat(100), content: many(990, (i) => t("a", i % 2 ? { bold: true } : undefined)) }] }))) },
  { name: "docs 170 stacks of 100 nested list items", profile: docsProfile, text: docsText(many(170, () => nestedList(99))) },
  { name: "docs 2 MiB of text in one paragraph", profile: docsProfile, text: docsText([{ type: "paragraph", content: [t("x".repeat(2_097_152 - 200))] }]) },
  { name: "docs 500 code blocks of 4000 characters", profile: docsProfile, text: docsText(many(500, () => ({ type: "codeBlock", props: { language: "typescript" }, content: [t("c".repeat(4_000))] }))) },
  { name: "docs 1000 images with every prop", profile: docsProfile, text: docsText(many(1_000, () => ({ type: "image", props: { url: `asset:${"a".repeat(32)}`, caption: "c", name: "n", previewWidth: 300, showPreview: false, textAlignment: "right", backgroundColor: "red" } }))) },
  { name: "docs 500 images with an address of 4096 characters", profile: docsProfile, text: docsText(many(500, () => ({ type: "image", props: { url: "u".repeat(4_096) } }))) },
];

interface Measure {
  name: string;
  fileBytes: number;
  accepted: boolean;
  seedBytes: number;
}

function measure(shape: Shape): Measure {
  const bytes = new TextEncoder().encode(shape.text);
  const result = shape.profile.parse(bytes);
  if (!result.ok) return { name: shape.name, fileBytes: bytes.length, accepted: false, seedBytes: 0 };
  const doc = new Y.Doc();
  seedDocument(shape.profile, doc, result);
  return { name: shape.name, fileBytes: bytes.length, accepted: true, seedBytes: Y.encodeStateAsUpdate(doc).length };
}

test("the largest accepted file seeds below the frame limit", { timeout: 600_000 }, () => {
  const rows = [...shapes, ...docsShapes].map(measure);
  process.stdout.write(`${["generator | file bytes | accepted | seed bytes", ...rows.map((r) => `${r.name} | ${r.fileBytes} | ${r.accepted} | ${r.seedBytes}`)].join("\n")}\n`);
  const accepted = rows.filter((r) => r.accepted);
  expect(accepted.length).toBeGreaterThanOrEqual(shapes.length + docsShapes.length - 4);
  const largest = Math.max(...accepted.map((r) => r.seedBytes));
  // The margin of 25 % covers shapes that no generator here builds.
  expect(largest).toBeLessThanOrEqual(DEFAULT_MAX_UPDATE_BYTES * 0.75);
});

test("a docs file whose runs copy a long address is refused by the parse", () => {
  const link = (href: number, runs: number) => docsText([{ type: "paragraph", content: [{ type: "link", href: "h".repeat(href), content: many(runs, (i) => t("a", i % 2 ? { bold: true } : undefined)) }] }]);
  for (const text of [link(4_096, 3_999), link(4_096, 130), link(1_000, 600)]) {
    const result = docsProfile.parse(new TextEncoder().encode(text));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toMatch(/^The links and inline elements of the document repeat more than \d+ bytes of data\.$/);
  }
});

// Each file here is small, and the copies of one value in the leaves of a link or a wrapper would make a seed of more than 15 MiB.
const copies: Shape[] = [
  { name: "one link with 3990 image references and an address of 200000 bytes", profile: markdownProfile, text: `${link(3_990, 200_000).trimEnd()}\n\n[r]: u\n` },
  { name: "one link with 100 image references and an address of 20000 bytes", profile: markdownProfile, text: `${link(100, 20_000)}[r]: u\n` },
  { name: "one link with 1990 pairs of bold and italic runs and an address of 20000 bytes", profile: markdownProfile, text: `[${rep(1_990, () => "**a** *a* ")}](${"p".repeat(20_000)})\n` },
  { name: "one link with 1990 pairs of code and plain runs and a title of 20000 bytes", profile: markdownProfile, text: `[${rep(1_990, () => "`a` b ")}](u "${"t".repeat(20_000)}")\n` },
  { name: "one link with 1990 image references and a link reference label of 990 characters", profile: markdownProfile, text: `[${"![r][]".repeat(1_990)}][${label}]\n\n[${label}]: u\n[r]: u\n` },
  { name: "1000 image references in 1000 nested emphases", profile: markdownProfile, text: `${"*a ".repeat(1_000)}${"![r][]".repeat(1_000)}${" a*".repeat(1_000)}\n\n[r]: u\n` },
  { name: "1000 nested emphases in a link with an address of 10000 bytes", profile: markdownProfile, text: `[${rep(1_000, () => "*a **b ~~c~~***")}](${"p".repeat(10_000)})\n` },
];

test("a small file whose leaves copy a long value is refused by the parse, before any block exists", { timeout: 120_000 }, () => {
  for (const shape of copies) {
    const result = shape.profile.parse(new TextEncoder().encode(shape.text));
    expect(result.ok, shape.name).toBe(false);
    if (!result.ok) {
      expect(result.error.code, shape.name).toBe("too-complex");
      expect(result.error.message, shape.name).toMatch(/^The links and inline elements of the document repeat more than \d+ bytes of data\.$/);
    }
  }
});
