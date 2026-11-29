// @vitest-environment jsdom
import { selectedFragmentToHTML } from "@blocknote/core";
import { beforeAll, describe, expect, it } from "vitest";
import type { InlineItem } from "../../src/profiles/markdown/blocks";
import { decodeWrap, encodeWrap, flattenInline, hashText, softBreakOffsets } from "../../src/profiles/markdown/wrap";
import { checkDoc, key, openCollab, select, textPos, tick, typeText, viewOf } from "./support/editor";
import type { OpenedEditor } from "./support/editor";
import { signature } from "./support/markdown-it";
import { open, roundtrip, save } from "./support/pipeline";

type Editor = OpenedEditor["editor"];

const ATOM = "\uFFFC";
const GLYPHS = /[\uFFFC\u23CE\u21B5\u00B6]/;
const CHAR_REF = /&#x?[0-9a-f]+;/i;
const text = (value: string, styles: Record<string, boolean | string> = {}): InlineItem => ({ type: "text", text: value, styles });
const image: InlineItem = { type: "inlineImage", props: { url: "u.png", alt: "a" } };
const link = (value: string): InlineItem => ({ type: "link", href: "https://u.org", content: [{ type: "text", text: value, styles: {} }] });
const linkRef = (value: string): InlineItem => ({ type: "linkReference", props: { identifier: "r" }, content: [{ type: "text", text: value, styles: {} }] });

const words = (value: string): string[] => value.split(/\s+/).filter(Boolean);
const wrapOf = (editor: Editor, index = 0): unknown => (editor.document[index] as unknown as { props: Record<string, unknown> }).props["wrap"];
const domWords = (editor: Editor): string[] =>
  words([...viewOf(editor).dom.querySelectorAll(".bn-block-content")].map((el) => el.textContent ?? "").join(" "));

