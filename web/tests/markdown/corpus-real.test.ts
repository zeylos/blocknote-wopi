// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { realCorpusHint, readRealCorpus } from "./support/corpus";
import { eolNormalisedEqual, nodeTypeDelta, semanticEqual } from "./support/judge";
import { lineDiff } from "./support/linediff";
import { lossFlags } from "./support/loss";
import { roundtrip } from "./support/pipeline";
import { strictFlags } from "./support/strict";

const files = readRealCorpus();
if (!files) process.stdout.write(`foreign corpus skipped. ${realCorpusHint}\n`);

describe.skipIf(!files)("foreign corpus", () => {
  it("keeps content, bytes, and line count", { timeout: 300_000 }, () => {
    const crashes: string[] = [];
    const lossy: string[] = [];
    const unstable: string[] = [];
    const notSemantic: string[] = [];
    const strict: string[] = [];
    const bigChange: string[] = [];
    let shareSum = 0;
    let measured = 0;
    for (const { name, text } of files ?? []) {
      let out: string;
      try {
        out = roundtrip(text);
        if (roundtrip(out) !== out) unstable.push(name);
      } catch {
        crashes.push(name);
        continue;
      }
      if (!semanticEqual(text, out, false)) notSemantic.push(name);
      if (out !== text && !eolNormalisedEqual(text, out) && lossFlags(text, out, nodeTypeDelta(text, out), false).loss.length) lossy.push(name);
      if (strictFlags(text, out).length) strict.push(name);
      const diff = lineDiff(text, out);
      if (diff.bigChange) bigChange.push(name);
      shareSum += diff.share;
      measured++;
    }
    const files_ = files?.length ?? 0;
    const meanShare = (100 * shareSum) / Math.max(measured, 1);
    process.stdout.write(
      `foreign corpus: files=${files_} crashes=${crashes.length} loss=${lossy.length} unstable=${unstable.length} semantic=${files_ - notSemantic.length} strict=${strict.length} bigChange=${bigChange.length} meanShare=${meanShare.toFixed(2)}%\n`,
    );
    expect(crashes).toEqual([]);
    expect(lossy).toEqual([]);
    expect(unstable).toEqual([]);
    expect(bigChange).toEqual([]);
    expect(files_ - notSemantic.length).toBeGreaterThanOrEqual(142);
    expect(strict.length).toBeLessThanOrEqual(8);
    expect(meanShare).toBeLessThanOrEqual(6.5);
    process.stdout.write(`not semantic: ${notSemantic.join(" ")}\nstrict: ${strict.join(" ")}\n`);
  });
});
