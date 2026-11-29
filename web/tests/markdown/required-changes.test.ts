// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProfileBlock, ProfileMeta } from "../../src/profiles";
import { LIMITS } from "../../src/profiles/markdown/limits";
import { key, makeEditor, openCollab, select, textPos, tick, typeText, viewOf } from "./support/editor";
import { open, profile, roundtrip, save, viaYjs } from "./support/pipeline";

const META: ProfileMeta = { eol: "lf", finalNewline: "1", bom: "0" };
const encoder = new TextEncoder();
const RULE_LINE = /^\s*([-*_])(\s*\1){2,}\s*$/;

interface Shape {
  type: string;
  checked?: boolean;
  children: Shape[];
}

interface Loose {
  type: string;
  props?: Record<string, unknown>;
  children?: Loose[];
}

const shape = (blocks: readonly Loose[]): Shape[] =>
  blocks.map((b) => ({
    type: b.type,
    ...(b.type === "checkListItem" ? { checked: !!b.props?.["checked"] } : {}),
    children: shape(b.children ?? []),
  }));

const text = (value: string, styles: Record<string, unknown> = {}) => ({ type: "text", text: value, styles });
const block = (type: string, props: Record<string, unknown> = {}, children: ProfileBlock[] = [], content?: unknown): ProfileBlock =>
  ({ type, props, children, ...(content === undefined ? {} : { content }) }) as unknown as ProfileBlock;
const check = (checked: boolean, children: ProfileBlock[] = []) => block("checkListItem", { checked }, children);
const chain = (type: string, depth: number): ProfileBlock => {
  let inner: ProfileBlock | undefined;
  for (let i = 0; i < depth; i++) inner = block(type, {}, inner ? [inner] : []);
  return inner as ProfileBlock;
};
const typesOf = (markdown: string) => shape(open(markdown).blocks as Loose[]);
const ruleLines = (markdown: string) => markdown.split("\n").filter((line) => RULE_LINE.test(line));

describe("required change 2: a leading thematic break", () => {
  const SOURCE = "***\n\n- one\n- two\n\n> quoted\n\n1. first\n2. second\n";
  const KINDS = ["divider", "bulletListItem", "bulletListItem", "quote", "numberedListItem", "numberedListItem"];

  it("keeps the list, quote and ordered list after the second open", () => {
    const first = roundtrip(SOURCE);
    expect(first).toBe(SOURCE);
    expect(typesOf(first).map((b) => b.type)).toEqual(KINDS);
    expect(roundtrip(first)).toBe(first);
  });

  it("writes a leading divider as three stars", () => {
    expect(save(viaYjs([block("divider"), block("bulletListItem", {}, [], [text("a")])]), META)).toBe("***\n\n- a\n");
  });

  it("keeps the structure when a real editor inserts the divider first", async () => {
    const { editor, save: saveEditor } = await openCollab("- one\n- two\n\n> quoted\n\n1. first\n2. second\n");
    editor.insertBlocks([{ type: "divider" }], editor.document[0]!, "before");
    await tick(10);
    const first = saveEditor();
    expect(first.startsWith("***\n\n")).toBe(true);
    expect(typesOf(first).map((b) => b.type)).toEqual(KINDS);
    expect(roundtrip(first)).toBe(first);
    expect(roundtrip(roundtrip(first))).toBe(first);
  }, 30000);

  it("writes a divider that is not first as three dashes", () => {
    const out = roundtrip("intro\n\n***\n\n- a\n");
    expect(out).toBe("intro\n\n---\n\n- a\n");
    expect(roundtrip(out)).toBe(out);
  });

  it("keeps three dashes after front matter", () => {
    const source = "---\ntitle: x\n---\n\n---\n\n- a\n\n> q\n";
    const out = roundtrip(source);
    expect(out).toBe(source);
    expect(typesOf(out).map((b) => b.type)).toEqual(["frontMatter", "divider", "bulletListItem", "quote"]);
  });

  it("reads an opening fence with no closing fence as a divider, and keeps the list", () => {
    const first = roundtrip("---\n\n- a\n");
    expect(first).toBe("***\n\n- a\n");
    expect(typesOf(first).map((b) => b.type)).toEqual(["divider", "bulletListItem"]);
    expect(roundtrip(first)).toBe(first);
  });
});

