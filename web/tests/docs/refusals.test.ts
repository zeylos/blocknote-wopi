import { describe, expect, it } from "vitest";
import { LIMITS } from "../../src/profiles/docs/limits";
import { bytesOf, documentText, profile, refusal } from "./support/profile";

const p = (text = "x") => ({ type: "paragraph", content: [{ type: "text", text }] });
const text = (value: string, styles?: object) => ({ type: "text", text: value, styles });
const para = (...content: unknown[]) => ({ type: "paragraph", content });
const cell = (value = "c", props?: object) => ({ type: "tableCell", content: [text(value)], ...(props ? { props } : {}) });
const tableOf = (rows: unknown[][], extra: object = {}) => ({ type: "table", content: { type: "tableContent", ...extra, rows: rows.map((cells) => ({ cells })) } });

const code = (input: string | Uint8Array) => refusal(input)?.code ?? null;

describe("the version gate", () => {
  it("refuses a newer format and a newer schema with the code newer", () => {
    for (const extra of [{ format: 2 }, { schema: 2 }, { format: 99, schema: 99 }]) {
      const error = refusal(documentText([p()], extra));
      expect(error?.code).toBe("newer");
      expect(error?.message).toBe("The file was made by a newer version of the editor");
    }
  });

  it("refuses a newer file before it reads the blocks or the unknown fields", () => {
    expect(code(JSON.stringify({ format: 2, schema: 1, blocks: [{ type: "unknown" }], extra: true }))).toBe("newer");
  });

  it("accepts the current format and schema", () => {
    expect(code(documentText([p()]))).toBeNull();
  });
});

describe("content that the editor does not know", () => {
  const unsupported = (value: string) => {
    const error = refusal(value);
    expect(error?.code).toBe("unsupported");
    expect(error?.message).toMatch(/^The file holds content that this editor does not know/);
  };

  it("refuses an unknown block type", () => {
    for (const type of ["embed", "iframe", "column", "pdf", "constructor", "__proto__"]) unsupported(documentText([{ type }]));
  });

  it("refuses an unknown block type in a child and in a cell-less position", () => {
    unsupported(documentText([{ ...p(), children: [{ type: "nope" }] }]));
  });

  it("refuses an unknown prop", () => {
    unsupported(documentText([{ type: "paragraph", props: { wrap: "x" } }]));
    unsupported(documentText([{ type: "divider", props: { textAlignment: "left" } }]));
  });

  it("refuses an unknown style", () => {
    unsupported(documentText([para(text("a", { sparkle: true }))]));
  });

  it("refuses an unknown inline type", () => {
    unsupported(documentText([para({ type: "mention", props: {} })]));
  });

  it("refuses an unknown key of a block, a text run, a link, a cell, a row, a table, and the file", () => {
    unsupported(documentText([{ ...p(), extra: 1 }]));
    unsupported(documentText([para({ type: "text", text: "a", extra: 1 })]));
    unsupported(documentText([para({ type: "link", href: "u", content: [text("a")], extra: 1 })]));
    unsupported(documentText([tableOf([[{ ...cell(), extra: 1 }]])]));
    unsupported(documentText([{ type: "table", content: { type: "tableContent", rows: [{ cells: [cell()], extra: 1 }] } }]));
    unsupported(documentText([tableOf([[cell()]], { extra: 1 })]));
    unsupported(documentText([p()], { generator: "x" }));
  });

  it("never drops unknown content: the parse gives a refusal and no blocks", () => {
    const result = profile.parse(bytesOf(documentText([p("keep"), { type: "embed" }])));
    expect(result.ok).toBe(false);
  });
});

