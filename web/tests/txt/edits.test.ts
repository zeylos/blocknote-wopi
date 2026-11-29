// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { readFeatureCorpus } from "./support/corpus";
import { key, openCollab, select, textPos, typeText } from "./support/editor";

type Sep = "\n" | "\r\n" | "\r";
interface Model {
  lines: string[];
  /** The line end before each line from the second one on. `seps[i]` is before `lines[i + 1]`. */
  seps: Sep[];
  final: Sep | "";
}

const LINES = ["alpha", "bravo", "charlie", "delta"];
const SHAPES: Record<string, { seps: Sep[]; final: Sep }> = {
  lf: { seps: ["\n", "\n", "\n"], final: "\n" },
  crlf: { seps: ["\r\n", "\r\n", "\r\n"], final: "\r\n" },
  cr: { seps: ["\r", "\r", "\r"], final: "\r" },
};

const UNITS = /[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+/g;
const unitsOf = (text: string): string[] => text.match(UNITS) ?? [];

/** The lines of `before` (with their line ends) that are not byte-equal in place at the start or the end of `after`. */
function changedUnits(before: string, after: string): number {
  const a = unitsOf(before);
  const b = unitsOf(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return a.length - head - tail;
}

const render = (m: Model): string => m.lines.map((line, i) => (i === 0 ? line : `${m.seps[i - 1]}${line}`)).join("") + m.final;

function majority(m: Model): Sep {
  const all = [...m.seps, ...(m.final ? [m.final] : [])];
  const count = (s: Sep) => all.filter((x) => x === s).length;
  return count("\r") > count("\n") && count("\r") > count("\r\n") ? "\r" : count("\r\n") > count("\n") ? "\r\n" : "\n";
}

interface Operation {
  name: string;
  run: (editor: Awaited<ReturnType<typeof openCollab>>["editor"]) => void;
  apply: (m: Model, maj: Sep) => void;
  /** The most lines of the file that this edit can change. */
  touches: number;
}

const OPERATIONS: Operation[] = [
  {
    name: "change the text of one line",
    touches: 1,
    run: (e) => {
      select(e, textPos(e, "bravo", 5));
      typeText(e, "!");
    },
    apply: (m) => void (m.lines[1] += "!"),
  },
  {
    name: "split a line in the middle",
    touches: 1,
    run: (e) => {
      select(e, textPos(e, "bravo", 2));
      key(e, "Enter");
    },
    apply: (m, maj) => {
      m.lines.splice(1, 1, "br", "avo");
      m.seps.splice(1, 0, maj);
    },
  },
  {
    name: "join two lines",
    touches: 2,
    run: (e) => {
      select(e, textPos(e, "charlie", 0));
      key(e, "Backspace");
    },
    apply: (m) => {
      m.lines.splice(1, 2, "bravocharlie");
      m.seps.splice(1, 1);
    },
  },
  {
    name: "delete a line",
    touches: 1,
    run: (e) => {
      const block = e.document.find((b) => JSON.stringify(b.content).includes("bravo"));
      e.removeBlocks([block as never]);
    },
    apply: (m) => {
      m.lines.splice(1, 1);
      m.seps.splice(0, 1);
    },
  },
  {
    name: "add a line at the end",
    touches: 1,
    run: (e) => {
      select(e, textPos(e, "delta", 5));
      key(e, "Enter");
      typeText(e, "echo");
    },
    apply: (m, maj) => {
      m.lines.push("echo");
      m.seps.push(maj);
    },
  },
  {
    name: "hard break in a line",
    touches: 1,
    run: (e) => {
      select(e, textPos(e, "bravo", 2));
      key(e, "Enter", { shiftKey: true });
    },
    apply: (m, maj) => {
      m.lines.splice(1, 1, "br", "avo");
      m.seps.splice(1, 0, maj);
    },
  },
];

const cases = Object.keys(SHAPES).flatMap((shape) => [true, false].map((newline) => [shape, newline] as const));

describe.each(cases)("uniform files: only the edited line changes: %s file, final newline %s", (shape, newline) => {
  const model = (): Model => {
    const s = SHAPES[shape];
    return { lines: [...LINES], seps: [...(s?.seps ?? [])], final: newline ? (s?.final ?? "") : "" };
  };

  it("keeps the bytes with no edit", async () => {
    const m = model();
    const opened = await openCollab(render(m));
    try {
      expect(opened.save()).toBe(render(m));
    } finally {
      opened.editor.unmount();
    }
  });

  it.each(OPERATIONS.map((op) => [op.name, op] as const))("%s", async (_name, op) => {
    const m = model();
    const opened = await openCollab(render(m));
    try {
      op.run(opened.editor);
      op.apply(m, majority(m));
      const before = render(model());
      const saved = opened.save();
      expect(JSON.stringify(saved)).toBe(JSON.stringify(render(m)));
      expect(changedUnits(before, saved)).toBeLessThanOrEqual(op.touches);
    } finally {
      opened.editor.unmount();
    }
  });

  it("empties the whole document", async () => {
    const m = model();
    const opened = await openCollab(render(m));
    try {
      opened.editor.replaceBlocks(opened.editor.document, [{ type: "paragraph" }] as never);
      const saved = opened.save();
      expect(saved).toBe(m.final);
    } finally {
      opened.editor.unmount();
    }
  });
});

interface MixedCase {
  name: string;
  input: string;
  run: (editor: Awaited<ReturnType<typeof openCollab>>["editor"]) => void;
  /** The bytes that the profile saves now. */
  saved: string;
  /** The bytes that a text editor gives for the same action. */
  expected: string;
}

const MIXED_CASES: MixedCase[] = [
  {
    name: "delete a line whose line end differs",
    input: "a\nb\r\nc\nd\n",
    run: (e) => {
      select(e, textPos(e, "b", 0), textPos(e, "c", 0));
      key(e, "Backspace");
    },
    saved: "a\r\nc\nd\n",
    expected: "a\nc\nd\n",
  },
  {
    name: "Enter at the start of a line that has its own line end",
    input: "a\nb\r\nc\nd\n",
    run: (e) => {
      select(e, textPos(e, "c", 0));
      key(e, "Enter");
    },
    saved: "a\nb\n\r\nc\nd\n",
    expected: "a\nb\r\n\nc\nd\n",
  },
  {
    name: "remove the last line when the final line end differs from the majority",
    input: "x\r\ny\r\nz\n",
    run: (e) => e.removeBlocks([e.document[2] as never]),
    saved: "x\r\ny\n",
    expected: "x\r\ny\r\n",
  },
  {
    name: "a block that becomes the first block keeps its hidden prop, and the prop shows again later",
    input: "a\r\nb\nc\nd\n",
    run: (e) => {
      e.removeBlocks([e.document[0] as never]);
      select(e, textPos(e, "b", 0));
      key(e, "Enter");
    },
    saved: "\r\nb\nc\nd\n",
    expected: "\nb\nc\nd\n",
  },
];

describe("mixed files: known limit", () => {
  it.each(MIXED_CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const opened = await openCollab(c.input);
    try {
      expect(opened.save()).toBe(c.input);
      c.run(opened.editor);
      const saved = opened.save();
      expect(JSON.stringify(saved)).toBe(JSON.stringify(c.saved));
      expect(saved).not.toBe(c.expected);
      // The text of each line is the same as in the text editor result: only line end bytes differ.
      const texts = (x: string) => x.split(/\r\n|\r|\n/).filter((line) => line !== "");
      expect(texts(saved)).toEqual(texts(c.expected));
    } finally {
      opened.editor.unmount();
    }
  });
});

describe("mixed feature files: a text change touches one line", () => {
  const names = ["43-crlf-one-lf.txt", "44-lf-final-crlf.txt", "45-cr-one-crlf.txt"];
  it.each(names)("%s", async (name) => {
    const bytes = readFeatureCorpus().find((f) => f.name === name)?.bytes;
    if (!bytes) throw new Error(`missing feature file ${name}`);
    const input = new TextDecoder().decode(bytes);
    const opened = await openCollab(input);
    try {
      expect(opened.save()).toBe(input);
      select(opened.editor, textPos(opened.editor, "two", 3));
      typeText(opened.editor, "!");
      const saved = opened.save();
      expect(saved).toBe(input.replace("two", "two!"));
      expect(changedUnits(input, saved)).toBe(1);
    } finally {
      opened.editor.unmount();
    }
  });
});
