// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { ProfileBlock, ProfileMeta } from "../../src/profiles";
import { profile, textOf } from "./support/pipeline";

const LF: ProfileMeta = { eol: "lf", finalNewline: "1", bom: "0" };
const text = (value: string) => ({ type: "text", text: value, styles: {} });
const para = (value: string, extra: Record<string, unknown> = {}) => ({ type: "paragraph", props: {}, content: [text(value)], children: [], ...extra });
const save = (blocks: unknown[], meta: ProfileMeta = LF) => textOf(profile.serialise(blocks as ProfileBlock[], meta));

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

describe("serialise", () => {
  it("writes one line for each block", () => {
    expect(save([para("a"), para(""), para(" b ")])).toBe("a\n\n b \n");
  });

  it("writes an unknown block as its text, one line", () => {
    expect(save([{ type: "mystery", props: {}, content: [text("alpha "), text("beta")], children: [] }])).toBe("alpha beta\n");
    expect(save([{ type: "heading", props: { level: 2 }, content: "title" }, { type: "mystery" }])).toBe("title\n\n");
  });

  it("writes the children after their parent, as lines", () => {
    const tree = para("top", { children: [para("kid", { children: [para("grandkid")] }), para("kid2")] });
    expect(save([tree, para("next")])).toBe("top\nkid\ngrandkid\nkid2\nnext\n");
  });

  it("writes the text of a link and of an unknown inline", () => {
    const link = { type: "link", href: "http://x.y", content: [text("site")] };
    const mention = { type: "mention", props: {}, content: [text("@bob")] };
    expect(save([{ type: "paragraph", content: [text("see "), link, text(" "), mention, { type: "atom", props: {} }, text("!")] }])).toBe("see site @bob!\n");
  });

  it("writes a table as one line for each row", () => {
    const cell = (value: string) => ({ type: "tableCell", props: {}, content: [text(value)] });
    const table = { type: "table", content: { type: "tableContent", rows: [{ cells: [cell("a"), cell("b")] }, { cells: [cell("c"), cell("d")] }] } };
    expect(save([table])).toBe("a\tb\nc\td\n");
  });

  it("ignores styles", () => {
    expect(save([{ type: "paragraph", content: [{ type: "text", text: "x", styles: { bold: true } }] }])).toBe("x\n");
  });

  it("writes a hard break as a line end of the majority", () => {
    expect(save([para("a\nb")], { ...LF, eol: "crlf" })).toBe("a\r\nb\r\n");
    expect(save([para("a\nb")], { ...LF, eol: "cr" })).toBe("a\rb\r");
    expect(save([para("a\r\nb\rc")], LF)).toBe("a\nb\nc\n");
  });

  it("writes the final newline, the byte order mark, and the line ends of the meta", () => {
    expect(save([para("a"), para("b")], { eol: "crlf", finalNewline: "0", bom: "1" })).toBe("﻿a\r\nb");
    expect(save([para("a")], { eol: "crlf", finalNewline: "1", bom: "0", finalEol: "lf" })).toBe("a\n");
  });

  it("uses the eol prop of a block as the line end before it", () => {
    const blocks = [para("a"), para("b", { props: { eol: "crlf" } }), para("c", { props: { eol: "" } }), para("d", { props: { eol: "bad" } })];
    expect(save(blocks)).toBe("a\r\nb\nc\nd\n");
    expect(save([para("a", { props: { eol: "crlf" } })])).toBe("a\n");
  });

  it("writes zero bytes for no block, and for one empty block with no final newline", () => {
    expect(save([])).toBe("");
    expect(save([], LF)).toBe("");
    expect(save([para("")], { ...LF, finalNewline: "0" })).toBe("");
    expect(save([para("")], LF)).toBe("\n");
  });

  it("never throws for odd input", () => {
    const odd = [null, undefined, 3, "x", [], {}, { type: 5 }, { content: 7 }, { content: [null, 1, { text: 4 }] }, { children: "no" }, { children: [null] }, { props: null }];
    expect(() => save(odd)).not.toThrow();
    expect(() => save([para("a")], {})).not.toThrow();
    expect(() => save([para("a")], { eol: "x", finalNewline: "y", bom: "z" })).not.toThrow();
    expect(save([para("a")], {})).toBe("a");
    expect(save([para("a"), para("b")], {})).toBe("a\nb");
    const brokenTables = [{ type: "table", content: { type: "tableContent" } }, { type: "table", content: { type: "tableContent", rows: [null, {}, { cells: [null, 5] }] } }];
    expect(() => save(brokenTables)).not.toThrow();
  });

  it("is deterministic and does not mutate its input", () => {
    const blocks = deepFreeze([para("a", { children: [para("b")] }), para("c", { props: { eol: "cr" } })]);
    const meta = deepFreeze({ ...LF });
    const first = save(blocks as unknown[], meta);
    expect(save(blocks as unknown[], meta)).toBe(first);
  });

  it("does not throw for children nested 20 000 levels deep", () => {
    let tree: Record<string, unknown> = para("leaf");
    for (let depth = 0; depth < 20_000; depth++) tree = para(`n${depth}`, { children: [tree] });
    const saved = save([tree]);
    const lines = saved.split("\n");
    expect(lines).toHaveLength(20_002);
    expect(lines[0]).toBe("n19999");
    expect(lines[20_000]).toBe("leaf");
  });

  it("does not throw for inline content nested 20 000 levels deep", () => {
    let content: unknown = [text("deep")];
    for (let depth = 0; depth < 20_000; depth++) content = [{ type: "link", content }];
    expect(save([{ type: "paragraph", content }])).toBe("deep\n");
  });
});
