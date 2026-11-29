// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIMITS } from "../../src/profiles/docs/limits";
import { select, textPos } from "../markdown/support/editor";
import { profile } from "../docs/support/profile";
import { open, paste, texts, types, type Opened } from "./support/paste";

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

const doc = (blocks: unknown[]) => JSON.stringify({ format: 1, schema: 1, blocks });
async function start(blocks: unknown[] = []): Promise<Opened> {
  current = await open(doc(blocks), profile);
  return current;
}

describe("a plain text paste in the docs profile", () => {
  it("is a profile with the mode rich", () => {
    expect(profile.paste).toBe("rich");
  });

  it("puts each line of the text in its own paragraph and keeps Markdown and HTML literal", async () => {
    const o = await start();
    paste(o, { "text/plain": "# T\n\n- item\n**b** [x](https://a.example/x)\n  spaced\n<b>x</b>" });
    expect(texts(o)).toEqual(["# T", "- item", "**b** [x](https://a.example/x)", "  spaced", "<b>x</b>"]);
    expect(types(o).every((type) => type === "paragraph")).toBe(true);
    expect(o.el.querySelector("b")).toBeNull();
  });

  it("keeps the text as it is in a code block and in a table cell", async () => {
    const o = await start([
      { type: "codeBlock", content: [{ type: "text", text: "code" }] },
      { type: "table", content: { type: "tableContent", rows: [{ cells: [{ type: "tableCell", content: [{ type: "text", text: "cell" }] }] }] } },
    ]);
    select(o.editor as never, textPos(o.editor as never, "code", 4));
    paste(o, { "text/plain": "a\nb", "text/html": "<h1>never</h1>" });
    expect((o.editor.document[0] as unknown as { content: { text: string }[] }).content[0]!.text).toBe("codea\nb");
    select(o.editor as never, textPos(o.editor as never, "cell", 4));
    paste(o, { "text/plain": "x\ny" });
    expect(JSON.stringify(o.editor.document[1])).toContain("cellx");
  });

  it("refuses a text that is above the size limit and says so", async () => {
    const o = await start();
    const transact = vi.spyOn(o.editor, "transact");
    paste(o, { "text/plain": "x".repeat(LIMITS.maxBytes + 1) });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(transact).not.toHaveBeenCalled();
    expect(texts(o).join("")).toBe("");
  });

  it("refuses a text with more lines than the block limit allows", async () => {
    const o = await start();
    const parse = vi.spyOn(profile, "parse");
    paste(o, { "text/plain": "x\n".repeat(LIMITS.maxBlocks + 5) });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });
});