describe("a wrong value or a wrong shape", () => {
  const invalid = (value: string | Uint8Array) => expect(code(value)).toBe("invalid");

  it("refuses text that is not JSON", () => {
    for (const value of [" ", "{", "not json", "[1,2", '{"format":1,}', "\u0000"]) invalid(value);
  });

  it("refuses JSON that is not an envelope", () => {
    for (const value of ["null", "1", "\"a\"", "[]", "true", "{}", '{"format":1}', '{"format":1,"schema":1}']) invalid(value);
  });

  it("refuses a wrong format or schema value", () => {
    for (const bad of [0, -1, 1.5, "1", null, true]) {
      invalid(JSON.stringify({ format: bad, schema: 1, blocks: [] }));
      invalid(JSON.stringify({ format: 1, schema: bad, blocks: [] }));
    }
  });

  it("refuses blocks that are not a list, and an item that is not a block", () => {
    invalid(JSON.stringify({ format: 1, schema: 1, blocks: {} }));
    for (const item of [null, 1, "a", [], true]) invalid(documentText([item]));
    invalid(documentText([{ props: {} }]));
    invalid(documentText([{ type: 5 }]));
  });

  it("refuses a wrong type of a prop", () => {
    for (const props of [{ level: "2" }, { level: 7 }, { level: 0 }, { isToggleable: "yes" }, { textColor: 1 }, { textColor: "#ff0000" }, { textAlignment: "middle" }, { backgroundColor: null }]) {
      invalid(documentText([{ type: "heading", props }]));
    }
    invalid(documentText([{ type: "checkListItem", props: { checked: 1 } }]));
    invalid(documentText([{ type: "numberedListItem", props: { start: 1.5 } }]));
    invalid(documentText([{ type: "numberedListItem", props: { start: -1 } }]));
    invalid(documentText([{ type: "image", props: { previewWidth: "300" } }]));
    invalid(documentText([{ type: "image", props: { previewWidth: 0 } }]));
    invalid(documentText([{ type: "image", props: { showPreview: "no" } }]));
    invalid(documentText([{ type: "paragraph", props: [] }]));
  });

  it("refuses a string prop above its length limit, and a lone surrogate", () => {
    invalid(documentText([{ type: "image", props: { url: "u".repeat(4097) } }]));
    expect(code(documentText([{ type: "image", props: { url: "u".repeat(4096) } }]))).toBeNull();
    invalid(documentText([{ type: "image", props: { caption: "c".repeat(2001) } }]));
    invalid(documentText([{ type: "image", props: { name: "n".repeat(256) } }]));
    invalid(documentText([{ type: "codeBlock", props: { language: "l".repeat(65) } }]));
    invalid(documentText([{ type: "callout", props: { emoji: "e".repeat(33) } }]));
    invalid(documentText([para(text("a\ud800"))]));
    invalid(documentText([{ type: "image", props: { caption: "\udc00" } }]));
    expect(code(documentText([para(text("a😀"))]))).toBeNull();
  });

  it("refuses wrong content", () => {
    invalid(documentText([{ type: "paragraph", content: "text" }]));
    invalid(documentText([{ type: "paragraph", content: {} }]));
    invalid(documentText([para(5)]));
    invalid(documentText([para({ type: "text" })]));
    invalid(documentText([para({ type: "text", text: 5 })]));
    invalid(documentText([para({ type: "text", text: "a", styles: [] })]));
    invalid(documentText([para(text("a", { bold: "yes" }))]));
    invalid(documentText([para(text("a", { textColor: "magenta" }))]));
    invalid(documentText([{ type: "divider", content: [text("a")] }]));
    invalid(documentText([{ type: "codeBlock", content: [text("a", { bold: true })] }]));
    invalid(documentText([{ type: "codeBlock", content: [{ type: "link", href: "u", content: [] }] }]));
    invalid(documentText([{ type: "paragraph", children: {} }]));
    invalid(documentText([{ ...p(), id: 5 }]));
  });

  it("refuses a wrong link and a wrong formula", () => {
    invalid(documentText([para({ type: "link", content: [text("a")] })]));
    invalid(documentText([para({ type: "link", href: "", content: [text("a")] })]));
    invalid(documentText([para({ type: "link", href: "u".repeat(4097), content: [text("a")] })]));
    invalid(documentText([para({ type: "link", href: "u" })]));
    invalid(documentText([para({ type: "link", href: "u", content: [{ type: "link", href: "v", content: [] }] })]));
    invalid(documentText([para({ type: "math", content: 5 })]));
    expect(code(documentText([para({ type: "math", content: "x".repeat(LIMITS.maxFormulaChars + 1) })]))).toBe("too-complex");
    expect(code(documentText([para({ type: "math", props: { a: 1 }, content: "x" })]))).toBe("unsupported");
  });

  it("refuses a table that is not a grid", () => {
    invalid(documentText([{ type: "table" }]));
    invalid(documentText([{ type: "table", content: [] }]));
    invalid(documentText([{ type: "table", content: { type: "tableContent", rows: [] } }]));
    invalid(documentText([tableOf([[]])]));
    invalid(documentText([tableOf([[cell(), cell()], [cell()]])]));
    invalid(documentText([tableOf([[cell()], [cell(), cell()]])]));
    invalid(documentText([tableOf([[cell("a", { colspan: 2 }), cell()], [cell(), cell()]])]));
    invalid(documentText([tableOf([[cell("a", { rowspan: 2 })], [cell()]])]));
    invalid(documentText([tableOf([[cell("a", { rowspan: 2 }), cell()]])]));
    invalid(documentText([tableOf([[cell("a", { colspan: 0 })]])]));
    invalid(documentText([tableOf([[cell("a", { colspan: 101 })]])]));
    invalid(documentText([tableOf([[cell("a", { colspan: 1.5 })]])]));
    invalid(documentText([tableOf([[cell()]], { columnWidths: [1, 2] })]));
    invalid(documentText([tableOf([[cell()]], { columnWidths: [0] })]));
    invalid(documentText([tableOf([[cell()]], { headerRows: 2 })]));
    invalid(documentText([tableOf([[cell()]], { headerCols: -1 })]));
    invalid(documentText([tableOf([[cell()]], { headerRows: "1" })]));
    invalid(documentText([{ type: "table", content: { type: "tableContent", rows: [{}] } }]));
    invalid(documentText([{ type: "table", content: { type: "tableContent", rows: [{ cells: [5] }] } }]));
  });

  it("accepts a table with merged cells that tile the grid", () => {
    expect(code(documentText([tableOf([[cell("a", { colspan: 2 }), cell("t", { rowspan: 2 })], [cell(), cell()]])]))).toBeNull();
    expect(code(documentText([tableOf([[cell("a", { rowspan: 2 }), cell()], [cell()]])]))).toBeNull();
    expect(code(documentText([{ type: "table", content: { type: "tableContent", rows: [{ cells: [[text("short form")]] }] } }]))).toBeNull();
  });
});

