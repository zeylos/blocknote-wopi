// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core";
import { beforeAll, describe, expect, it } from "vitest";
import { installDomPolyfills } from "../markdown/support/dom";
import { profile } from "./support/profile";

installDomPolyfills();

let editor: BlockNoteEditor;
beforeAll(() => {
  editor = BlockNoteEditor.create({ schema: profile.schema }) as unknown as BlockNoteEditor;
});

interface Found {
  type: string;
  text: string;
  children: Found[];
}

type Raw = { type: string; content?: unknown; children?: Raw[] };

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((item: { text?: string; content?: unknown }) => item.text ?? textOf(item.content)).join("");
  if (content && typeof content === "object" && "rows" in content) {
    return (content as { rows: { cells: unknown[] }[] }).rows.map((row) => row.cells.map((cell) => textOf((cell as { content?: unknown }).content ?? cell)).join("|")).join("/");
  }
  return "";
};

function parse(html: string): Found[] {
  const walk = (blocks: Raw[]): Found[] => blocks.map((block) => ({ type: block.type, text: textOf(block.content), children: walk(block.children ?? []) }));
  return walk(editor.tryParseHTMLToBlocks(html) as unknown as Raw[]);
}

const flat = (found: Found[]): Found[] => found.flatMap((block) => [block, ...flat(block.children)]);
const kinds = (html: string): string[] => flat(parse(html)).map((block) => block.type);
const allText = (html: string): string => flat(parse(html)).map((block) => block.text).join(" ");

describe("a plain element is not a callout", () => {
  it("gives a paragraph for a div, a section, and a form", () => {
    expect(kinds("<div>plain div</div><section>sec</section><p>para</p>")).toEqual(["paragraph", "paragraph", "paragraph"]);
    expect(kinds("<div>plain div</div><section>sec</section><form><button>btn</button></form>")).not.toContain("callout");
  });

  it("keeps the text of nested containers", () => {
    const html = `<main><article><div><div>one <b>two</b></div><section><div>three</div></section></div></article></main><aside>four</aside><form>five</form>`;
    expect(kinds(html)).not.toContain("callout");
    const text = allText(html);
    for (const word of ["one", "two", "three", "four", "five"]) expect(text).toContain(word);
  });

  it("keeps headings, lists, a quote, and a table inside containers", () => {
    const html = `<div><section><h1>Title</h1><h2>Sub</h2><ul><li>a</li><li>b</li></ul><ol><li>c</li></ol><blockquote>quoted</blockquote><table><tr><th>h</th></tr><tr><td>cell</td></tr></table></section></div>`;
    const found = parse(html);
    const types = flat(found).map((block) => block.type);
    expect(types).not.toContain("callout");
    expect(types).toEqual(expect.arrayContaining(["heading", "bulletListItem", "numberedListItem", "quote", "table"]));
    const text = allText(html);
    for (const word of ["Title", "Sub", "a", "b", "c", "quoted", "cell"]) expect(text).toContain(word);
  });

  it("does not take an aside with no role, a div with one of the two attributes, or a note with no emoji", () => {
    for (const html of [`<aside>x</aside>`, `<div data-emoji="💡">x</div>`, `<div data-background-color="red">x</div>`, `<aside role="note">x</aside>`, `<aside data-emoji="💡" data-background-color="red">x</aside>`]) {
      expect(kinds(html), html).not.toContain("callout");
      expect(allText(html), html).toContain("x");
    }
  });

  it("still takes the three intended forms", () => {
    expect(kinds(`<aside role="note" data-emoji="💡">x</aside>`)).toEqual(["callout"]);
    expect(kinds(`<div data-emoji="💡" data-background-color="red">x</div>`)).toEqual(["callout"]);
    expect(kinds(`<div data-content-type="callout"><p class="bn-inline-content">x</p></div>`)).toEqual(["callout"]);
  });
});

describe("a plain element is not a math block, a diagram, or a page break", () => {
  const plain = [
    `<pre>a = 1</pre>`,
    `<pre><code>a = 1</code></pre>`,
    `<code>a</code>`,
    `<span>a</span>`,
    `<hr>`,
    `<div>a</div>`,
    `<div class="math">a</div>`,
    `<div class="mermaid">graph TD; A-->B</div>`,
    `<pre class="mermaid">graph TD; A-->B</pre>`,
    `<div style="page-break-after: always">a</div>`,
    `<p>a <span>b</span> <code>c</code></p>`,
  ];
  for (const html of plain) {
    it(`gives none of the three for ${html}`, () => {
      const types = kinds(html);
      for (const bad of ["mathBlock", "diagram", "pageBreak", "callout"]) expect(types).not.toContain(bad);
    });
  }

  it("keeps a plain pre as a code block and a plain hr as a divider", () => {
    expect(kinds(`<pre><code>a = 1</code></pre>`)).toEqual(["codeBlock"]);
    expect(kinds(`<hr>`)).toEqual(["divider"]);
  });

  it("does not make an inline formula from a plain span or code", () => {
    const inline = (html: string) => JSON.stringify(editor.tryParseHTMLToBlocks(html));
    expect(inline(`<p><span>a</span><code>b</code></p>`)).not.toContain('"type":"math"');
  });
});
