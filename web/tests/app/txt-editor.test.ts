// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { translator } from "../../src/app/i18n";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { TEXT_HELP_ID, isPlainText, profileDictionary, profileEditorOptions, profileViewEditorOptions, profileViewProps } from "../../src/app/editorOptions";
import { blocksOf, seedDocument, serialiseDocument } from "../../src/app/model";
import { markdownProfile } from "../../src/profiles/markdown";
import { txtProfile } from "../../src/profiles/txt";
import { installDomPolyfills } from "../markdown/support/dom";
import { key, select, textPos, tick, typeText } from "../markdown/support/editor";

installDomPolyfills();

const els: HTMLElement[] = [];
afterEach(() => els.splice(0).forEach((el) => el.remove()));

async function open(text: string) {
  const doc = new Y.Doc();
  seedDocument(txtProfile, doc, txtProfile.parse(new TextEncoder().encode(text)));
  const editor = createCollabEditor(txtProfile, doc, new Awareness(doc), { id: "u", name: "U" }, "en");
  const el = document.createElement("div");
  document.body.appendChild(el);
  els.push(el);
  editor.mount(el);
  editor.isEditable = true;
  await tick(4);
  let updates = 0;
  doc.on("update", () => updates++);
  const lines = () => (editor.document as unknown as { content: { text: string }[] }[]).map((b) => b.content.map((c) => c.text).join(""));
  const saved = () => new TextDecoder().decode(serialiseDocument(txtProfile, doc)!);
  return { editor, doc, updates: () => updates, lines, saved };
}

describe("the editor options of a profile", () => {
  it("tells the plain text profile from the Markdown profile", () => {
    expect(isPlainText(txtProfile.features)).toBe(true);
    expect(isPlainText(markdownProfile.features)).toBe(false);
  });

  it("turns off the link and the trailing block only for plain text", () => {
    expect(profileEditorOptions(txtProfile).disableExtensions).toEqual(["link", "trailingNode"]);
    expect(profileEditorOptions(markdownProfile).disableExtensions).toEqual([]);
  });

  it("gives each view editor the input guards, so that a plain text view has the clipboard plugin", () => {
    for (const profile of [txtProfile, markdownProfile]) {
      for (const help of [true, false]) expect(profileViewEditorOptions(profile, { help }).extensions).toHaveLength(1);
    }
    expect(profileEditorOptions(txtProfile)).not.toHaveProperty("extensions");
  });

  it("turns off each floating control for a profile with no menus, and keeps the defaults for Markdown", () => {
    expect(profileViewProps(txtProfile.features)).toEqual({ filePanel: false, emojiPicker: false, tableHandles: false, comments: false });
    expect(profileViewProps(markdownProfile.features)).toEqual({ filePanel: markdownProfile.features.images });
  });

  it("describes the editor of plain text with the text that names the exit key, only for a view that has the text", () => {
    expect(profileViewEditorOptions(txtProfile, { help: true }).domAttributes).toEqual({ editor: { "aria-describedby": TEXT_HELP_ID } });
    expect(profileViewEditorOptions(txtProfile, { help: false }).domAttributes).toBeUndefined();
    expect(profileViewEditorOptions(markdownProfile, { help: true }).domAttributes).toBeUndefined();
    expect(translator("en")("textEditorHelp")).toContain("Escape, then Tab");
    expect(translator("fr")("textEditorHelp")).toContain("Échap");
  });

  it("shows no placeholder for plain text and keeps the BlockNote texts for Markdown", () => {
    const plain = profileDictionary(txtProfile, "en");
    expect(plain.placeholders.default).toBe("");
    expect(plain.placeholders.emptyDocument).toBe("");
    expect(plain.slash_menu).toBeDefined();
    expect(profileDictionary(markdownProfile, "en").placeholders.default).toContain("commands");
    expect(profileDictionary(markdownProfile, "fr").placeholders.default).not.toBe("");
  });
});

describe("the editor of a txt document", () => {
  it("keeps a typed address, Markdown marks, and a tab as text", async () => {
    const o = await open("ab\n");
    select(o.editor as never, textPos(o.editor as never, "ab", 2));
    typeText(o.editor as never, " https://a.example www.a.com # - **b** ");
    expect(JSON.stringify(blocksOf(txtProfile, o.doc))).not.toContain("link");
    expect(o.lines()).toEqual(["ab https://a.example www.a.com # - **b** "]);
    expect(o.saved()).toBe("ab https://a.example www.a.com # - **b** \n");
  });

  it("does nothing on Ctrl+B and Ctrl+I", async () => {
    const o = await open("ab\n");
    select(o.editor as never, textPos(o.editor as never, "ab", 0), textPos(o.editor as never, "ab", 2));
    key(o.editor as never, "b", { ctrlKey: true });
    key(o.editor as never, "i", { ctrlKey: true });
    expect(o.updates()).toBe(0);
    expect(o.saved()).toBe("ab\n");
  });

  it("splits the block on Shift+Enter and on Enter alike", async () => {
    const o = await open("abcd\n");
    select(o.editor as never, textPos(o.editor as never, "abcd", 2));
    expect(key(o.editor as never, "Enter", { shiftKey: true })).toBe(true);
    expect(o.lines()).toEqual(["ab", "cd"]);
    expect(o.saved()).toBe("ab\ncd\n");
  });

  it("makes no line break inside a block with Shift+Enter at the start and at the end", async () => {
    const o = await open("ab\n");
    select(o.editor as never, textPos(o.editor as never, "ab", 2));
    key(o.editor as never, "Enter", { shiftKey: true });
    select(o.editor as never, textPos(o.editor as never, "ab", 0));
    key(o.editor as never, "Enter", { shiftKey: true });
    expect(o.lines()).toEqual(["", "ab", ""]);
    expect(o.saved()).toBe("\nab\n\n");
  });

  it("inserts a tab character on Tab, and indents no block", async () => {
    const o = await open("one\ntwo\n");
    select(o.editor as never, textPos(o.editor as never, "two", 1));
    expect(key(o.editor as never, "Tab")).toBe(true);
    expect(o.lines()).toEqual(["one", "t\two"]);
    expect(o.editor.document.some((b) => b.children.length > 0)).toBe(false);
    expect(o.saved()).toBe("one\nt\two\n");
  });

  it("does nothing on Tab when text is selected", async () => {
    const o = await open("one\n");
    select(o.editor as never, textPos(o.editor as never, "one", 0), textPos(o.editor as never, "one", 3));
    key(o.editor as never, "Tab");
    expect(o.lines()).toEqual(["one"]);
    expect(o.updates()).toBe(0);
  });

  it("makes no update when the editor binds and nobody edits", async () => {
    const o = await open("a\r\nb\r\n\r\n\tc  \nd\r\n");
    await tick(20);
    expect(o.updates()).toBe(0);
    expect(o.saved()).toBe("a\r\nb\r\n\r\n\tc  \nd\r\n");
  });
});
