import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { all, block, cell, documentText, fakeResources, firstOutOfOrder, kids, para, runExport, sourceTexts, table, text, unzip, xmlOf } from "./docxSupport";
import { validateDocx } from "./docxValidate";

// These tests need LibreOffice and poppler. They run only with BN_OFFICE=1. BN_OFFICE_OUT names a file that receives one table row for each document.
// BN_OFFICE_KEEP names a folder that keeps the DOCX, the PDF, and the round trip file of each document.
const enabled = process.env["BN_OFFICE"] === "1";
const OUT = process.env["BN_OFFICE_OUT"];
const KEEP = process.env["BN_OFFICE_KEEP"];
const SOFFICE = "/usr/bin/soffice";
const LIMIT_MS = 120_000;

const work = enabled ? mkdtempSync(join(tmpdir(), "docx-office-")) : "";
const profile = `-env:UserInstallation=file://${work}/profile`;
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

function convert(input: string, outDir: string, filter: string): { ok: boolean; message: string } {
  mkdirSync(outDir, { recursive: true });
  const result = spawnSync(SOFFICE, ["--headless", profile, "--convert-to", filter, "--outdir", outDir, input], { timeout: LIMIT_MS, encoding: "utf8" });
  return { ok: result.status === 0, message: `${result.status} ${result.signal ?? ""} ${result.stderr ?? ""}` };
}

interface Counts {
  headings: number;
  listParagraphs: number;
  colspans: number;
  vmerges: number;
  images: number;
  formulas: number;
}

function counts(files: Record<string, Uint8Array>): Counts {
  const doc = xmlOf(files, "word/document.xml");
  const styles = xmlOf(files, "word/styles.xml");
  const headingIds = new Set(
    all(styles, "w:style")
      .filter((s) => /^heading ?\d$/i.test(kids(s, "w:name")[0]?.getAttribute("w:val") ?? "") || /^Heading\d$/.test(s.getAttribute("w:styleId") ?? ""))
      .map((s) => s.getAttribute("w:styleId")),
  );
  return {
    headings: all(doc, "w:pStyle").filter((s) => headingIds.has(s.getAttribute("w:val"))).length,
    listParagraphs: all(doc, "w:numPr").length,
    colspans: all(doc, "w:gridSpan").length,
    vmerges: all(doc, "w:vMerge").length,
    images: all(doc, "w:drawing").length + all(doc, "w:pict").length,
    formulas: all(doc, "m:oMath").length,
  };
}

const rows: string[] = [];
const mark = (ok: boolean) => (ok ? "yes" : "NO");

async function check(name: string, blocks: unknown[]) {
  const resources = fakeResources();
  const { bytes, files, document } = await runExport(blocks, resources);
  expect(validateDocx(files)).toEqual([]);
  const dir = join(work, name.replace(/[^\w.-]/g, "_"));
  mkdirSync(dir, { recursive: true });
  const docx = join(dir, "in.docx");
  writeFileSync(docx, bytes);

  const pdfRun = convert(docx, dir, "pdf");
  const pdf = join(dir, "in.pdf");
  const opens = pdfRun.ok && readdirSync(dir).includes("in.pdf") && readFileSync(pdf).length > 1000;
  let textOk = false;
  if (opens) {
    const out = spawnSync("pdftotext", ["-layout", pdf, "-"], { encoding: "utf8", timeout: 60_000 });
    // The sandbox has no font for emoji and astral characters, so pdftotext cannot return them.
    // A font can draw an emoji or an astral character with a different code point sequence, so both sides drop them. The same holds for right-to-left text, which pdftotext gives in visual order.
    const drop = (t: string) => t.replace(/\p{Extended_Pictographic}|[\u{10000}-\u{10FFFF}]|\u200D|[\uFE0F\u202A-\u202E\u200B-\u200C\u200E\u200F\u2060\uFEFF\u0590-\u08FF]/gu, "");
    const needles = sourceTexts(blocks).map(drop);
    textOk = firstOutOfOrder(drop(out.stdout), needles) === null;
    if (!textOk) console.log(`${name}: not found in order: ${firstOutOfOrder(drop(out.stdout), needles)}`);
  }

  if (KEEP) {
    mkdirSync(KEEP, { recursive: true });
    const base = name.replace(/[^\w.-]/g, "_");
    writeFileSync(join(KEEP, `${base}.docx`), bytes);
    if (opens) writeFileSync(join(KEEP, `${base}.pdf`), readFileSync(pdf));
  }
  const roundDir = join(dir, "round");
  const roundRun = convert(docx, roundDir, 'docx:MS Word 2007 XML');
  let kept = false;
  let detail = "";
  if (roundRun.ok && readdirSync(roundDir).includes("in.docx")) {
    const before = counts(files);
    const afterBytes = readFileSync(join(roundDir, "in.docx"));
    const after = counts(unzip(new Uint8Array(afterBytes)));
    const lost = (Object.keys(before) as Array<keyof Counts>).filter((key) => (before[key] > 0 ? after[key] === 0 : false));
    kept = lost.length === 0;
    detail = lost.length ? `lost: ${lost.join(", ")}` : "";
    if (KEEP) writeFileSync(join(KEEP, `${name.replace(/[^\w.-]/g, "_")}.round.docx`), afterBytes);
    if (before.images > 0) expect(after.images).toBe(before.images);
    if (before.headings > 0) expect(after.headings).toBe(before.headings);
    if (before.formulas > 0) expect(after.formulas).toBeGreaterThan(0);
  }
  const line = `| ${name} | ${mark(opens)} | ${mark(textOk)} | ${mark(kept)} ${detail} |`;
  rows.push(line);
  if (OUT) appendFileSync(OUT, line + "\n");
  expect(opens, `${name} opens in LibreOffice: ${pdfRun.message}`).toBe(true);
  expect(textOk, `${name} text complete`).toBe(true);
  expect(kept, `${name} structure kept: ${detail}`).toBe(true);
  expect(documentText(document)).toBeDefined();
}