describe("wrap data", () => {
  describe("flattenInline", () => {
    it("joins text runs and strings", () => {
      expect(flattenInline([text("ab"), "cd", text("ef", { bold: true })])).toBe("abcdef");
    });
    it("counts each atom as one character", () => {
      expect(flattenInline([text("a "), image, text(" b")])).toBe(`a ${ATOM} b`);
      expect(flattenInline([image, image, image])).toBe(ATOM.repeat(3));
    });
    it("flattens links and link references", () => {
      expect(flattenInline([text("a "), link("lnk"), text(" "), linkRef("ref")])).toBe("a lnk ref");
    });
    it("gives an empty string for no content", () => {
      expect(flattenInline(undefined)).toBe("");
      expect(flattenInline([])).toBe("");
    });
  });

  describe("hashText", () => {
    it("is stable and differs for a different text", () => {
      expect(hashText("one two")).toBe(hashText("one two"));
      expect(hashText("one two")).not.toBe(hashText("one  two"));
      expect(hashText("one two")).not.toBe(hashText("one tw0"));
    });
    it("writes a short base 36 string", () => {
      expect(hashText("one two")).toMatch(/^[0-9a-z]{1,11}$/);
      expect(hashText("")).toMatch(/^[0-9a-z]+$/);
    });
  });

  describe("encodeWrap and decodeWrap", () => {
    const content = [text("one two three four")];
    it("writes nothing when no offset exists", () => {
      expect(encodeWrap(content, [])).toBe("");
    });
    it("round trips the hash and the offsets", () => {
      const encoded = encodeWrap(content, [3, 7, 13]);
      expect(encoded.startsWith(`${hashText("one two three four")}:`)).toBe(true);
      expect(decodeWrap(encoded)).toEqual({ hash: hashText("one two three four"), offsets: [3, 7, 13] });
    });
    it("round trips an offset list of 10 000 breaks", () => {
      const big = [text("a ".repeat(10_000))];
      const offsets = Array.from({ length: 10_000 }, (_, i) => i * 2 + 1);
      const encoded = encodeWrap(big, offsets);
      expect(decodeWrap(encoded)?.offsets).toEqual(offsets);
      expect(softBreakOffsets(big, encoded)).toEqual(offsets);
    });
    it.each([[""], [":1"], ["nocolon"], ["h:"], ["h:-1"], ["h:1,,2"], ["h:!!"], [undefined], [null], [42], [{}], [["h:1"]]])(
      "gives no data for the malformed prop %j",
      (value) => {
        expect(decodeWrap(value)).toBeNull();
      },
    );
  });

  describe("softBreakOffsets", () => {
    const content = [text("one two three")];
    const prop = encodeWrap(content, [3, 7]);
    it("gives the stored offsets for the same text", () => {
      expect(softBreakOffsets(content, prop)).toEqual([3, 7]);
    });
    it("gives no offset when the text changed", () => {
      expect(softBreakOffsets([text("one two threE")], prop)).toEqual([]);
      expect(softBreakOffsets([text("one  two three")], prop)).toEqual([]);
    });
    it("keeps the offsets when only a style changed", () => {
      expect(softBreakOffsets([text("one two"), text(" three", { bold: true })], prop)).toEqual([3, 7]);
    });
    it("keeps the offsets with an atom in the text", () => {
      const withAtom = [text("a "), image, text(" b")];
      expect(softBreakOffsets(withAtom, encodeWrap(withAtom, [1, 3]))).toEqual([1, 3]);
    });
    it.each([[undefined], [null], [""], ["garbage"], ["h:!!"], [7], [{}]])("gives no offset and no throw for the prop %j", (value) => {
      expect(() => softBreakOffsets(content, value)).not.toThrow();
      expect(softBreakOffsets(content, value)).toEqual([]);
    });
    it("ignores an offset that does not point at a space", () => {
      const bad = encodeWrap(content, [1, 3, 7, 99]);
      expect(softBreakOffsets(content, bad)).toEqual([3, 7]);
    });
    it("gives no offset for no content", () => {
      expect(softBreakOffsets(undefined, prop)).toEqual([]);
    });
  });

  describe("an untouched wrapped block is byte-identical after load and save", () => {
    const manyLines = `${Array.from({ length: 60 }, (_, i) => `w${i}`).join("\n")}\n`;
    it.each([
      ["paragraph", "one\ntwo\n"],
      ["paragraph with three lines", "one\ntwo\nthree\n"],
      ["setext heading level 1", "Title one\ntwo\n===\n"],
      ["setext heading level 2", "Title one\ntwo\n---\n"],
      ["bullet item", "- one\n  two\n"],
      ["ordered item", "1. one\n   two\n"],
      ["task item", "- [ ] one\n  two\n"],
      ["checked task item", "- [x] one\n  two\n"],
      ["quote", "> one\n> two\n"],
      ["alert quote", "> [!NOTE]\n> one\n> two\n"],
      ["footnote definition", "a[^1]\n\n[^1]: one\n    two\n"],
      ["break inside bold", "**one\ntwo**\n"],
      ["break inside italic and strike", "*one\ntwo* and ~~x\ny~~\n"],
      ["break inside a link", "[one\ntwo](https://u.org)\n"],
      ["break inside a link reference", "[one\ntwo][r]\n\n[r]: https://u.org\n"],
      ["break before an inline image", "one\n![a](u.png)\ntwo\n"],
      ["break after an inline image", "one ![a](u.png)\ntwo\n"],
      ["break next to inline HTML", "one\n<kbd>x</kbd>\ntwo\n"],
      ["break after a hard break", "one\\\ntwo\nthree\n"],
      ["two paragraphs with breaks", "one\ntwo\n\nthree\nfour\n"],
      ["many breaks", manyLines],
    ])("%s", (_name, markdown) => {
      expect(roundtrip(markdown)).toBe(markdown);
    });

    it("stores the wrap prop on the loaded block", () => {
      const { blocks } = open("one\ntwo\n");
      expect((blocks[0]?.props as Record<string, unknown>)["wrap"]).toBe(encodeWrap([text("one two")], [3]));
    });
    it("stores no wrap prop on a block without a break", () => {
      const { blocks } = open("one two\n");
      expect((blocks[0]?.props as Record<string, unknown>)["wrap"] ?? "").toBe("");
    });
    it("keeps the break after a style change in a real editor", async () => {
      const opened = await openCollab("one two\nthree four\n");
      select(opened.editor, textPos(opened.editor, "one two", 4), textPos(opened.editor, "three", 5));
      opened.editor.toggleStyles({ bold: true });
      await tick(5);
      checkDoc(opened.editor);
      expect(opened.save()).toBe("one **two\nthree** four\n");
    }, 30_000);
    it("keeps the break after the style comes off again", async () => {
      const opened = await openCollab("one **two\nthree** four\n");
      select(opened.editor, textPos(opened.editor, "two"), textPos(opened.editor, "three", 5));
      opened.editor.removeStyles({ bold: true });
      await tick(5);
      expect(opened.save()).toBe("one two\nthree four\n");
    }, 30_000);
  });
});

const TAIL = "\nalpha\nbeta\n\n- x\n- y\n";
const SRC = "one\ntwo\nthree\n";

