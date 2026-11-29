// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { LIMITS, measureTree } from "../../src/profiles/markdown/limits";
import { parseMarkdown } from "../../src/profiles/markdown/remark";
import { profile } from "./support/pipeline";
import { readFeatureCorpus, readRealCorpus, realCorpusHint } from "./support/corpus";
import { syntheticFiles } from "./support/synthetic";

const MARGIN = 2;
// The byte budget has a margin of 20 for the real files. A synthetic file of 235 KiB that holds only links is denser than any real file: it gets 5.
const BYTE_MARGIN = 20;
const SYNTHETIC_BYTE_MARGIN = 5;

function expectMargin(name: string, text: string, byteMargin = BYTE_MARGIN): void {
  const bytes = new TextEncoder().encode(text);
  const measured = measureTree(parseMarkdown(text));
  expect(measured.error, name).toBeNull();
  expect(measured.nodes * MARGIN, `${name}: nodes ${measured.nodes}`).toBeLessThanOrEqual(LIMITS.maxNodes);
  expect(measured.blocks * MARGIN, `${name}: blocks ${measured.blocks}`).toBeLessThanOrEqual(LIMITS.maxBlocks);
  expect(measured.maxInline * MARGIN, `${name}: inline ${measured.maxInline}`).toBeLessThanOrEqual(LIMITS.maxInlineNodes);
  expect(measured.inlineBytes * byteMargin, `${name}: inline bytes ${measured.inlineBytes}`).toBeLessThanOrEqual(LIMITS.maxInlineBytes);
  expect(profile.parse(bytes), name).toMatchObject({ ok: true });
}

describe("the limits on the size of the result leave a margin of 2 (20 for the byte budget) to each normal file", () => {
  it.each(Object.entries(syntheticFiles))("the synthetic file %s of 235 KiB", { timeout: 120_000 }, (name, make) => {
    expectMargin(name, make(), SYNTHETIC_BYTE_MARGIN);
  });

  it("each of the 55 feature files", { timeout: 120_000 }, () => {
    const files = readFeatureCorpus();
    expect(files).toHaveLength(55);
    for (const { name, text } of files) expectMargin(name, text);
  });

  const real = readRealCorpus();
  if (!real) process.stdout.write(`foreign corpus skipped in the margin test. ${realCorpusHint}\n`);
  it.skipIf(!real)("each foreign file", { timeout: 300_000 }, () => {
    for (const { name, text } of real ?? []) expectMargin(name, text);
  });
});
