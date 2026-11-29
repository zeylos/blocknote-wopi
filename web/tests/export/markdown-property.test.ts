// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { exportMarkdownWithLosses } from "../../src/export/markdown";
import { countBlocks, diffBlocks, expectedBlocks, parseWithCodec } from "./support/compare";
import { blocks, random } from "./support/generate";
import { expectedText, parseGfm, parseMath, textOfTree } from "./support/parsers";
import { fakeResources, options } from "./support/resources";

const imageOk = (url: string) => url.endsWith("0001") || url.endsWith("0002");
const SEEDS = 400;

describe("random documents", () => {
  const failures: string[] = [];
  let checked = 0;
  let totalBlocks = 0;

  it(`exports ${SEEDS} documents without an error, and both parsers read the output`, async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const doc = blocks(random(seed));
      const result = await exportMarkdownWithLosses(doc, fakeResources(), options);
      parseGfm(result.text);
      const withMath = parseMath(result.text);
      const same = textOfTree(withMath).replace(/\s+/g, "") === expectedText(doc, imageOk).replace(/\s+/g, "");
      if (!same) failures.push(`seed ${seed}: text differs`);
      const expected = expectedBlocks(doc, imageOk);
      const parsed = parseWithCodec(result.text);
      const { differences } = diffBlocks(expected, parsed.blocks);
      if (differences.length) failures.push(`seed ${seed}: ${differences[0]}`);
      checked++;
      totalBlocks += countBlocks(expected);
    }
    expect(failures.slice(0, 12)).toEqual([]);
    expect(checked).toBe(SEEDS);
    expect(totalBlocks).toBeGreaterThan(SEEDS);
  }, 120_000);
});
