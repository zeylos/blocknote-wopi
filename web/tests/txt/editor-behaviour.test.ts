// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core";
import { describe, expect, it } from "vitest";
import { profileViewEditorOptions } from "../../src/app/editorOptions";
import { select, textPos, typeText } from "./support/editor";
import { profile } from "./support/pipeline";

function mount(options: object): BlockNoteEditor {
  const editor = BlockNoteEditor.create({ schema: profile.schema, ...options, initialContent: [{ type: "paragraph", content: "ab" }] } as never) as unknown as BlockNoteEditor;
  editor.mount(document.body.appendChild(document.createElement("div")));
  return editor;
}

const inlineTypes = (editor: BlockNoteEditor): string[] => ((editor.document[0]?.content ?? []) as { type: string }[]).map((item) => item.type);

describe("editor options of the page for a text profile", () => {
  it("makes a link from a typed address unless the link extension is off", () => {
    const on = mount({ disableExtensions: [] });
    select(on, textPos(on, "ab", 2));
    typeText(on, " http://x.y b");
    expect(inlineTypes(on)).toContain("link");
    const off = mount(profileViewEditorOptions(profile, { help: false }));
    select(off, textPos(off, "ab", 2));
    typeText(off, " http://x.y www.a.com b");
    expect(inlineTypes(off)).toEqual(["text"]);
    expect(Object.keys(off.prosemirrorView?.state.schema.marks ?? {})).toEqual([]);
  });

  it("keeps markup characters as text when they are typed", () => {
    for (const prefix of ["# ", "- ", "* ", "1. ", "> ", "[ ] ", "```", "---", "**b** _i_ `c` "]) {
      const editor = mount(profileViewEditorOptions(profile, { help: false }));
      select(editor, textPos(editor, "ab", 0));
      typeText(editor, prefix);
      expect(editor.document, prefix).toHaveLength(1);
      expect(editor.document[0]?.type, prefix).toBe("paragraph");
      expect(inlineTypes(editor), prefix).toEqual(["text"]);
      expect(JSON.stringify(editor.document[0]?.content), prefix).toContain(`${prefix}ab`);
    }
  });
});
