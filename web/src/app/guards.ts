import { createExtension } from "@blocknote/core";
import { Plugin, PluginKey, type Transaction } from "prosemirror-state";
import type { Node as PmNode } from "prosemirror-model";
import type { ProfileFeatures } from "../profiles";
import { TAB_OWNER_BLOCKS, canIndentUnder, isPlainText } from "./features";
import { plainClipboard } from "./plainClipboard";

interface BlockLike {
  id: string;
  type: string;
}

interface EditorLike {
  document: { id: string; children: unknown[] }[];
  prosemirrorState: { selection: object };
  schema: { blockSchema: Record<string, { content: string }> };
  canNestBlock(): boolean;
  getSelection(): { blocks: BlockLike[] } | undefined;
  getTextCursorPosition(): { block: BlockLike };
  getPrevBlock(block: BlockLike): BlockLike | undefined;
}

/** True when the editor can indent the selection and the file type has a form for the result. */
export function indentAllowed(editor: EditorLike, features: ProfileFeatures): boolean {
  if (!editor.canNestBlock()) return false;
  const first = editor.getSelection()?.blocks[0] ?? editor.getTextCursorPosition().block;
  return canIndentUnder(features, editor.getPrevBlock(first)?.type);
}

function lastBlock(editor: EditorLike): BlockLike | undefined {
  let block = editor.document.at(-1) as { id: string; type: string; children: { id: string; type: string; children: unknown[] }[] } | undefined;
  while (block && block.children.length > 0) block = block.children.at(-1) as typeof block;
  return block;
}

/**
 * True for the key press that BlockNote answers with a new paragraph: ArrowDown on a selected block
 * with no text at the end of the document. A user who only moves the cursor must not edit the file.
 */
export function arrowDownWouldInsert(editor: EditorLike): boolean {
  if (!("node" in editor.prosemirrorState.selection)) return false;
  const block = editor.getTextCursorPosition().block;
  return editor.schema.blockSchema[block.type]?.content === "none" && lastBlock(editor)?.id === block.id;
}

const REPAIRED_ATTRS = ["textColor", "backgroundColor", "textAlignment", "isToggleable"] as const;

function badAttrs(node: PmNode, features: ProfileFeatures): string[] {
  const allowed = { textColor: features.textColor, backgroundColor: features.backgroundColor, textAlignment: features.textAlignment, isToggleable: features.toggleHeadings === true };
  return REPAIRED_ATTRS.filter((name) => {
    const spec = node.type.spec.attrs?.[name];
    return spec !== undefined && !allowed[name] && node.attrs[name] !== spec.default;
  });
}

interface Found {
  nested: number[];
  attrs: { pos: number; node: PmNode }[];
}

function findViolations(doc: PmNode, from: number, to: number, features: ProfileFeatures): Found {
  const found: Found = { nested: [], attrs: [] };
  doc.nodesBetween(Math.max(0, from), Math.min(doc.content.size, to), (node, pos) => {
    if (node.type.name === "blockContainer") {
      const group = node.lastChild;
      const parent = node.firstChild;
      if (group?.type.name === "blockGroup" && parent && !features.childrenAllowedUnder.includes(parent.type.name)) found.nested.push(pos);
    } else if (node.type.spec.group === "blockContent" && badAttrs(node, features).length > 0) {
      found.attrs.push({ pos, node });
    }
    return true;
  });
  return found;
}

// Moves the children of a block that cannot hold children to the level of the block, after it.
function flattenAt(tr: Transaction, pos: number): void {
  const container = tr.doc.nodeAt(pos);
  const group = container?.lastChild;
  if (!container || group?.type.name !== "blockGroup") return;
  const groupStart = pos + container.nodeSize - 1 - group.nodeSize;
  tr.delete(groupStart, groupStart + group.nodeSize);
  tr.insert(pos + container.nodeSize - group.nodeSize, group.content);
}