describe("required change 3: empty constructs", () => {
  describe("links and images", () => {
    const cases: [string, string][] = [
      ["an empty link alone", "[](https://u.org)\n"],
      ["an empty link in a paragraph", "before [](https://u.org) after\n"],
      ["an empty link in bold", "**[](https://u.org)**\n"],
      ["an empty link with a title", '[](https://u.org "Title")\n'],
      ["an empty link with an empty URL", "[]()\n"],
      ["an empty image", "![](https://u.org/i.png)\n"],
      ["an empty image in a paragraph", "text ![](https://u.org/i.png) text\n"],
    ];
    it.each(cases)("keeps %s", (_name, source) => {
      expect(roundtrip(source)).toBe(source);
    });

    it("reads an empty link as an atom with its URL", () => {
      const [paragraph] = open("[](https://u.org)\n").blocks;
      const content = paragraph?.content as unknown as { type: string; props?: { url?: string } }[];
      expect(content.map((c) => c.type)).toEqual(["emptyLink"]);
      expect(content[0]?.props?.url).toBe("https://u.org");
    });
  });

  describe("blocks that have no text", () => {
    const cases: [string, ProfileBlock[]][] = [
      ["a checked empty task item", [check(true)]],
      ["an unchecked empty task item", [check(false)]],
      ["two empty task items", [check(true), check(false)]],
      ["an empty task item with a child", [check(true, [block("paragraph", {}, [], [text("kid")])])]],
      ["an empty task item with a task child", [check(false, [check(true)])]],
      ["an empty bullet with a child list", [block("bulletListItem", {}, [block("bulletListItem", {}, [], [text("child")])])]],
      ["an empty bullet with an empty bullet", [chain("bulletListItem", 2)]],
      ["3 nested empty bullets", [chain("bulletListItem", 3)]],
      ["4 nested empty bullets", [chain("bulletListItem", 4)]],
      ["5 nested empty bullets", [chain("bulletListItem", 5)]],
      ["2 nested empty numbered items", [chain("numberedListItem", 2)]],
      ["3 nested empty numbered items", [chain("numberedListItem", 3)]],
      ["an empty numbered item with a bullet child", [block("numberedListItem", {}, [block("bulletListItem")])]],
      ["an empty item with a divider child", [block("bulletListItem", {}, [block("divider")])]],
      ["an empty quote", [block("quote")]],
      ["a quote of nested empty lists", [block("quote", {}, [chain("bulletListItem", 3)])]],
      ["two empty bullets", [block("bulletListItem"), block("bulletListItem")]],
      ["an empty bullet after a paragraph", [block("paragraph", {}, [], [text("p")]), block("bulletListItem")]],
    ];

    it.each(cases)("is stable and keeps the shape for %s", (_name, input) => {
      const expected = shape(viaYjs(input) as Loose[]);
      const first = save(viaYjs(input), META);
      const reopened = open(first);
      expect(shape(reopened.blocks as Loose[])).toEqual(expected);
      const second = save(reopened.blocks, reopened.meta);
      expect(second).toBe(first);
      expect(roundtrip(second)).toBe(second);
    });

    it.each(cases)("writes no rule line for %s", (_name, input) => {
      expect(ruleLines(save(viaYjs(input), META))).toEqual([]);
    });

    it("writes a divider child under an empty item and keeps it a divider", () => {
      const out = save(viaYjs([block("bulletListItem", {}, [block("divider")])]), META);
      const reopened = shape(open(out).blocks as Loose[]);
      expect(reopened).toEqual([{ type: "bulletListItem", children: [{ type: "divider", children: [] }] }]);
    });

    it("writes an empty task item as a space character reference", () => {
      expect(save(viaYjs([check(true), check(false)]), META)).toBe("- [x] &#x20;\n- [ ] &#x20;\n");
    });

    it("keeps the check state of an empty task item that has a child", () => {
      const out = save(viaYjs([check(true, [block("paragraph", {}, [], [text("kid")])])]), META);
      expect(out).toBe("- [x] &#x20;\n\n  kid\n");
      expect(typesOf(out)).toEqual([{ type: "checkListItem", checked: true, children: [{ type: "paragraph", children: [] }] }]);
    });
  });

  describe("source forms", () => {
    it("reads nested empty bullets as lists, not as a rule", () => {
      expect(typesOf("- - -\n")[0]?.type).toBe("divider");
      const out = roundtrip("- -\n");
      expect(out).toBe("- -\n");
      expect(typesOf(out)).toEqual([{ type: "bulletListItem", children: [{ type: "bulletListItem", children: [] }] }]);
    });

    it("reads an empty item with a child", () => {
      const source = "-\n  - child\n";
      const out = roundtrip(source);
      expect(typesOf(out)).toEqual(typesOf(source));
      expect(roundtrip(out)).toBe(out);
    });

    it("treats a task marker without text as plain text, and is stable", () => {
      for (const source of ["- [x]\n", "- [ ]\n"]) {
        expect(typesOf(source).map((b) => b.type)).toEqual(["bulletListItem"]);
        const first = roundtrip(source);
        expect(roundtrip(first)).toBe(first);
      }
    });

    it("keeps an empty task item with the character reference", () => {
      const source = "- [x] &#x20;\n- [ ] &#x20;\n";
      expect(roundtrip(source)).toBe(source);
      expect(typesOf(source)).toEqual([
        { type: "checkListItem", checked: true, children: [] },
        { type: "checkListItem", checked: false, children: [] },
      ]);
    });
  });
});

