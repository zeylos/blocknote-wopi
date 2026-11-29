import { describe, expect, it } from "vitest";
import { looksLikeMarkdown } from "../../src/app/paste";

const POSITIVE: readonly [string, string][] = [
  ["a closed backtick fence", "```js\nconst a = 1;\n```"],
  ["a closed tilde fence", "~~~\ncode\n~~~"],
  ["a fence in a longer text", "Run this:\n\n```sh\nls -la\n```\n\nThen wait."],
  ["a fence with a longer closing fence", "````\ncode\n`````"],
  ["a fence with an indent of three spaces", "   ```\n   code\n   ```"],
  ["a fence with Windows line breaks", "```\r\ncode\r\n```\r\n"],
  ["a table with a delimiter row", "| a | b |\n|---|---|\n| 1 | 2 |"],
  ["a table with alignment colons", "a | b\n:-- | --:\n1 | 2"],
  ["a table with no outer pipes", "a | b\n--|--\n1 | 2"],
  ["a link", "See [the docs](https://example.com/docs) for details."],
  ["a link with a title", 'A [link](https://a.example "title") here'],
  ["an image", "![alt text](https://a.example/p.png)"],
  ["an image with a relative path", "![diagram](img/diagram.png)"],
  ["a relative link", "Open [the file](./notes.md)."],
  ["a link to a parent folder", "[up](../readme)"],
  ["a link to a file in a folder", "[source](src/app/paste.ts)"],
  ["a link to a file in the same folder", "[notes](notes.md)"],
  ["a link with an absolute path", "[docs](/docs/a)"],
  ["a link to an anchor", "[top](#top)"],
  ["a mail link", "[write](mailto:a@b.example)"],
  ["a link that starts with www", "[site](www.example.com)"],
  ["a link in a list", "- see [docs](https://a.example)"],
  ["a link in a quote", "> [docs](https://a.example)"],
  ["a link in brackets of a sentence", "(see [x](./a.md))"],
  ["a second link that is valid after one that is not", "a[i](y) and [x](https://a.example)"],
  ["a task item", "- [ ] write the test"],
  ["a checked task item", "- [x] done"],
  ["a checked task item with a capital letter", "- [X] done"],
  ["a task item among list items", "- one\n- [ ] two\n- three"],
  ["a task item with Windows line breaks", "- [ ] one\r\n- [x] two\r\n"],
  ["a README start with a fence", "# Project\n\n- fast\n- small\n\n```sh\nmake\n```"],
];

const NEGATIVE: readonly [string, string][] = [
  ["a shell script with two comment lines", "#!/bin/sh\n# install the tools\nset -e\n# build\nmake"],
  ["YAML with list lines", "services:\n  web:\n    ports:\n      - web\n  - web\n  - db"],
  ["YAML with comment lines", "# settings\nname: app\n# port\nport: 80"],
  ["a diff with minus and plus lines", "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n- old\n+ new\n- older\n+ newer"],
  ["a log with dash lines", "- started\n- loading\n- ready"],
  ["two lines with a year and a dot", "2024. x\n2025. y"],
  ["a chat log with quote lines", "> hi\n> there\n> bob"],
  ["a list in a Python string", 'text = """\n- a\n- b\n"""'],
  ["the output of git log --oneline", "a1b2c3d Fix the parser (#12)\ne4f5a6b Add the paste handler\n9c8d7e6 Merge branch 'main'"],
  ["two dash items", "- one\n- two"],
  ["two star items", "* one\n* two"],
  ["two plus items", "+ one\n+ two"],
  ["two numbered items", "1. one\n2. two"],
  ["two numbered items with a bracket", "1) one\n2) two"],
  ["a list after a sentence", "Shopping:\n- milk\n- eggs\n- bread"],
  ["two quote lines", "> first\n> second"],
  ["two headings", "# Title\n## Subtitle"],
  ["a heading, a blank line, and text", "# Title\n\nSome text."],
  ["a README start with no fence and no link", "# Project\n\n- fast\n- small\n\n**bold** and *italic* and `code`"],
  ["a footnote definition", "Text.\n\n[^1]: The note."],
  ["a link with a word as target", "[x](y)"],
  ["a link with a word as target and text", "click [here](now) please"],
  ["an array call", "list[0](arg)"],
  ["an index and a call", "handlers[i](event)"],
  ["an index and a call with a path inside", "a[i](x.y)"],
  ["a call with a space in the target", "[a](b c)"],
  ["a shell comment and a command", "# TODO: fix this\nls -la"],
  ["a year with a dot", "2026. A good year"],
  ["an underscore in code", "x = _y_ + 1"],
  ["indented code and one dash line", "    indented code\n- a"],
  ["plain words", "just some words"],
  ["a star in a formula", "a * b = c"],
  ["a dash in a sum", "price is 5 - 3"],
  ["a snake case name", "snake_case_name"],
  ["two plain lines", "one line\nand another"],
  ["one bold span", "some **bold** text"],
  ["one emphasis span", "some *emphasis* here"],
  ["one strike span", "this ~~old~~ that"],
  ["one code span", "use `code` here"],
  ["a hash tag", "#hashtag and #another"],
  ["a C include", "#include <stdio.h>\n#define X 1"],
  ["a thematic break only", "text\n\n---\n\nmore"],
  ["a pipe in a sentence", "choose a | b | c"],
  ["a fence that never closes", "```js\nconst a = 1;"],
  ["a fence with two different markers", "```\ncode\n~~~"],
  ["an email address", "mail me at a@b.example"],
  ["an address in angle brackets", "<https://a.example>"],
  ["a bracket pair with no address", "[draft] not final (see below)"],
  ["a task marker with no text", "- [ ]"],
  ["a log line", "2026-11-24 12:00:00 INFO started [main]"],
  ["empty text", ""],
  ["blank lines", "\n\n\n"],
];