const item = (type: string, value: string, props?: Record<string, unknown>, children?: unknown[]) => block(type, [text(value)], props, children);

const RULE_DOCS: Array<[string, unknown[]]> = [
  ["rule-headings-styles", [1, 2, 3, 4, 5, 6].map((level) => block("heading", [text(`Heading ${level}`)], { level })).concat([block("paragraph", [text("plain "), text("bold", { bold: true }), text(" "), text("italic", { italic: true }), text(" "), text("under", { underline: true }), text(" "), text("strike", { strike: true }), text(" "), text("code", { code: true }), text(" "), text("red", { textColor: "red", backgroundColor: "yellow" })])])],
  ["rule-lists", [item("bulletListItem", "b1", undefined, [item("bulletListItem", "b2", undefined, [item("bulletListItem", "b3")])]), item("numberedListItem", "n1"), item("numberedListItem", "n2", undefined, [item("numberedListItem", "n2a")]), para("break"), item("numberedListItem", "start five", { start: 5 }), item("numberedListItem", "six"), item("checkListItem", "todo"), item("checkListItem", "done", { checked: true }), item("toggleListItem", "toggle", undefined, [para("child paragraph")])]],
  ["rule-code-quote-callout", [block("codeBlock", "function f() {\n  return 1;\n}\n\nf();", { language: "js" }), block("quote", [text("A quote")]), block("callout", [text("A callout text")], { emoji: "⚠️", backgroundColor: "yellow" }), block("divider"), para("after the rule"), block("pageBreak"), para("on the next page")]],
  ["rule-table-merges", [table([[cell("A", { backgroundColor: "gray" }), cell("B"), cell("C")], [cell("wide", { colspan: 2 }), cell("tall", { rowspan: 2 })], [cell("x"), cell("y", { textAlignment: "right", textColor: "red" })]], { headerRows: 1, columnWidths: [100, 150, 200] })]],
  ["rule-images", [block("image", undefined, { url: "asset:png", name: "a.png", caption: "A PNG", textAlignment: "center", previewWidth: 200 }), block("image", undefined, { url: "asset:jpg", name: "b.jpg" }), block("image", undefined, { url: "asset:gif", name: "c.gif", caption: "A GIF" }), block("image", undefined, { url: "asset:missing", name: "gone.png" }), block("diagram", "graph TD; A-->B")]],
  ["rule-formulas", [block("paragraph", [text("Inline "), { type: "math", content: "\\frac{a}{b}+\\sqrt{x}" }, text(" here.")]), block("mathBlock", "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}"), block("mathBlock", "\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}"), block("mathBlock", "\\int_0^1 x\\,dx"), block("mathBlock", "\\begin{cases} a & x>0 \\\\ b & \\text{else} \\end{cases}")]],
];

describe.skipIf(!enabled)("LibreOffice", () => {
  for (const [name, blocks] of RULE_DOCS) {
    it(`opens ${name}`, async () => check(name, blocks), 300_000);
  }

  const dir = join(__dirname, "../corpus/docs-features");
  for (const file of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    it(`opens the sample ${file}`, async () => {
      const blocks = (JSON.parse(readFileSync(join(dir, file), "utf8")) as { blocks: unknown[] }).blocks;
      await check(file, blocks);
    }, 300_000);
  }
});