describe("required change 4: never throw at open", () => {
  const parse = (markdown: string) => profile.parse(encoder.encode(markdown));
  const quotes = (depth: number) => `${"> ".repeat(depth)}x\n`;
  const lists = (depth: number) => Array.from({ length: depth }, (_, i) => `${"  ".repeat(i)}- x`).join("\n") + "\n";
  const mixed = (depth: number) => `${"> - ".repeat(Math.floor(depth / 2))}${depth % 2 ? "> " : ""}x\n`;
  const generators: [string, (depth: number) => string][] = [
    ["quotes", quotes],
    ["lists", lists],
    ["alternating quotes and lists", mixed],
  ];

  describe.each(generators)("%s at the limit", (_name, make) => {
    it("is accepted and converts through Yjs", () => {
      const result = parse(make(LIMITS.maxNesting));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(() => viaYjs(result.blocks)).not.toThrow();
    }, 60000);

    it("loads in a real editor with replaceBlocks", () => {
      const result = parse(make(LIMITS.maxNesting));
      if (!result.ok) throw new Error(result.error.code);
      const editor = makeEditor();
      expect(() => editor.replaceBlocks(editor.document, result.blocks as never)).not.toThrow();
      expect(() => viewOf(editor).state.doc.check()).not.toThrow();
    }, 60000);

    it("is refused one level above", () => {
      const result = parse(make(LIMITS.maxNesting + 1));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("too-deep");
    });
  });

  it.each([
    ["quote depth 600", quotes(600)],
    ["quote depth 5000", quotes(5000)],
    ["list depth 325", lists(325)],
    ["list depth 500", lists(500)],
    ["list depth 700 with tabs", Array.from({ length: 700 }, (_, i) => `${"\t".repeat(i)}- x`).join("\n") + "\n"],
    ["quote of list depth 400", mixed(400)],
  ])("refuses %s as too-deep", (_name, markdown) => {
    const started = performance.now();
    const result = parse(markdown);
    // A guard against a parser run before the check, not a benchmark.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("too-deep");
  });

  it("refuses 100000 quote marks on one line in under one second", () => {
    const started = performance.now();
    const result = parse(`${">".repeat(100000)} x`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("too-deep");
  });

  it("refuses a line that has more than maxIndent columns of leading spaces", () => {
    const result = parse(`${" ".repeat(LIMITS.maxIndent + 1)}x\n`);
    expect(result.ok === false && result.error.code).toBe("too-deep");
    expect(parse(`${" ".repeat(LIMITS.maxIndent)}x\n`).ok).toBe(true);
  });

  it("counts a tab as four columns", () => {
    const tabs = (n: number) => `${"\t".repeat(n)}x\n`;
    expect(parse(tabs(LIMITS.maxIndent / 4 + 1)).ok).toBe(false);
    expect(parse(tabs(LIMITS.maxIndent / 4)).ok).toBe(true);
  });

  it.each([
    ["1000 nested emphasis marks", `${"*".repeat(1000)}x${"*".repeat(1000)}\n`],
    ["500 open brackets", `${"[".repeat(500)}x\n`],
    ["500 nested links", `${"[".repeat(500)}x${"](https://u.org)".repeat(500)}\n`],
    ["2000 nested underscores", `${"_a ".repeat(2000)}\n`],
    ["2000 open parentheses", `[x](${"(".repeat(2000)}\n`],
    ["500 nested images", `${"![".repeat(500)}x${"](u)".repeat(500)}\n`],
  ])("does not throw on %s", (_name, markdown) => {
    const result = parse(markdown);
    if (result.ok) {
      expect(() => save(viaYjs(result.blocks), result.meta)).not.toThrow();
    } else {
      expect(["too-deep", "too-complex", "too-large", "internal"]).toContain(result.error.code);
    }
  }, 60000);

  it("reads a table of 2000 rows", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => `| r${i} | c${i} |`);
    const source = ["| a | b |", "| - | - |", ...rows].join("\n") + "\n";
    const result = parse(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = save(viaYjs(result.blocks), result.meta);
    expect(out).toContain("| r1999 | c1999 |");
    expect(roundtrip(out)).toBe(out);
  }, 60000);

  it("returns too-large above maxBytes, before the parser runs", () => {
    const started = performance.now();
    const result = profile.parse(new Uint8Array(LIMITS.maxBytes + 1).fill(97));
    expect(performance.now() - started).toBeLessThan(100);
    expect(result.ok === false && result.error.code).toBe("too-large");
  });

  it("returns not-utf8 for bytes that are not UTF-8", () => {
    const result = profile.parse(new Uint8Array([0x61, 0xff, 0xfe, 0x62]));
    expect(result.ok === false && result.error.code).toBe("not-utf8");
  });

  describe("another throw", () => {
    afterEach(() => vi.restoreAllMocks());

    it("returns internal", () => {
      const original = String.prototype.indexOf;
      let armed = true;
      vi.spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, ...args: Parameters<typeof original>) {
        if (armed && args[0] === "\n") throw new Error("forced failure");
        return original.apply(this, args);
      });
      let result: ReturnType<typeof profile.parse>;
      try {
        result = parse("one\ntwo\n");
      } finally {
        armed = false;
        vi.restoreAllMocks();
      }
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("internal");
        expect(result.error.message).toContain("forced failure");
      }
    });
  });
});

