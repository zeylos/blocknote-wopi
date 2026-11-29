// @vitest-environment jsdom
import type { Transaction } from "prosemirror-state";
import { TextSelection } from "prosemirror-state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { insertLines } from "../../src/app/pasteInsert";
import { select, textPos, viewOf } from "../markdown/support/editor";
import { txtProfile } from "../../src/profiles/txt";
import { open, texts, type Opened } from "./support/paste";

const opened: Opened[] = [];
afterEach(() => opened.splice(0).forEach((o) => o.el.remove()));

async function start(text: string): Promise<Opened> {
  const o = await open(text, txtProfile);
  opened.push(o);
  return o;
}

/** The loop that `insertLines` had before the single replace step: one split and one insert for each line. */
function oldInsertLines(o: Opened, text: string): void {
  const lines = text.split(/\r\n|\r|\n/);
  o.editor.transact((tr: Transaction) => {
    if (!tr.selection.empty) tr.deleteSelection();
    const { blockContainer, paragraph } = tr.doc.type.schema.nodes;
    const types = [{ type: blockContainer! }, { type: paragraph! }];
    let pos = tr.selection.from;
    lines.forEach((line, index) => {
      if (index > 0) {
        tr.split(pos, 2, types);
        pos += 4;
      }
      if (line !== "") {
        tr.insertText(line, pos);
        pos += line.length;
      }
    });
    tr.setSelection(TextSelection.near(tr.doc.resolve(pos), -1));
  });
}

const withoutIds = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, item: unknown) => (key === "id" ? undefined : item)));
const shape = (o: Opened) => {
  const { doc, selection } = viewOf(o.editor as never).state;
  return { doc: withoutIds(doc.toJSON()), from: selection.from, to: selection.to };
};

describe("insertLines makes one transaction with one replace step", () => {
  const stepsFor = async (count: number) => {
    const o = await start("head\ntail\n");
    select(o.editor as never, textPos(o.editor as never, "head", 2));
    const view = viewOf(o.editor as never);
    const dispatched: Transaction[] = [];
    const dispatch = view.dispatch.bind(view);
    vi.spyOn(view, "dispatch").mockImplementation((tr: Transaction) => {
      dispatched.push(tr);
      dispatch(tr);
    });
    insertLines(o.editor as never, Array.from({ length: count }, (_, i) => `line ${i}`).join("\n"));
    expect(texts(o)).toHaveLength(count + 1);
    return { transactions: dispatched.length, steps: dispatched.reduce((total, tr) => total + tr.steps.length, 0) };
  };

  it("keeps the count of transactions and of steps when the text has more lines", async () => {
    const small = await stepsFor(3);
    const large = await stepsFor(2000);
    expect(small.transactions).toBe(1);
    expect(large).toEqual(small);
    expect(large.steps).toBeLessThanOrEqual(2);
  });
});

describe("insertLines gives the result of the old loop", () => {
  const cases: [string, string, (o: Opened) => void, string][] = [
    ["in the middle of a line", "abcd\nz\n", (o) => select(o.editor as never, textPos(o.editor as never, "abcd", 2)), "1\n2\n3"],
    ["at the start of a line", "abcd\nz\n", (o) => select(o.editor as never, textPos(o.editor as never, "abcd", 0)), "1\n2"],
    ["at the end of a line", "abcd\nz\n", (o) => select(o.editor as never, textPos(o.editor as never, "abcd", 4)), "1\n2\n"],
    ["in an empty line", "a\n\nb\n", (o) => select(o.editor as never, textPos(o.editor as never, "a", 1) + 4), "x\n\ny"],
    ["over a selection of two lines", "abc\ndef\n", (o) => select(o.editor as never, textPos(o.editor as never, "abc", 1), textPos(o.editor as never, "def", 2)), "1\n2\n3"],
    ["with empty lines and outer spaces", "ab\n", (o) => select(o.editor as never, textPos(o.editor as never, "ab", 1)), "\n  x  \n\n\n"],
    ["with one line", "ab\n", (o) => select(o.editor as never, textPos(o.editor as never, "ab", 1)), " X "],
    ["with a lone empty line end", "ab\n", (o) => select(o.editor as never, textPos(o.editor as never, "ab", 1)), "\n"],
    ["with CR and CRLF", "ab\n", (o) => select(o.editor as never, textPos(o.editor as never, "ab", 1)), "1\r2\r\n3\n4"],
  ];
  for (const [name, file, place, text] of cases) {
    it(name, async () => {
      const a = await start(file);
      const b = await start(file);
      place(a);
      place(b);
      insertLines(a.editor as never, text);
      oldInsertLines(b, text);
      expect(shape(a)).toEqual(shape(b));
    });
  }

  it("keeps the child of the caret block with the tail", async () => {
    const make = async () => {
      const o = await start("abcd\n");
      const [block] = o.editor.document;
      o.editor.updateBlock(block!, { children: [{ type: "paragraph", content: "kid" }] } as never);
      select(o.editor as never, textPos(o.editor as never, "abcd", 2));
      return o;
    };
    const a = await make();
    const b = await make();
    insertLines(a.editor as never, "1\n2\n3");
    oldInsertLines(b, "1\n2\n3");
    expect(shape(a)).toEqual(shape(b));
    expect(viewOf(a.editor as never).state.doc.textContent).toBe("ab123cdkid");
  });
});
