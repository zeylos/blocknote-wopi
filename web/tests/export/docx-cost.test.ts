import { appendFileSync } from "node:fs";
import { Packer } from "docx";
import { describe, expect, it, vi } from "vitest";
import { exportDocx } from "../../src/export/docx";
import { block, cell, fakeResources, makePng, para, table, text, unzip } from "./docxSupport";
import { validateDocx } from "./docxValidate";

// The numbers of the cost of an export. The test runs only with BN_DOCX_COST=1, and it appends its lines to the file in BN_DOCX_COST_OUT.
const enabled = process.env["BN_DOCX_COST"] === "1";
const OUT = process.env["BN_DOCX_COST_OUT"];

async function measure(name: string, blocks: unknown[], resources = fakeResources()) {
  if (globalThis.gc) globalThis.gc();
  const before = process.memoryUsage();
  let peak = before.heapUsed + before.external;
  const sampler = setInterval(() => {
    const m = process.memoryUsage();
    peak = Math.max(peak, m.heapUsed + m.external);
  }, 20);
  let lastTick = performance.now();
  let maxLag = 0;
  const lag = setInterval(() => {
    const now = performance.now();
    maxLag = Math.max(maxLag, now - lastTick - 5);
    lastTick = now;
  }, 5);
  let packMs = 0;
  let packLag = 0;
  const pack = Packer.pack.bind(Packer);
  const spy = vi.spyOn(Packer, "pack").mockImplementation(async (...args: Parameters<typeof Packer.pack>) => {
    const t0 = performance.now();
    const lagBefore = maxLag;
    maxLag = 0;
    const result = await (pack as (...a: unknown[]) => Promise<never>)(...args);
    packMs = performance.now() - t0;
    // The timer of the monitor can only run after the pack call gives the thread back.
    await new Promise((resolve) => setTimeout(resolve, 12));
    packLag = maxLag;
    maxLag = Math.max(maxLag, lagBefore);
    return result;
  });
  const t0 = performance.now();
  const bytes = await exportDocx(blocks, resources, { title: "Cost", language: "en" });
  const total = performance.now() - t0;
  spy.mockRestore();
  clearInterval(sampler);
  clearInterval(lag);
  const line = `${name}: total ${Math.round(total)} ms, pack ${Math.round(packMs)} ms (longest stall in pack ${Math.round(packLag)} ms), longest stall overall ${Math.round(maxLag)} ms, peak memory +${Math.round((peak - before.heapUsed - before.external) / 1048576)} MiB, result ${Math.round(bytes.length / 1024)} KiB`;
  if (OUT) appendFileSync(OUT, line + "\n");
  return { bytes, files: unzip(bytes) };
}

describe.skipIf(!enabled)("cost", () => {
  it("17000 paragraphs", async () => {
    const blocks = Array.from({ length: 17_000 }, (_, i) => para(`Paragraph number ${i} with some words in it.`));
    const out = await measure("17000 paragraphs", blocks);
    expect(validateDocx(out.files)).toEqual([]);
  }, 300_000);

  it("a table of 10000 cells", async () => {
    const rows = Array.from({ length: 100 }, (_, r) => Array.from({ length: 100 }, (_, c) => cell(`${r},${c}`)));
    const out = await measure("table 10000 cells", [table(rows, { headerRows: 1 })]);
    expect(validateDocx(out.files)).toEqual([]);
  }, 300_000);

  it("200 images of 1 MiB", async () => {
    const bytes = new Uint8Array(1024 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (Math.imul(i, 2654435761) >>> 24) & 255;
    bytes.set(makePng(1, 1).subarray(0, 8));
    const blocks = Array.from({ length: 200 }, (_, i) => block("image", undefined, { url: "asset:png", name: `i${i}`, caption: `c${i}` }));
    const resources = fakeResources();
    resources.image = async (url) => {
      const copy = bytes.slice();
      new DataView(copy.buffer).setUint32(100, Number(url.split(":")[1]));
      return { bytes: copy, type: "image/png", width: 400, height: 300 };
    };
    const blocks2 = blocks.map((b, i) => ({ ...(b as object), props: { ...((b as { props: object }).props), url: `asset:${i}` } }));
    const out = await measure("200 images of 1 MiB", blocks2, resources);
    expect(Object.keys(out.files).filter((n) => n.startsWith("word/media/")).length).toBe(200);
  }, 300_000);

  it("2500 formulas", async () => {
    const forms = ["x^2", "\\frac{a}{b}", "\\sum_{i=1}^{n} i", "\\sqrt{x}+\\alpha", "\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}"];
    const blocks = Array.from({ length: 2_500 }, (_, i) => block("paragraph", [text("f "), { type: "math", content: `${forms[i % forms.length]}+${i}` }]));
    const out = await measure("2500 formulas", blocks);
    expect(validateDocx(out.files)).toEqual([]);
  }, 300_000);

  it("the sample documents", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = join(__dirname, "../corpus/docs-features");
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      const blocks = (JSON.parse(readFileSync(join(dir, name), "utf8")) as { blocks: unknown[] }).blocks;
      await measure(`sample ${name}`, blocks);
    }
  }, 300_000);
});
