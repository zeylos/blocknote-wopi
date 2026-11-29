// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { select, textPos } from "../markdown/support/editor";
import { txtProfile } from "../../src/profiles/txt";
import { brokenLimit, emptyTally } from "../../src/app/pasteLimits";
import { fileText, open, paste, texts, types, type Opened } from "./support/paste";

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

async function start(text: string): Promise<Opened> {
  current = await open(text, txtProfile);
  return current;
}

const atEnd = (o: Opened, word: string, offset = word.length) => select(o.editor as never, textPos(o.editor as never, word, offset));

describe("a paste in a plain text profile", () => {
  it.each([
    ["keeps empty lines", "a\n\nb", ["a", "", "b"]],
    ["keeps outer spaces", "  a  \n b ", ["  a  ", " b "]],
    ["keeps tabs", "\ta\t\n\t\tb", ["\ta\t", "\t\tb"]],
    ["splits at CRLF", "a\r\nb\r\n\r\nc", ["a", "b", "", "c"]],
    ["splits at CR", "a\rb", ["a", "b"]],
    ["keeps an empty last line", "a\n", ["a", ""]],
    ["keeps an empty first line", "\na", ["", "a"]],
    ["keeps a Markdown text literal", "# T\n\n- item\n**b** [x](https://a.example/x)", ["# T", "", "- item", "**b** [x](https://a.example/x)"]],
  ])("%s", async (_name, clipboard, lines) => {
    const o = await start("");
    paste(o, { "text/plain": clipboard });
    expect(texts(o)).toEqual(lines);
    expect(types(o).every((type) => type === "paragraph")).toBe(true);
  });

  it("writes the exact lines to the file", async () => {
    const o = await start("");
    paste(o, { "text/plain": "  a  \n\n\tb" });
    expect(fileText(o)).toBe("  a  \n\n\tb");
  });

  it("puts one line into the block at the caret", async () => {
    const o = await start("first\nsecond\n");
    atEnd(o, "first", 2);
    paste(o, { "text/plain": " X " });
    expect(texts(o)).toEqual(["fi X rst", "second"]);
  });

  it("joins the first and the last line with the halves of the caret block", async () => {
    const o = await start("abcd\nz\n");
    atEnd(o, "abcd", 2);
    paste(o, { "text/plain": "1\n2\n3" });
    expect(texts(o)).toEqual(["ab1", "2", "3cd", "z"]);
  });

  it("replaces the selection", async () => {
    const o = await start("abcd\n");
    select(o.editor as never, textPos(o.editor as never, "abcd", 1), textPos(o.editor as never, "abcd", 3));
    paste(o, { "text/plain": "x\ny" });
    expect(texts(o)).toEqual(["ax", "yd"]);
  });


  it("uses the text of the HTML when the clipboard has no plain text", async () => {
    const o = await start("");
    paste(o, { "text/html": "<h1>Title</h1><p>one <b>two</b></p><ul><li>x</li></ul>" });
    expect(texts(o)).toEqual(["Title", "one two", "x"]);
    expect(types(o).every((type) => type === "paragraph")).toBe(true);
  });

  it("prefers the plain text to the HTML and to the Markdown text", async () => {
    const o = await start("");
    paste(o, { "text/plain": "plain", "text/html": "<h1>html</h1>", "text/markdown": "# md" });
    expect(texts(o)).toEqual(["plain"]);
  });

  it("takes the text of a clipboard that has only a Markdown text, with no parse", async () => {
    const o = await start("");
    paste(o, { "text/markdown": "# md\n- a" });
    expect(texts(o)).toEqual(["# md", "- a"]);
  });

  it("takes the plain text of an editor clipboard with VS Code data", async () => {
    const o = await start("");
    paste(o, { "text/plain": "const a = 1;\n\n", "vscode-editor-data": JSON.stringify({ mode: "typescript" }) });
    expect(texts(o)).toEqual(["const a = 1;", "", ""]);
    expect(types(o)).toEqual(["paragraph", "paragraph", "paragraph"]);
  });

  it("inserts nothing for a file and tells the page", async () => {
    const o = await start("keep");
    paste(o, {}, true);
    expect(texts(o)).toEqual(["keep"]);
    expect(o.onMedia).toHaveBeenCalledTimes(1);
  });

  it("inserts nothing for an empty clipboard and shows the refusal notice", async () => {
    const o = await start("keep");
    paste(o, { "text/plain": "" });
    expect(texts(o)).toEqual(["keep"]);
    expect(o.onNotice).toHaveBeenCalledWith("refused");
  });

  it("refuses a text above the size limit", async () => {
    const o = await start("keep");
    paste(o, { "text/plain": "x".repeat(txtProfile.maxBytes + 1) });
    expect(texts(o)).toEqual(["keep"]);
    expect(o.onNotice).toHaveBeenCalledWith("refused");
  });

  it("refuses a text that would break the line limit of the profile", async () => {
    const o = await start("keep");
    paste(o, { "text/plain": Array.from({ length: txtProfile.limits.maxBlocks + 1 }, () => "x").join("\n") });
    expect(texts(o)).toEqual(["keep"]);
    expect(o.onNotice).toHaveBeenCalledWith("refused");
  });

  it("counts the block of the caret: the limit is on the lines of the file", () => {
    const tally = (blocks: number) => ({ ...emptyTally(), blocks, nodes: blocks });
    expect(brokenLimit(tally(1), tally(txtProfile.limits.maxBlocks - 1), txtProfile.limits)).toBeNull();
    expect(brokenLimit(tally(1), tally(txtProfile.limits.maxBlocks), txtProfile.limits)).toBe("blocks");
  });

  it("makes no notice for a rich-looking text", async () => {
    const o = await start("");
    paste(o, { "text/plain": "| a | b |\n|---|---|\n[x](https://a.example/x)\n```\ncode\n```" });
    expect(o.onNotice).not.toHaveBeenCalled();
    expect(texts(o)).toHaveLength(6);
  });
});

