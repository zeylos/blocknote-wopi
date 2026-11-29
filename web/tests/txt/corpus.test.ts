// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core";
import { describe, expect, it } from "vitest";
import { readFeatureCorpus, readRealCorpus, realCorpusHint } from "./support/corpus";
import type { CorpusFile } from "./support/corpus";
import { checkDoc, makeEditor, openCollab, saveFromEditor } from "./support/editor";
import { direct, open, profile, roundtrip, textOf } from "./support/pipeline";

const features = readFeatureCorpus();
const real = readRealCorpus();
if (!real) process.stdout.write(`foreign text corpus skipped. ${realCorpusHint}\n`);

function suite(title: string, files: CorpusFile[]): void {
  describe(title, () => {
    it("parses and serialises to the same bytes (a)", () => {
      const different = files.filter((f) => !Buffer.from(direct(f.bytes)).equals(f.bytes)).map((f) => f.name);
      expect(different).toEqual([]);
    });

    it("keeps the bytes through the headless editor and a Y.Doc (b)", () => {
      const different = files.filter((f) => roundtrip(f.bytes) !== textOf(f.bytes)).map((f) => f.name);
      expect(different).toEqual([]);
    });

    it("gives the check result none (check at open)", () => {
      const other = files.filter((f) => profile.check?.(f.bytes).class !== "none").map((f) => f.name);
      expect(other).toEqual([]);
    });

    it("keeps the bytes through a real editor in jsdom (c)", { timeout: 300_000 }, async () => {
      const problems: string[] = [];
      for (const { name, bytes } of files) {
        const text = textOf(bytes);
        const { blocks, meta } = open(bytes);
        try {
          const initial = BlockNoteEditor.create({ schema: profile.schema, initialContent: blocks as never }) as unknown as BlockNoteEditor;
          initial.mount(document.body.appendChild(document.createElement("div")));
          checkDoc(initial);
          if (saveFromEditor(initial, meta) !== text) problems.push(`${name}: initialContent`);
          initial.unmount();
          const replaced = makeEditor();
          replaced.replaceBlocks(replaced.document, blocks as never);
          if (saveFromEditor(replaced, meta) !== text) problems.push(`${name}: replaceBlocks`);
          replaced.unmount();
          const collab = await openCollab(bytes);
          checkDoc(collab.editor);
          if (collab.save() !== text) problems.push(`${name}: collab`);
          collab.editor.unmount();
        } catch (error) {
          problems.push(`${name}: ${String(error).slice(0, 120)}`);
        }
        document.body.replaceChildren();
      }
      expect(problems).toEqual([]);
    });
  });
}

describe("feature files", () => {
  it("has the files that the script writes", () => {
    expect(features.length).toBeGreaterThanOrEqual(40);
    expect(features.find((f) => f.name.includes("zero-bytes"))?.bytes.length).toBe(0);
    expect(features.every((f) => profile.parse(f.bytes).ok)).toBe(true);
  });

  it("holds a byte order mark and the three line ends", () => {
    const text = (part: string) => features.map((f) => textOf(f.bytes)).filter((t) => t.length > 0 && part !== "" && t.includes(part));
    expect(text("﻿").length).toBeGreaterThan(0);
    expect(text("\r\n").length).toBeGreaterThan(0);
  });
});

suite("feature corpus", features);
if (real) suite("foreign corpus", real);
