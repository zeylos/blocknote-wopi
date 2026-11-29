// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { openCollab, select, textPos, tick, typeText } from "./support/editor";
import { open, profile, roundtrip, save, viaYjs } from "./support/pipeline";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function roundtripBytes(text: string): string {
  const result = profile.parse(encoder.encode(text));
  if (!result.ok) throw new Error(result.error.message);
  return decoder.decode(profile.serialise(viaYjs(result.blocks), result.meta));
}

describe("inline math with two dollar signs", () => {
  it("keeps the source form at the first save", () => {
    expect(roundtrip("a $$b$$ c\n")).toBe("a $$b$$ c\n");
  });

  it("keeps the single form", () => {
    expect(roundtrip("a $b$ c\n")).toBe("a $b$ c\n");
  });

  it("keeps the form of each span in one paragraph", () => {
    expect(roundtrip("$$x$$ and $y$ and $$z$$\n")).toBe("$$x$$ and $y$ and $$z$$\n");
  });

  it("keeps the source form inside bold text", () => {
    expect(roundtrip("**$$b$$ c**\n")).toBe("**$$b$$ c**\n");
  });

  it("keeps the source form after an edit of the paragraph", async () => {
    const opened = await openCollab("a $$b$$ c\n");
    select(opened.editor, textPos(opened.editor, " c", 2));
    typeText(opened.editor, "!");
    await tick(5);
    expect(opened.save()).toBe("a $$b$$ c!\n");
  });

  it("keeps a span whose value holds a dollar sign", () => {
    expect(roundtrip("a $$b\\$c$$ d\n")).toBe("a $$b\\$c$$ d\n");
  });

  describe("in the saved blocks", () => {
    const math = (value: string, styles: object = {}) => ({ type: "text", text: value, styles: { inlineMath: true, ...styles } });
    const plain = (value: string) => ({ type: "text", text: value, styles: {} });
    const double = { mathDouble: true };
    const meta = open("x\n").meta;
    const saved = (content: unknown[]) => save(viaYjs([{ type: "paragraph", props: {}, content, children: [] }] as never), meta);

    // Two math spans in a row read as one span: no form keeps both, so the write is stable and keeps every character.
    it.each([
      ["a double span before a single span", [math("x", double), math("y")]],
      ["a single span before a double span", [math("x"), math("y", double)]],
    ])("writes %s in the single form", (_name, content) => {
      const out = saved(content);
      expect(out).toBe("$x$$y$\n");
      expect(roundtrip(out)).toBe(out);
    });

    it("keeps the double form next to text", () => {
      expect(saved([math("x", double), plain(" y")])).toBe("$$x$$ y\n");
      expect(saved([plain("y "), math("x", double)])).toBe("y $$x$$\n");
    });

    it("keeps the double form next to a dollar sign of the text", () => {
      expect(saved([math("x", double), plain("$y")])).toBe("$$x$$\\$y\n");
      expect(saved([plain("y$"), math("x", double)])).toBe("y\\$$$x$$\n");
    });

    it("keeps the double form when a tag separates two spans", () => {
      const tag = { type: "htmlInline", props: { value: "<b>" } };
      expect(saved([math("x", double), tag, math("y")])).toBe("$$x$$<b>$y$\n");
    });

    it("keeps the double form inside a mark that ends before the next span", () => {
      expect(saved([math("x", { mathDouble: true, bold: true }), math("y")])).toBe("**$$x$$**$y$\n");
    });

    it.each([
      ["a dollar sign inside", "a$b", "$$a$b$$"],
      ["a dollar sign at the start", "$a", "$$ $a $$"],
      ["a dollar sign alone", "$", "$$ $ $$"],
      ["a dollar sign at the end", "a$", "$$ a$ $$"],
      ["a space at the start", " x", "$ x$"],
      ["a space at the end", "x ", "$x $"],
    ])("refuses the double form for a value with %s", (_name, value, written) => {
      const out = saved([plain("p "), math(value, double)]);
      expect(out).toBe(`p ${written}\n`);
      expect(roundtrip(out)).toBe(out);
    });

    it("refuses the double form for a value that holds a line end", () => {
      expect(roundtrip("a $$b\nc$$ d\n")).toBe("a $b\nc$ d\n");
    });

    it("refuses the double form in a table cell", () => {
      expect(roundtrip("| h |\n| - |\n| $$x$$ |\n")).toBe("| h |\n| - |\n| $x$ |\n");
    });
  });
});

describe("an alert line with trailing spaces", () => {
  it("stays an alert", () => {
    expect(roundtrip("> [!NOTE]  \n> text\n")).toBe("> [!NOTE]\n> text\n");
  });

  it("stays a normal quote when a backslash ends the line", () => {
    expect(roundtrip("> [!TIP]\\\n> text\n")).toBe("> \\[!TIP]\\\n> text\n");
  });

  it("stays a normal quote when the tag is escaped", () => {
    expect(roundtrip("> \\[!TIP]\n> text\n")).toBe("> \\[!TIP]\n> text\n");
  });

  it("keeps the alert after an edit of its text", async () => {
    const opened = await openCollab("> [!WARNING]   \n> text\n");
    select(opened.editor, textPos(opened.editor, "text", 4));
    typeText(opened.editor, "!");
    await tick(5);
    expect(opened.save()).toBe("> [!WARNING]\n> text!\n");
  });
});

describe("the line ending of the file", () => {
  it("keeps a file that has only CR line ends", () => {
    expect(roundtripBytes("a\rb\r")).toBe("a\rb\r");
    expect(roundtripBytes("# t\r\rtext\rmore\r")).toBe("# t\r\rtext\rmore\r");
  });

  it("keeps the majority style of a mixed file", () => {
    expect(roundtripBytes("a\rb\rc\r\nd\n")).toBe("a\rb\rc\rd\r");
    expect(roundtripBytes("a\r\nb\r\nc\rd\n")).toBe("a\r\nb\r\nc\r\nd\r\n");
    expect(roundtripBytes("a\nb\nc\rd\r\n")).toBe("a\nb\nc\nd\n");
  });
});

describe("the size limit of the profile", () => {
  it("is on the profile and agrees with parse", () => {
    expect(profile.maxBytes).toBe(1024 * 1024);
    expect(profile.parse(new Uint8Array(profile.maxBytes + 1).fill(97))).toMatchObject({ ok: false, error: { code: "too-large" } });
  });
});