const deleteRange = (editor: Editor, from: number, to: number) => {
  const view = viewOf(editor);
  view.dispatch(view.state.tr.delete(from, to));
};
// "The break" is the space between "one" and "two".
const beforeBreak = (editor: Editor) => textPos(editor, "one", 3);
const afterBreak = (editor: Editor) => textPos(editor, "two");

interface EditCase {
  name: string;
  input: string;
  edit: (editor: Editor) => void;
  expected: string;
}

const editCases: EditCase[] = [
  { name: "view the editor text", input: SRC, edit: () => undefined, expected: SRC },
  { name: "type after one", input: SRC, edit: (e) => { select(e, beforeBreak(e)); typeText(e, "X"); }, expected: "oneX two three\n" },
  { name: "type at start of two", input: SRC, edit: (e) => { select(e, afterBreak(e)); typeText(e, "Y"); }, expected: "one Ytwo three\n" },
  { name: "type a space after the break then a word", input: SRC, edit: (e) => { select(e, afterBreak(e)); typeText(e, " Y"); }, expected: "one  Ytwo three\n" },
  { name: "type a space before the break", input: SRC, edit: (e) => { select(e, beforeBreak(e)); typeText(e, " "); }, expected: "one  two three\n" },
  { name: "delete the break only", input: SRC, edit: (e) => deleteRange(e, beforeBreak(e), afterBreak(e)), expected: "onetwo three\n" },
  { name: "delete across the break", input: SRC, edit: (e) => deleteRange(e, textPos(e, "one", 1), textPos(e, "two", 2)), expected: "oo three\n" },
  { name: "delete the word two", input: SRC, edit: (e) => deleteRange(e, textPos(e, "two"), textPos(e, "two", 3)), expected: "one  three\n" },
  { name: "delete the last line", input: SRC, edit: (e) => deleteRange(e, textPos(e, "three"), textPos(e, "three", 5)), expected: "one two\n" },
  { name: "delete the first line", input: SRC, edit: (e) => deleteRange(e, textPos(e, "one"), textPos(e, "one", 3)), expected: "two three\n" },
  { name: "Enter right after the break", input: SRC, edit: (e) => { select(e, afterBreak(e)); key(e, "Enter"); }, expected: "one\n\ntwo three\n" },
  { name: "Enter right before the break", input: SRC, edit: (e) => { select(e, beforeBreak(e)); key(e, "Enter"); }, expected: "one\n\ntwo three\n" },
  { name: "Shift+Enter right after the break", input: SRC, edit: (e) => { select(e, afterBreak(e)); key(e, "Enter", { shiftKey: true }); }, expected: "one\\\ntwo three\n" },
  { name: "join paragraphs with Backspace", input: "one\ntwo\n\nthree\nfour\n", edit: (e) => { select(e, textPos(e, "three")); key(e, "Backspace"); }, expected: "one twothree four\n" },
  { name: "bold over a range with the break", input: SRC, edit: (e) => { select(e, textPos(e, "one", 1), textPos(e, "two", 2)); e.toggleStyles({ bold: true }); }, expected: "o**ne\ntw**o\nthree\n" },
  { name: "bold over the full paragraph", input: SRC, edit: (e) => { select(e, textPos(e, "one"), textPos(e, "three", 5)); e.toggleStyles({ bold: true }); }, expected: "**one\ntwo\nthree**\n" },
  { name: "unbold a parsed bold run with a break", input: "**one\ntwo**\n", edit: (e) => { select(e, textPos(e, "one"), textPos(e, "two", 3)); e.removeStyles({ bold: true }); }, expected: "one\ntwo\n" },
  { name: "unbold the second half", input: "**one\ntwo**\n", edit: (e) => { select(e, textPos(e, "two"), textPos(e, "two", 3)); e.removeStyles({ bold: true }); }, expected: "**one**\ntwo\n" },
  { name: "link over a range with the break", input: SRC, edit: (e) => { select(e, textPos(e, "one"), textPos(e, "two", 3)); e.createLink("https://n.org"); }, expected: "[one\ntwo](https://n.org)\nthree\n" },
  {
    name: "unlink a parsed link with a break",
    input: "[one\ntwo](https://u.org)\n",
    edit: (e) => {
      const view = viewOf(e);
      view.dispatch(view.state.tr.removeMark(1, view.state.doc.content.size - 1, view.state.schema.marks["link"]!));
    },
    expected: "one\ntwo\n",
  },
  { name: "type inside a link next to the break", input: "[one\ntwo](https://u.org)\n", edit: (e) => { select(e, beforeBreak(e)); typeText(e, "Z"); }, expected: "[oneZ two](https://u.org)\n" },
  { name: "heading 2", input: SRC, edit: (e) => { e.updateBlock(e.document[0] as never, { type: "heading", props: { level: 2 } } as never); }, expected: "one\ntwo\nthree\n-----\n" },
  { name: "heading 3", input: SRC, edit: (e) => { e.updateBlock(e.document[0] as never, { type: "heading", props: { level: 3 } } as never); }, expected: "### one two three\n" },
  { name: "code block", input: SRC, edit: (e) => { e.updateBlock(e.document[0] as never, { type: "codeBlock" } as never); }, expected: "```text\none two three\n```\n" },
  { name: "bullet item from a paragraph", input: SRC, edit: (e) => { e.updateBlock(e.document[0] as never, { type: "bulletListItem" } as never); }, expected: "- one\n  two\n  three\n" },
];

