// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { select, textPos } from "../markdown/support/editor";
import { expectRoundTrip, fileText, open, paste, texts, types, type Opened } from "./support/paste";

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

async function start(markdown: string): Promise<Opened> {
  current = await open(markdown);
  return current;
}

const MARKDOWN = { "text/markdown": "# H\n\npara" };

interface Inline {
  text?: string;
  styles?: Record<string, unknown>;
  href?: string;
  content?: Inline[];
}
const blockContent = (o: Opened, index: number) => (o.editor.document[index] as unknown as { content: Inline[] }).content;

describe("the position of pasted blocks", () => {
  it("puts the blocks before a block when the caret is at its start", async () => {
    const o = await start("first\n\nsecond\n");
    select(o.editor as never, textPos(o.editor as never, "second", 0));
    paste(o, MARKDOWN);
    expect(types(o)).toEqual(["paragraph", "heading", "paragraph", "paragraph"]);
    expect(texts(o)).toEqual(["first", "H", "para", "second"]);
    expectRoundTrip(o);
  });

  it("puts the blocks after a block when the caret is at its end", async () => {
    const o = await start("first\n\nsecond\n");
    select(o.editor as never, textPos(o.editor as never, "first", 5));
    paste(o, MARKDOWN);
    expect(texts(o)).toEqual(["first", "H", "para", "second"]);
  });

  it("splits the block at the caret and keeps the marks and the links of both halves", async () => {
    const o = await start("one **two** [three](https://a.example/x) four\n");
    select(o.editor as never, textPos(o.editor as never, "two", 1));
    paste(o, MARKDOWN);
    expect(types(o)).toEqual(["paragraph", "heading", "paragraph", "paragraph"]);
    expect(texts(o)).toEqual(["one t", "H", "para", "wo three four"]);
    const first = blockContent(o, 0);
    expect(first.at(-1)).toMatchObject({ text: "t", styles: { bold: true } });
    const second = blockContent(o, 3);
    expect(second[0]).toMatchObject({ text: "wo", styles: { bold: true } });
    expect(second.find((item) => item.href)).toMatchObject({ href: "https://a.example/x" });
    expect(fileText(o)).toBe("one **t**\n\n# H\n\npara\n\n**wo** [three](https://a.example/x) four\n");
    expectRoundTrip(o);
  });

  it("splits a link in two links", async () => {
    const o = await start("a [link text](https://a.example/x) b\n");
    select(o.editor as never, textPos(o.editor as never, "link text", 4));
    paste(o, MARKDOWN);
    const hrefs = [0, 3].map((index) => blockContent(o, index).find((item) => item.href)?.href);
    expect(hrefs).toEqual(["https://a.example/x", "https://a.example/x"]);
    expect(texts(o).join("|")).toBe("a link|H|para| text b");
  });

  it("replaces an empty block", async () => {
    const o = await start("first\n\nlast\n");
    const [empty] = o.editor.insertBlocks([{ type: "paragraph" }] as never, o.editor.document[0]!, "after");
    o.editor.setTextCursorPosition(empty!, "start");
    expect(texts(o)).toEqual(["first", "", "last"]);
    paste(o, MARKDOWN);
    expect(types(o)).toEqual(["paragraph", "heading", "paragraph", "paragraph"]);
    expect(texts(o)).toEqual(["first", "H", "para", "last"]);
  });

  it("puts the blocks before an empty block that has children", async () => {
    const o = await start("- \n  - child\n");
    o.editor.setTextCursorPosition(o.editor.document[0]!, "start");
    paste(o, MARKDOWN);
    expect(texts(o)).toEqual(["H", "para", ""]);
    expect((o.editor.document[2] as unknown as { children: unknown[] }).children).toHaveLength(1);
  });

  it("deletes a selection in one block first", async () => {
    const o = await start("alpha beta gamma\n");
    select(o.editor as never, textPos(o.editor as never, "beta", 0), textPos(o.editor as never, "beta", 4));
    paste(o, MARKDOWN);
    expect(texts(o)).toEqual(["alpha ", "H", "para", " gamma"]);
  });

  it("deletes a selection that spans blocks first", async () => {
    const o = await start("alpha beta\n\nmiddle\n\ngamma delta\n");
    select(o.editor as never, textPos(o.editor as never, "beta", 0), textPos(o.editor as never, "gamma", 5));
    paste(o, MARKDOWN);
    expect(texts(o).join("|")).toBe("alpha |H|para| delta");
    expect(fileText(o)).not.toMatch(/beta|middle|gamma/);
  });

  it("deletes the selection also for one pasted line", async () => {
    const o = await start("alpha beta gamma\n");
    select(o.editor as never, textPos(o.editor as never, "beta", 0), textPos(o.editor as never, "beta", 4));
    paste(o, { "text/plain": "[x](https://a.example)" });
    expect(texts(o)).toEqual(["alpha x gamma"]);
  });

  it("puts one pasted paragraph inline", async () => {
    const o = await start("alpha gamma\n");
    select(o.editor as never, textPos(o.editor as never, "alpha", 5));
    paste(o, { "text/markdown": "**beta**" });
    expect(types(o)).toEqual(["paragraph"]);
    expect(texts(o)).toEqual(["alphabeta gamma"]);
    expect(blockContent(o, 0).find((item) => item.text === "beta")?.styles).toEqual({ bold: true });
  });
});

describe("a pasted list in a list item", () => {
  it("splits the item, puts the pasted items between the halves, and loses no text", async () => {
    const o = await start("- alphabeta\n  - child\n- last\n");
    select(o.editor as never, textPos(o.editor as never, "alphabeta", 5));
    paste(o, { "text/markdown": "- x\n- y\n" });
    expect(types(o)).toEqual(["bulletListItem", "bulletListItem", "bulletListItem", "bulletListItem", "bulletListItem"]);
    expect(texts(o)).toEqual(["alpha", "x", "y", "beta", "last"]);
    const children = (o.editor.document[3] as unknown as { children: { content: { text: string }[] }[] }).children;
    expect(children.map((child) => child.content[0]!.text)).toEqual(["child"]);
    expect(fileText(o)).toBe("- alpha\n- x\n- y\n- beta\n  - child\n- last\n");
    expectRoundTrip(o);
  });

  it("puts a pasted paragraph list between the halves of a list item as blocks", async () => {
    const o = await start("1. alpha beta\n2. last\n");
    select(o.editor as never, textPos(o.editor as never, "alpha beta", 6));
    paste(o, { "text/markdown": "# H\n\npara" });
    expect(types(o)).toEqual(["numberedListItem", "heading", "paragraph", "numberedListItem", "numberedListItem"]);
    expect(texts(o).join("|")).toBe("alpha |H|para|beta|last");
  });
});