describe("a paste of HTML in the docs profile", () => {
  it("keeps headings, lists, styles, and links", async () => {
    const o = await start();
    paste(o, { "text/html": '<h2>Title</h2><p>one <b>two</b> <a href="https://a.example/">link</a></p><ul><li>x</li><li>y</li></ul>' });
    expect(types(o).slice(0, 4)).toEqual(["heading", "paragraph", "bulletListItem", "bulletListItem"]);
    expect(JSON.stringify(o.editor.document)).toContain('"bold":true');
    expect(JSON.stringify(o.editor.document)).toContain('"href":"https://a.example/"');
  });

  it("turns a table into a table with its merged cells", async () => {
    const o = await start();
    paste(o, { "text/html": '<table><tr><td colspan="2">a</td></tr><tr><td>b</td><td>c</td></tr></table>' });
    expect(types(o)).toContain("table");
    expect(JSON.stringify(o.editor.document)).toContain('"colspan":2');
  });

  it("never turns text into HTML: a script and escaped markup stay text in every clipboard type", async () => {
    for (const key of ["text/plain", "text/html", "blocknote/html"] as const) {
      const o = await start();
      const text = "<script>window.__pwned=1</script> &lt;b&gt;x&lt;/b&gt; <img src=x onerror=window.__pwned=2>";
      const payload = key === "text/plain" ? text : key === "text/html" ? `<p>${text.replace(/</g, "&lt;")}</p>` : `<div data-node-type="blockGroup"><div data-node-type="blockContainer"><div class="bn-block-content" data-content-type="paragraph"><p class="bn-inline-content">${text.replace(/</g, "&lt;")}</p></div></div></div>`;
      paste(o, { [key]: payload });
      expect(o.el.querySelector("script, img"), key).toBeNull();
      // In HTML an entity is text, so `&lt;b&gt;` shows as the text `<b>`. In plain text it stays as it is.
      expect(texts(o).join(" "), key).toContain(key === "text/plain" ? "&lt;b&gt;x&lt;/b&gt;" : "<b>x</b>");
      expect(texts(o).join(" "), key).toContain("<script>");
      expect((globalThis as { __pwned?: number }).__pwned, key).toBeUndefined();
      o.el.remove();
    }
  });

  it("drops the script element of the HTML and keeps the text around it", async () => {
    const o = await start();
    paste(o, { "text/html": "<p>before</p><script>window.__pwned=1</script><p onclick=\"x()\">after</p>" });
    expect(texts(o).join("|")).toContain("before");
    expect(texts(o).join("|")).toContain("after");
    expect(texts(o).join("|")).not.toContain("__pwned");
    expect(o.el.querySelector("script")).toBeNull();
  });

  it("repairs the props that BlockNote copies from data attributes", async () => {
    const o = await start();
    paste(o, {
      "text/html":
        '<aside role="note" data-emoji="' + "x".repeat(40) + '" data-background-color="red;background:url(https://evil.example/x)"><p>one</p></aside>' +
        '<aside role="note" data-emoji="🔥" data-background-color="purple" data-text-alignment="evil"><p>two</p></aside>',
    });
    const callouts = (o.editor.document as unknown as { type: string; props: Record<string, string> }[]).filter((block) => block.type === "callout");
    expect(callouts).toHaveLength(2);
    expect(callouts[0]!.props).toMatchObject({ emoji: "💡", backgroundColor: "default" });
    expect(callouts[1]!.props).toMatchObject({ emoji: "🔥", backgroundColor: "purple", textAlignment: "left" });
  });

  it("makes a paragraph of the Docs blocks that the schema lacks, and keeps their text", async () => {
    const o = await start();
    paste(o, {
      "text/html":
        '<div data-content-type="pdf" data-url="https://x.example/a.pdf"><p>doc.pdf</p></div>' +
        '<div data-content-type="uploadLoader"><p>loading</p></div>' +
        '<div data-content-type="column"><p>col text</p></div>' +
        '<p><span data-inline-content-type="userMention" data-user-id="1">@Ann</span> hi</p>',
    });
    const text = texts(o).join(" ");
    for (const word of ["doc.pdf", "loading", "col text", "@Ann", "hi"]) expect(text).toContain(word);
    expect(types(o).every((type) => ["paragraph", "heading"].includes(type))).toBe(true);
  });

  it("keeps a callout of Docs with its emoji and its colour: the HTML of the server, the flat form of the client, and the internal type", async () => {
    const forms: Record<string, Record<string, string>> = {
      "text/html (server)": { "text/html": '<aside role="note" data-emoji="🔥" data-background-color="red"><p><span aria-hidden="true" data-emoji="🔥">🔥 </span>careful</p></aside>' },
      "text/html (client)": { "text/html": '<div data-emoji="⚠️" data-background-color="orange"><button>⚠️</button><p class="inline-content">careful</p></div>' },
      "blocknote/html": {
        "blocknote/html":
          '<div data-node-type="blockGroup"><div data-node-type="blockContainer" data-id="a"><div class="bn-block-content" data-content-type="callout" data-emoji="🎯" data-background-color="green"><p class="bn-inline-content">careful</p></div></div></div>',
        "text/html": "<p>careful</p>",
      },
    };
    const expected: Record<string, [string, string]> = { "text/html (server)": ["🔥", "red"], "text/html (client)": ["⚠️", "orange"], blocknote_html: ["🎯", "green"] };
    for (const [label, items] of Object.entries(forms)) {
      const o = await start();
      paste(o, items);
      const block = (o.editor.document as unknown as { type: string; props: Record<string, string>; content: { text: string }[] }[]).find((b) => b.type === "callout");
      expect(block, label).toBeDefined();
      const [emoji, colour] = expected[label === "blocknote/html" ? "blocknote_html" : label]!;
      expect(block!.props, label).toMatchObject({ emoji, backgroundColor: colour });
      expect(block!.content.map((c) => c.text).join(""), label).toBe("careful");
      o.el.remove();
    }
  });

  it("refuses a paste that would pass the count limits, with the notice, and keeps the text of the document", async () => {
    const o = await start([{ type: "paragraph", content: [{ type: "text", text: "keep" }] }]);
    paste(o, { "text/html": "<p>x</p>".repeat(LIMITS.maxBlocks + 10) });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(texts(o)).toEqual(["keep"]);
  });

  it("pastes the plain text when the rich form breaks a limit and the text fits, and says so", async () => {
    const o = await start([{ type: "paragraph", content: [{ type: "text", text: "keep" }] }]);
    paste(o, { "text/html": "<p>x</p>".repeat(LIMITS.maxBlocks + 10), "text/plain": "short text" });
    expect(o.onNotice).toHaveBeenCalledWith("plain");
    expect(texts(o).join("|")).toContain("short text");
  });

  it("pastes the plain text with the notice unreadable when the parse of the HTML throws", async () => {
    const o = await start([{ type: "paragraph", content: [{ type: "text", text: "keep" }] }]);
    vi.spyOn(o.editor, "tryParseHTMLToBlocks").mockImplementation(() => {
      throw new TypeError("Cannot read properties of null (reading 'firstChild')");
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    paste(o, { "text/html": "<p>x</p>", "text/plain": "short text" });
    expect(o.onNotice).toHaveBeenCalledWith("unreadable");
    expect(o.onNotice).not.toHaveBeenCalledWith("plain");
    expect(texts(o).join("|")).toContain("short text");
    vi.restoreAllMocks();
  });
});
