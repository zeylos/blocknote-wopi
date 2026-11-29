// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { flattenTable, prepareHtml, sanitise, withoutIds } from "../../src/app/paste";
import { PASTE_LIMITS, PasteLimitError, brokenInSaved, linkLiterals, tallyBlocks } from "../../src/app/pasteLimits";
import { measureTree } from "../../src/profiles/markdown/limits";
import { parseMarkdown } from "../../src/profiles/markdown/remark";
import type { ParseResult } from "../../src/profiles";
import { markdownProfile } from "../../src/profiles/markdown";
import { readFeatureCorpus } from "../markdown/support/corpus";
import { select, textPos, tick } from "../markdown/support/editor";
import { blocksJson, expectRoundTrip, fileText, open, paste, texts, types, type Opened } from "./support/paste";

const features = markdownProfile.features;
const encode = (text: string) => new TextEncoder().encode(text);

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

async function start(markdown: string): Promise<Opened> {
  current = await open(markdown);
  current.editor.setTextCursorPosition(current.editor.document[0]!, "end");
  return current;
}

const firstRowCells = (o: Opened): number => {
  const table = (o.editor.document as unknown as { type: string; content: { rows: { cells: unknown[] }[] } }[]).find((block) => block.type === "table");
  return table?.content.rows[0]?.cells.length ?? 0;
};

const deepList = (depth: number) => `${"<ul><li>t".repeat(depth)}deep text${"</li></ul>".repeat(depth)}`;
const list = (count: number, prefix = "item") => Array.from({ length: count }, (_, i) => `- ${prefix} ${i}`).join("\n");

async function timed<T>(run: () => T): Promise<{ result: T; ms: number }> {
  const start = performance.now();
  const result = run();
  return { result, ms: performance.now() - start };
}

describe("the count of blocks of a paste", () => {
  it("is never lower than the count of the open path, for each feature file", () => {
    for (const { name, text } of readFeatureCorpus()) {
      const parsed = markdownProfile.parse(encode(text));
      if (!parsed.ok) continue;
      const real = measureTree(parseMarkdown(text));
      const estimate = tallyBlocks(parsed.blocks as never, features);
      expect(estimate.blocks, `${name} blocks`).toBeGreaterThanOrEqual(real.blocks);
      expect(estimate.nodes, `${name} nodes`).toBeGreaterThanOrEqual(real.nodes);
      expect(estimate.maxInline, `${name} inline`).toBeGreaterThanOrEqual(real.maxInline);
    }
  });
});

describe("a table with a large span", () => {
  const cell = (props: Record<string, unknown>) => ({ type: "tableCell" as const, content: [{ type: "text", text: "x", styles: {} }], props });

  it("lowers a colspan and a rowspan, and keeps the text", () => {
    const out = flattenTable({ type: "tableContent", rows: [{ cells: [cell({ colspan: 100_000 }), cell({})] }, { cells: [cell({ rowspan: 1e9 })] }] });
    expect(out.rows[0]!.cells).toHaveLength(PASTE_LIMITS.maxSpan + 1);
    expect(out.rows).toHaveLength(2);
  });

  it("refuses a table with more cells than the open path accepts", () => {
    const rows = Array.from({ length: 150 }, () => ({ cells: [cell({ colspan: 99 })] }));
    expect(() => flattenTable({ type: "tableContent", rows })).toThrow(PasteLimitError);
  });

  it("treats a span that is not a number as one", () => {
    const out = flattenTable({ type: "tableContent", rows: [{ cells: [cell({ colspan: "abc" }), cell({ colspan: -5 })] }] });
    expect(out.rows[0]!.cells).toHaveLength(2);
  });

  it("lowers the span in the HTML before the editor parses it", () => {
    const out = prepareHtml('<table><tr><td colspan="10000" rowspan="99999">x</td></tr></table>');
    expect(out.html).toContain(`colspan="${PASTE_LIMITS.maxSpan}"`);
    expect(out.html).toContain(`rowspan="${PASTE_LIMITS.maxSpan}"`);
  });

  it("refuses an HTML table with too many cells", () => {
    const row = `<tr>${'<td colspan="100">x</td>'.repeat(1)}</tr>`;
    expect(() => prepareHtml(`<table>${row.repeat(150)}</table>`)).toThrow(PasteLimitError);
  });

  it("pastes the table of 65 bytes in a short time, with the text and the codec round trip", async () => {
    const o = await start("first\n");
    const html = '<table><tr><td colspan="10000">x</td></tr></table>';
    expect(html.length).toBeLessThan(70);
    const { ms } = await timed(() => paste(o, { "text/html": html, "text/plain": "x" }));
    expect(ms).toBeLessThan(5000);
    expect(blocksJson(o)).toContain('"text":"x"');
    expect(firstRowCells(o)).toBe(PASTE_LIMITS.maxSpan);
    expectRoundTrip(o);
    expect(o.onNotice).not.toHaveBeenCalled();
  });

  it("pastes colspan 100000 as a small table", async () => {
    const o = await start("first\n");
    paste(o, { "text/html": '<table><tr><td colspan="100000">x</td></tr></table>', "text/plain": "x" });
    expect(fileText(o).length).toBeLessThan(2000);
    expect(firstRowCells(o)).toBe(PASTE_LIMITS.maxSpan);
    expectRoundTrip(o);
  });

  it("falls back to plain text, with a notice, for a table that is too large", async () => {
    const o = await start("first\n");
    const row = '<tr><td colspan="100">x</td></tr>';
    paste(o, { "text/html": `<table>${row.repeat(150)}</table>`, "text/plain": "the plain text" });
    expect(o.onNotice).toHaveBeenCalledWith("plain");
    expect(texts(o).join("|")).toContain("the plain text");
    expect(types(o)).not.toContain("table");
  });
});

