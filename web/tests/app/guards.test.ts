// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { seedDocument } from "../../src/app/model";
import { markdownProfile } from "../../src/profiles/markdown";
import { installDomPolyfills } from "../markdown/support/dom";
import { key, select, tick, textPos } from "../markdown/support/editor";

installDomPolyfills();

async function open(markdown: string) {
  const doc = new Y.Doc();
  const parsed = markdownProfile.parse(new TextEncoder().encode(markdown));
  seedDocument(markdownProfile, doc, parsed);
  const editor = createCollabEditor(markdownProfile, doc, new Awareness(doc), { id: "u1", name: "User" }, "en");
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  await tick(2);
  let updates = 0;
  doc.on("update", () => updates++);
  return { editor, doc, updates: () => updates };
}

const depth = (editor: { document: { children: unknown[] }[] }) => editor.document.filter((b) => b.children.length > 0).length;

describe("input guards of the collaborative editor", () => {
  it("Tab does not indent a paragraph under a paragraph", async () => {
    const { editor, updates } = await open("one\n\ntwo\n");
    select(editor, textPos(editor, "two", 1));
    expect(key(editor, "Tab")).toBe(true);
    expect(depth(editor as never)).toBe(0);
    expect(updates()).toBe(0);
  });

  it("Tab indents a list item under a list item", async () => {
    const { editor, updates } = await open("- a\n- b\n");
    select(editor, textPos(editor, "b", 1));
    key(editor, "Tab");
    expect(depth(editor as never)).toBe(1);
    expect(updates()).toBeGreaterThan(0);
  });

  it("ArrowDown on a selected last block without text adds no block", async () => {
    const { editor, updates } = await open("text\n\n---\n");
    editor.setTextCursorPosition(editor.document[1]!);
    expect(editor.document).toHaveLength(2);
    key(editor, "ArrowDown");
    expect(editor.document).toHaveLength(2);
    expect(updates()).toBe(0);
  });
});
