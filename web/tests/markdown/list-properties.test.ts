// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { BlockNoteEditor } from "@blocknote/core";
import { key, openCollab, select, tick, viewOf } from "./support/editor";
import { readFeatureCorpus } from "./support/corpus";
import { open, roundtrip } from "./support/pipeline";

interface Loose {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: Loose[];
}

type Kind = "ul" | "ol";

function kindOf(block: Loose, inherited: Kind | null): Kind | null {
  if (block.type === "bulletListItem") return "ul";
  if (block.type === "numberedListItem") return "ol";
  if (block.type !== "checkListItem") return null;
  const ordered = block.props?.["ordered"];
  return ordered === undefined ? (inherited ?? "ul") : ordered ? "ol" : "ul";
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts = content.map((item: { type?: string; text?: string; content?: unknown }) => {
    if (typeof item === "string") return item;
    if (item.type === "text") return item.text ?? "";
    return Array.isArray(item.content) ? textOf(item.content) : "￼";
  });
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** The structure that a reader sees: list starts, item texts, kinds, and nesting. */
function structure(blocks: readonly Loose[], depth = 0): string[] {
  const out: string[] = [];
  const pad = "  ".repeat(depth);
  let previous: Kind | null = null;
  for (const original of blocks) {
    // The file cannot hold an empty item with a paragraph below it: the paragraph becomes the text of the item.
    const lead = original.children?.[0];
    const merged = isItem(original) && textOf(original.content) === "" && lead?.type === "paragraph";
    const block: Loose = merged ? { ...original, content: lead.content, children: original.children?.slice(1) } : original;
    const kind = kindOf(block, previous);
    if (kind) {
      if (previous !== kind || block.props?.["newList"]) out.push(`${pad}LIST ${kind}`);
      out.push(`${pad}- ${textOf(block.content)}`);
    } else out.push(`${pad}${block.type}`);
    previous = kind;
    // The file has no form for a child of any other block, so the writer puts it at the level of its parent.
    const nests = kind || block.type === "quote" || block.type === "footnoteDefinition";
    out.push(...structure(block.children ?? [], nests ? depth + 1 : depth));
  }
  return out;
}

const isItem = (block: Loose) => ["bulletListItem", "numberedListItem", "checkListItem"].includes(block.type);
const hasList = (blocks: readonly Loose[]): boolean => blocks.some((b) => isItem(b) || hasList(b.children ?? []));

// The first run of sibling list items in the document, in reading order.
function firstRun(blocks: readonly Loose[]): Loose[] {
  const start = blocks.findIndex(isItem);
  if (start >= 0) {
    const run: Loose[] = [];
    for (let i = start; i < blocks.length && isItem(blocks[i] as Loose); i++) run.push(blocks[i] as Loose);
    return run;
  }
  for (const block of blocks) {
    const inner = firstRun(block.children ?? []);
    if (inner.length) return inner;
  }
  return [];
}

const ESCAPED_MARKER = /^[ \t>]*(?:\\[-*+]|\d+\\[.)])/gm;

type Target = "first" | "middle" | "last";
const pick = (run: Loose[], target: Target): Loose => run[target === "first" ? 0 : target === "last" ? run.length - 1 : Math.floor(run.length / 2)] as Loose;

function inlineLength(block: Loose): number {
  return Array.isArray(block.content) ? textOf(block.content).length : 0;
}

type Edit = { name: string; needs: number; run: (editor: BlockNoteEditor, items: Loose[]) => void };

const enter = (target: Target, where: "start" | "middle" | "end"): Edit => ({
  name: `Enter at the ${where} of the ${target} item`,
  needs: 1,
  run(editor, items) {
    const block = pick(items, target);
    editor.setTextCursorPosition(block.id as never, "start");
    if (where === "end") editor.setTextCursorPosition(block.id as never, "end");
    if (where === "middle") {
      const from = viewOf(editor).state.selection.from;
      select(editor, from + Math.floor(inlineLength(block) / 2));
    }
    key(editor, "Enter");
  },
});

const EDITS: Edit[] = [
  ...(["first", "middle", "last"] as const).flatMap((target) => (["start", "middle", "end"] as const).map((where) => enter(target, where))),
  {
    name: "Backspace at the start of the second item",
    needs: 2,
    run(editor, items) {
      editor.setTextCursorPosition((items[1] as Loose).id as never, "start");
      key(editor, "Backspace");
    },
  },
  {
    name: "move the last item to the top",
    needs: 2,
    run(editor, items) {
      editor.setTextCursorPosition((items[items.length - 1] as Loose).id as never, "start");
      for (let i = 1; i < items.length; i++) editor.moveBlocksUp();
    },
  },
  {
    name: "change the type of the middle item",
    needs: 1,
    run(editor, items) {
      const block = pick(items, "middle");
      editor.updateBlock(block.id as never, { type: block.type === "bulletListItem" ? "numberedListItem" : "bulletListItem" } as never);
    },
  },
];

const files = readFeatureCorpus().filter(({ text }) => hasList(open(text).blocks as Loose[]));

describe("a list after an edit", () => {
  it("has feature files with lists", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  for (const { name, text } of files) {
    it(`${name} stays one valid list per run`, { timeout: 180_000 }, async () => {
      const baseline = roundtrip(text);
      const baselineEscapes = baseline.match(ESCAPED_MARKER)?.length ?? 0;
      const original = open(text).blocks as Loose[];
      const items = firstRun(original);
      expect(structure(open(baseline).blocks as Loose[])).toEqual(structure(original));
      const failures: string[] = [];
      for (const edit of EDITS) {
        if (items.length < edit.needs) continue;
        const opened = await openCollab(text);
        const live = firstRun(opened.editor.document as unknown as Loose[]);
        edit.run(opened.editor, live);
        await tick(5);
        const shown = structure(opened.editor.document as unknown as Loose[]).join("\n");
        const out = opened.save();
        const back = structure(open(out).blocks as Loose[]).join("\n");
        if (back !== shown) failures.push(`${edit.name}: structure\n${shown}\n---\n${back}\n${JSON.stringify(out)}`);
        else if (roundtrip(out) !== out) failures.push(`${edit.name}: unstable\n${JSON.stringify(out)}`);
        else if ((out.match(ESCAPED_MARKER)?.length ?? 0) > baselineEscapes) failures.push(`${edit.name}: escaped marker\n${JSON.stringify(out)}`);
      }
      expect(failures).toEqual([]);
    });
  }
});
