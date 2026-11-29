import { blockToNode } from "@blocknote/core";
import type { BlockNoteEditor, BlockSchema, InlineContentSchema, StyleSchema } from "@blocknote/core";
import { Fragment, Slice, type Node as PmNode } from "prosemirror-model";
import { TextSelection, type Selection } from "prosemirror-state";
import type { LooseBlock } from "./paste";
import { textblockInline } from "./pasteLimits";

export type Editor = BlockNoteEditor<BlockSchema, InlineContentSchema, StyleSchema>;

const contentOf = (editor: Editor, node: PmNode): string | undefined => (editor.schema.blockSchema as Record<string, { content: string }>)[node.type.name]?.content;

const inTableCell = (node: PmNode): boolean => node.type.isInGroup("tableContent");

/** True for a block that holds text with no formatting: code, math, HTML, front matter. The schema decides, not a list of names. */
const holdsPlainText = (editor: Editor, node: PmNode): boolean => node.type.spec.code === true || contentOf(editor, node) === "plain";

/** True when a paste must insert the text of `text/plain` as it is: the selection touches a block with plain content or a table cell. */
export function isLiteralTarget(editor: Editor): boolean {
  return editor.transact((tr) => [tr.selection.$from.parent, tr.selection.$to.parent].some((node) => holdsPlainText(editor, node) || inTableCell(node)));
}

/** True when the selection touches a block or an inline node that holds a source text: code, math, a diagram. */
export const selectionInSource = (editor: Editor): boolean =>
  editor.transact((tr) => [tr.selection.$from.parent, tr.selection.$to.parent].some((node) => holdsPlainText(editor, node)));

const isCellNode = (node: PmNode): boolean => node.type.spec.tableRole === "cell" || node.type.spec.tableRole === "header_cell";

/** The depth of the table cell that holds the position, or 0. */
function cellDepth($pos: Selection["$from"]): number {
  for (let depth = $pos.depth; depth > 0; depth--) if (isCellNode($pos.node(depth))) return depth;
  return 0;
}

/**
 * A paste goes into one cell. A selection of cells (or a selection that starts in a cell and ends in another place) becomes the
 * selection of the text in the first cell, and the other cells keep their content. A selection that starts outside a cell and ends in a
 * cell has no first cell: the result is "refused" and nothing changes. The selection moves in one step with no change of the document.
 */
export function focusFirstCell(editor: Editor): "none" | "moved" | "refused" {
  return editor.transact((tr) => {
    const selection = tr.selection;
    if ("$anchorCell" in selection) {
      const first = selection.ranges.reduce((best, range) => (range.$from.pos < best.$from.pos ? range : best), selection.ranges[0]!);
      const from = first.$from.pos + 1;
      const to = first.$to.pos - 1;
      if (to < from || !tr.doc.resolve(from).parent.isTextblock || !tr.doc.resolve(to).parent.isTextblock) return "refused";
      tr.setSelection(TextSelection.create(tr.doc, from, to));
      return "moved";
    }
    if (selection.empty) return "none";
    const fromDepth = cellDepth(selection.$from);
    const toDepth = cellDepth(selection.$to);
    if (fromDepth === 0) return toDepth === 0 ? "none" : "refused";
    if (toDepth > 0 && selection.$to.before(toDepth) === selection.$from.before(fromDepth)) return "none";
    tr.setSelection(TextSelection.create(tr.doc, selection.from, selection.$from.end(fromDepth) - 1));
    return "moved";
  });
}

/** Puts inline content at the selection in one step, in place of the selection. */
export function insertInline(editor: Editor, content: unknown[]): void {
  editor.transact((tr) => {
    if (!tr.selection.empty) tr.deleteSelection();
    editor.insertInlineContent(content as never);
  });
}

/** The inline formulas of the text blocks that the selection touches. */
export const selectionFormulas = (editor: Editor): number =>
  editor.transact((tr) => {
    const count = (node: PmNode): number => {
      let formulas = 0;
      node.forEach((child) => {
        if (child.type.name === "math") formulas++;
      });
      return formulas;
    };
    return Math.max(count(tr.selection.$from.parent), count(tr.selection.$to.parent));
  });

const textOf = (text: string): LooseBlock => ({ type: "paragraph", content: [{ type: "text", text, styles: {} }], children: [] });

/**
 * Inserts the text at the selection with no change. The default paste of BlockNote reads Markdown, so it is not used.
 * In a block with plain content the line breaks stay in the block. In a table cell they become line breaks. Elsewhere
 * each line is a paragraph.
 */
export function insertPlain(editor: Editor, text: string): void {
  if (text === "") return;
  const { plain, cell } = editor.transact((tr) => {
    const nodes = [tr.selection.$from.parent, tr.selection.$to.parent];
    return { plain: nodes.some((node) => holdsPlainText(editor, node)), cell: nodes.some(inTableCell) };
  });
  if (plain) {
    editor.transact((tr) => void tr.insertText(text.replace(/\r\n?/g, "\n")));
    return;
  }
  const lines = text.split(/\r\n|\r|\n/).filter((line) => line !== "");
  if (lines.length === 0) return;
  if (cell || lines.length === 1) {
    const joined = cell ? text.replace(/\r\n?/g, "\n") : lines[0]!;
    editor.transact((tr) => {
      if (!tr.selection.empty) tr.deleteSelection();
      editor.insertInlineContent([{ type: "text", text: joined, styles: {} }] as never);
    });
    return;
  }
  insertAtCursor(editor, lines.map(textOf));
}

