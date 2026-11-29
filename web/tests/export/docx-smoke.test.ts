import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { all, bodyKids, documentText, fakeResources, firstOutOfOrder, runExport, sourceTexts } from "./docxSupport";
import { validateDocx } from "./docxValidate";

const DIR = join(__dirname, "../corpus/docs-features");

describe("smoke", () => {
  it("runs in a plain Node environment with no DOM", async () => {
    expect(typeof (globalThis as { document?: unknown }).document).toBe("undefined");
    const { files, document } = await runExport([{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }]);
    expect(Object.keys(files)).toContain("word/document.xml");
    expect(documentText(document)).toBe("Hello");
  });

  for (const name of readdirSync(DIR).filter((n) => n.endsWith(".json") && !n.startsWith("99"))) {
    it(`exports ${name}`, async () => {
      const blocks = (JSON.parse(readFileSync(join(DIR, name), "utf8")) as { blocks: unknown[] }).blocks;
      const { files, document } = await runExport(blocks, fakeResources());
      expect(validateDocx(files)).toEqual([]);
      expect(firstOutOfOrder(documentText(document), sourceTexts(blocks))).toBeNull();
      expect(all(document, "w:body").length).toBe(1);
      expect(bodyKids(document).length).toBeGreaterThan(0);
    });
  }
});
