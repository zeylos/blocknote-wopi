// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportMarkdownWithLosses } from "../../src/export/markdown";
import { countBlocks, diffBlocks, expectedBlocks, parseWithCodec } from "./support/compare";
import { fakeResources, options } from "./support/resources";

const DIR = join(__dirname, "..", "corpus", "docs-features");
const files = readdirSync(DIR)
  .filter((name) => name.endsWith(".json"))
  .sort();
const resources = fakeResources();
const imageOk = (url: string) => url.endsWith("0001") || url.endsWith("0002");

interface Row {
  name: string;
  blocks: number;
  equal: number;
  lost: string;
  differences: string[];
}

const rows: Row[] = [];

describe("round trip through the parser of the md profile", () => {
  for (const name of files) {
    it(`reads back ${name} with the same blocks`, async () => {
      const source = JSON.parse(readFileSync(join(DIR, name), "utf8")) as { blocks: unknown[] };
      const exported = await exportMarkdownWithLosses(source.blocks, resources, options);
      const parsed = parseWithCodec(exported.text);
      const expected = expectedBlocks(source.blocks, imageOk);
      const { differences, equal } = diffBlocks(expected, parsed.blocks);
      const lost = exported.losses.map((l) => `${l.key}=${l.count}`).join(" ");
      rows.push({ name, blocks: countBlocks(expected), equal, lost, differences });
      expect(differences, differences.slice(0, 5).join("\n")).toEqual([]);
      const used = new Set([...exported.text.matchAll(/!\[[^\]]*\]\[(img-\d+)\]/g)].map((m) => m[1]));
      expect(new Set(parsed.definitions.keys())).toEqual(used);
      for (const url of parsed.definitions.values()) expect(url).toMatch(/^data:image\/(png|jpeg);base64,/);
    }, 60_000);
  }

  it("prints the summary", () => {
    const sorted = [...rows].sort((a, b) => a.name.localeCompare(b.name));
    const width = Math.max(...sorted.map((r) => r.name.length));
    const lines = sorted.map((r) => `${r.name.padEnd(width)}  ${String(r.blocks).padStart(6)}  ${String(r.equal).padStart(6)}  ${r.lost || "-"}`);
    const total = sorted.reduce((n, r) => ({ blocks: n.blocks + r.blocks, equal: n.equal + r.equal }), { blocks: 0, equal: 0 });
    process.stdout.write(
      `\n${"document".padEnd(width)}  ${"blocks".padStart(6)}  ${"equal".padStart(6)}  lost by kind\n${lines.join("\n")}\n${"total".padEnd(width)}  ${String(total.blocks).padStart(6)}  ${String(total.equal).padStart(6)}\n`,
    );
    expect(total.equal).toBe(total.blocks);
  });
});