describe("bytes and size", () => {
  it("refuses bytes that are not UTF-8 with not-utf8", () => {
    for (const bytes of [[0x7b, 0xff, 0x7d], [0xc3], [0xff, 0xfe, 0x7b, 0x00], [0xed, 0xa0, 0x80]]) expect(code(new Uint8Array(bytes))).toBe("not-utf8");
  });

  it("refuses a file above maxBytes with too-large, and reads a file of exactly maxBytes", () => {
    expect(code(new Uint8Array(LIMITS.maxBytes + 1).fill(0x20))).toBe("too-large");
    const head = '{"format":1,"schema":1,"blocks":[]}';
    expect(code(bytesOf(head + " ".repeat(LIMITS.maxBytes - head.length)))).toBeNull();
  });

  it("refuses nesting above the limit with too-deep, and accepts the limit", () => {
    const nested = (depth: number) => {
      let block: Record<string, unknown> = p();
      for (let i = 0; i < depth; i++) block = { ...p(), children: [block] };
      return block;
    };
    expect(code(documentText([nested(LIMITS.maxNesting)]))).toBeNull();
    expect(code(documentText([nested(LIMITS.maxNesting + 1)]))).toBe("too-deep");
  });

  it("refuses an array of a million levels and a deep array with a code, never a throw", () => {
    const deep = `{"format":1,"schema":1,"blocks":${"[".repeat(1_000_000).slice(0, 1_000_000)}`;
    expect(() => profile.parse(bytesOf(deep.slice(0, LIMITS.maxBytes)))).not.toThrow();
    const result = profile.parse(bytesOf(`{"format":1,"schema":1,"blocks":[${"[".repeat(500_000)}${"]".repeat(500_000)}]}`));
    expect(result.ok).toBe(false);
    const blocks = `{"format":1,"schema":1,"blocks":[{"type":"paragraph","children":[`.repeat(4_000);
    expect(() => profile.parse(bytesOf(blocks))).not.toThrow();
  });

  it("refuses a huge list of blocks with too-complex", () => {
    const blocks = Array.from({ length: LIMITS.maxBlocks + 1 }, () => ({ type: "divider" }));
    const error = refusal(documentText(blocks));
    expect(error?.code).toBe("too-complex");
    expect(error?.message).toBe(`The document has more than ${LIMITS.maxBlocks} blocks.`);
  });
});
