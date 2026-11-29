// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { MAX_ITEMS, checkMarkdown, compareMarkdown, summarise } from "../../src/profiles/markdown/check";
import type { CheckItem, CheckResult } from "../../src/profiles";
import { readFeatureCorpus, readRealCorpus, realCorpusHint } from "./support/corpus";
import { syntheticFiles } from "./support/synthetic";
import { profile } from "./support/pipeline";

const encoder = new TextEncoder();
const check = (markdown: string): CheckResult => checkMarkdown(encoder.encode(markdown));
const kinds = (items: readonly CheckItem[]) => items.map((item) => item.kind);

describe("the comparison of two texts", () => {
  it("finds no change in formatting", () => {
    expect(compareMarkdown("* a\n* b\n", "- a\n- b\n")).toEqual([]);
    expect(compareMarkdown("3. a\n3. b\n", "3. a\n4. b\n")).toEqual([]);
    expect(compareMarkdown("T\n===\n", "# T\n")).toEqual([]);
    expect(compareMarkdown("a  b\nc\n", "a b c\n")).toEqual([]);
    expect(compareMarkdown("- a\n\n- b\n", "- a\n- b\n")).toEqual([]);
    expect(compareMarkdown("*a* __b__\n", "_a_ **b**\n")).toEqual([]);
    expect(compareMarkdown("| a |\n|---|\n| 1 |\n", "| a |\n| - |\n| 1 |\n")).toEqual([]);
  });

  it("finds a block that changes its type", () => {
    expect(compareMarkdown("para\n\n- a\n", "para\n\na\n")).toEqual([{ kind: "structure", line: 3, from: "list", to: "paragraph" }]);
    expect(compareMarkdown("# a\n", "a\n")).toEqual([{ kind: "structure", line: 1, from: "heading", to: "paragraph" }]);
    expect(compareMarkdown("- a\n", "1. a\n")).toHaveLength(1);
    expect(compareMarkdown("> a\n", "a\n")).toEqual([{ kind: "structure", line: 1, from: "quote", to: "paragraph" }]);
  });

  it("finds a block that disappears or appears", () => {
    expect(compareMarkdown("a\n\nb\n", "a\n")).toEqual([{ kind: "lost", line: 3, from: "paragraph" }]);
    expect(compareMarkdown("a\n", "a\n\n---\n")).toEqual([{ kind: "added", line: 1, to: "divider" }]);
    expect(compareMarkdown("- a\n-\n", "- a\n")).toEqual([{ kind: "lost", line: 2, from: "list" }]);
  });

  it("finds a change of the text, and of the content of a code block", () => {
    expect(compareMarkdown("one two\n", "one three\n")).toEqual([{ kind: "text", line: 1 }]);
    expect(compareMarkdown("a\nb\n", "a  \nb\n")).toEqual([{ kind: "text", line: 1 }]);
    expect(compareMarkdown("```js\nx\n```\n", "```js\ny\n```\n")).toEqual([{ kind: "code", line: 1, from: "code" }]);
    expect(compareMarkdown("```js\nx\n```\n", "```go\nx\n```\n")).toEqual([{ kind: "code", line: 1, from: "code" }]);
    expect(compareMarkdown("```\nx\n\n```\n", "```\nx\n```\n")).toEqual([]);
    expect(compareMarkdown("$$\nx\n$$\n", "$$\ny\n$$\n")).toEqual([{ kind: "code", line: 1, from: "math" }]);
    expect(compareMarkdown("<div>x</div>\n", "<div>y</div>\n")).toEqual([{ kind: "code", line: 1, from: "html" }]);
  });

  it("finds a change of a link, of an inline style, and of a task", () => {
    expect(compareMarkdown("[a](http://x.org/1)\n", "[a](http://x.org/2)\n")).toEqual([{ kind: "link", line: 1 }]);
    expect(compareMarkdown("[a](http://x.org/1)\n", "[a](http://x.org/1 \"t\")\n")).toEqual([{ kind: "link", line: 1 }]);
    expect(compareMarkdown("[a](http://x.org/1)\n", "a\n")).toEqual([{ kind: "link", line: 1 }]);
    expect(compareMarkdown("a **b** c\n", "a b c\n")).toEqual([{ kind: "inline", line: 1 }]);
    expect(compareMarkdown("a *b* c\n", "a **b** c\n")).toEqual([{ kind: "inline", line: 1 }]);
    expect(compareMarkdown("a `b` c\n", "a b c\n")).toEqual([{ kind: "inline", line: 1 }]);
    expect(compareMarkdown("- [x] a\n", "- [ ] a\n")).toEqual([{ kind: "task", line: 1 }]);
    expect(compareMarkdown("- [x] a\n", "- a\n")).toEqual([{ kind: "task", line: 1 }]);
  });

  it("does not count a link that the host does not read, and counts the link that replaces it", () => {
    expect(compareMarkdown("see https://a.org/x now\n", "see <https://a.org/x> now\n")).toEqual([]);
    expect(compareMarkdown("(https://a.org/x)\n", "(<https://a.org/x>)\n")).toEqual([]);
    expect(compareMarkdown('x"https://a.org/x"\n', 'x"<https://a.org/x">\n')).toEqual([{ kind: "link", line: 1 }]);
  });

  it("finds a changed marker of a note", () => {
    expect(compareMarkdown("> [!NOTE]\n> a\n", "> \\[!NOTE]\n> a\n")).toEqual([{ kind: "alert", line: 1 }]);
    expect(compareMarkdown("> [!NOTE]\n> a\n", "> [!NOTE]\n> a\n")).toEqual([]);
  });

  it("finds a change of the columns of a table", () => {
    const table = (align: string) => `| a | b |\n${align}\n| 1 | 2 |\n`;
    expect(compareMarkdown(table("|:--|:-:|"), table("|---|:-:|"))).toEqual([{ kind: "align-left", line: 1 }]);
    expect(compareMarkdown(table("|---|:-:|"), table("|---|--:|"))).toEqual([{ kind: "align", line: 1 }]);
    expect(compareMarkdown(table("|:-:|---|"), table("|---|---|"))).toEqual([{ kind: "align", line: 1 }]);
    expect(compareMarkdown("| a |\n|---|\n| 1 | 2 |\n", "| a | |\n| - | - |\n| 1 | 2 |\n")).toEqual([{ kind: "columns", line: 1 }]);
    expect(compareMarkdown("| a | b |\n|---|---|\n| 1 |\n", "| a | b |\n| - | - |\n| 1 | |\n")).toEqual([]);
  });

  it("finds the changes of two places in order", () => {
    const items = compareMarkdown("- a\n\ntext one\n\n```\nx\n```\n", "a\n\ntext two\n\n```\ny\n```\n");
    expect(items).toEqual([
      { kind: "structure", line: 1, from: "list", to: "paragraph" },
      { kind: "text", line: 3 },
      { kind: "code", line: 5, from: "code" },
    ]);
  });
});

