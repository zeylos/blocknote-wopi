// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { BlockNoteEditor } from "@blocknote/core";
import { key, openCollab, select, textPos, tick, typeText } from "./support/editor";
import { roundtrip } from "./support/pipeline";

type Edit = (editor: BlockNoteEditor) => void;

async function after(source: string, edit: Edit): Promise<string> {
  const opened = await openCollab(source);
  edit(opened.editor);
  await tick(5);
  const out = opened.save();
  expect(roundtrip(out)).toBe(out);
  return out;
}

const enterAt = (text: string, offset = 0): Edit => (editor) => {
  select(editor, textPos(editor, text, offset));
  key(editor, "Enter");
};
const doc = (editor: BlockNoteEditor) => editor.document as unknown as { id: string }[];
const moveUp = (index: number, times: number): Edit => (editor) => {
  editor.setTextCursorPosition(doc(editor)[index] as never, "start");
  for (let i = 0; i < times; i++) editor.moveBlocksUp();
};
const retype = (index: number, type: string): Edit => (editor) => {
  editor.updateBlock(doc(editor)[index] as never, { type } as never);
};

describe("the form of a list after an edit", () => {
  it("keeps a loose list loose when Enter adds an item at its start", async () => {
    expect(await after("- a\n\n- b\n\n- c\n", enterAt("a"))).toBe("-\n\n- a\n\n- b\n\n- c\n");
  });

  it("keeps the number and the delimiter when Enter adds an item at the start of `5. a`", async () => {
    expect(await after("5. a\n6. b\n", enterAt("a"))).toBe("5.\n6. a\n7. b\n");
  });

  it("writes one list when an item of an ordered list moves to the top", async () => {
    expect(await after("5. a\n6. b\n", moveUp(1, 1))).toBe("1. b\n2. a\n");
  });

  it("keeps one ordered task list when Enter adds an item at its end", async () => {
    const out = await after("1. [ ] a\n2. [x] b\n", (editor) => {
      enterAt("b", 1)(editor);
      typeText(editor, "c");
    });
    expect(out).toBe("1. [ ] a\n2. [x] b\n3. [ ] c\n");
  });

  it("keeps one list when Enter adds an item in the middle", async () => {
    const out = await after("- a\n\n- b\n\n- c\n", (editor) => {
      enterAt("b", 1)(editor);
      typeText(editor, "x");
    });
    expect(out).toBe("- a\n\n- b\n\n- x\n\n- c\n");
  });

  it("gives an item that moves into another list the form of that list", async () => {
    const out = await after("- a\n- b\n\n* x\n\n* y\n", moveUp(3, 3));
    expect(out).toBe("- y\n- a\n- b\n\n* x\n");
  });

  it("keeps two source lists apart when the user does not join them", async () => {
    expect(await after("- a\n- b\n\n* c\n* d\n", enterAt("d", 1))).toBe("- a\n- b\n\n* c\n* d\n*\n");
  });

  it("joins two lists when the user merges the first item of the second list into the first list", async () => {
    const out = await after("- a\n- b\n\n* c\n* d\n", (editor) => {
      for (let i = 0; i < 2; i++) {
        select(editor, textPos(editor, "c"));
        key(editor, "Backspace");
      }
    });
    expect(out).toBe("- a\n- bc\n- d\n");
  });

  it("writes three lists when the type of the middle item changes to numbered", async () => {
    expect(await after("- a\n- b\n- c\n", retype(1, "numberedListItem"))).toBe("- a\n\n1. b\n\n- c\n");
  });

  it("keeps a loose form when the type of an item changes", async () => {
    expect(await after("1. a\n\n2. b\n\n3. c\n", retype(1, "bulletListItem"))).toBe("1. a\n\n- b\n\n1. c\n");
  });

  it("gives a numbered item a task box in a numbered list", async () => {
    expect(await after("1. a\n2. b\n", retype(1, "checkListItem"))).toBe("1. a\n2. [ ] b\n");
  });

  it("nests an item under an item of another list type", async () => {
    const out = await after("1. a\n\n- b\n", (editor) => {
      editor.setTextCursorPosition(doc(editor)[1] as never, "start");
      key(editor, "Tab");
    });
    expect(out).toBe("1. a\n   - b\n");
  });

  it("keeps one list when blocks with other props are pasted into the middle", async () => {
    const out = await after("- a\n- b\n\n* c\n\n* d\n", (editor) => {
      const copy = JSON.parse(JSON.stringify(editor.document.slice(2))) as never[];
      editor.insertBlocks(copy, doc(editor)[0] as never, "after");
    });
    expect(out).not.toMatch(/\\[-*]/);
    expect(out.match(/^\s*(?:[-*]|\d+[.)])\s/gm)).toHaveLength(6);
  });
});

describe("a list that numbers every item with the same number", () => {
  const SOURCE = "1. a\n1. b\n1. c\n";

  it("keeps the numbers at the first save after an edit elsewhere", async () => {
    const out = await after(`para\n\n${SOURCE}`, (editor) => {
      select(editor, textPos(editor, "para", 4));
      typeText(editor, "!");
    });
    expect(out).toBe(`para!\n\n${SOURCE}`);
  });

  it("keeps the numbers when Enter adds an item", async () => {
    const out = await after(SOURCE, (editor) => {
      enterAt("c", 1)(editor);
      typeText(editor, "d");
    });
    expect(out).toBe("1. a\n1. b\n1. c\n1. d\n");
  });

  it("counts up in a list that counts up", async () => {
    expect(await after("1. a\n2. b\n3. c\n", enterAt("a"))).toBe("1.\n2. a\n3. b\n4. c\n");
  });
});
