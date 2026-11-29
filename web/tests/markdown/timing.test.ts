// @vitest-environment jsdom
import { afterAll, describe, expect, it } from "vitest";
import { LIMITS } from "../../src/profiles/markdown/limits";
import { readFeatureCorpus, readRealCorpus, realCorpusHint, type CorpusFile } from "./support/corpus";
import { profile, viaYjs } from "./support/pipeline";

// Every time bound here guards against a 10 times slowdown. None is a benchmark.
const FILE_BOUND_MS = 8000;
const MAX_SIZE_BOUND_MS = 15000;
const PARAGRAPH_BOUND_MS = 10000;
const REFUSAL_BOUND_MS = 100;
const TOP = 10;

const encoder = new TextEncoder();
const rows: string[] = [];

interface Timing {
  parse: number;
  yjs: number;
  serialise: number;
  total: number;
  ok: boolean;
  code?: string;
}

function measure(bytes: Uint8Array): Timing {
  const t0 = performance.now();
  const result = profile.parse(bytes);
  const t1 = performance.now();
  if (!result.ok) return { parse: t1 - t0, yjs: 0, serialise: 0, total: t1 - t0, ok: false, code: result.error.code };
  const blocks = viaYjs(result.blocks);
  const t2 = performance.now();
  profile.serialise(blocks, result.meta);
  const t3 = performance.now();
  return { parse: t1 - t0, yjs: t2 - t1, serialise: t3 - t2, total: t3 - t0, ok: true };
}

function record(label: string, bytes: number, timing: Timing): void {
  const ms = (n: number) => n.toFixed(0).padStart(6);
  rows.push(
    `${label.padEnd(44)} ${String(bytes).padStart(8)} B  parse${ms(timing.parse)}  yjs${ms(timing.yjs)}  save${ms(timing.serialise)}  total${ms(timing.total)} ms${timing.ok ? "" : `  refused: ${timing.code}`}`,
  );
}

const largest = (files: CorpusFile[]) =>
  [...files].sort((a, b) => encoder.encode(b.text).length - encoder.encode(a.text).length).slice(0, TOP);

function corpusTimings(title: string, files: CorpusFile[]): void {
  describe(title, () => {
    it.each(largest(files).map((f) => [f.name, f] as const))("converts %s in time", (_name, file) => {
      const bytes = encoder.encode(file.text);
      const timing = measure(bytes);
      record(`${title}: ${file.name}`, bytes.length, timing);
      if (bytes.length <= LIMITS.maxBytes) expect(timing.ok).toBe(true);
      expect(timing.total).toBeLessThan(FILE_BOUND_MS);
    }, 60000);
  });
}

corpusTimings("feature corpus", readFeatureCorpus());
const real = readRealCorpus();
if (real) corpusTimings("foreign corpus", real);
else process.stdout.write(`foreign corpus skipped. ${realCorpusHint}\n`);

function normalText(byteLength: number): Uint8Array {
  const pool = readRealCorpus() ?? readFeatureCorpus();
  const base = pool.reduce((a, b) => (b.text.length > a.text.length ? b : a)).text.replace(/\n*$/, "\n\n");
  let text = "";
  while (encoder.encode(text).length < byteLength) text += base;
  let bytes = encoder.encode(text);
  const cut = new TextDecoder().decode(bytes.subarray(0, byteLength));
  const lineEnd = cut.lastIndexOf("\n") + 1;
  bytes = encoder.encode(cut.slice(0, lineEnd));
  const pad = byteLength - bytes.length;
  return encoder.encode(`${new TextDecoder().decode(bytes)}${"a".repeat(pad)}`);
}

describe("size limit", () => {
  it("accepts exactly maxBytes of normal text", () => {
    const bytes = normalText(LIMITS.maxBytes);
    expect(bytes.length).toBe(LIMITS.maxBytes);
    const timing = measure(bytes);
    record("normal text, exactly maxBytes", bytes.length, timing);
    expect(timing.ok).toBe(true);
    expect(timing.total).toBeLessThan(MAX_SIZE_BOUND_MS);
  }, 120000);

  it("refuses one byte more with too-large, before the parser runs", () => {
    const bytes = normalText(LIMITS.maxBytes + 1);
    expect(bytes.length).toBe(LIMITS.maxBytes + 1);
    const timing = measure(bytes);
    record("normal text, maxBytes + 1", bytes.length, timing);
    expect(timing.code).toBe("too-large");
    expect(timing.total).toBeLessThan(REFUSAL_BOUND_MS);
  });

  it("accepts one paragraph of about 250 KB with soft breaks", () => {
    const words: string[] = [];
    for (let size = 0, i = 0; size < 250 * 1000; i++) {
      const word = `word${i % 97}`;
      words.push(i % 9 === 8 ? `${word}\n` : word);
      size += word.length + 1;
    }
    const bytes = encoder.encode(`${words.join(" ").replace(/\n /g, "\n")}\n`);
    const timing = measure(bytes);
    record("one paragraph with soft breaks", bytes.length, timing);
    expect(timing.ok).toBe(true);
    expect(timing.total).toBeLessThan(PARAGRAPH_BOUND_MS);
  }, 120000);
});

afterAll(() => {
  process.stdout.write(`\ntiming table (this machine, a guard only)\n${rows.join("\n")}\n`);
});
