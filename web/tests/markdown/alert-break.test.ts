// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { checkMarkdown } from "../../src/profiles/markdown/check";
import { isAlertType } from "../../src/profiles/markdown/to-blocks";
import { profile, roundtrip } from "./support/pipeline";

const encoder = new TextEncoder();
const check = (markdown: string) => checkMarkdown(encoder.encode(markdown));
const TYPES = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"];

interface QuoteBlock {
  type: string;
  props?: { alert?: string };
  children?: QuoteBlock[];
}

function firstQuote(markdown: string): QuoteBlock | undefined {
  const result = profile.parse(encoder.encode(markdown));
  if (!result.ok) throw new Error(result.error.message);
  const find = (blocks: QuoteBlock[]): QuoteBlock | undefined => {
    for (const block of blocks) {
      if (block.type === "quote") return block;
      const inner = find(block.children ?? []);
      if (inner) return inner;
    }
    return undefined;
  };
  return find(result.blocks as unknown as QuoteBlock[]);
}

function allQuotes(markdown: string): QuoteBlock[] {
  const result = profile.parse(encoder.encode(markdown));
  if (!result.ok) throw new Error(result.error.message);
  const out: QuoteBlock[] = [];
  const walk = (blocks: QuoteBlock[]) => {
    for (const block of blocks) {
      if (block.type === "quote") out.push(block);
      walk(block.children ?? []);
    }
  };
  walk(result.blocks as unknown as QuoteBlock[]);
  return out;
}

describe.each(TYPES)("a note %s with trailing spaces after the tag", (type) => {
  const lower = type.toLowerCase();

  it("is a note, and the check finds no change", () => {
    const text = `> [!${type}]  \n> a\n`;
    expect(firstQuote(text)?.props?.alert).toBe(type);
    expect(roundtrip(text)).toBe(`> [!${type}]\n> a\n`);
    expect(check(text)).toEqual({ class: "none" });
  });

  it("is a note in lower case", () => {
    const text = `> [!${lower}]  \n> a\n`;
    expect(roundtrip(text)).toBe(`> [!${lower}]\n> a\n`);
    expect(check(text)).toEqual({ class: "none" });
  });

  // GitHub shows an alert only in a top-level quote, so a nested quote keeps the hard break.
  it("is no note in a nested quote, in a list item, and in deeper containers", () => {
    const CASES: [string, string][] = [
      [`> > [!${type}]  \n> > a\n`, `> > \\[!${type}]\\\n> > a\n`],
      [`- > [!${type}]  \n  > a\n`, `- > \\[!${type}]\\\n  > a\n`],
      [`> > > [!${type}]  \n> > > a\n`, `> > > \\[!${type}]\\\n> > > a\n`],
      [`1. > [!${type}]  \n   > a\n`, `1. > \\[!${type}]\\\n   > a\n`],
      [`- > > [!${type}]  \n  > > a\n`, `- > > \\[!${type}]\\\n  > > a\n`],
    ];
    for (const [text, expected] of CASES) {
      expect(allQuotes(text).map((quote) => quote.props?.alert)).not.toContain(type);
      expect(roundtrip(text)).toBe(expected);
      expect(roundtrip(expected)).toBe(expected);
      expect(check(text)).toEqual({ class: "none" });
    }
  });

  it("keeps a nested note with a plain line end as a note", () => {
    expect(allQuotes(`> > [!${type}]\n> > a\n`).map((quote) => quote.props?.alert)).toContain(type);
  });
});

describe.each(TYPES)("a tag %s that ends with a backslash break", (type) => {
  const lower = type.toLowerCase();

  it("stays a normal quote, and the check finds no change", () => {
    const text = `> [!${type}]\\\n> a\n`;
    expect(firstQuote(text)?.props?.alert).toBe("");
    expect(roundtrip(text)).toBe(`> \\[!${type}]\\\n> a\n`);
    expect(check(text)).toEqual({ class: "none" });
  });

  it("stays a normal quote in lower case, in a nested quote, and in a list item", () => {
    for (const text of [`> [!${lower}]\\\n> a\n`, `> > [!${type}]\\\n> > a\n`, `- > [!${type}]\\\n  > a\n`]) {
      expect(check(text)).toEqual({ class: "none" });
      expect(roundtrip(text)).toContain(`\\[!${text.includes(lower) ? lower : type}]\\`);
    }
  });
});