interface EditRun {
  before: string;
  out: string;
  docError: string | null;
  domWords: string[];
  domText: string;
}

describe("edit cases through a collaborative editor", () => {
  const runs = new Map<string, EditRun>();

  beforeAll(async () => {
    for (const c of editCases) {
      const opened = await openCollab(c.input + TAIL);
      const before = opened.save();
      c.edit(opened.editor);
      await tick(5);
      let docError: string | null = null;
      try {
        checkDoc(opened.editor);
      } catch (error) {
        docError = String(error);
      }
      runs.set(c.name, {
        before,
        out: opened.save(),
        docError,
        domWords: domWords(opened.editor),
        domText: viewOf(opened.editor).dom.textContent ?? "",
      });
      opened.editor.unmount();
    }
  }, 180_000);

  describe.each(editCases)("$name", (c) => {
    const run = () => runs.get(c.name) as EditRun;
    it("saves the exact expected Markdown", () => {
      expect(run().before).toBe(c.input + TAIL);
      expect(run().out).toBe(c.expected + TAIL);
    });
    it("keeps a valid document", () => {
      expect(run().docError).toBeNull();
    });
    it("changes only the edited block", () => {
      expect(run().out.endsWith(TAIL)).toBe(true);
    });
    it("loses no word and joins no words", () => {
      expect(words(signature(run().out).text)).toEqual(run().domWords);
    });
    it("shows no glyph in the editor", () => {
      expect(run().domText).not.toMatch(GLYPHS);
    });
    it("writes no character reference", () => {
      expect(run().out).not.toMatch(CHAR_REF);
    });
    it("saves the same string a second time", () => {
      expect(roundtrip(run().out)).toBe(run().out);
    });
  });
});

describe("type conversions of a paragraph with soft breaks", () => {
  const keeping = [
    { type: "heading", props: { level: 1 }, markdown: "one\ntwo\nthree\n=====\n" },
    { type: "heading", props: { level: 2 }, markdown: "one\ntwo\nthree\n-----\n" },
    { type: "heading", props: { level: 3 }, markdown: "### one two three\n" },
    { type: "bulletListItem", props: {}, markdown: "- one\n  two\n  three\n" },
    { type: "numberedListItem", props: {}, markdown: "1. one\n   two\n   three\n" },
    { type: "checkListItem", props: {}, markdown: "- [ ] one\n  two\n  three\n" },
    { type: "quote", props: {}, markdown: "> one\n> two\n> three\n" },
  ];
  const dropping = [{ type: "codeBlock", props: {}, markdown: "```text\none two three\n```\n" }];

  const convert = async (type: string, props: object) => {
    const opened = await openCollab(SRC);
    const original = wrapOf(opened.editor) as string;
    opened.editor.updateBlock(opened.editor.document[0] as never, { type, props } as never);
    await tick(5);
    return { opened, original };
  };

  it("starts with a wrap prop", async () => {
    const opened = await openCollab(SRC);
    expect(wrapOf(opened.editor)).toMatch(/^[0-9a-z]+:3,4$/);
  }, 30_000);

  describe.each(keeping)("to $type $props keeps wrap", ({ type, props, markdown }) => {
    it("keeps a correct wrap prop and writes the loaded block", async () => {
      const { opened, original } = await convert(type, props);
      checkDoc(opened.editor);
      expect(wrapOf(opened.editor)).toBe(original);
      expect(opened.save()).toBe(markdown);
      expect(opened.save()).toBe(roundtrip(markdown));
      const shown = words(signature(opened.save()).text).filter((word) => word !== "[" && word !== "]");
      expect(shown).toEqual(domWords(opened.editor));
    }, 30_000);
    it("gives the paragraph back unchanged", async () => {
      const { opened } = await convert(type, props);
      opened.editor.updateBlock(opened.editor.document[0] as never, { type: "paragraph", props: {} } as never);
      await tick(5);
      checkDoc(opened.editor);
      expect(opened.save()).toBe(SRC);
    }, 30_000);
  });

  describe.each(dropping)("to $type drops wrap", ({ type, props, markdown }) => {
    it("has no wrap prop and keeps all words", async () => {
      const { opened } = await convert(type, props);
      checkDoc(opened.editor);
      expect("wrap" in (opened.editor.document[0] as unknown as { props: object }).props).toBe(false);
      expect(opened.save()).toBe(markdown);
      expect(words(signature(opened.save()).text)).toEqual(domWords(opened.editor));
    }, 30_000);
    it("gives a paragraph on one line", async () => {
      const { opened } = await convert(type, props);
      opened.editor.updateBlock(opened.editor.document[0] as never, { type: "paragraph", props: {} } as never);
      await tick(5);
      checkDoc(opened.editor);
      expect(wrapOf(opened.editor) ?? "").toBe("");
      expect(opened.save()).toBe("one two three\n");
    }, 30_000);
  });
});