describe("the text of an HTML-only clipboard in a plain text profile", () => {
  it("keeps the line ends and the outer spaces of pre text", async () => {
    const o = await start("");
    paste(o, { "text/html": "<pre>  x\n\ty  \n\n z</pre>" });
    expect(texts(o)).toEqual(["  x", "\ty  ", "", " z"]);
  });

  it("does not keep the spaces at the end of a line outside pre", async () => {
    const o = await start("");
    paste(o, { "text/html": "<p>a  </p><pre>b  </pre><p>c  <br>d</p>" });
    expect(texts(o)).toEqual(["a", "b  ", "c", "d"]);
  });

  it("skips the elements with hidden and display:none", async () => {
    const o = await start("");
    paste(o, { "text/html": '<p>a</p><p hidden>secret</p><div style="color:red; display:none">gone</div><span style="display: none">no</span><p>b</p>' });
    expect(texts(o)).toEqual(["a", "b"]);
  });

  it("calls the media notice when an image is dropped, and still inserts the text", async () => {
    const o = await start("");
    paste(o, { "text/html": "<p>a<img src='data:image/png;base64,AAAA'>b</p>" });
    expect(texts(o)).toEqual(["ab"]);
    expect(o.onMedia).toHaveBeenCalledTimes(1);
    expect(o.onNotice).not.toHaveBeenCalled();
  });

  it("shows only the media notice for HTML that holds only an image", async () => {
    const o = await start("keep");
    paste(o, { "text/html": "<img src='data:image/png;base64,AAAA'>" });
    expect(texts(o)).toEqual(["keep"]);
    expect(o.onMedia).toHaveBeenCalledTimes(1);
    expect(o.onNotice).not.toHaveBeenCalled();
  });
});