/**
 * Repairs a local change that makes a form that the file type cannot store: a child under a block that cannot hold
 * children (a drag, a move command, a change of the block type), or a colour, an alignment, or a toggle on a block.
 * It repairs in the same transaction as the user action. A change of a remote user has the meta `y-sync$`: the plugin
 * never touches it, or two clients would repair each other in a loop.
 */
export function structureRepair(features: ProfileFeatures): Plugin {
  return new Plugin({
    key: new PluginKey("structureRepair"),
    appendTransaction(transactions, _before, state) {
      if (!transactions.some((tr) => tr.docChanged) || transactions.some((tr) => tr.getMeta("y-sync$") !== undefined)) return null;
      let from = Infinity;
      let to = -Infinity;
      // The range is in the coordinates of the document after the maps so far: each map moves it, then adds its own changes.
      for (const tr of transactions) {
        for (const map of tr.mapping.maps) {
          if (from <= to) {
            from = map.map(from, -1);
            to = map.map(to, 1);
          }
          map.forEach((_a, _b, start, end) => {
            from = Math.min(from, start);
            to = Math.max(to, end);
          });
        }
      }
      from -= 2;
      to += 2;
      // A step that sets one attribute has an empty step map, so a scan of the whole document is the safe range.
      if (transactions.some((tr) => tr.steps.some((step) => "attr" in step && "pos" in step))) {
        from = 0;
        to = state.doc.content.size;
      }
      if (from > to) return null;
      const found = findViolations(state.doc, from, to, features);
      if (found.nested.length === 0 && found.attrs.length === 0) return null;
      const tr = state.tr;
      for (const { pos, node } of found.attrs) {
        const attrs = { ...node.attrs };
        for (const name of badAttrs(node, features)) attrs[name] = node.type.spec.attrs?.[name]?.default;
        tr.setNodeMarkup(pos, undefined, attrs);
      }
      for (const pos of found.nested.sort((a, b) => b - a)) flattenAt(tr, pos);
      return tr.setMeta("structureRepair", true);
    },
  });
}

interface PlainEditor {
  transact<T>(fn: (tr: Transaction) => T): T;
  prosemirrorView?: { someProp(name: "handleKeyDown", run: (handler: (view: unknown, event: KeyboardEvent) => boolean | undefined) => boolean | undefined): boolean | undefined };
}

// Tab with a selection does nothing, so that a key press never deletes text.
function insertTab(editor: PlainEditor): boolean {
  editor.transact((tr) => {
    if (tr.selection.empty) tr.insertText("\t");
  });
  return true;
}

// The line end is the only break that a plain text file can store, so Shift+Enter runs the handlers of Enter.
function splitLikeEnter(editor: PlainEditor): boolean {
  const view = editor.prosemirrorView;
  if (!view) return false;
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  return view.someProp("handleKeyDown", (handler) => handler(view, enter)) === true;
}

/**
 * Key guards for a real editor. Tab does not indent a block under a block that cannot hold children
 * in the file type: the format has no form for it. ArrowDown does not add a block at the document end.
 * In a plain text profile Tab inserts a tab character and Shift+Enter splits the block.
 */
export const inputGuards = (features: ProfileFeatures) =>
  createExtension(() => ({
    key: "inputGuards",
    runsBefore: ["default", "nodeSelectionKeyboard"],
    prosemirrorPlugins: [structureRepair(features), ...(isPlainText(features) ? [plainClipboard()] : [])],
    keyboardShortcuts: {
      "Shift-Enter": ({ editor }) => isPlainText(features) && splitLikeEnter(editor as unknown as PlainEditor),
      ArrowDown: ({ editor, event }) => {
        if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
        if (!arrowDownWouldInsert(editor as unknown as EditorLike)) return false;
        event.preventDefault();
        return true;
      },
      Tab: ({ editor }) => {
        if (isPlainText(features)) return insertTab(editor as unknown as PlainEditor);
        const view = editor as unknown as EditorLike;
        const block = view.getSelection()?.blocks[0] ?? view.getTextCursorPosition().block;
        if (TAB_OWNER_BLOCKS.has(block.type)) return false;
        return view.canNestBlock() && !indentAllowed(view, features);
      },
    },
  }))();
