import { describe, expect, it } from "vitest";
import { block, fakeResources, firstOutOfOrder, documentText, runExport, sourceTexts, text } from "./docxSupport";
import { validateDocx } from "./docxValidate";

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!,
    chance: (p: number) => next() < p,
  };
}

type Rng = ReturnType<typeof rng>;

const COLOURS = ["default", "gray", "brown", "red", "orange", "yellow", "green", "blue", "purple", "pink"];
const ALIGN = ["left", "center", "right", "justify"];
const WORDS = ["alpha", "beta", "x", "Zeta", "über", "日本", "a b", "  lead", "trail  ", "tab\there", "line\nbreak", "<&>"];
const FORMULAS = ["x^2", "\\frac{a}{b}", "\\sum_{i=1}^{n} i", "\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}", "\\badmacro", "\\sqrt[3]{x}"];
const HREFS = ["https://example.org", "mailto:a@b.c", "javascript:x", "asset:abc"];

function inline(r: Rng): unknown[] {
  const out: unknown[] = [];
  for (let i = 0, n = r.int(4); i < n; i++) {
    const kind = r.int(10);
    if (kind === 0) out.push({ type: "math", content: r.pick(FORMULAS) });
    else if (kind === 1) out.push({ type: "link", href: r.pick(HREFS), content: [text(r.pick(WORDS), r.chance(0.5) ? { bold: true } : undefined)] });
    else {
      const styles: Record<string, unknown> = {};
      for (const key of ["bold", "italic", "underline", "strike", "code"]) if (r.chance(0.2)) styles[key] = true;
      if (r.chance(0.2)) styles["textColor"] = r.pick(COLOURS);
      if (r.chance(0.2)) styles["backgroundColor"] = r.pick(COLOURS);
      out.push(text(r.pick(WORDS), Object.keys(styles).length ? styles : undefined));
    }
  }
  return out;
}

function props(r: Rng, extra: Record<string, unknown> = {}): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = { ...extra };
  if (r.chance(0.2)) out["backgroundColor"] = r.pick(COLOURS);
  if (r.chance(0.2)) out["textColor"] = r.pick(COLOURS);
  if (r.chance(0.2)) out["textAlignment"] = r.pick(ALIGN);
  return Object.keys(out).length ? out : undefined;
}

function tableBlock(r: Rng) {
  const width = 1 + r.int(5);
  const height = 1 + r.int(5);
  const used: number[] = Array.from({ length: width }, () => 0);
  const rows: unknown[] = [];
  for (let y = 0; y < height; y++) {
    const cells: unknown[] = [];
    for (let x = 0; x < width; ) {
      if (used[x]! > 0) {
        x++;
        continue;
      }
      let colspan = 1;
      while (x + colspan < width && used[x + colspan] === 0 && colspan < 3 && r.chance(0.3)) colspan++;
      const rowspan = r.chance(0.25) ? 1 + r.int(height - y) : 1;
      const cp: Record<string, unknown> = {};
      if (colspan > 1) cp["colspan"] = colspan;
      if (rowspan > 1) cp["rowspan"] = rowspan;
      if (r.chance(0.2)) cp["backgroundColor"] = r.pick(COLOURS);
      if (r.chance(0.2)) cp["textAlignment"] = r.pick(ALIGN);
      cells.push({ type: "tableCell", content: inline(r), ...(Object.keys(cp).length ? { props: cp } : {}) });
      for (let c = x; c < x + colspan; c++) used[c] = rowspan;
      x += colspan;
    }
    for (let c = 0; c < width; c++) if (used[c]! > 0) used[c]!--;
    rows.push({ cells });
  }
  // A rowspan may leave a row with no own cells. Such a table is not valid for the schema, so the first row is made plain.
  const valid = (rows as Array<{ cells: unknown[] }>).every((row) => row.cells.length > 0);
  const content = {
    type: "tableContent",
    ...(r.chance(0.4) ? { columnWidths: Array.from({ length: width }, () => (r.chance(0.2) ? null : 40 + r.int(400))) } : {}),
    ...(r.chance(0.5) ? { headerRows: 1 } : {}),
    rows: valid ? rows : [{ cells: Array.from({ length: width }, () => ({ type: "tableCell", content: [text("c")] })) }],
  };
  return block("table", content, r.chance(0.2) ? { textColor: r.pick(COLOURS) } : undefined);
}

function randomBlock(r: Rng, depth: number): unknown {
  const kind = r.int(18);
  const children = depth < 6 && r.chance(0.3) ? Array.from({ length: 1 + r.int(3) }, () => randomBlock(r, depth + 1)) : undefined;
  switch (kind) {
    case 0:
      return block("paragraph", inline(r), props(r), children);
    case 1:
      return block("heading", inline(r), props(r, { level: 1 + r.int(6) }), children);
    case 2:
      return block("bulletListItem", inline(r), props(r), children);
    case 3:
      return block("numberedListItem", inline(r), props(r, r.chance(0.3) ? { start: r.int(20) } : {}), children);
    case 4:
      return block("checkListItem", inline(r), props(r, { checked: r.chance(0.5) }), children);
    case 5:
      return block("toggleListItem", inline(r), props(r), children);
    case 6:
      return block("quote", inline(r), props(r), children);
    case 7:
      return block("codeBlock", r.pick(["", "a\nb", "x = 1\n\tindent\n", "line"]), { language: "ts" }, children);
    case 8:
      return block("divider", undefined, undefined, children);
    case 9:
      return block("pageBreak", undefined, undefined, children);
    case 10:
      return tableBlock(r);
    case 11:
      return block("image", undefined, { url: r.pick(["asset:png", "asset:jpg", "asset:gif", "asset:webp", "asset:missing"]), name: "n", caption: r.chance(0.5) ? "cap" : "", ...(r.chance(0.5) ? { previewWidth: 10 + r.int(900) } : {}), textAlignment: r.pick(ALIGN) }, children);
    case 12:
      return block("callout", inline(r), props(r, { emoji: r.pick(["💡", "⚠️", "✅"]) }), children);
    case 13:
      return block("mathBlock", r.pick(FORMULAS), undefined, children);
    case 14:
      return block("diagram", r.pick(["graph TD; A-->B", "pie\n\"a\": 1"]), undefined, children);
    default:
      return block("paragraph", inline(r), props(r), children);
  }
}

describe("random documents", () => {
  for (let seed = 1; seed <= 60; seed++) {
    it(`exports seed ${seed} and passes the Word checks`, async () => {
      const r = rng(seed * 7919);
      const blocks = Array.from({ length: 1 + r.int(12) }, () => randomBlock(r, 0));
      const resources = fakeResources({ noDiagram: seed % 5 === 0 });
      const out = await runExport(blocks, resources, seed % 2 ? "en" : "fr");
      expect(validateDocx(out.files)).toEqual([]);
      expect(firstOutOfOrder(documentText(out.document), sourceTexts(blocks).filter((t) => !t.includes("tab\there")))).toBeNull();
    });
  }

  it("exports a nest of depth 6 in each list kind", async () => {
    const kinds = ["bulletListItem", "numberedListItem", "checkListItem", "toggleListItem", "quote", "paragraph"];
    let tree: unknown = block("paragraph", [text("leaf")]);
    for (let i = 0; i < 6; i++) tree = block(kinds[i % kinds.length]!, [text(`n${i}`)], undefined, [tree]);
    const out = await runExport([tree]);
    expect(validateDocx(out.files)).toEqual([]);
  });
});
