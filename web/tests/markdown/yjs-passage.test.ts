// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { ProfileBlock } from "../../src/profiles";
import { readFeatureCorpus, readRealCorpus, realCorpusHint } from "./support/corpus";
import { profile, viaYjs } from "./support/pipeline";

type Json = unknown;
type Rec = Record<string, Json>;

const isRec = (v: Json): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** Adjacent text runs with the same styles are one run in Yjs. */
function mergeRuns(items: Json[]): Json[] {
  const out: Json[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (isRec(item) && item["type"] === "text" && isRec(last) && last["type"] === "text" && JSON.stringify(last["styles"] ?? {}) === JSON.stringify(item["styles"] ?? {})) {
      out[out.length - 1] = { ...last, text: String(last["text"]) + String(item["text"]) };
    } else out.push(item);
  }
  return out;
}

const inlineList = (content: Json): Json[] => (typeof content === "string" ? (content ? [{ type: "text", text: content, styles: {} }] : []) : Array.isArray(content) ? content : []);

/** Every field that `expected` sets must be in `actual` with the same value. */
function subset(expected: Json, actual: Json, path: string, diffs: string[]): void {
  if (expected === undefined) return;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      diffs.push(`${path}: array length ${Array.isArray(actual) ? actual.length : "none"}, expected ${expected.length}`);
      return;
    }
    expected.forEach((item, i) => subset(item, actual[i], `${path}[${i}]`, diffs));
    return;
  }
  if (isRec(expected)) {
    if (!isRec(actual)) {
      diffs.push(`${path}: expected an object`);
      return;
    }
    for (const [key, value] of Object.entries(expected)) {
      if (key === "id" || key === "content" || key === "children") continue;
      if (key === "styles") {
        const styles = (v: Json) => Object.fromEntries(Object.entries(isRec(v) ? v : {}).filter(([, s]) => s !== false && s !== undefined));
        if (JSON.stringify(sorted(styles(value))) !== JSON.stringify(sorted(styles(actual[key])))) diffs.push(`${path}.styles: ${JSON.stringify(actual[key])} != ${JSON.stringify(value)}`);
        continue;
      }
      subset(value, actual[key], `${path}.${key}`, diffs);
    }
    return;
  }
  if (expected !== actual) diffs.push(`${path}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
}

const sorted = (o: Rec): Rec => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

function compareInline(expected: Json[], actual: Json[], path: string, diffs: string[]): void {
  const a = mergeRuns(expected);
  const b = mergeRuns(actual);
  if (a.length !== b.length) {
    diffs.push(`${path}: ${b.length} inline items, expected ${a.length}`);
    return;
  }
  a.forEach((item, i) => {
    const there = b[i];
    const where = `${path}[${i}]`;
    if (!isRec(item) || !isRec(there)) return subset(item, there, where, diffs);
    if (item["type"] !== there["type"]) return void diffs.push(`${where}: type ${String(there["type"])} != ${String(item["type"])}`);
    subset(item, there, where, diffs);
    if (item["type"] === "link" || item["type"] === "linkReference") compareInline(inlineList(item["content"]), inlineList(there["content"]), `${where}.content`, diffs);
  });
}

function compareContent(expected: Json, actual: Json, path: string, diffs: string[]): void {
  if (isRec(expected) && expected["type"] === "tableContent") {
    if (!isRec(actual) || actual["type"] !== "tableContent") return void diffs.push(`${path}: table content lost`);
    subset(expected["headerRows"], actual["headerRows"], `${path}.headerRows`, diffs);
    const rowsA = (expected["rows"] ?? []) as Rec[];
    const rowsB = (actual["rows"] ?? []) as Rec[];
    if (rowsA.length !== rowsB.length) return void diffs.push(`${path}: ${rowsB.length} rows, expected ${rowsA.length}`);
    rowsA.forEach((row, r) => {
      const cellsA = (row["cells"] ?? []) as Json[];
      const cellsB = (rowsB[r]?.["cells"] ?? []) as Json[];
      if (cellsA.length !== cellsB.length) return void diffs.push(`${path}.rows[${r}]: ${cellsB.length} cells, expected ${cellsA.length}`);
      cellsA.forEach((cell, c) => {
        const where = `${path}.rows[${r}].cells[${c}]`;
        const other = cellsB[c];
        if (isRec(cell) && cell["type"] === "tableCell") {
          if (!isRec(other)) return void diffs.push(`${where}: cell lost`);
          subset(cell["props"], other["props"], `${where}.props`, diffs);
          compareInline(inlineList(cell["content"]), inlineList(other["content"]), `${where}.content`, diffs);
        } else compareInline(inlineList(cell), inlineList(other), where, diffs);
      });
    });
    return;
  }
  compareInline(inlineList(expected), inlineList(actual), path, diffs);
}

function compareBlocks(expected: readonly Json[], actual: readonly Json[], path: string, diffs: string[]): void {
  if (expected.length !== actual.length) return void diffs.push(`${path}: ${actual.length} blocks, expected ${expected.length}`);
  expected.forEach((block, i) => {
    const there = actual[i];
    const where = `${path}[${i}]`;
    if (!isRec(block) || !isRec(there)) return void diffs.push(`${where}: not a block`);
    if (block["type"] !== there["type"]) return void diffs.push(`${where}: type ${String(there["type"])} != ${String(block["type"])}`);
    subset(block["props"], there["props"], `${where}(${String(block["type"])}).props`, diffs);
    compareContent(block["content"], there["content"], `${where}(${String(block["type"])}).content`, diffs);
    compareBlocks((block["children"] ?? []) as Json[], (there["children"] ?? []) as Json[], `${where}.children`, diffs);
  });
}

function parsed(text: string): ProfileBlock[] {
  const result = profile.parse(new TextEncoder().encode(text));
  if (!result.ok) throw new Error(result.error.message);
  return result.blocks;
}

function check(files: { name: string; text: string }[]): { diffs: string[]; unstable: string[] } {
  const diffs: string[] = [];
  const unstable: string[] = [];
  for (const { name, text } of files) {
    const blocks = parsed(text);
    const first = viaYjs(blocks);
    const found: string[] = [];
    compareBlocks(blocks, first, "blocks", found);
    if (found.length) diffs.push(`${name}: ${found.slice(0, 3).join("; ")}`);
    if (JSON.stringify(viaYjs(first)) !== JSON.stringify(first)) unstable.push(name);
  }
  return { diffs, unstable };
}

describe("comparison helper", () => {
  const text = (value: string, styles: Rec = {}) => ({ type: "text", text: value, styles });

  it("finds a changed prop, text, style, and child", () => {
    const base = { type: "heading", props: { level: 2 }, content: [text("a", { bold: true })], children: [{ type: "paragraph", content: [text("c")] }] };
    const run = (change: (b: Rec) => Rec) => {
      const diffs: string[] = [];
      compareBlocks([base], [change(JSON.parse(JSON.stringify(base)) as Rec)], "b", diffs);
      return diffs;
    };
    expect(run((b) => ({ ...b, props: { level: 3 } }))).not.toEqual([]);
    expect(run((b) => ({ ...b, content: [text("b", { bold: true })] }))).not.toEqual([]);
    expect(run((b) => ({ ...b, content: [text("a")] }))).not.toEqual([]);
    expect(run((b) => ({ ...b, children: [] }))).not.toEqual([]);
  });
});

describe("Yjs passage", () => {
  it("keeps every block of every feature file", { timeout: 300_000 }, () => {
    const { diffs, unstable } = check(readFeatureCorpus());
    expect(diffs).toEqual([]);
    expect(unstable).toEqual([]);
  });

  const real = readRealCorpus();
  if (!real) process.stdout.write(`yjs passage of the foreign corpus skipped. ${realCorpusHint}\n`);
  it.skipIf(!real)("keeps every block of every foreign file", { timeout: 600_000 }, () => {
    const { diffs, unstable } = check(real ?? []);
    expect(diffs).toEqual([]);
    expect(unstable).toEqual([]);
  });
});