describe("looksLikeMarkdown", () => {
  it.each(POSITIVE)("accepts %s", (_name, text) => {
    expect(looksLikeMarkdown(text)).toBe(true);
  });

  it.each(NEGATIVE)("refuses %s", (_name, text) => {
    expect(looksLikeMarkdown(text)).toBe(false);
  });

  it("stays linear on a line with many brackets and openers of a link", () => {
    for (const text of ["[".repeat(200_000), "[a](".repeat(50_000), "![".repeat(100_000), `[${"a".repeat(200_000)}`]) {
      const start = performance.now();
      expect(looksLikeMarkdown(text)).toBe(false);
      expect(performance.now() - start).toBeLessThan(2000);
    }
  });

  it("stays linear on a text with many fence openers", () => {
    const text = "```a\n".repeat(50_000);
    const start = performance.now();
    expect(looksLikeMarkdown(text)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

// A reference scan: a regular expression with bounded parts. It takes 13 s for 4 MiB of "[", so the product scan is not this one.
const REFERENCE_LINK_OR_IMAGE = /(?<![\w)\]])!?\[[^\]\n]{1,200}\]\(([^\s()]{1,500})(?:[ \t]+"[^"\n]{0,200}")?\)/g;
const REFERENCE_ADDRESS = /^(?:(?:https?|ftp|file|mailto|tel):\S|\/\/\S|www\.\S|(?:\.{1,2}\/|\/|#)\S)/i;
const REFERENCE_PATH = /[\w-]\.[A-Za-z0-9]|\w\/\w/;
const referenceHasLink = (line: string): boolean => [...line.matchAll(REFERENCE_LINK_OR_IMAGE)].some((m) => REFERENCE_ADDRESS.test(m[1]!) || REFERENCE_PATH.test(m[1]!));

describe("the scan for links", () => {
  it("gives the same answer as the regular expression for random lines of link parts", () => {
    const parts = ["[", "]", "(", ")", "!", "x", "a", ".", "/", "#", " ", '"', "https://", "md", "[a]", "](", "[a](b)", "[a](./b)", "w", "-"];
    let seed = 12345;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let n = 0; n < 4000; n++) {
      const line = Array.from({ length: 1 + Math.floor(next() * 14) }, () => parts[Math.floor(next() * parts.length)]!).join("");
      expect(looksLikeMarkdown(line), JSON.stringify(line)).toBe(referenceHasLink(line));
    }
  });

  it("reads long addresses and titles at their limits as the regular expression does", () => {
    const lines = [
      `[a](${"b".repeat(500)})`,
      `[a](${"b".repeat(501)})`,
      `[${"a".repeat(200)}](./b)`,
      `[${"a".repeat(201)}](./b)`,
      `[a](./b "${"t".repeat(200)}")`,
      `[a](./b "${"t".repeat(201)}")`,
      `[a](./b  \t"t")`,
      `[a](./b "t" x)`,
    ];
    for (const line of lines) expect(looksLikeMarkdown(line), line.slice(0, 40)).toBe(referenceHasLink(line));
  });

  const LIMIT = 256 * 1024;
  // The runs of "[" cost most in the regular expression (0.2 s to 0.9 s, by load). The new scan takes under 1 ms for them.
  const worst: [string, string, number][] = [
    ["[", "[".repeat(LIMIT), 100],
    ["![x", "![x".repeat(LIMIT / 3), 100],
    ["![[", "![[".repeat(LIMIT / 3), 100],
    [" [", " [".repeat(LIMIT / 2), 100],
    ["](", "](".repeat(LIMIT / 2), 500],
    ["|", "|".repeat(LIMIT), 500],
    ["[a](", "[a](".repeat(LIMIT / 4), 500],
    ["a [ run with a late close", `${"[".repeat(LIMIT - 10)}](./a)`, 500],
    ["lines of |", "|\n".repeat(LIMIT / 2), 500],
  ];

  it.each(worst)("takes little time for %s at the size limit", (_name, text, boundMs) => {
    const start = performance.now();
    looksLikeMarkdown(text);
    expect(performance.now() - start).toBeLessThan(boundMs);
  });
});