describe("the check of a file", () => {
  it("finds no change for a plain file", () => {
    expect(check("# Title\n\nSome *text* with a [link](https://example.org/).\n\n- a\n- b\n\n```js\nx\n```\n")).toEqual({ class: "none" });
    expect(check("")).toEqual({ class: "none" });
  });

  it("calls a left alignment that becomes the default a mild change", () => {
    expect(check("| a | b |\n|:--|---|\n| 1 | 2 |\n")).toEqual({ class: "mild", items: [{ kind: "align-left", line: 1 }], total: 1 });
  });

  it("calls a hard break that the editor loses a risky change (smallest sample)", () => {
    expect(check("[\\\na](u)\n")).toEqual({ class: "risky", items: [{ kind: "text", line: 1 }], total: 1 });
  });

  it("calls no change a hard break before an HTML comment", () => {
    expect(check("a  \n    <!-- c -->\n")).toEqual({ class: "none" });
  });

  it("calls a row that is longer than the header a risky change (smallest sample)", () => {
    expect(check("| a |\n|---|\n| 1 | 2 |\n")).toEqual({ class: "risky", items: [{ kind: "columns", line: 1 }], total: 1 });
  });

  it("calls a bare address after a quote a risky change (smallest sample)", () => {
    expect(check('x"https://a.org/b"\n')).toEqual({ class: "risky", items: [{ kind: "link", line: 1 }], total: 1 });
  });

  it("puts the risky entries before the mild ones, keeps five, and counts all", () => {
    const mild = "| a |\n|:--|\n| 1 |\n\n";
    const risky = (i: number) => `| h${i} |\n|---|\n| 1 | 2 |\n\n`;
    const result = check(mild.repeat(3) + Array.from({ length: 7 }, (_, i) => risky(i)).join(""));
    expect(result.class).toBe("risky");
    if (result.class !== "risky") return;
    expect(result.total).toBe(10);
    expect(result.items).toHaveLength(MAX_ITEMS);
    expect(kinds(result.items)).toEqual(Array(MAX_ITEMS).fill("columns"));
  });

  it("answers `unchecked` for bytes that are not UTF-8 and never throws", () => {
    expect(checkMarkdown(new Uint8Array([0xff, 0xfe]))).toEqual({ class: "unchecked", reason: "failed" });
  });

  it("keeps CRLF files and a BOM out of the comparison", () => {
    expect(check("\uFEFF# T\r\n\r\n- a\r\n- b\r\n")).toEqual({ class: "none" });
  });
});

