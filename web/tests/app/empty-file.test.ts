// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { blocksOf, seedDocument, serialiseDocument } from "../../src/app/model";
import { markdownProfile } from "../../src/profiles/markdown";
import { installDomPolyfills } from "../markdown/support/dom";
import { tick, typeText } from "../markdown/support/editor";

installDomPolyfills();

function seededEmpty(): Y.Doc {
  const doc = new Y.Doc();
  seedDocument(markdownProfile, doc, markdownProfile.parse(new Uint8Array()));
  return doc;
}

function copyOf(doc: Y.Doc): Y.Doc {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  return other;
}

async function bind(doc: Y.Doc, id: string) {
  const editor = createCollabEditor(markdownProfile, doc, new Awareness(doc), { id, name: id }, "en");
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  editor.isEditable = true;
  await tick(4);
  return editor;
}

describe("two clients that open an empty file", () => {
  it("get one first block from the seed and not one block each", async () => {
    const seed = seededEmpty();
    const a = copyOf(seed);
    const b = copyOf(seed);
    const editorA = await bind(a, "a");
    const editorB = await bind(b, "b");
    for (const [editor, text] of [[editorA, "A"], [editorB, "B"]] as const) {
      editor.setTextCursorPosition(editor.document[0]!, "end");
      typeText(editor as never, text);
    }
    await tick(4);
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    for (const doc of [a, b]) {
      const blocks = blocksOf(markdownProfile, doc);
      expect(blocks, "one first block").toHaveLength(1);
      expect(blocks[0]).toMatchObject({ id: "initialBlockId", type: "paragraph" });
    }
    const bytes = serialiseDocument(markdownProfile, a);
    expect(new TextDecoder().decode(bytes!)).toMatch(/^(AB|BA)\n$/);
    expect(serialiseDocument(markdownProfile, b)).toEqual(bytes);
  });

  it("make no update when they bind and do nothing", async () => {
    const doc = copyOf(seededEmpty());
    let updates = 0;
    doc.on("update", () => updates++);
    await bind(doc, "a");
    expect(updates).toBe(0);
  });
});
