import { Plugin, PluginKey, type EditorState, type Transaction } from "prosemirror-state";
import type { Node as PmNode } from "prosemirror-model";

const hardBreakText = (node: PmNode): string => (node.type.name === "hardBreak" ? "\n" : "");

/** The text of the range as a text editor copies it: one line end between two lines, and a hard break of old data is a line end. */
export function plainTextOf(doc: PmNode, from: number, to: number): string {
  return doc.textBetween(from, to, "\n", hardBreakText);
}

interface ViewLike {
  state: EditorState;
  editable: boolean;
  dispatch(tr: Transaction): void;
}

function copyOrCut(view: ViewLike, event: ClipboardEvent, cut: boolean): boolean {
  const { selection, doc } = view.state;
  const data = event.clipboardData;
  if (selection.empty || !data) return false;
  event.preventDefault();
  data.clearData();
  data.setData("text/plain", plainTextOf(doc, selection.from, selection.to));
  if (cut && view.editable) view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
  return true;
}

/**
 * Copy, cut, and drag of a plain text profile put the exact text on `text/plain` and nothing else. The copy of BlockNote
 * writes a Markdown export there: it adds an empty line, escapes characters, and loses a NUL.
 */
export function plainClipboard(): Plugin {
  return new Plugin({
    key: new PluginKey("plainClipboard"),
    // ProseMirror sets `text/html` at dragstart. Its own listener runs first, so this one removes the type.
    view: (editorView) => {
      const onDragStart = (event: DragEvent) => event.dataTransfer?.clearData("text/html");
      editorView.dom.addEventListener("dragstart", onDragStart);
      return { destroy: () => editorView.dom.removeEventListener("dragstart", onDragStart) };
    },
    props: {
      handleDOMEvents: {
        copy: (view, event) => copyOrCut(view, event as ClipboardEvent, false),
        cut: (view, event) => copyOrCut(view, event as ClipboardEvent, true),
      },
      clipboardTextSerializer: (slice) => slice.content.textBetween(0, slice.content.size, "\n", hardBreakText),
    },
  });
}
