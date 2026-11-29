// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core";
import { describe, expect, it } from "vitest";
import { readFeatureCorpus, readRealCorpus, realCorpusHint } from "./support/corpus";
import type { CorpusFile } from "./support/corpus";
import { checkDoc, makeEditor, openCollab, saveFromEditor } from "./support/editor";
import { profile, roundtrip } from "./support/pipeline";

function mountInitial(blocks: unknown): BlockNoteEditor {
  const editor = BlockNoteEditor.create({ schema: profile.schema, initialContent: blocks as never }) as unknown as BlockNoteEditor;
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  return editor;
}

function parsedBlocks(text: string) {
  const result = profile.parse(new TextEncoder().encode(text));
  if (!result.ok) throw new Error(result.error.message);
  return result;
}

async function runFile({ name, text }: CorpusFile): Promise<string[]> {
  const problems: string[] = [];
  const { blocks, meta } = parsedBlocks(text);
  const expected = roundtrip(text);
  const attempt = async (path: string, body: () => Promise<string | null> | string | null) => {
    try {
      const saved = await body();
      if (saved !== null && saved !== expected) problems.push(`${name}: ${path} save differs`);
    } catch (error) {
      problems.push(`${name}: ${path} throws ${String(error).slice(0, 160)}`);
    }
  };
  await attempt("initialContent", () => {
    const editor = mountInitial(blocks);
    try {
      checkDoc(editor);
      return saveFromEditor(editor, meta);
    } finally {
      editor.unmount();
    }
  });
  await attempt("replaceBlocks", () => {
    const editor = makeEditor();
    try {
      editor.replaceBlocks(editor.document, blocks as never);
      return saveFromEditor(editor, meta);
    } finally {
      editor.unmount();
    }
  });
  await attempt("collab", async () => {
    const opened = await openCollab(text);
    try {
      checkDoc(opened.editor);
      return opened.save();
    } finally {
      opened.editor.unmount();
    }
  });
  document.body.replaceChildren();
  return problems;
}

async function runAll(files: CorpusFile[]): Promise<string[]> {
  const problems: string[] = [];
  for (const file of files) problems.push(...(await runFile(file)));
  return problems;
}

describe("real editor load", () => {
  it("loads every feature file and saves the headless Markdown", { timeout: 600_000 }, async () => {
    expect(await runAll(readFeatureCorpus())).toEqual([]);
  });

  const real = readRealCorpus();
  if (!real) process.stdout.write(`editor load of the foreign corpus skipped. ${realCorpusHint}\n`);
  it.skipIf(!real)("loads every foreign file and saves the headless Markdown", { timeout: 1_800_000 }, async () => {
    expect(await runAll(real ?? [])).toEqual([]);
  });
});