describe("a list that is nested deep", () => {
  it("accepts the depth of a normal document", () => {
    expect(() => prepareHtml(deepList(PASTE_LIMITS.maxHtmlDepth / 2 - 1))).not.toThrow();
  });

  it("refuses a depth above the limit with a loop", () => {
    expect(() => prepareHtml(deepList(PASTE_LIMITS.maxHtmlDepth))).toThrow(PasteLimitError);
    expect(() => prepareHtml(deepList(500))).toThrow(PasteLimitError);
  });

  it("refuses a very deep tree before the HTML parse", () => {
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    expect(() => prepareHtml(deepList(50_000))).toThrow(PasteLimitError);
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });

  it("refuses too many elements", () => {
    expect(() => prepareHtml("<p>x</p>".repeat(PASTE_LIMITS.maxHtmlElements + 1))).toThrow(PasteLimitError);
  });

  it("refuses HTML above the size limit before it parses it", () => {
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    expect(() => prepareHtml(`<p>${"x".repeat(PASTE_LIMITS.maxHtmlBytes)}</p>`)).toThrow(PasteLimitError);
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });

  it("bounds the recursion over blocks", () => {
    let block: never = { type: "paragraph", content: [], children: [] } as never;
    for (let i = 0; i < PASTE_LIMITS.maxStructureDepth + 5; i++) block = { type: "bulletListItem", content: [], children: [block] } as never;
    expect(() => sanitise([block], features, new Set(Object.keys(markdownProfile.schema.blockSchema)))).toThrow(PasteLimitError);
    expect(() => withoutIds([block])).toThrow(PasteLimitError);
  });

  it("pastes a list nested 1000 deep as plain text in a short time, and a deeper one with no error", async () => {
    const o = await start("first\n");
    const plain = Array.from({ length: 1000 }, (_, i) => `level ${i}`).join("\n");
    const run = await timed(() => paste(o, { "text/html": deepList(1000), "text/plain": plain }));
    expect(run.ms).toBeLessThan(5000);
    expect(o.onNotice).toHaveBeenCalledWith("plain");
    expect(texts(o).join("|")).toContain("level 999");
    const deeper = await timed(() => paste(o, { "text/html": deepList(50_000), "text/plain": "deeper text" }));
    expect(deeper.ms).toBeLessThan(5000);
    expect(texts(o).join("|")).toContain("deeper text");
    expectRoundTrip(o);
  });

  it("pastes a list of a normal depth with its structure", async () => {
    const o = await start("first\n");
    paste(o, { "text/html": deepList(10) });
    let block = o.editor.document.at(-1) as unknown as { children: unknown[] };
    let depth = 0;
    while (block.children.length > 0) {
      block = block.children[0] as typeof block;
      depth++;
    }
    expect(depth).toBe(9);
  });

  it("falls back to plain text for HTML that the editor cannot parse", async () => {
    const o = await start("first\n");
    paste(o, { "text/html": '<div data-content-type="htmlBlock">raw</div>', "text/plain": "raw text" });
    expect(texts(o).join("|")).toContain("raw");
    expectRoundTrip(o);
  });

  it("never throws, also when the plain text paste fails", async () => {
    const o = await start("first\n");
    const spy = vi.spyOn(o.editor, "tryParseHTMLToBlocks").mockImplementation(() => {
      throw new Error("boom");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => paste(o, { "text/html": "<p>a</p>", "text/plain": "kept text" })).not.toThrow();
    expect(texts(o).join("|")).toContain("kept text");
    expect(o.onNotice).toHaveBeenCalledWith("unreadable");
    spy.mockRestore();
    error.mockRestore();
  });
});

describe("the limits of the open path after a paste", () => {
  const bigList = list(5000);

  it("keeps the document openable after three pastes of 5000 list items", { timeout: 120_000 }, async () => {
    const o = await start("first\n");
    const parseLarge = (bytes: Uint8Array): Promise<ParseResult> => Promise.resolve(markdownProfile.parse(bytes));
    const pasteList = async () => {
      paste(o, { "text/markdown": bigList, "text/plain": bigList }, false, markdownProfile, { parseLarge });
      await tick(50);
    };
    await pasteList();
    expect(o.onNotice).not.toHaveBeenCalled();
    await pasteList();
    await pasteList();
    expect(o.onNotice).toHaveBeenCalled();
    const text = fileText(o);
    const reopened = markdownProfile.parse(encode(text));
    expect(reopened.ok, reopened.ok ? "" : reopened.error.message).toBe(true);
  });

  it("falls back to plain text, with a notice, when the list breaks the block limit", { timeout: 120_000 }, async () => {
    const o = await start("first\n");
    const parseLarge = (bytes: Uint8Array): Promise<ParseResult> => Promise.resolve(markdownProfile.parse(bytes));
    const text = list(9000);
    paste(o, { "text/markdown": text, "text/plain": text }, false, markdownProfile, { parseLarge });
    await tick(50);
    expect(o.onNotice).toHaveBeenCalledWith("plain");
    expect(types(o).filter((type) => type === "bulletListItem")).toHaveLength(0);
    expect(texts(o).join("|")).toContain("item 8999");
  });

  it("refuses a paste that fits in no form", async () => {
    const o = await start("first\n");
    const text = "x".repeat(markdownProfile.maxBytes + 1);
    paste(o, { "text/plain": text });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(texts(o)).toEqual(["first"]);
  });

  it("refuses a plain text paste with more lines than the block limit leaves", { timeout: 60_000 }, async () => {
    const o = await start("first\n");
    const text = Array.from({ length: markdownProfile.limits.maxBlocks + 1 }, () => "x").join("\n");
    paste(o, { "text/plain": text });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(texts(o)).toEqual(["first"]);
  });
});

describe("a long Markdown text goes to the worker", () => {
  const longText = `${list(900)}\n`;
  const resolved = (): ParseResult => markdownProfile.parse(encode(longText));

  function deferred() {
    let resolve: (result: ParseResult) => void = () => undefined;
    let reject: (error: unknown) => void = () => undefined;
    const promise = new Promise<ParseResult>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    const parseLarge = vi.fn(() => promise);
    return { parseLarge, resolve, reject };
  }

  it("parses a short text on the main thread and a long text through the worker", async () => {
    const o = await start("first\n");
    const parseLarge = vi.fn((bytes: Uint8Array) => Promise.resolve(markdownProfile.parse(bytes)));
    paste(o, { "text/markdown": "- a\n- b" }, false, markdownProfile, { parseLarge });
    expect(parseLarge).not.toHaveBeenCalled();
    expect(types(o)).toEqual(["paragraph", "bulletListItem", "bulletListItem"]);
    paste(o, { "text/markdown": longText }, false, markdownProfile, { parseLarge });
    expect(parseLarge).toHaveBeenCalledTimes(1);
    expect(encode(longText).length).toBeGreaterThan(PASTE_LIMITS.maxMainThreadMarkdownBytes);
  });

  it("does not change the document while the worker runs, and inserts the result at the place of the paste", async () => {
    const o = await start("first\n\nlast\n");
    select(o.editor as never, textPos(o.editor as never, "first", 5));
    const d = deferred();
    paste(o, { "text/markdown": longText }, false, markdownProfile, { parseLarge: d.parseLarge });
    expect(texts(o)).toEqual(["first", "last"]);
    select(o.editor as never, textPos(o.editor as never, "last", 2));
    d.resolve(resolved());
    await tick(20);
    expect(types(o).filter((type) => type === "bulletListItem")).toHaveLength(900);
    expect(texts(o)[0]).toBe("first");
    expect(texts(o)[1]).toBe("item 0");
    expect(texts(o).at(-1)).toBe("last");
    expect(o.onNotice).not.toHaveBeenCalled();
  });

  it("inserts at the place of the paste after a local edit before it", async () => {
    const o = await start("first\n\nlast\n");
    select(o.editor as never, textPos(o.editor as never, "first", 5));
    const d = deferred();
    paste(o, { "text/markdown": longText }, false, markdownProfile, { parseLarge: d.parseLarge });
    o.editor.insertBlocks([{ type: "paragraph", content: "typed meanwhile" }] as never, o.editor.document[0]!, "before");
    d.resolve(resolved());
    await tick(20);
    expect(texts(o).slice(0, 3)).toEqual(["typed meanwhile", "first", "item 0"]);
    expect(texts(o).at(-1)).toBe("last");
  });

  it("inserts at the place of the paste after an edit of another user", async () => {
    const o = await start("first\n\nlast\n");
    select(o.editor as never, textPos(o.editor as never, "first", 5));
    const d = deferred();
    paste(o, { "text/markdown": longText }, false, markdownProfile, { parseLarge: d.parseLarge });
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(o.doc));
    const other = createCollabEditor(markdownProfile, remote, new Awareness(remote), { id: "v", name: "V" }, "en");
    const el = document.createElement("div");
    document.body.appendChild(el);
    other.mount(el);
    other.isEditable = true;
    await tick(4);
    other.insertBlocks([{ type: "paragraph", content: "from another user" }] as never, other.document[0]!, "before");
    await tick(4);
    Y.applyUpdate(o.doc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(o.doc)), "remote");
    await tick(4);
    expect(texts(o)[0]).toBe("from another user");
    d.resolve(resolved());
    await tick(20);
    expect(texts(o).slice(0, 3)).toEqual(["from another user", "first", "item 0"]);
    expect(texts(o).at(-1)).toBe("last");
    el.remove();
  });

  it("pastes plain text with a notice when the worker refuses or is too slow", async () => {
    for (const settle of [(d: ReturnType<typeof deferred>) => d.resolve({ ok: false, error: { code: "too-slow", message: "slow" } }), (d: ReturnType<typeof deferred>) => d.reject(new Error("x"))]) {
      const o = await start("first\n");
      const d = deferred();
      paste(o, { "text/markdown": longText, "text/plain": longText }, false, markdownProfile, { parseLarge: d.parseLarge });
      settle(d);
      await tick(20);
      expect(o.onNotice).toHaveBeenCalledWith("plain");
      expect(texts(o).join("|")).toContain("item 899");
      expect(types(o)).not.toContain("bulletListItem");
      o.el.remove();
    }
  });

  it("drops the result when the editor goes away or turns read-only", async () => {
    const o = await start("first\n");
    const d = deferred();
    paste(o, { "text/markdown": longText }, false, markdownProfile, { parseLarge: d.parseLarge });
    o.editor.isEditable = false;
    d.resolve(resolved());
    await tick(20);
    expect(texts(o)).toEqual(["first"]);
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    const o2 = await open("first\n");
    const d2 = deferred();
    paste(o2, { "text/markdown": longText }, false, markdownProfile, { parseLarge: d2.parseLarge });
    o2.editor.unmount();
    d2.resolve(resolved());
    await tick(20);
    expect(o2.onNotice).not.toHaveBeenCalled();
    o2.el.remove();
  });

  it("checks the limits against the document of the time of the result", async () => {
    const tight = { ...markdownProfile, limits: { ...markdownProfile.limits, maxBlocks: 1801 } };
    const fits = await start("first\n");
    const d = deferred();
    paste(fits, { "text/markdown": longText, "text/plain": longText }, false, tight, { parseLarge: d.parseLarge });
    d.resolve(resolved());
    await tick(20);
    expect(types(fits).filter((type) => type === "bulletListItem")).toHaveLength(900);
    expect(fits.onNotice).not.toHaveBeenCalled();
    fits.el.remove();

    const o = await start("first\n");
    const late = deferred();
    paste(o, { "text/markdown": longText, "text/plain": longText }, false, tight, { parseLarge: late.parseLarge });
    o.editor.insertBlocks([{ type: "paragraph", content: "typed meanwhile" }] as never, o.editor.document[0]!, "after");
    late.resolve(resolved());
    await tick(20);
    expect(o.onNotice).toHaveBeenCalledWith("plain");
    expect(types(o)).not.toContain("bulletListItem");
    expectRoundTrip(o);
  });
});

