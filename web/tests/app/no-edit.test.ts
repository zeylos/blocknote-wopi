// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { seedDocument, serialiseDocument } from "../../src/app/model";
import { markdownProfile } from "../../src/profiles/markdown";
import { readFeatureCorpus, readRealCorpus } from "../markdown/support/corpus";
import { installDomPolyfills } from "../markdown/support/dom";
import { key, select, tick, viewOf } from "../markdown/support/editor";

installDomPolyfills();

const encode = (text: string) => new TextEncoder().encode(text);

// What the product writes for a file that nobody edited: the profile converts the file and back.
function untouchedBytes(text: string): Uint8Array | null {
  const parsed = markdownProfile.parse(encode(text));
  return parsed.ok ? markdownProfile.serialise(parsed.blocks, parsed.meta) : null;
}

/** Binds a real editor to a seeded document, as the app does, and reports the updates of the document. */
async function bindAndRead(text: string): Promise<{ updates: number; doc: Y.Doc; refused: boolean }> {
  const doc = new Y.Doc();
  const parsed = markdownProfile.parse(encode(text));
  seedDocument(markdownProfile, doc, parsed);
  if (!parsed.ok) return { updates: 0, doc, refused: true };
  let updates = 0;
  doc.on("update", () => updates++);
  const editor = createCollabEditor(markdownProfile, doc, new Awareness(doc), { id: "u", name: "U" }, "en");
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  editor.isEditable = true;
  await tick(4);
  const view = viewOf(editor as never);
  // Focus, then walk the selection through the document the way arrow keys and clicks do.
  view.focus();
  for (const block of editor.document) {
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
  el.remove();
  return { updates, doc, refused: false };
}

describe("no edit, no write in a real editor", () => {
  for (const { name, text } of readFeatureCorpus()) {
    it(`feature file ${name}: no update at bind, focus, or selection, and the bytes stay`, async () => {
      const { updates, doc } = await bindAndRead(text);
      expect(updates).toBe(0);
      const expected = untouchedBytes(text);
      expect(serialiseDocument(markdownProfile, doc)).toEqual(expected);
    });
  }

  const real = readRealCorpus();
  const run = real ? it : it.skip;
  run("every foreign file: no update at bind, focus, or selection", { timeout: 600_000 }, async () => {
    const bad: string[] = [];
    let refused = 0;
    for (const { name, text } of real ?? []) {
      if (text.length > 120_000) continue;
      const result = await bindAndRead(text);
      if (result.refused) refused++;
      else if (result.updates > 0) bad.push(`${name}: ${result.updates} updates`);
    }
    expect(bad).toEqual([]);
    expect(refused).toBeLessThan(40);
  });
});
