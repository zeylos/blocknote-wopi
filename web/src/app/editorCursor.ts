import type { BlockNoteEditor } from "@blocknote/core";

// An editor that the user never focused has the selection of a new document: its start. An import then goes in at the end.
const focused = new WeakSet<object>();

/** Marks the editor when the user puts the caret in it. It returns the function that removes the listener. */
export function watchCursor(editor: BlockNoteEditor): () => void {
  const element = editor.domElement;
  if (!element) return () => undefined;
  const mark = () => void focused.add(editor);
  element.addEventListener("focusin", mark);
  return () => element.removeEventListener("focusin", mark);
}

export const hadCursor = (editor: BlockNoteEditor): boolean => focused.has(editor);