describe("required change 5: character references near edits", () => {
  const TAIL = "\nz\n";
  type Editor = Awaited<ReturnType<typeof openCollab>>["editor"];

  async function edited(source: string, edit: (editor: Editor) => void): Promise<string> {
    const { editor, save: saveEditor } = await openCollab(source + TAIL);
    edit(editor);
    await tick(5);
    viewOf(editor).state.doc.check();
    return saveEditor();
  }

  const stable = (out: string) => {
    const reopened = open(out);
    expect(save(reopened.blocks, reopened.meta)).toBe(out);
  };

  const insertAt = (editor: Editor, pos: number, value: string) => {
    const view = viewOf(editor);
    view.dispatch(view.state.tr.insertText(value, pos));
  };
  const remove = (editor: Editor, from: number, to: number) => {
    const view = viewOf(editor);
    view.dispatch(view.state.tr.delete(from, to));
  };

  const cases: [string, string, (editor: Editor) => void][] = [
    ["bold a word and the space after it", "one two three\n", (e) => {
      select(e, textPos(e, "one"), textPos(e, "one", 4));
      e.toggleStyles({ bold: true });
    }],
    ["type a trailing space in a bold run", "a **bold** b\n", (e) => {
      select(e, textPos(e, "bold", 4));
      typeText(e, " ");
    }],
    ["type a leading space in an italic run", "a *it* b\n", (e) => {
      select(e, textPos(e, "it"));
      typeText(e, " ");
    }],
    ["type a space at the end of a paragraph", "one two\n", (e) => {
      select(e, textPos(e, "one two", 7));
      typeText(e, " ");
    }],
    ["type a space at the start of a paragraph", "one two\n", (e) => {
      select(e, textPos(e, "one two"));
      typeText(e, " ");
    }],
    ["type a space before a Shift+Enter break", "one two\n", (e) => {
      select(e, textPos(e, "one", 3));
      key(e, "Enter", { shiftKey: true });
      select(e, textPos(e, "one", 3));
      typeText(e, " ");
    }],
    ["type a space after a Shift+Enter break", "one two\n", (e) => {
      select(e, textPos(e, "one", 3));
      key(e, "Enter", { shiftKey: true });
      typeText(e, " ");
    }],
    ["toggle bold on a selection with a trailing space", "x one two\n", (e) => {
      select(e, textPos(e, "x one", 2), textPos(e, "x one", 6));
      e.toggleStyles({ bold: true });
    }],
    ["toggle bold on a selection with a leading space", "x one two\n", (e) => {
      select(e, textPos(e, "x one", 1), textPos(e, "x one", 5));
      e.toggleStyles({ bold: true });
    }],
    ["remove bold from half of a bold run", "**one two three**\n", (e) => {
      select(e, textPos(e, "one"), textPos(e, "one", 7));
      e.removeStyles({ bold: true });
    }],
    ["type a space at the edge of a strike run", "~~one~~ x\n", (e) => {
      select(e, textPos(e, "one", 3));
      typeText(e, " ");
    }],
    ["type a double space inside a bold run", "**a b**\n", (e) => {
      select(e, textPos(e, "a b", 1));
      typeText(e, " ");
    }],
    ["type a space outside a link", "a [lnk](https://u.org) b\n", (e) => {
      select(e, textPos(e, "lnk"));
      typeText(e, " ");
    }],
    ["type a space at the end of a heading", "# head\n", (e) => {
      select(e, textPos(e, "head", 4));
      typeText(e, " ");
    }],
    ["type a space at the end of a list item", "- one\n", (e) => {
      select(e, textPos(e, "one", 3));
      typeText(e, " ");
    }],
    ["type a tab at the end of a paragraph", "one\n", (e) => insertAt(e, textPos(e, "one", 3), "\t")],
    ["type a tab at the start of a paragraph", "one\n", (e) => insertAt(e, textPos(e, "one"), "\t")],
    ["type a tab at the edge of a bold run", "**one**\n", (e) => insertAt(e, textPos(e, "one", 3), "\t")],
  ];

  it.each(cases)("writes no character reference: %s", async (_name, source, edit) => {
    const out = await edited(source, edit);
    expect(out).not.toContain("&#x");
    stable(out);
  }, 30000);

  describe("places where a space or a tab can still be written as a reference", () => {
    const run = (content: unknown[], type = "paragraph", props: Record<string, unknown> = {}) =>
      save(viaYjs([block(type, props, [], content)]), META);

    it("keeps an empty task item as a reference by design", () => {
      expect(save(viaYjs([check(false)]), META)).toBe("- [ ] &#x20;\n");
    });

    it("moves the space out of a bold run that has edge spaces", () => {
      expect(run([text("a"), text(" b ", { bold: true }), text("c")])).toBe("a **b** c\n");
    });

    it("writes inline code with edge spaces as plain code", () => {
      expect(run([text("a "), text("  cod  ", { code: true }), text(" b")])).toBe("a `   cod   ` b\n");
      expect(run([text("a "), text(" ", { code: true }), text(" b")])).toBe("a ` ` b\n");
    });

    it("writes a link with an edge space inside the brackets, with no reference", () => {
      const out = run([text("a "), { type: "link", href: "https://u.org", content: [text(" lnk ")] }, text(" b")]);
      expect(out).toBe("a [ lnk ](https://u.org) b\n");
    });

    it("trims the edge spaces and tabs of a heading, a list item, a quote, and a table cell", () => {
      expect(run([text("  h  ")], "heading", { level: 2 })).toBe("## h\n");
      expect(run([text("\tx\t")], "bulletListItem")).toBe("- x\n");
      expect(run([text("  x")], "quote")).toBe("> x\n");
      const table = block("table", {}, [], {
        type: "tableContent",
        rows: [{ cells: [[text("\tc\t")], [text("  d  ")]] }, { cells: [[text("e")], [text("f")]] }],
      });
      expect(save(viaYjs([table]), META)).toBe("| c | d |\n| - | - |\n| e | f |\n");
    });

    it("trims a space after a break at the top level of a paragraph", () => {
      expect(run([text("x\n y")])).toBe("x\\\ny\n");
    });

    it("keeps no-break spaces as they are", () => {
      expect(run([text("a "), text("\u00a0x\u00a0", { bold: true }), text(" b")])).toBe("a \u00a0**x**\u00a0 b\n");
    });

    // A space after a break inside a mark must not stay at a line edge: a stringifier would write it as a reference.
    it("writes no reference for a space after a break inside a bold run", () => {
      expect(run([text("x\n y", { bold: true })])).not.toContain("&#x");
    });

    it("writes no reference for a space after a break inside an italic run", () => {
      expect(run([text("a "), text("x\n y", { italic: true }), text(" b")])).not.toContain("&#x");
    });

    it("writes no reference for a space after a break inside a link", () => {
      const link = { type: "link", href: "https://u.org", content: [text("x\n y")] };
      expect(run([text("a "), link, text(" b")])).not.toContain("&#x");
    });

    it("writes no reference for a tab after a break inside a link", () => {
      const link = { type: "link", href: "https://u.org", content: [text("x\n\ty")] };
      expect(run([text("a "), link, text(" b")])).not.toContain("&#x");
    });

    it("writes no reference when an editor types a space after a break inside bold", async () => {
      const out = await edited("**one two**\n", (e) => {
        select(e, textPos(e, "one", 3));
        key(e, "Enter", { shiftKey: true });
        typeText(e, " ");
      });
      expect(out).not.toContain("&#x");
    }, 30000);

    it("keeps a reference that it writes stable at the second save", () => {
      const out = run([text("x\n y", { bold: true })]);
      stable(out);
      expect(roundtrip(out)).toBe(out);
    });
  });

  it("joins two words when the editor deletes the space inside bold", async () => {
    const out = await edited("**one two**\n", (e) => remove(e, textPos(e, "one", 3), textPos(e, "one", 4)));
    expect(out).toContain("**onetwo**");
    stable(out);
  }, 30000);
});
