// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { LIMITS, checkLines } from "../../src/profiles/markdown/limits";
import { profile } from "./support/pipeline";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const N = LIMITS.maxBytes;
const rep = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i)).join("");
const fill = (unit: string, size = N) => unit.repeat(Math.floor(size / unit.length));
const fenced = (info: string, body: string) => `\`\`\`${info}\n${body}\`\`\`\n`;

// No test here depends on the time of a parse. A file that parses slowly is the job of the worker of the page.
function opens(markdown: string) {
  const bytes = encoder.encode(markdown);
  expect(bytes.length).toBeLessThanOrEqual(N);
  const result = profile.parse(bytes);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return { markdown, saved: decoder.decode(profile.serialise(result.blocks, result.meta)) };
}

// Files that a line scan must accept, because the parser reads each of them quickly.
const NORMAL: [string, string][] = [
  ["a yaml fence of 87 KB", fenced("yaml", rep(3000, (i) => `key_${i}: [a, b, "c"] # note *x* > y\n`).slice(0, 87_000).replace(/[^\n]*$/, ""))],
  ["a diff fence of 57 KB", fenced("diff", rep(1800, (i) => `${i % 2 ? "+" : "-"} line ${i} of the patch with > and - and * marks\n`))],
  ["a JS fence of 233 KB", fenced("js", rep(4000, (i) => `const v${i} = a[${i}] * b[${i}] > c ? [d, e] : "[x]"; // _t_\n`).slice(0, 233_000).replace(/[^\n]*$/, ""))],
  ["300 code fences", rep(300, (i) => `${fenced("md", "> quote\n- item\n* star\n1. one\n===\n---\n> > > nested\n- - - - -\n")}\ntext ${i}\n\n${fenced("", "> a\n- b\n* c\n")}\n`)],
  ["a list nested 6 deep", rep(400, (i) => `- l1 ${i}\n  - l2\n    - l3\n      - l4\n        - l5\n          - l6 item *x*\n\n`)],
  ["a numbered list nested 6 deep", rep(300, (i) => `1. a\n   1. b\n      1. c\n         1. d\n            1. e\n               1. f ${i}\n`)],
  ["2000 lines with a star and no blank line", rep(2000, () => "Footnote * marker and 2 * 3 * 4 = 24 and a*b*c\n")],
  ["HTML blocks with markers", rep(300, (i) => `<details>\n<summary>S ${i}</summary>\n\n<table>\n<tr><td>* a</td><td>- b</td><td>> c</td></tr>\n</table>\n\n</details>\n\n`)],
  ["an email thread with quotes 5 deep", rep(500, (i) => `> > > > > quoted ${i}\n> > > > deeper *x*\n> > > reply\n> > ok\n> thanks\n\nresp\n\n`)],
  ["a changelog of 4000 list items", `# Changelog\n\n${rep(200, (v) => `## 1.${v}.0\n\n${rep(20, (k) => `- Fix **${k}** in [m${k}](https://x.org/${v}/${k}) with \`c\`.\n`)}\n`)}`],
  ["items with several links", rep(2000, (i) => `* [a_${i}](http://x/a_b_c) and [b](http://x) and *em* and [c](http://y)\n`)],
  ["a list of 1700 links", `# Awesome\n\n${rep(1700, (i) => `- [project_${i}](https://github.com/owner_x/project_${i}) - A tool.\n`)}`],
  ["a changelog with sub-lists", `# Changelog\n\n${rep(2000, (i) => `- Item ${i}\n${i % 2 ? "  - detail\n" : ""}`)}`],
  ["300 setext headings", rep(300, (i) => `Heading ${i}\n${i % 2 ? "-----------" : "==========="}\n\nSome text of section ${i} with *emphasis*.\n\n`)],
  ["200 setext headings in a dense file", rep(200, (i) => `Heading ${i}\n${i % 2 ? "=" : "-"}${"=".repeat(8)}\n\nParagraph text here.\n\n`)],
  ["one quote of 500 lines nested 3 levels", rep(500, (i) => `> > > line ${i} of the quote\n`)],
  ["tables with code and pipes", `# R\n\n${rep(6, () => `| Name | Type | Description |\n|------|:----:|-------------|\n${rep(120, (i) => `| \`opt_${i}\` | \`string\` | Use *this* [l](u) |\n`)}\n`)}`],
  ["snake case and dunder names", rep(800, (i) => `The _snake_case_ var and __dunder__ names like __init__ and my_var_${i}_x.\n\n`)],
  ["a table with stars", `| a | b |\n|---|---|\n${rep(3000, (i) => `| *${i}* | **b** |\n`)}`],
  ["footnotes and references", rep(1000, (i) => `Text[^${i}] and ref [a${i}][r${i}].\n\n[^${i}]: Note ${i} with *em*.\n[r${i}]: http://x.io/${i}\n\n`)],
];

describe("a normal file that a line scan accepts", () => {
  it.each(NORMAL)("passes the checks before the parse: %s", (_name, markdown) => {
    expect(checkLines(markdown)).toBeNull();
  });

  it.each(NORMAL)("opens: %s", { timeout: 120_000 }, (_name, markdown) => {
    expect(opens(markdown).saved.length).toBeGreaterThan(0);
  });
});

describe("a realistic document round-trips", () => {
  it("keeps a changelog of 4000 items as it is", { timeout: 60_000 }, () => {
    const text = `# Changelog\n\n${rep(200, (v) => `## 1.${v}.0\n\n${rep(20, (k) => `- Fix **${k}** in [m${k}](https://x.org/${v}/${k}) with \`c\`.\n`)}\n`)}`.trimEnd() + "\n";
    expect((text.match(/^- /gm) ?? []).length).toBe(4000);
    const { markdown, saved } = opens(text);
    expect(saved).toBe(markdown);
  });

  it("keeps a list of 1700 links as it is", { timeout: 60_000 }, () => {
    const text = `# Awesome\n\n${rep(1700, (i) => `- [project_${i}](https://github.com/owner_x/project_${i}) - A tool.\n`)}`;
    expect(opens(text).saved).toBe(text);
  });

  it("keeps one quote of 500 lines nested 3 levels as it is", { timeout: 60_000 }, () => {
    const text = rep(500, (i) => `> > > line ${i} of the quote\n`);
    expect(opens(text).saved).toBe(text);
  });
});

describe("the shapes that make the parser slow are not refused by the checks before the parse", () => {
  const SLOW: [string, string][] = [
    ["plain `a: b` lines", fill("a: b\n")],
    ["`[a]: <b` lines", fill("[a]: <b\n")],
    ["`a <b c='` lines", fill("a <b c='\n")],
    ["setext headings", fill("a\n=\n")],
    ["setext headings with dashes", fill("a\n---\n")],
    ["52 428 ordered items", fill("1. a\n")],
    ["separate quotes", fill("> a\n\n")],
    ["separate lists", fill("- a\n\np\n\n")],
    ["nested emphasis", fill(`${"*".repeat(1000)}a${"*".repeat(1000)}\n\n`)],
    ["99 quote markers on each line", fill(`${">".repeat(99)} a\n`)],
    ["99 list markers on each line", fill(`${"- ".repeat(99)}a\n`)],
    ["backtick runs of growing length", Array.from({ length: 700 }, (_, i) => `${"`".repeat(i + 1)}a`).join(" ")],
    ["dollar signs", fill("$a ")],
  ];

  it.each(SLOW)("passes: %s", (_name, markdown) => {
    expect(markdown.length).toBeLessThanOrEqual(N);
    expect(checkLines(markdown)).toBeNull();
  });
});
