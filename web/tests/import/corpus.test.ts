// @vitest-environment jsdom
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ImportRefused } from "../../src/import/errors";
import { importMarkdown } from "../../src/import/markdown";
import { readRealCorpus, realCorpusHint } from "../markdown/support/corpus";
import { expectParsed } from "./support/check";

const files = readRealCorpus();

describe.skipIf(!files)(`importMarkdown: the real Markdown files (${realCorpusHint})`, () => {
  it("reads each file into blocks that the docs parser accepts, or refuses it with a reason", async () => {
    const losses = new Map<string, { files: number; count: number }>();
    const refusals = new Map<string, number>();
    let imported = 0;
    for (const file of files!) {
      try {
        const result = await importMarkdown(file.text);
        expectParsed(result);
        imported++;
        for (const loss of result.losses) {
          const entry = losses.get(loss.key) ?? { files: 0, count: 0 };
          losses.set(loss.key, { files: entry.files + 1, count: entry.count + loss.count });
        }
      } catch (error) {
        expect(error, file.name).toBeInstanceOf(ImportRefused);
        const refused = error as ImportRefused;
        expect(refused.reason, file.name).toBeTruthy();
        expect(refused.limit, file.name).toBeTruthy();
        refusals.set(`${refused.reason}: ${refused.limit}`, (refusals.get(`${refused.reason}: ${refused.limit}`) ?? 0) + 1);
      }
    }
    const report = { files: files!.length, imported, refused: Object.fromEntries(refusals), losses: Object.fromEntries(losses) };
    if (process.env["BN_IMPORT_REPORT"]) writeFileSync(process.env["BN_IMPORT_REPORT"], JSON.stringify(report, null, 2));
    expect(imported + [...refusals.values()].reduce((sum, count) => sum + count, 0)).toBe(files!.length);
  }, 900_000);
});