describe("the class of a list of changes", () => {
  it("calls `align` risky and `align-left` mild", () => {
    expect(summarise([{ kind: "align", line: 1 }])).toEqual({ class: "risky", items: [{ kind: "align", line: 1 }], total: 1 });
    expect(summarise([{ kind: "align-left", line: 1 }])).toEqual({ class: "mild", items: [{ kind: "align-left", line: 1 }], total: 1 });
    expect(summarise([])).toEqual({ class: "none" });
  });

  it("calls a list with one risky change risky, and puts it first", () => {
    const result = summarise([{ kind: "align-left", line: 1 }, { kind: "align", line: 2 }]);
    expect(result).toEqual({ class: "risky", items: [{ kind: "align", line: 2 }, { kind: "align-left", line: 1 }], total: 2 });
  });
});

describe("the comparison sees a change of", () => {
  it("an image: the address, the text, and the title", () => {
    expect(compareMarkdown("![a](u1)\n", "![a](u2)\n")).toEqual([{ kind: "text", line: 1 }]);
    expect(compareMarkdown("![a](u)\n", "![b](u)\n")).toEqual([{ kind: "text", line: 1 }]);
    expect(compareMarkdown("![a](u)\n", '![a](u "t")\n')).toEqual([{ kind: "text", line: 1 }]);
    expect(compareMarkdown("![a](u)\n", "![a](u)\n")).toEqual([]);
  });

  it("a reference to a footnote", () => {
    const note = (id: string) => `a[^${id}]\n\n[^1]: x\n\n[^2]: y\n`;
    expect(compareMarkdown(note("1"), note("2"))).toEqual([{ kind: "text", line: 1 }]);
  });

  it("the white space inside a code block", () => {
    expect(compareMarkdown("```\na  b\n```\n", "```\na b\n```\n")).toEqual([{ kind: "code", line: 1, from: "code" }]);
    expect(compareMarkdown("```\n  a\n```\n", "```\na\n```\n")).toEqual([{ kind: "code", line: 1, from: "code" }]);
  });

  it("inline HTML", () => {
    expect(compareMarkdown("a <b>x</b> c\n", "a <i>x</i> c\n")).toEqual([{ kind: "text", line: 1 }]);
  });

  it("the address of a definition", () => {
    expect(compareMarkdown("[a]: http://x.org/1\n", "[a]: http://x.org/2\n")).toEqual([{ kind: "link", line: 1 }]);
    expect(compareMarkdown("[a]: http://x.org/1\n", '[a]: http://x.org/1 "t"\n')).toEqual([{ kind: "link", line: 1 }]);
  });

  it("front matter", () => {
    expect(compareMarkdown("---\na: 1\n---\n\nx\n", "---\na: 2\n---\n\nx\n")).toEqual([{ kind: "code", line: 1, from: "front-matter" }]);
  });

  it("the limits of a list item: one item with two paragraphs, or two items", () => {
    expect(kinds(compareMarkdown("- a\n\n  b\n", "- a\n- b\n"))).toEqual(["structure"]);
    expect(kinds(compareMarkdown("- a\n- b\n", "- a\n\n  b\n"))).toEqual(["structure"]);
    expect(compareMarkdown("- a\n\n  b\n", "- a\n\n  b\n")).toEqual([]);
  });

  it("the start number of an ordered list", () => {
    expect(kinds(compareMarkdown("3. a\n4. b\n", "1. a\n2. b\n"))).toEqual(["structure"]);
    expect(kinds(compareMarkdown("0. a\n", "1. a\n"))).toEqual(["structure"]);
    expect(compareMarkdown("3. a\n9. b\n", "3. a\n4. b\n")).toEqual([]);
  });

  it("a no-break space or another Unicode space in place of a normal space", () => {
    expect(compareMarkdown("a\u00a0b\n", "a b\n")).toEqual([{ kind: "text", line: 1 }]);
    expect(compareMarkdown("a\u2003b\n", "a b\n")).toEqual([{ kind: "text", line: 1 }]);
    expect(compareMarkdown("a\u3000b\n", "a b\n")).toEqual([{ kind: "text", line: 1 }]);
    expect(compareMarkdown("a \t b\n", "a b\n")).toEqual([]);
  });

  it("keeps a list, a start number, and a no-break space through the save", () => {
    expect(check("3. a\n4. b\n\n- c\n\n  d\n\nx\u00a0y\n")).toEqual({ class: "none" });
  });
});