describe("a tag that is no tag line", () => {
  it("keeps a quote with text after the tag on the same line as a normal quote", () => {
    for (const type of TYPES) {
      const text = `> [!${type}] text on the same line\n> a\n`;
      expect(firstQuote(text)?.props?.alert).toBe("");
      expect(check(text)).toEqual({ class: "none" });
      expect(roundtrip(text)).toBe(`> \\[!${type}] text on the same line\n> a\n`);
    }
  });

  it("keeps a quote with an escaped tag as a normal quote", () => {
    const text = "> \\[!NOTE]\n> a\n";
    expect(firstQuote(text)?.props?.alert).toBe("");
    expect(roundtrip(text)).toBe(text);
    expect(check(text)).toEqual({ class: "none" });
  });
});

describe("a tag that is no GitHub alert type", () => {
  // The expected text is a normal quote that keeps its break.
  const CASES: [string, string, string][] = [
    ["FOO", "  ", "> \\[!FOO]\\\n> body\n"],
    ["FOO", "\\", "> \\[!FOO]\\\n> body\n"],
    ["x", "  ", "> \\[!x]\\\n> body\n"],
    ["x", "\\", "> \\[!x]\\\n> body\n"],
    ["NOTES", "  ", "> \\[!NOTES]\\\n> body\n"],
    ["NOTES", "\\", "> \\[!NOTES]\\\n> body\n"],
    ["NOTE2", "  ", "> \\[!NOTE2]\\\n> body\n"],
    ["NOTE2", "\\", "> \\[!NOTE2]\\\n> body\n"],
    ["", "  ", "> \\[!]\\\n> body\n"],
    ["", "\\", "> \\[!]\\\n> body\n"],
  ];

  it.each(CASES)("keeps the break after the tag [!%s] and a line end %j", (tag, ending, expected) => {
    const text = `> [!${tag}]${ending}\n> body\n`;
    expect(roundtrip(text)).toBe(expected);
    expect(roundtrip(expected)).toBe(expected);
    expect(check(text)).toEqual({ class: "none" });
  });

  it("keeps the break in a nested quote and in a list item", () => {
    expect(roundtrip("> > [!FOO]  \n> > body\n")).toBe("> > \\[!FOO]\\\n> > body\n");
    expect(roundtrip("- > [!FOO]  \n  > body\n")).toBe("- > \\[!FOO]\\\n  > body\n");
  });

  it("keeps the bytes of a tag with no break", () => {
    expect(roundtrip("> [!FOO]\n> body\n")).toBe("> [!FOO]\n> body\n");
    expect(roundtrip("> [!NOTE2]\n> body\n")).toBe("> \\[!NOTE2]\n> body\n");
  });

  it("is no alert when trailing spaces follow the tag", () => {
    expect(firstQuote("> [!FOO]  \n> body\n")?.props?.alert).toBe("");
  });
});

describe("the five alert types in any letter case", () => {
  it.each(["NOTE", "note", "Note", "nOtE", "tip", "Tip", "IMPORTANT", "important", "Important", "WARNING", "warning", "Warning", "CAUTION", "caution", "Caution"])(
    "keeps %s as an alert with trailing spaces",
    (tag) => {
      const text = `> [!${tag}]  \n> body\n`;
      expect(firstQuote(text)?.props?.alert).toBe(tag);
      expect(roundtrip(text)).toBe(`> [!${tag}]\n> body\n`);
      expect(check(text)).toEqual({ class: "none" });
    },
  );

  it("tells the five types from other tags in one helper", () => {
    for (const tag of ["NOTE", "tip", "Important", "wArNiNg", "CAUTION"]) expect(isAlertType(tag)).toBe(true);
    for (const tag of ["FOO", "x", "NOTES", "NOTE2", "", "NOT"]) expect(isAlertType(tag)).toBe(false);
  });
});
