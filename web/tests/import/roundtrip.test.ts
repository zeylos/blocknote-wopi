// @vitest-environment jsdom
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importMarkdown } from "../../src/import/markdown";
import { expectParsed } from "./support/check";
import { canonical, exportOptions, fakeResources, importedImageBlocks, normalise, resolvableImages, type Exporter } from "./support/roundtrip";

const here = dirname(fileURLToPath(import.meta.url));
const corpus = resolve(here, "../corpus/docs-features");
const exporterPath = resolve(here, "../../src/export/markdown.ts");
const samples = readdirSync(corpus)
  .filter((name) => name.endsWith(".json") && !name.startsWith("99-"))
  .sort();

async function roundTrip(exporter: Exporter, name: string): Promise<void> {
  const source = canonical((JSON.parse(readFileSync(join(corpus, name), "utf8")) as { blocks: unknown }).blocks);
  const markdown = await exporter(source, fakeResources, exportOptions);
  const result = await importMarkdown(markdown);
  expectParsed(result);
  expect(normalise(canonical(result.blocks)), name).toEqual(normalise(source));
  const expected = resolvableImages(source);
  expect(importedImageBlocks(canonical(result.blocks)), `${name}: image blocks`).toBe(expected);
  // The fake resources give the same bytes for each image, and the import keeps one upload for one address.
  expect(result.images.size, `${name}: images`).toBe(expected > 0 ? 1 : 0);
}

// The test runs only when the Markdown export exists.
describe.skipIf(!existsSync(exporterPath))("the import reads back what the Markdown export writes", () => {
  it.each(samples)("%s", async (name) => {
    const path = "../../src/export/markdown";
    const { exportMarkdown } = (await import(/* @vite-ignore */ path)) as { exportMarkdown: Exporter };
    await roundTrip(exportMarkdown, name);
  }, 60_000);
});

describe("the harness of the round trip", () => {
  const simple: Exporter = (blocks) => {
    const lines = (blocks as { type: string; props?: { level?: number }; content?: { text: string }[] }[]).map((block) => {
      const text = (block.content ?? []).map((run) => run.text).join("");
      return block.type === "heading" ? `${"#".repeat(block.props?.level ?? 1)} ${text}` : text;
    });
    return Promise.resolve(`${lines.join("\n\n")}\n`);
  };

  it("passes for paragraphs and headings with a stand-in exporter", async () => {
    await roundTrip(simple, "02-headings-1-6.json");
  });

  it("fails when the import does not give back the source", async () => {
    await expect(roundTrip(() => Promise.resolve("# Another text\n"), "02-headings-1-6.json")).rejects.toThrow();
  });
});