describe("the check of a note", () => {
  const alertCases: [string, string][] = [
    ["indented code", "Example:\n\n    > [!WARNING]\n    > Be careful.\n"],
    ["a fence", "```\n> [!NOTE]\n```\n"],
    ["a fence in a list item", "*   ```\n    > [!NOTE]\n    ```\n"],
    ["an HTML block", "<div>\n> [!NOTE]\n</div>\n"],
  ];

  it.each(alertCases)("finds no change for a marker in %s", (_, text) => {
    expect(check(text)).toEqual({ class: "none" });
  });

  it("does not count a marker in code as a note when two texts are compared", () => {
    expect(compareMarkdown("```\n> [!NOTE]\n```\n", "```\n> [!TIP]\n```\n")).toEqual([{ kind: "code", line: 1, from: "code" }]);
  });

  it("finds a note in a nested quote, in a list item, and in a quote after a paragraph", () => {
    expect(compareMarkdown("> > [!NOTE]\n> > a\n", "> > \\[!NOTE]\n> > a\n")).toEqual([{ kind: "alert", line: 1 }]);
    expect(compareMarkdown("- > [!NOTE]\n  > a\n", "- > \\[!NOTE]\n  > a\n")).toEqual([{ kind: "alert", line: 1 }]);
    expect(compareMarkdown("p\n\n> [!NOTE]\n> a\n", "p\n\n> [!TIP]\n> a\n")).toContainEqual({ kind: "alert", line: 3 });
  });

  it("does not read an escaped marker as a note", () => {
    expect(compareMarkdown("> \\[!NOTE]\n> a\n", "> \\[!NOTE]\n> a\n")).toEqual([]);
    expect(compareMarkdown("> [!NOTE]\n> a\n", "> \\[!NOTE]\n> a\n")).toEqual([{ kind: "alert", line: 1 }]);
  });
});

