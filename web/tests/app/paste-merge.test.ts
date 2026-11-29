// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { textOfHtml } from "../../src/app/paste";
import { tallyDocument } from "../../src/app/pasteLimits";
import { measureTree } from "../../src/profiles/markdown/limits";
import { parseMarkdown } from "../../src/profiles/markdown/remark";
import { markdownProfile } from "../../src/profiles/markdown";
import { select, textPos } from "../markdown/support/editor";
import { blocksJson, fileText, open, paste, texts, type Opened } from "./support/paste";

const encode = (text: string) => new TextEncoder().encode(text);

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

async function start(markdown: string): Promise<Opened> {
  current = await open(markdown);
  return current;
}

const TABLE = "| aa | bb |\n|----|----|\n| cc | dd |\n| ee | ff |\n";

const reopens = (o: Opened) => {
  const result = markdownProfile.parse(encode(fileText(o)));
  return result.ok ? null : result.error.message;
};

describe("the count of a table in the document", () => {
  it("counts the rows, as the open path does", async () => {
    const o = await start(TABLE);
    const counted = o.editor.transact((tr) => tallyDocument(tr.doc, markdownProfile.features));
    expect(counted.nodes).toBe(measureTree(parseMarkdown(TABLE)).nodes);
  });
});

describe("one paragraph that merges into a paragraph", () => {
  const run = `${"*a* ".repeat(2000)}*a*`;

  it("counts the inline nodes of the paragraph and of the paste together", async () => {
    const o = await start("first\n");
    o.editor.setTextCursorPosition(o.editor.document[0]!, "end");
    paste(o, { "text/markdown": run });
    expect(o.onNotice).not.toHaveBeenCalled();
    paste(o, { "text/markdown": run, "text/plain": "second" });
    expect(o.onNotice).toHaveBeenCalledWith("plain");
    expect(reopens(o)).toBeNull();
  });
});

describe("a plain text paste in a table cell", () => {
  const lines = (count: number) => Array.from({ length: count }, () => "x").join("\n");

  it("refuses 4100 lines, because each line break is one inline node", async () => {
    const o = await start(TABLE);
    select(o.editor as never, textPos(o.editor as never, "cc", 2));
    paste(o, { "text/plain": lines(4100) });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(blocksJson(o)).not.toContain("x\\nx");
    expect(reopens(o)).toBeNull();
  });

  it("refuses the second paste that passes the limit together with the first", async () => {
    const o = await start(TABLE);
    select(o.editor as never, textPos(o.editor as never, "cc", 2));
    paste(o, { "text/plain": lines(2500) });
    expect(o.onNotice).not.toHaveBeenCalled();
    paste(o, { "text/plain": lines(2500) });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(reopens(o)).toBeNull();
  });

  it("accepts a few lines", async () => {
    const o = await start(TABLE);
    select(o.editor as never, textPos(o.editor as never, "cc", 2));
    paste(o, { "text/plain": lines(40) });
    expect(o.onNotice).not.toHaveBeenCalled();
    expect(blocksJson(o)).toContain("cc");
  });
});

describe("a paste in a literal target with no text/plain", () => {
  async function inCell(): Promise<Opened> {
    const o = await start(TABLE);
    select(o.editor as never, textPos(o.editor as never, "cc", 2));
    return o;
  }

  it("uses the text of the HTML, with a line end for a block and for a break", async () => {
    const o = await inCell();
    paste(o, { "text/html": "<p>one</p><p>two<br>three</p>" });
    expect(o.onNotice).not.toHaveBeenCalled();
    const json = blocksJson(o);
    expect(json).toContain("cc");
    expect(json).toContain("ccone\\ntwo\\nthree");
  });

  it("uses the Markdown source as plain text in a code block", async () => {
    const o = await start("```\nab\n```\n");
    select(o.editor as never, textPos(o.editor as never, "ab", 1));
    paste(o, { "text/markdown": "**x** and `y`" });
    expect(o.onNotice).not.toHaveBeenCalled();
    expect(texts(o)).toEqual(["a**x** and `y`b"]);
  });

  it("shows the refused notice when the clipboard holds no text", async () => {
    const o = await inCell();
    paste(o, { "text/html": "<img src=\"x.png\">" });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(blocksJson(o)).toContain("cc");
  });

  it("shows the media notice, not the refused one, for a clipboard with files only", async () => {
    const o = await inCell();
    paste(o, {}, true);
    expect(o.onMedia).toHaveBeenCalled();
    expect(o.onNotice).not.toHaveBeenCalled();
  });
});

describe("a paste from VS Code with other line ends", () => {
  it("makes a code block with LF only", async () => {
    const o = await start("first\n");
    o.editor.setTextCursorPosition(o.editor.document[0]!, "end");
    paste(o, { "vscode-editor-data": '{"mode":"typescript"}', "text/plain": "a\r\nb\rc" });
    expect(texts(o)).toContain("a\nb\nc");
    expect(blocksJson(o)).not.toContain("\\r");
  });
});

describe("the text of clipboard HTML", () => {
  it("puts a line end after a block and for a break, a tab between cells, and collapses the source space", () => {
    expect(textOfHtml("<div>\n  <p>one</p>\n  <p>two<br>three</p>\n</div>")).toBe("one\ntwo\nthree");
    expect(textOfHtml("<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>")).toBe("a\tb\nc\td");
  });

  it("keeps the lines of a pre element and drops scripts and styles", () => {
    expect(textOfHtml("<style>p{}</style><script>alert(1)</script><pre>a\n  b</pre>")).toBe("a\n  b");
  });

  it("gives an empty text for markup with no text", () => {
    expect(textOfHtml("<img src=\"x.png\"><div></div>")).toBe("");
  });
});
