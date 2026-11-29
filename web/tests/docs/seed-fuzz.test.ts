// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { installDomPolyfills } from "../markdown/support/dom";
import { BLOCKS, COLOURS, type PropRule } from "../../src/profiles/docs/shape";
import { bytesOf, documentText } from "./support/profile";
import { sound, throughProduct } from "./support/product";

installDomPolyfills();

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % 1_000_000) / 1_000_000;
  };
}

type Next = () => number;
const pick = <T>(next: Next, list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
const chance = (next: Next, p: number): boolean => next() < p;
const int = (next: Next, low: number, high: number): number => low + Math.floor(next() * (high - low + 1));

const WORDS = ["a", "bc", "Hello", "x y", "é", "line\nbreak", "  pad  "];

function runs(next: Next, allowMath: boolean): unknown[] {
  const out: unknown[] = [];
  for (let i = int(next, 0, 4); i > 0; i--) {
    const kind = next();
    if (kind < 0.6) {
      const styles: Record<string, unknown> = {};
      if (chance(next, 0.3)) styles["bold"] = true;
      if (chance(next, 0.2)) styles["italic"] = true;
      if (chance(next, 0.15)) styles["textColor"] = pick(next, COLOURS);
      out.push({ type: "text", text: pick(next, WORDS), ...(Object.keys(styles).length > 0 ? { styles } : {}) });
    } else if (kind < 0.8) out.push({ type: "link", href: pick(next, ["https://a.example", "mailto:a@b.c", "x"]), content: [{ type: "text", text: pick(next, WORDS) }] });
    else if (allowMath) out.push({ type: "math", content: pick(next, ["x^2", "\\frac{a}{b}", "{", "", "a_{i}"]) });
  }
  return out;
}

function propsOf(next: Next, rules: Readonly<Record<string, PropRule>>): Record<string, unknown> | undefined {
  const props: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(rules)) {
    if (!chance(next, 0.3)) continue;
    if (rule.kind === "enum") props[name] = pick(next, rule.values);
    else if (rule.kind === "boolean") props[name] = chance(next, 0.5);
    else if (rule.kind === "number") props[name] = rule.integer ? int(next, rule.min, Math.min(rule.max, 9)) : int(next, 1, 400);
    else props[name] = pick(next, ["", "a", "asset:00000000000000000000000000000000", "💡", "ts"]).slice(0, rule.max);
  }
  return Object.keys(props).length > 0 ? props : undefined;
}

/** A table grid that tiles, most of the time. A few tables get an empty row, a ragged row, or a header flag that does not fit. */
function table(next: Next): unknown {
  const width = int(next, 1, 4);
  const height = int(next, 1, 4);
  const taken: number[][] = Array.from({ length: height }, () => Array<number>(width).fill(0));
  const rows: { cells: unknown[] }[] = [];
  for (let r = 0; r < height; r++) {
    const cells: unknown[] = [];
    for (let c = 0; c < width; c++) {
      if (taken[r]![c]) continue;
      let colspan = 1;
      while (chance(next, 0.25) && c + colspan < width && !taken[r]![c + colspan]) colspan++;
      let rowspan = 1;
      while (chance(next, 0.25) && r + rowspan < height) rowspan++;
      for (let rr = r; rr < r + rowspan; rr++) for (let cc = c; cc < c + colspan; cc++) taken[rr]![cc] = 1;
      const props: Record<string, unknown> = {};
      if (colspan > 1) props["colspan"] = colspan;
      if (rowspan > 1) props["rowspan"] = rowspan;
      if (chance(next, 0.2)) props["backgroundColor"] = pick(next, COLOURS);
      cells.push({ type: "tableCell", content: runs(next, true), ...(Object.keys(props).length > 0 ? { props } : {}) });
      c += colspan - 1;
    }
    rows.push({ cells });
  }
  if (chance(next, 0.08)) rows[int(next, 0, rows.length - 1)]!.cells = [];
  if (chance(next, 0.05)) rows.push({ cells: [] });
  const content: Record<string, unknown> = { type: "tableContent", rows };
  if (chance(next, 0.5)) content["headerRows"] = int(next, 0, height + (chance(next, 0.1) ? 1 : 0));
  if (chance(next, 0.5)) content["headerCols"] = int(next, 0, width + (chance(next, 0.1) ? 1 : 0));
  if (chance(next, 0.3)) content["columnWidths"] = Array.from({ length: width }, () => (chance(next, 0.5) ? int(next, 50, 300) : null));
  return content;
}

function block(next: Next, depth: number): unknown {
  const type = pick(next, Object.keys(BLOCKS));
  const shape = BLOCKS[type]!;
  const out: Record<string, unknown> = { type };
  const props = propsOf(next, shape.props);
  if (props) out["props"] = props;
  if (shape.content === "inline") out["content"] = runs(next, true);
  else if (shape.content === "plain") out["content"] = type === "mathBlock" ? [{ type: "text", text: "x^2" }] : [{ type: "text", text: pick(next, ["graph TD\nA-->B", "code", ""]) }];
  else if (shape.content === "table") out["content"] = table(next);
  if (depth < 3 && chance(next, 0.25)) out["children"] = Array.from({ length: int(next, 1, 2) }, () => block(next, depth + 1));
  return out;
}

describe("random documents built from the shape", () => {
  it("send each accepted document through the seed, the read back, and a bound editor with no throw, no local update, and equal blocks", { timeout: 300_000 }, async () => {
    let accepted = 0;
    let withTable = 0;
    let withSpan = 0;
    let refused = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed);
      const blocks = Array.from({ length: int(next, 1, 4) }, () => block(next, 0));
      const text = documentText(blocks);
      const outcome = await throughProduct(bytesOf(text));
      if (outcome.parse === "refused") {
        refused++;
        continue;
      }
      accepted++;
      if (text.includes('"tableContent"')) withTable++;
      if (text.includes('"rowspan"') || text.includes('"colspan"')) withSpan++;
      expect(sound(outcome), `seed ${seed}: ${JSON.stringify(outcome)}\n${text}`).toBe(true);
    }
    expect(accepted, "accepted documents").toBeGreaterThan(150);
    expect(withTable, "accepted documents with a table").toBeGreaterThan(20);
    expect(withSpan, "accepted documents with a merged cell").toBeGreaterThan(10);
    expect(refused, "refused documents").toBeGreaterThan(5);
  });

  it("can fail: a bound editor that holds other blocks than the parse is not sound", () => {
    expect(sound({ parse: "ok", seedError: undefined, bindError: undefined, localUpdates: 0, yjsEqual: true, liveEqual: false })).toBe(false);
    expect(sound({ parse: "ok", seedError: "RangeError", localUpdates: 0 })).toBe(false);
    expect(sound({ parse: "ok", localUpdates: 1, yjsEqual: true, liveEqual: true })).toBe(false);
  });
});
