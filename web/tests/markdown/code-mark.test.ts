// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { checkDoc, makeEditor, openCollab, saveFromEditor } from "./support/editor";
import { open } from "./support/pipeline";

// The default BlockNote code mark excludes every other mark. A real editor then drops or splits the marks.
describe("the code mark in a real editor", () => {
  it.each(["**`x`**\n", "[`x`](https://u.org)\n", "*a `b` c*\n", "~~`x`~~\n", "***`x`***\n"])("keeps code with other marks: %j", async (markdown) => {
    const { blocks, meta } = open(markdown);
    const editor = makeEditor();
    editor.replaceBlocks(editor.document, blocks as never);
    checkDoc(editor);
    expect(saveFromEditor(editor, meta)).toBe(markdown);
    const collab = await openCollab(markdown);
    checkDoc(collab.editor);
    expect(collab.save()).toBe(markdown);
  });

  it("lets the schema hold the code mark with bold, italic, and a link", () => {
    const mark = (makeEditor().pmSchema as unknown as { marks: Record<string, { spec: { excludes?: string } }> }).marks["code"];
    expect(mark?.spec.excludes).toBe("code");
  });
});
