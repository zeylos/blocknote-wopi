// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { select, textPos, viewOf } from "../markdown/support/editor";
import { markdownProfile } from "../../src/profiles/markdown";
import { txtProfile } from "../../src/profiles/txt";
import { plainTextOf } from "../../src/app/plainClipboard";
import { fileText, open, paste, texts, type Opened } from "./support/paste";
import type { Profile } from "../../src/profiles";

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

async function start(text: string, profile: Profile = txtProfile): Promise<Opened> {
  current = await open(text, profile);
  return current;
}

interface Result {
  items: Record<string, string>;
  prevented: boolean;
}

/** Sends a copy or cut event to the editor with a synthetic clipboard, as the existing paste tests do. */
function clipboardEvent(o: Opened, kind: "copy" | "cut"): Result {
  const items: Record<string, string> = {};
  const clipboardData = {
    get types() {
      return Object.keys(items);
    },
    setData: (type: string, value: string) => void (items[type] = value),
    getData: (type: string) => items[type] ?? "",
    clearData: () => Object.keys(items).forEach((type) => delete items[type]),
  };
  const event = new Event(kind, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: clipboardData });
  viewOf(o.editor as never).dom.dispatchEvent(event);
  return { items, prevented: event.defaultPrevented };
}

const selectAll = (o: Opened) => {
  const view = viewOf(o.editor as never);
  select(o.editor as never, 1, view.state.doc.content.size - 1);
};
const range = (o: Opened, first: [string, number], last: [string, number] = first) =>
  select(o.editor as never, textPos(o.editor as never, first[0], first[1]), textPos(o.editor as never, last[0], last[1]));

