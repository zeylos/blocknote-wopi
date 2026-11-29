// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownProfile } from "../../src/profiles/markdown";
import { select, textPos } from "../markdown/support/editor";
import { blocksJson, expectRoundTrip, fileText, open, paste, texts, types, type Opened } from "./support/paste";

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

async function start(markdown: string): Promise<Opened> {
  current = await open(markdown);
  return current;
}

const CODE = "const a = <div>x &amp; y</div>;\nif (a<b) c();";
const vscode = (mode: string, text = CODE) => ({ "vscode-editor-data": JSON.stringify({ mode }), "text/plain": text, "text/html": `<pre>${text}</pre>` });

describe("a paste from VS Code", () => {
  it("keeps the text byte for byte in a code block, with the language of the mode", async () => {
    const o = await start("first\n");
    o.editor.setTextCursorPosition(o.editor.document[0]!, "end");
    paste(o, vscode("typescriptreact"));
    const blocks = o.editor.document as unknown as { type: string; props: { language: string }; content: { text: string }[] }[];
    const code = blocks.find((b) => b.type === "codeBlock")!;
    expect(code.content.map((c) => c.text).join("")).toBe(CODE);
    expect(code.props.language).toBe("tsx");
    expect(fileText(o)).toContain("```tsx\n" + CODE + "\n```");
    expectRoundTrip(o);
  });

  it("never calls an HTML parse for the text", async () => {
    const o = await start("first\n");
    const parse = vi.spyOn(o.editor, "tryParseHTMLToBlocks");
    const html = vi.spyOn(o.editor, "pasteHTML");
    paste(o, vscode("css", "a { content: '<b>&lt;</b>'; }"));
    expect(parse).not.toHaveBeenCalled();
    expect(html).not.toHaveBeenCalled();
    expect(blocksJson(o)).toContain("a { content: '<b>&lt;</b>'; }");
  });

  it("uses no language for a mode that is not a name of a fence", async () => {
    const o = await start("first\n");
    paste(o, vscode("plaintext"));
    expect(blocksJson(o)).toContain('"language":""');
    paste(o, vscode('bad"mode with space'));
    expect(blocksJson(o)).not.toContain("bad");
  });

  it("is a plain text insert inside a block with plain content", async () => {
    const o = await start("```\nab\n```\n");
    select(o.editor as never, textPos(o.editor as never, "ab", 1));
    paste(o, vscode("typescriptreact"));
    expect(types(o)).toEqual(["codeBlock"]);
    expect(texts(o)).toEqual([`a${CODE}b`]);
  });

  it("pastes a Markdown mode through the codec", async () => {
    const o = await start("first\n");
    o.editor.setTextCursorPosition(o.editor.document[0]!, "end");
    paste(o, { "vscode-editor-data": '{"mode":"markdown"}', "text/plain": "# Title\n\n- a\n- b\n" });
    expect(types(o)).toEqual(["paragraph", "heading", "bulletListItem", "bulletListItem"]);
  });
});

const PLAIN_SAMPLES: Record<string, { markdown: string; inside: string }> = {
  codeBlock: { markdown: "```\nab\n```\n", inside: "ab" },
  mathBlock: { markdown: "$$\nab\n$$\n", inside: "ab" },
  htmlBlock: { markdown: "<div>\nab\n</div>\n", inside: "ab" },
  frontMatter: { markdown: "---\ntitle: ab\n---\n\nbody\n", inside: "ab" },
};

describe("a paste in a block with plain content", () => {
  it("covers each block type of the schema with plain content", () => {
    const plain = Object.entries(markdownProfile.schema.blockSchema)
      .filter(([, spec]) => (spec as { content: string }).content === "plain")
      .map(([name]) => name)
      .sort();
    expect(plain).toEqual(Object.keys(PLAIN_SAMPLES).sort());
  });

  for (const [type, sample] of Object.entries(PLAIN_SAMPLES)) {
    it(`inserts the text of ${type} as it is`, async () => {
      const o = await start(sample.markdown);
      select(o.editor as never, textPos(o.editor as never, sample.inside, 1));
      const text = "**bold** x\n# not a heading\n- not a list [a](b)";
      paste(o, { "text/plain": text });
      expect(types(o)[0]).toBe(type);
      expect(texts(o)[0]).toContain(`a${text}b`);
      expect(blocksJson(o)).not.toContain('"bold":true');
      expect(o.onNotice).not.toHaveBeenCalled();
    });

    it(`ignores the HTML and the Markdown type in ${type}`, async () => {
      const o = await start(sample.markdown);
      select(o.editor as never, textPos(o.editor as never, sample.inside, 0));
      paste(o, { "text/plain": "x<b>y</b>", "text/html": "<h1>big</h1>", "text/markdown": "# big" });
      expect(types(o)[0]).toBe(type);
      expect(texts(o)[0]).toContain("x<b>y</b>ab");
    });
  }

  it("also covers a selection that starts in a plain block and ends in a paragraph", async () => {
    const o = await start("```\nab\n```\n\npara\n");
    select(o.editor as never, textPos(o.editor as never, "ab", 1), textPos(o.editor as never, "para", 2));
    paste(o, { "text/plain": "**x** [a](https://x.y)" });
    expect(blocksJson(o)).not.toContain('"bold":true');
    expect(blocksJson(o)).not.toContain('"type":"link"');
    expect(texts(o).join("|")).toContain("**x** [a](https://x.y)");
  });

  it("inserts the text in a table cell with no format", async () => {
    const o = await start("| a | b |\n|---|---|\n| 1 | 2 |\n");
    select(o.editor as never, textPos(o.editor as never, "b", 1));
    paste(o, { "text/plain": "**x** [a](https://x.y)" });
    expect(types(o)).toEqual(["table"]);
    expect(blocksJson(o)).toContain("**x** [a](https://x.y)");
    expect(blocksJson(o)).not.toContain('"bold":true');
    expect(blocksJson(o)).not.toContain('"type":"link"');
  });
});