describe("the hidden prop does not change the look", () => {
  const SOURCE = "one\ntwo **b\nc** [l\nm](https://u.org)\n\nnext\n";

  it("shows the words with one space and no glyph", async () => {
    const { editor } = await openCollab(SOURCE);
    const block = viewOf(editor).dom.querySelector(".bn-block-content") as HTMLElement;
    expect(block.textContent).toBe("one two b c l m");
    expect(viewOf(editor).dom.textContent).not.toMatch(GLYPHS);
  }, 30_000);

  it("leaves the data-wrap attribute as the only trace", async () => {
    const { editor } = await openCollab(SOURCE);
    const blocks = [...viewOf(editor).dom.querySelectorAll(".bn-block-content")];
    expect(blocks[0]?.getAttribute("data-wrap")).toBe(wrapOf(editor));
    expect(blocks[1]?.hasAttribute("data-wrap")).toBe(false);
    expect(viewOf(editor).dom.querySelectorAll("[data-wrap]").length).toBe(1);
    expect(viewOf(editor).dom.innerHTML.replace(/data-wrap="[^"]*"/g, "")).not.toContain("data-wrap");
  }, 30_000);

  it("writes no data-wrap text node in the lossy HTML", async () => {
    const { editor } = await openCollab(SOURCE);
    const holder = document.createElement("div");
    holder.innerHTML = await editor.blocksToHTMLLossy(editor.document);
    const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
    const texts: string[] = [];
    while (walker.nextNode()) texts.push(walker.currentNode.textContent ?? "");
    expect(texts.join("")).toBe("one two b c l mnext");
    expect(texts.join("")).not.toContain("data-wrap");
  }, 30_000);

  it("keeps the words and no glyph in the external clipboard", async () => {
    const { editor } = await openCollab(SOURCE);
    const view = viewOf(editor);
    select(editor, textPos(editor, "one"), textPos(editor, "next", 4));
    const clip = selectedFragmentToHTML(view, editor as never);
    const holder = document.createElement("div");
    holder.innerHTML = clip.externalHTML;
    expect(clip.externalHTML).not.toMatch(GLYPHS);
    expect(clip.markdown).not.toMatch(GLYPHS);
    expect(words(holder.textContent ?? "").join(" ")).toBe("one two b c l mnext");
    expect(clip.markdown).toBe("one two **b c** [l m](https://u.org)\n\nnext\n");
  }, 30_000);

  it("keeps all words after cut and paste of the internal clipboard", async () => {
    const opened = await openCollab(SOURCE);
    const { editor } = opened;
    const view = viewOf(editor);
    select(editor, textPos(editor, "one"), textPos(editor, "next", 4));
    const html = selectedFragmentToHTML(view, editor as never).clipboardHTML;
    view.dispatch(view.state.tr.deleteSelection());
    await tick(5);
    editor.pasteHTML(html, true);
    await tick(10);
    checkDoc(editor);
    const out = opened.save();
    expect(out).not.toMatch(CHAR_REF);
    expect(words(signature(out).text)).toEqual(words(signature(SOURCE).text));
    expect(out).toBe(SOURCE);
  }, 30_000);

  it("saves a block after a typed edit with the wrap of the other block intact", async () => {
    const opened = await openCollab(`${SOURCE}\nlast\nline\n`);
    select(opened.editor, textPos(opened.editor, "next", 4));
    typeText(opened.editor, "!");
    await tick(5);
    expect(opened.save()).toBe("one\ntwo **b\nc** [l\nm](https://u.org)\n\nnext!\n\nlast\nline\n");
    expect(save(open(opened.save()).blocks, open(opened.save()).meta)).toBe(opened.save());
  }, 30_000);
});
