import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc, withCollaboration, yDocToBlocks } from "@blocknote/core/yjs";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import type { ProfileBlock, ProfileMeta } from "../../../src/profiles";
import { open, profile, save, viaYjs } from "./pipeline";

type Editor = BlockNoteEditor;
type View = Editor["prosemirrorView"] & object;

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export const tick = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function mountEditor(editor: Editor): Editor {
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  return editor;
}

export const viewOf = (editor: Editor): View => editor.prosemirrorView as View;

/** A real editor with the profile schema, not bound to Yjs. */
export function makeEditor(): Editor {
  return mountEditor(BlockNoteEditor.create({ schema: profile.schema }) as unknown as Editor);
}

/** A real editor bound to a Y.Doc fragment, as the product opens a file. */
export function makeCollabEditor(ydoc: Y.Doc): Editor {
  const options = withCollaboration({
    schema: profile.schema,
    collaboration: {
      fragment: ydoc.getXmlFragment("prosemirror"),
      user: { name: "test", color: "#ff0000" },
      provider: { awareness: new Awareness(ydoc) },
    },
  } as never);
  return mountEditor(BlockNoteEditor.create(options as never) as unknown as Editor);
}

export interface OpenedEditor {
  editor: Editor;
  ydoc: Y.Doc;
  meta: ProfileMeta;
  /** The Markdown that the product would write now: Y.Doc to blocks to file. */
  save: () => string;
}

export async function openCollab(markdown: string): Promise<OpenedEditor> {
  const { blocks, meta } = open(markdown);
  const ydoc = new Y.Doc();
  const seed = blocksToYDoc(BlockNoteEditor.create({ schema: profile.schema }) as never, blocks as never);
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed));
  const editor = makeCollabEditor(ydoc);
  await tick(2);
  const reader = BlockNoteEditor.create({ schema: profile.schema });
  return { editor, ydoc, meta, save: () => save(plain(yDocToBlocks(reader as never, ydoc)) as ProfileBlock[], meta) };
}

/** Markdown after a real editor holds the blocks (initialContent or replaceBlocks) and gives them back. */
export function saveFromEditor(editor: Editor, meta: ProfileMeta): string {
  return save(viaYjs(plain(editor.document) as unknown as ProfileBlock[]), meta);
}

export function key(editor: Editor, name: string, modifiers: KeyboardEventInit = {}): boolean {
  const view = viewOf(editor);
  const event = new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...modifiers });
  return !!view.someProp("handleKeyDown", (handler) => handler(view, event));
}

export function typeText(editor: Editor, text: string): void {
  const view = viewOf(editor);
  for (const ch of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (handler) => handler(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)));
    if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

export function select(editor: Editor, from: number, to = from): void {
  const view = viewOf(editor);
  const SelectionClass = view.state.selection.constructor as unknown as { create(doc: unknown, from: number, to: number): never };
  view.dispatch(view.state.tr.setSelection(SelectionClass.create(view.state.doc, from, to)));
}

/** ProseMirror position of the first occurrence of `str` inside one text node, plus `offset`. */
export function textPos(editor: Editor, str: string, offset = 0): number {
  let hit: number | null = null;
  viewOf(editor).state.doc.descendants((node, pos) => {
    if (hit !== null) return false;
    if (node.isText) {
      const i = (node.text ?? "").indexOf(str);
      if (i >= 0) hit = pos + i + offset;
    }
    return true;
  });
  if (hit === null) throw new Error(`text not found: ${str}`);
  return hit;
}

export function deleteRange(editor: Editor, from: number, to: number): void {
  const view = viewOf(editor);
  view.dispatch(view.state.tr.delete(from, to));
}

export function checkDoc(editor: Editor): void {
  viewOf(editor).state.doc.check();
}
