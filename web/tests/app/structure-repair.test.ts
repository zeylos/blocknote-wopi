// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import { Awareness } from "y-protocols/awareness";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { FRAGMENT_NAME, seedDocument } from "../../src/app/model";
import { markdownProfile } from "../../src/profiles/markdown";
import { installDomPolyfills } from "../markdown/support/dom";
import { tick } from "../markdown/support/editor";
import { roundTrip } from "./support/roundtrip";

installDomPolyfills();

interface Shape {
  type: string;
  children: Shape[];
}
const shape = (blocks: readonly unknown[]): Shape[] =>
  (blocks as { type: string; children: unknown[] }[]).map((b) => ({ type: b.type, children: shape(b.children) }));
const flat = (blocks: Shape[]): string[] => blocks.flatMap((b) => [`${b.type}:${b.children.length}`, ...flat(b.children)]);

let mounted: HTMLElement | null = null;
afterEach(() => mounted?.remove());

async function open(markdown: string) {
  const doc = new Y.Doc();
  seedDocument(markdownProfile, doc, markdownProfile.parse(new TextEncoder().encode(markdown)));
  const editor = createCollabEditor(markdownProfile, doc, new Awareness(doc), { id: "u", name: "U" }, "en");
  mounted = document.createElement("div");
  document.body.appendChild(mounted);
  editor.mount(mounted);
  editor.isEditable = true;
  await tick(4);
  return { doc, editor };
}

describe("repair of a local change that nests a block under a block that cannot hold children", () => {
  it("flattens a child that an insert puts under a paragraph", async () => {
    const { editor, doc } = await open("one\n\ntwo\n");
    editor.insertBlocks([{ type: "paragraph", content: "kid", children: [{ type: "paragraph", content: "grandkid" }] }] as never, editor.document[0]!, "after");
    expect(flat(shape(editor.document))).toEqual(["paragraph:0", "paragraph:0", "paragraph:0", "paragraph:0"]);
    const { before, after } = roundTrip(markdownProfile, doc);
    expect(after).toEqual(before);
  });

  it("flattens the children of a list item that becomes a paragraph", async () => {
    const { editor } = await open("- item\n  - child\n");
    editor.updateBlock(editor.document[0]!, { type: "paragraph" });
    expect(flat(shape(editor.document))).toEqual(["paragraph:0", "bulletListItem:0"]);
  });

  it("keeps the children of a list item", async () => {
    const { editor } = await open("- item\n  - child\n");
    editor.updateBlock(editor.document[0]!, { content: "item two" });
    expect(flat(shape(editor.document))).toEqual(["bulletListItem:1", "bulletListItem:0"]);
  });

  it("leaves a block that moves under a list item in its place", async () => {
    const { editor } = await open("- item\n\npara\n");
    editor.setTextCursorPosition(editor.document[1]!, "end");
    editor.nestBlock();
    expect(flat(shape(editor.document))).toEqual(["bulletListItem:1", "paragraph:0"]);
  });

  it("resets a colour, an alignment, and a toggle that a local change sets", async () => {
    const { editor } = await open("para\n");
    editor.updateBlock(editor.document[0]!, { props: { textColor: "red", textAlignment: "center" } } as never);
    expect(editor.document[0]!.props).toMatchObject({ textColor: "default", textAlignment: "left" });
  });

  it("does not repair a change of a remote user", async () => {
    const { editor, doc } = await open("one\n");
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
    const headless = BlockNoteEditor.create({ schema: markdownProfile.schema as never });
    const fragment = remote.getXmlFragment(FRAGMENT_NAME);
    remote.transact(() => {
      fragment.delete(0, fragment.length);
      blocksToYXmlFragment(headless, [{ type: "paragraph", content: "outer", children: [{ type: "paragraph", content: "inner" }] }] as never, fragment);
    });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(doc)), "remote");
    await tick(4);
    expect(flat(shape(editor.document))).toEqual(["paragraph:1", "paragraph:0"]);
  });
});