describe("copy and cut in a plain text profile", () => {
  it("puts the exact text of one line part on text/plain and nothing else", async () => {
    const o = await start("a*b_c [x](y) <b>\n");
    range(o, ["a*b_c", 2], ["<b>", 3]);
    const { items, prevented } = clipboardEvent(o, "copy");
    expect(prevented).toBe(true);
    expect(items).toEqual({ "text/plain": "b_c [x](y) <b>" });
  });

  it("copies across two lines from the middle to the middle with one line end", async () => {
    const o = await start("one\ntwo\nthree\n");
    range(o, ["one", 1], ["two", 2]);
    expect(clipboardEvent(o, "copy").items).toEqual({ "text/plain": "ne\ntw" });
  });

  it("copies whole lines: one line end for each boundary, and one at the end when the selection ends at a line start", async () => {
    const o = await start("a\nb\nc\n");
    range(o, ["a", 0], ["c", 0]);
    expect(clipboardEvent(o, "copy").items["text/plain"]).toBe("a\nb\n");
  });

  it("copies an empty line between two lines", async () => {
    const o = await start("a\n\nb\n");
    range(o, ["a", 0], ["b", 1]);
    expect(clipboardEvent(o, "copy").items["text/plain"]).toBe("a\n\nb");
  });

  it("keeps tabs, outer spaces, NUL, and U+0001", async () => {
    const o = await start("  a\tb  \n\u0000x\u0001y\n");
    selectAll(o);
    expect(clipboardEvent(o, "copy").items["text/plain"]).toBe("  a\tb  \n\u0000x\u0001y");
  });

  it("counts a hard break of old data as a line end", async () => {
    const o = await start("ab\n");
    const view = viewOf(o.editor as never);
    const { hardBreak } = view.state.schema.nodes;
    expect(hardBreak).toBeDefined();
    view.dispatch(view.state.tr.insert(textPos(o.editor as never, "ab", 1), hardBreak!.create()));
    expect(plainTextOf(view.state.doc, 0, view.state.doc.content.size)).toBe("a\nb");
    selectAll(o);
    expect(clipboardEvent(o, "copy").items["text/plain"]).toBe("a\nb");
  });

  it("does nothing for an empty selection, so that the browser default applies", async () => {
    const o = await start("abc\n");
    select(o.editor as never, textPos(o.editor as never, "abc", 1));
    const { items, prevented } = clipboardEvent(o, "copy");
    expect(prevented).toBe(false);
    expect(items).toEqual({});
  });

  it("cut removes the selection in one undo step and puts the same text", async () => {
    const o = await start("one\ntwo\nthree\n");
    range(o, ["one", 1], ["three", 2]);
    const view = viewOf(o.editor as never);
    const { items } = clipboardEvent(o, "cut");
    expect(items).toEqual({ "text/plain": "ne\ntwo\nth" });
    expect(texts(o)).toEqual(["oree"]);
    expect(fileText(o)).toBe("oree\n");
    const undo = o.editor as unknown as { undo(): boolean };
    undo.undo();
    expect(texts(o)).toEqual(["one", "two", "three"]);
    expect(view.state.doc.textContent).toBe("onetwothree");
  });

  it("cut of 5 lines and paste give the input", async () => {
    const input = "a*b_c [x](y) <b>\n  two\tsp  \n# h\n1. x\n\\back\n";
    const o = await start(input);
    const lines = texts(o);
    range(o, [lines[0]!, 0], [lines[4]!, lines[4]!.length]);
    const { items } = clipboardEvent(o, "cut");
    expect(items["text/plain"]).toBe(input.slice(0, -1));
    expect(texts(o)).toEqual([""]);
    paste(o, items);
    expect(fileText(o)).toBe(input);
  });

  it("select all, cut, paste gives the same bytes", async () => {
    const input = "  a\tb  \n\n\u0000x\u0001y\n<z> \\ *\n";
    const o = await start(input);
    selectAll(o);
    const { items } = clipboardEvent(o, "cut");
    paste(o, items);
    expect(texts(o)).toEqual(["  a\tb  ", "", "\u0000x\u0001y", "<z> \\ *"]);
    expect(fileText(o)).toBe(input);
  });

  it("does not delete on cut when the editor is read-only", async () => {
    const o = await start("keep\n");
    range(o, ["keep", 0], ["keep", 4]);
    o.editor.isEditable = false;
    const { items } = clipboardEvent(o, "cut");
    expect(items).toEqual({ "text/plain": "keep" });
    expect(texts(o)).toEqual(["keep"]);
  });

  it("gives the exact text to a drag out of the editor", async () => {
    const o = await start("a<b\n*c*\n");
    selectAll(o);
    const view = viewOf(o.editor as never);
    const slice = view.state.selection.content();
    const serialized = view.someProp("clipboardTextSerializer", (serialize) => serialize(slice, view));
    expect(serialized).toBe("a<b\n*c*");
  });
});

describe("the drag data of a plain text profile", () => {
  function dragstart(o: Opened): string[] {
    const items: Record<string, string> = {};
    const dataTransfer = {
      files: [],
      get types() {
        return Object.keys(items);
      },
      setData: (type: string, value: string) => void (items[type] = value),
      getData: (type: string) => items[type] ?? "",
      clearData: (type?: string) => (type === undefined ? Object.keys(items) : [type]).forEach((t) => delete items[t]),
    };
    const event = new Event("dragstart", { bubbles: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    viewOf(o.editor as never).dom.dispatchEvent(event);
    return Object.keys(items);
  }

  it("has no text/html after the dragstart of ProseMirror", async () => {
    const o = await start("a<b\n");
    expect(dragstart(o)).not.toContain("text/html");
  });

  it("keeps text/html for Markdown", async () => {
    const o = await start("# T\n", markdownProfile);
    expect(dragstart(o)).toContain("text/html");
  });
});

describe("copy in the Markdown profile", () => {
  it("still puts Markdown on text/plain and HTML on text/html", async () => {
    const o = await start("# Title\n\nsome **bold** text\n", markdownProfile);
    selectAll(o);
    const { items } = clipboardEvent(o, "copy");
    expect(items["text/plain"]).toContain("# Title");
    expect(items["text/plain"]).toContain("**bold**");
    expect(items["text/html"]).toContain("<strong>");
    expect(items["blocknote/html"]).toBeDefined();
  });
});