describe("the estimate of the saved document (brokenInSaved)", () => {
  const holdsInline = (type: string) => type === "paragraph";
  const paragraphOf = (value: string, styles: Record<string, boolean> = {}) => [{ type: "paragraph", content: [{ type: "text", text: value, styles }], children: [] }];
  const repeated = (item: (i: number) => string) => Array.from({ length: 4100 }, (_, i) => item(i)).join(" ");

  it("passes 4100 mentions in one paragraph", () => {
    expect(brokenInSaved(paragraphOf(repeated((i) => `@alice${i}`)), features, markdownProfile.limits, holdsInline)).toBeNull();
  });

  it("passes a mention that follows a word character with no host", () => {
    expect(brokenInSaved(paragraphOf(repeated((i) => `x@alice${i}`)), features, markdownProfile.limits, holdsInline)).toBeNull();
  });

  it("fails 4100 mail addresses", () => {
    expect(brokenInSaved(paragraphOf(repeated((i) => `a${i}@example.com`)), features, markdownProfile.limits, holdsInline)).toBe("inline");
  });

  it("fails 4100 www addresses", () => {
    expect(brokenInSaved(paragraphOf(repeated((i) => `www.a${i}.com`)), features, markdownProfile.limits, holdsInline)).toBe("inline");
  });

  it("passes 4100 www addresses in inline code", () => {
    expect(brokenInSaved(paragraphOf(repeated((i) => `www.a${i}.com`), { code: true }), features, markdownProfile.limits, holdsInline)).toBeNull();
  });

  it.each([
    ["a mail with a dash before the @", (i: number) => `a${i}-@b.com`],
    ["a mail with a dot before the @", (i: number) => `a${i}.@b.com`],
    ["a mail with a plus before the @", (i: number) => `a${i}+@b.com`],
    ["a mail with a dash after a space", (i: number) => `x${i} -@b.com`],
    ["a mail with a dot after a space", (i: number) => `x${i} .@b.com`],
    ["a mail with a plus after a space", (i: number) => `x${i} +@b.com`],
  ])("fails 4100 times %s", (_name, form) => {
    expect(brokenInSaved(paragraphOf(repeated(form)), features, markdownProfile.limits, holdsInline)).toBe("inline");
  });
});