/** A version 4 UUID, the form of the block ids of BlockNote. `crypto.randomUUID` needs a secure context, and the page can run without one. */
function blockId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The text split at each line end: a lone CR, CRLF, and LF each end one line. */
export const splitLines = (text: string): string[] => text.split(/\r\n|\r|\n/);

/**
 * Inserts the text as a text editor does: the first line goes in at the caret, each later line starts a new paragraph, and the
 * rest of the caret paragraph follows the last line. Every character and every empty line stays. A new paragraph has the default props.
 * One replace step makes all the lines, so the time grows in a straight line with the number of lines. Each new block has its id:
 * the id plugin of BlockNote makes one step for each block with no id, and each step copies the list of blocks.
 */
export function insertLines(editor: Editor, text: string): void {
  const lines = splitLines(text);
  editor.transact((tr) => {
    if (!tr.selection.empty) tr.deleteSelection();
    const from = tr.selection.from;
    if (lines.length === 1) {
      if (lines[0] !== "") tr.insertText(lines[0]!, from);
      tr.setSelection(TextSelection.near(tr.doc.resolve(from + lines[0]!.length), -1));
      return;
    }
    const { blockContainer, paragraph } = tr.doc.type.schema.nodes;
    const containers = lines.map((line) => blockContainer!.create({ id: blockId() }, paragraph!.create(null, line === "" ? undefined : tr.doc.type.schema.text(line))));
    // Open at both ends: the first and the last container join the caret paragraph and its tail.
    tr.replace(from, from, new Slice(Fragment.from(containers), 2, 2));
    const end = from + lines.reduce((total, line) => total + line.length, 0) + 4 * (lines.length - 1);
    tr.setSelection(TextSelection.near(tr.doc.resolve(end), -1));
  });
}

/** True when the selection touches a table cell. */
export const selectionInCell = (editor: Editor): boolean =>
  editor.transact((tr) => inTableCell(tr.selection.$from.parent) || inTableCell(tr.selection.$to.parent));

/** The inline nodes of the text blocks that the selection touches. A plain text paste adds to them. */
export const selectionInline = (editor: Editor): number =>
  editor.transact((tr) => Math.max(textblockInline(tr.selection.$from.parent), textblockInline(tr.selection.$to.parent)));

/** The number of lines that a plain text paste makes: one block for each line. */
export const linesOf = (text: string): number => splitLines(text).length;

const isInlineBlock = (editor: Editor, node: PmNode): boolean => contentOf(editor, node) === "inline";

const isSingleParagraph = (blocks: LooseBlock[]): boolean => {
  const only = blocks[0];
  return blocks.length === 1 && only!.type === "paragraph" && (only!.children ?? []).length === 0 && Array.isArray(only!.content);
};

/** The inline nodes of the block that one pasted paragraph merges into, or 0 when the paste makes a new block. */
export function mergeTargetInline(editor: Editor, blocks: LooseBlock[]): number {
  if (!isSingleParagraph(blocks)) return 0;
  return editor.transact((tr) => {
    const { $from, $to } = tr.selection;
    return isInlineBlock(editor, $from.parent) ? Math.max(textblockInline($from.parent), textblockInline($to.parent)) : 0;
  });
}

/**
 * Puts the blocks at the selection. The selection goes first. One paragraph goes into the text of the current block.
 * Else the blocks go before the block when the caret is at its start, after it when the caret is at its end, in place of
 * it when it is empty, and between the two halves of it when the caret is in the text (the marks and the links of both
 * halves stay, and the children of the block stay with the second half).
 */
export function insertAtCursor(editor: Editor, blocks: LooseBlock[]): void {
  if (blocks.length === 0) return;
  const nodes = blocks.map((block) => blockToNode(block as never, editor.pmSchema, editor.schema.styleSchema as never));
  const only = blocks[0]!;
  const single = isSingleParagraph(blocks);
  editor.transact((tr) => {
    if (!tr.selection.empty) tr.deleteSelection();
    const { $from } = tr.selection;
    if (single && isInlineBlock(editor, $from.parent)) {
      editor.insertInlineContent(only.content as never);
      return;
    }
    let depth = $from.depth;
    while (depth > 0 && $from.node(depth).type.name !== "blockContainer") depth--;
    if (depth === 0) throw new Error("The selection is not in a block.");
    const container = $from.node(depth);
    const start = $from.before(depth);
    const end = $from.after(depth);
    const inText = $from.parent.isTextblock && $from.depth === depth + 1;
    const size = nodes.reduce((total, node) => total + node.nodeSize, 0);
    let at = end;
    if (inText && $from.parent.content.size === 0) {
      if (container.childCount > 1) at = start;
      else {
        tr.replaceWith(start, end, nodes);
        tr.setSelection(TextSelection.near(tr.doc.resolve(start + size), -1));
        return;
      }
    } else if (inText && $from.parentOffset === 0) at = start;
    else if (inText && $from.parentOffset < $from.parent.content.size) {
      tr.split($from.pos, 2);
      at = $from.pos + 2;
    }
    tr.insert(at, nodes);
    tr.setSelection(TextSelection.near(tr.doc.resolve(at + size), -1));
  });
}