describe("the feature corpus", () => {
  const files = readFeatureCorpus();
  const rows = files.map(({ name, text }) => [name, check(text)] as const);

  it("has no change for 54 of the 55 files", () => {
    expect(rows.filter(([, r]) => r.class === "none")).toHaveLength(54);
  });

  it("gives a mild change only for 25-table-align.md: the left alignment ':--' is written as the default '---'", () => {
    expect(rows.filter(([, r]) => r.class !== "none").map(([name, r]) => [name, r])).toEqual([
      ["25-table-align.md", { class: "mild", items: [{ kind: "align-left", line: 1 }], total: 1 }],
    ]);
  });
});

describe("a large file", () => {
  it("is checked in a time that the report shows", () => {
    const text = syntheticFiles["changelog"]!();
    const bytes = encoder.encode(text);
    const t0 = performance.now();
    const parsed = profile.parse(bytes);
    const t1 = performance.now();
    const result = checkMarkdown(bytes);
    const t2 = performance.now();
    expect(parsed.ok).toBe(true);
    expect(result.class).toBe("none");
    process.stdout.write(`check at open, ${bytes.length} bytes: parse ${(t1 - t0).toFixed(0)} ms, check ${(t2 - t1).toFixed(0)} ms\n`);
    expect(t2 - t1).toBeLessThan(30_000);
  }, 60_000);
});

// The 8 read-only files of the foreign corpus. The product check keeps the same 8 and the same 4 mild files.
const FOREIGN_RISKY: Record<string, string[]> = {
  "012-repos_md2_Vanessa219_vditor-README_en_US.md": ["columns", "columns"],
  "081-repos_md2_milkdown_milkdown-component-code-block.md": ["link"],
  "084-repos_md2_marktext_muya-MIGRATION.md": ["columns", "columns"],
  "089-repos_tech_Milkdown_milkdown-component-code-block.md": ["link"],
  "139-repos_md2_milkdown_milkdown-component-link-tooltip.md": ["link"],
  "144-repos_md2_milkdown_milkdown-component-table-block.md": ["link"],
  "145-repos_md2_milkdown_milkdown-component-image-inline.md": ["link"],
  "146-repos_tech_Milkdown_milkdown-component-image-inline.md": ["link"],
};
const FOREIGN_MILD = [
  "052-repos_md2_mdx_editor_editor-lexicalCompatibility.input.md",
  "062-repos_md2_mdx_editor_editor-lexicalCompatibility.035.md",
  "088-repos_tech_wazero-specs.md",
  "120-repos_md2_mdx_editor_editor-live-demo-contents.md",
];

const foreign = readRealCorpus();
if (!foreign) process.stdout.write(`foreign corpus skipped. ${realCorpusHint}\n`);

describe.skipIf(!foreign)("the foreign corpus", () => {
  it("gives 8 risky files and 4 mild files", { timeout: 300_000 }, () => {
    const counts: Record<string, number> = { none: 0, mild: 0, risky: 0, unchecked: 0 };
    const risky: Record<string, string[]> = {};
    const mild: string[] = [];
    for (const { name, text } of foreign ?? []) {
      const result = check(text);
      counts[result.class]!++;
      if (result.class === "risky") risky[name] = kinds(result.items);
      if (result.class === "mild") mild.push(name);
    }
    process.stdout.write(`foreign corpus check: ${JSON.stringify(counts)}\n`);
    expect(risky).toEqual(FOREIGN_RISKY);
    expect(mild).toEqual(FOREIGN_MILD);
    expect(counts["unchecked"]).toBe(0);
  });
});
