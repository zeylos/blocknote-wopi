// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { checkMarkdown, compareMarkdown, summarise } from "../../src/profiles/markdown/check";
import { open, roundtrip, save, viaYjs } from "./support/pipeline";

const encoder = new TextEncoder();
const check = (markdown: string) => checkMarkdown(encoder.encode(markdown));

describe("a span with two dollar signs next to a break", () => {
  // A break is a leaf of its own, so it never changes the form of the span next to it.
  const CASES: [string, string][] = [
    ["a $$x$$\\\nb\n", "a $$x$$\\\nb\n"],
    ["$$x$$  \nb\n", "$$x$$\\\nb\n"],
    ["**$$x$$**\\\nb\n", "**$$x$$**\\\nb\n"],
    ["*$$x$$*  \nb\n", "*$$x$$*\\\nb\n"],
    ["a $$x$$\nb\n", "a $$x$$\nb\n"],
    ["- a $$x$$\\\n  b\n", "- a $$x$$\\\n  b\n"],
    ["> a $$x$$\\\n> b\n", "> a $$x$$\\\n> b\n"],
    ["a\\\n$$x$$ b\n", "a\\\n    $$x$$ b\n"],
    ["a $$x$$\\\n$$y$$ b\n", "a $$x$$\\\n    $$y$$ b\n"],
    ["$$x$$ and $$y$$\\\nb\n", "$$x$$ and $$y$$\\\nb\n"],
  ];

  it.each(CASES)("keeps the form in %j", (input, expected) => {
    expect(roundtrip(input)).toBe(expected);
    expect(roundtrip(expected)).toBe(expected);
    expect(check(input)).toEqual({ class: "none" });
  });

  it("keeps the form when the break is part of the run of the span", () => {
    const math = { type: "text", text: "x\n", styles: { inlineMath: true, mathDouble: true } };
    const tail = { type: "text", text: "y", styles: {} };
    const meta = open("x\n").meta;
    const saved = save(viaYjs([{ type: "paragraph", props: {}, content: [math, tail], children: [] }] as never), meta);
    expect(saved).toBe("$$x$$\\\ny\n");
  });

  it("keeps the single form of a span next to a break", () => {
    expect(roundtrip("a $x$\\\nb\n")).toBe("a $x$\\\nb\n");
  });
});

describe("the check sees the form of a math span", () => {
  it("finds a math-form change when the form changes", () => {
    expect(compareMarkdown("a $$x$$ b\n", "a $x$ b\n")).toEqual([{ kind: "math-form", line: 1 }]);
    expect(compareMarkdown("a $x$ b\n", "a $$x$$ b\n")).toEqual([{ kind: "math-form", line: 1 }]);
  });

  it("finds no change when the form stays", () => {
    expect(compareMarkdown("a $$x$$ b\n", "a $$x$$ b\n")).toEqual([]);
    expect(compareMarkdown("a $x$ b\n", "a $x$ b\n")).toEqual([]);
  });

  it("reads the form of each span of a paragraph", () => {
    expect(compareMarkdown("$$x$$ and $y$\n", "$$x$$ and $$y$$\n")).toEqual([{ kind: "math-form", line: 1 }]);
  });

  it("finds a math-form change in a quote, a list item, and a table cell", () => {
    expect(compareMarkdown("> a $$x$$\n", "> a $x$\n")).toEqual([{ kind: "math-form", line: 1 }]);
    expect(compareMarkdown("- a $$x$$\n", "- a $x$\n")).toEqual([{ kind: "math-form", line: 1 }]);
    expect(compareMarkdown("| a |\n|---|\n| $$x$$ |\n", "| a |\n|---|\n| $x$ |\n")).toEqual([{ kind: "math-form", line: 1 }]);
  });
});

// The codec writes `$x$` where `$$x$$` has no safe form: in a table cell, with a line end inside, and next to another span.
// GitHub shows `$$x$$` in a paragraph as display math, so the change is a notice: `mild`, kind `math-form`.
describe("a span that falls back to the single form", () => {
  it.each([
    ["in a table cell", "| a |\n|---|\n| $$x$$ |\n", "| a |\n| - |\n| $x$ |\n"],
    ["with a line end inside", "a $$x\ny$$ b\n", "a $x\ny$ b\n"],
    ["next to another span", "a $$x$$$$y$$ b\n", "a $x$$$$y$ b\n"],
    ["with a space at the edge", "a $$x $$ b\n", "a $x $ b\n"],
  ])("gives a mild result %s", (_name, input, saved) => {
    expect(roundtrip(input)).toBe(saved);
    const result = check(input);
    expect(result.class).toBe("mild");
    expect(result).toMatchObject({ items: [{ kind: "math-form" }], total: 1 });
  });

  it("gives the line of a table cell", () => {
    expect(check("text\n\n| a |\n|---|\n| $$x$$ |\n")).toEqual({ class: "mild", items: [{ kind: "math-form", line: 3 }], total: 1 });
  });

  it("gives a risky result when the formula text changes too", () => {
    expect(compareMarkdown("a $$x$$ b\n", "a $y$ b\n")).toEqual([{ kind: "text", line: 1 }]);
    expect(compareMarkdown("a $$x$$ b\n", "a $x$ c\n")).toEqual([{ kind: "text", line: 1 }]);
    expect(summarise(compareMarkdown("a $$x$$ b\n", "a $y$ b\n")).class).toBe("risky");
  });

  // The check does not run the editor, so it sees one span here. The Yjs passage splits the span, which the check cannot see.
  it("gives a mild result for a span with a line end that a hard break follows", () => {
    expect(check("a $$x\ny$$\\\nb\n")).toEqual({ class: "mild", items: [{ kind: "math-form", line: 1 }], total: 1 });
  });

  it("gives a risky result, with the risky item first, for a form change and a real change", () => {
    const result = check("| a |\n|---|\n| $$x$$ |\n\n| h |\n|---|\n| 1 | 2 |\n");
    expect(result).toEqual({ class: "risky", items: [{ kind: "columns", line: 5 }, { kind: "math-form", line: 1 }], total: 2 });
  });

  it("puts a risky item before a math-form item in a summary", () => {
    expect(summarise([{ kind: "math-form", line: 3 }, { kind: "link", line: 6 }])).toEqual({
      class: "risky",
      items: [{ kind: "link", line: 6 }, { kind: "math-form", line: 3 }],
      total: 2,
    });
  });

  it("gives no change for a file in the single form, which is stable", () => {
    for (const input of ["| a |\n| - |\n| $x$ |\n", "a $x\ny$ b\n", "a $x$$$$y$ b\n"]) expect(check(input)).toEqual({ class: "none" });
  });
});