describe("the link count of the estimate against the open path", () => {
  const alphabet = ["a", "b", "w", "0", "1", " ", "@", ".", "-", "+", "_", ":", "/"];
  const linksOf = (blocks: unknown[]): number => {
    let count = 0;
    const walk = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (typeof value === "object" && value !== null) {
        if ((value as { type?: string }).type === "link") count++;
        Object.values(value).forEach(walk);
      }
    };
    walk(blocks);
    return count;
  };

  it("never counts fewer links than the parser makes", () => {
    let seed = 20261125;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const under: string[] = [];
    let strings = 0;
    for (let n = 0; n < 8000; n++) {
      const length = 1 + Math.floor(random() * 10);
      let value = "";
      for (let i = 0; i < length; i++) value += alphabet[Math.floor(random() * alphabet.length)];
      const text = Array.from({ length: 3 }, () => value).join(" ");
      const opened = markdownProfile.parse(markdownProfile.serialise([{ type: "paragraph", content: [{ type: "text", text, styles: {} }], children: [] }] as never, {} as never));
      if (!opened.ok) continue;
      strings++;
      if (linkLiterals(text) < linksOf(opened.blocks)) under.push(value);
    }
    expect(strings).toBeGreaterThan(6000);
    expect(under).toEqual([]);
  }, 60_000);
});
