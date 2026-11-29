// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core";
import { Awareness } from "y-protocols/awareness";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { profileViewEditorOptions } from "../../src/app/editorOptions";
import { seedDocument, serialiseDocument } from "../../src/app/model";
import { installDomPolyfills } from "../markdown/support/dom";
import { key, select, tick, viewOf } from "../markdown/support/editor";
import { bytesOf, documentText, featureFiles, profile, textOf } from "./support/profile";

installDomPolyfills();

const t = (text: string) => ({ type: "text", text });
const extra: Record<string, unknown[]> = {
  "an empty callout with the default colour": [{ type: "callout" }],
  "an empty callout with an emoji": [{ type: "callout", props: { emoji: "🔥" } }],
  "only a table": [{ type: "table", content: { type: "tableContent", rows: [{ cells: [{ type: "tableCell", content: [t("a")] }] }] } }],
  "only an image": [{ type: "image", props: { url: `asset:${"0".repeat(32)}` } }],
  "only a toggle heading with a child": [{ type: "heading", props: { isToggleable: true }, content: [t("a")], children: [{ type: "paragraph" }] }],
  "a paragraph and then a divider": [{ type: "paragraph", content: [t("a")] }, { type: "divider" }],
  "a page break at the end": [{ type: "paragraph", content: [t("a")] }, { type: "pageBreak" }],
  "a math block at the end": [{ type: "mathBlock", content: [t("x")] }],
  "an empty diagram at the end": [{ type: "diagram" }],
  "a document with no block": [],
};

async function bindAndRead(bytes: Uint8Array): Promise<{ updates: number; doc: Y.Doc; editor: BlockNoteEditor }> {
  const doc = new Y.Doc();
  const result = profile.parse(bytes);
  seedDocument(profile, doc, result);
  let updates = 0;
  doc.on("update", () => updates++);
  const editor = createCollabEditor(profile, doc, new Awareness(doc), { id: "u", name: "U" }, "en");
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  editor.isEditable = true;
  await tick(4);
  const view = viewOf(editor as never);
  view.focus();
  // A walk over each block of a large document costs the square of its size.
  for (const block of editor.document.slice(0, 60)) {
    try {
      editor.setTextCursorPosition(block, "start");
      editor.setTextCursorPosition(block, "end");
    } catch {
      // A block with no text cannot hold the cursor.
    }
  }
  const size = view.state.doc.content.size;
  for (let pos = 1; pos < size; pos += Math.max(1, Math.floor(size / 40))) {
    try {
      select(editor as never, pos);
    } catch {
      // This position does not hold a text selection.
    }
  }
  for (const name of ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "End", "Home"]) key(editor as never, name);
  await tick(4);
  return { updates, doc, editor };
}

const untouched = (bytes: Uint8Array): string => {
  const parsed = profile.parse(bytes);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return textOf(profile.serialise(parsed.blocks, parsed.meta));
};

describe("a real editor bound to a document of the docs profile", () => {
  const cases = [
    ...featureFiles().map(({ name, bytes }) => ({ name: `feature file ${name}`, bytes })),
    ...Object.entries(extra).map(([name, blocks]) => ({ name, bytes: bytesOf(documentText(blocks)) })),
    { name: "a zero-byte file", bytes: new Uint8Array() },
  ];
  for (const { name, bytes } of cases) {
    it(`${name}: no update at bind, focus, or selection; the schema check passes; the bytes stay`, { timeout: 120_000 }, async () => {
      const { updates, doc, editor } = await bindAndRead(bytes);
      expect(updates).toBe(0);
      viewOf(editor as never).state.doc.check();
      const parsedBlocks = profile.parse(bytes);
      const isEmpty = parsedBlocks.ok && parsedBlocks.blocks.length === 0;
      // The seed of a document with no block is one empty paragraph.
      const expected = isEmpty ? documentText([{ type: "paragraph" }]) : untouched(bytes);
      expect(textOf(serialiseDocument(profile, doc)!)).toBe(expected);
      // The live blocks, written by the profile, read back as the blocks of the parse.
      const live = profile.parse(profile.serialise(editor.document as never, {}));
      const parsed = profile.parse(bytes);
      expect(live.ok && parsed.ok && (isEmpty ? true : JSON.stringify(live.blocks) === JSON.stringify(parsed.blocks))).toBe(true);
      editor.unmount();
      document.body.replaceChildren();
    });
  }

  it("waits with no timer that changes the document: an empty callout stays as it is", { timeout: 30_000 }, async () => {
    const { doc, editor } = await bindAndRead(bytesOf(documentText([{ type: "callout" }])));
    let updates = 0;
    doc.on("update", () => updates++);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(updates).toBe(0);
    expect(editor.document[0]).toMatchObject({ type: "callout", props: { backgroundColor: "default", emoji: "💡" } });
    editor.unmount();
    document.body.replaceChildren();
  });
});

describe("the editor of a read-only view", () => {
  it("loads each feature file with initialContent and passes the schema check", { timeout: 120_000 }, () => {
    for (const { name, bytes } of featureFiles()) {
      const parsed = profile.parse(bytes);
      if (!parsed.ok) throw new Error(`${name}: ${parsed.error.message}`);
      const editor = BlockNoteEditor.create({ ...profileViewEditorOptions(profile, { help: false }), initialContent: parsed.blocks.length > 0 ? parsed.blocks : undefined } as never) as unknown as BlockNoteEditor;
      const el = document.createElement("div");
      document.body.appendChild(el);
      editor.mount(el);
      viewOf(editor as never).state.doc.check();
      expect(JSON.stringify(profile.parse(profile.serialise(editor.document as never, {})).ok), name).toBe("true");
      editor.unmount();
      el.remove();
    }
  });
});
