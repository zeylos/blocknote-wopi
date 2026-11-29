import { expect, test } from "./fixtures";
import { editorBlocks, featureFiles, openFile, readFeature, tune } from "./helpers";
import { blocksOf, seedDocument } from "../src/app/model";
import { markdownProfile } from "../src/profiles/markdown";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";

// The page binds a real editor to the seeded document. BlockNote and ProseMirror can repair a block at bind time
// (for example a table). This test checks that the blocks of the live editor equal the blocks of the parse.

interface Case {
  label: string;
  bytes: Buffer;
}

const cases: Case[] = featureFiles().map((name) => ({ label: `features/${name}`, bytes: readFeature(name) }));

const MAX_FOREIGN_BYTES = 120_000;
const foreignDir = process.env.BN_CORPUS_DIR;
if (foreignDir) {
  const files = readdirSync(foreignDir)
    .filter((f) => f.endsWith(".md") && statSync(join(foreignDir, f)).size < MAX_FOREIGN_BYTES)
    .sort();
  for (const f of files) cases.push({ label: `foreign/${f}`, bytes: readFileSync(join(foreignDir, f)) });
}

const GROUP = 12;

const stripIds = (value: unknown): unknown => JSON.parse(JSON.stringify(value), (key, v: unknown) => (key === "id" ? undefined : v));

function expectedBlocks(bytes: Buffer): unknown[] | null {
  const parsed = markdownProfile.parse(new Uint8Array(bytes));
  if (!parsed.ok) return null;
  const doc = new Y.Doc();
  seedDocument(markdownProfile, doc, parsed);
  return stripIds(blocksOf(markdownProfile, doc)) as unknown[];
}

/** The path and the two values at the first difference, cut short. */
function firstDifference(a: unknown, b: unknown, path = "$"): string | null {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const found = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (found) return found;
    }
  } else if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`);
      if (found) return found;
    }
  }
  return `${path}: parse ${JSON.stringify(a)?.slice(0, 160)} / editor ${JSON.stringify(b)?.slice(0, 160)}`;
}

const groups: Case[][] = [];
for (let i = 0; i < cases.length; i += GROUP) groups.push(cases.slice(i, i + GROUP));

test.describe("the editor blocks after the bind equal the blocks of the parse", () => {
  groups.forEach((group, index) => {
    test(`group ${index + 1} of ${groups.length}: ${group[0]!.label} ...`, async ({ page, server }) => {
      test.setTimeout(group.length * 30_000);
      await tune(page);
      const differences: string[] = [];
      for (const [offset, c] of group.entries()) {
        const expected = expectedBlocks(c.bytes);
        if (expected === null) continue;
        const name = `bind-${index}-${offset}.md`;
        await server.putFile(name, c.bytes);
        await openFile(page, server, "alice", name);
        await page.waitForFunction(() => window.__blocknoteWopi?.editor !== undefined);
        await page.waitForTimeout(150);
        const actual = stripIds(await editorBlocks(page));
        const difference = firstDifference(expected, actual);
        if (difference) differences.push(`${c.label}: ${difference}`);
      }
      expect(differences, "files where the bind changes the blocks").toEqual([]);
    });
  });
});

test("the comparison finds a changed block", async ({ page, server }) => {
  await tune(page);
  const bytes = Buffer.from("# Title\n\ntext\n");
  await server.putFile("bind-control.md", bytes);
  await openFile(page, server, "alice", "bind-control.md");
  await page.waitForFunction(() => window.__blocknoteWopi?.editor !== undefined);
  const actual = stripIds(await editorBlocks(page));
  const expected = expectedBlocks(bytes)!;
  expect(actual).not.toEqual([]);
  expect(firstDifference(expected, actual)).toBeNull();
  const changed = JSON.parse(JSON.stringify(expected)) as { content: { text: string }[] }[];
  changed[1]!.content[0]!.text = "other";
  expect(firstDifference(changed, actual)).toContain("$[1].content[0].text");
});
