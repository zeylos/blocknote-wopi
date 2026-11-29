// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { installDomPolyfills } from "../markdown/support/dom";
import { bytesOf, documentText, featureFiles, parsed, profile, textOf, viaYjs } from "./support/profile";

installDomPolyfills();

const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

describe("each feature document", () => {
  for (const { name, bytes } of featureFiles()) {
    it(`${name}: parse, save, and parse again give equal blocks, and the second save has the same bytes`, () => {
      const first = parsed(bytes);
      const saved = profile.serialise(first.blocks, {});
      const second = parsed(saved);
      expect(second.blocks).toEqual(first.blocks);
      expect(textOf(profile.serialise(second.blocks, {}))).toBe(textOf(saved));
    });

    it(`${name}: the blocks keep their form through a Yjs document`, () => {
      const first = parsed(bytes);
      const saved = textOf(profile.serialise(first.blocks, {}));
      expect(textOf(profile.serialise(viaYjs(first.blocks), {}))).toBe(first.blocks.length === 0 ? documentText([{ type: "paragraph" }]) : saved);
    });

    it(`${name}: the check at open says none`, () => {
      expect(profile.check!(bytes)).toEqual({ class: "none" });
    });
  }
});

describe("the canonical form", () => {
  it("keeps no id, no default prop, no empty list, and no empty style", () => {
    const { blocks } = parsed(
      documentText([{ id: "x", type: "paragraph", props: { textColor: "default", textAlignment: "left" }, content: [{ type: "text", text: "a", styles: { bold: false } }], children: [] }]),
    );
    expect(blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: "a" }] }]);
  });

  it("joins adjacent runs with equal styles, and adjacent links with the same address", () => {
    const { blocks } = parsed(
      documentText([
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "b", styles: {} },
            { type: "text", text: "", styles: { bold: true } },
            { type: "link", href: "u", content: [{ type: "text", text: "c" }] },
            { type: "link", href: "u", content: [{ type: "text", text: "d", styles: { bold: true } }] },
            { type: "link", href: "v", content: [{ type: "text", text: "e" }] },
          ],
        },
      ]),
    );
    expect(blocks).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "ab" },
          { type: "link", href: "u", content: [{ type: "text", text: "c" }, { type: "text", text: "d", styles: { bold: true } }] },
          { type: "link", href: "v", content: [{ type: "text", text: "e" }] },
        ],
      },
    ]);
  });

  it("writes a fixed key order and no white space", () => {
    const text = textOf(profile.serialise([{ type: "heading", children: [p("c") as never], content: [{ type: "text", text: "h", styles: { textColor: "red", bold: true } }], props: { isToggleable: true, level: 2 } } as never], {}));
    expect(text).toBe('{"format":1,"schema":1,"blocks":[{"type":"heading","props":{"level":2,"isToggleable":true},"content":[{"type":"text","text":"h","styles":{"bold":true,"textColor":"red"}}],"children":[{"type":"paragraph","content":[{"type":"text","text":"c"}]}]}]}');
  });

  it("gives the same bytes when the JSON is formatted in another way", () => {
    const blocks = [p("a"), { type: "divider" }];
    const compact = bytesOf(JSON.stringify({ format: 1, schema: 1, blocks }));
    const pretty = bytesOf(JSON.stringify({ blocks, schema: 1, format: 1 }, null, 4));
    expect(textOf(profile.serialise(parsed(pretty).blocks, {}))).toBe(textOf(profile.serialise(parsed(compact).blocks, {})));
  });

  it("accepts a byte order mark and a tab-indented file", () => {
    expect(parsed(bytesOf(`${String.fromCharCode(0xfeff)}${JSON.stringify({ format: 1, schema: 1, blocks: [p("a")] }, null, "\t")}`)).blocks).toHaveLength(1);
  });

  it("is deterministic", () => {
    const { blocks } = parsed(featureFiles().find((f) => f.name.startsWith("27"))!.bytes);
    expect(textOf(profile.serialise(blocks, {}))).toBe(textOf(profile.serialise(blocks, {})));
  });
});

describe("a new document", () => {
  it("has zero blocks for zero bytes", () => {
    expect(parsed(new Uint8Array()).blocks).toEqual([]);
  });

  it("gives an empty list for an empty document, and a document that opens", () => {
    expect(textOf(profile.serialise([], {}))).toBe('{"format":1,"schema":1,"blocks":[]}');
    expect(parsed(profile.serialise([], {})).blocks).toEqual([]);
  });

  it("writes one empty paragraph for the seed of a new document, and parse reads it", () => {
    const saved = profile.serialise(viaYjs([]), {});
    expect(textOf(saved)).toBe('{"format":1,"schema":1,"blocks":[{"type":"paragraph"}]}');
    expect(parsed(saved).blocks).toEqual([{ type: "paragraph" }]);
  });
});

describe("what serialise does with content that parse refuses", () => {
  const writes = (blocks: unknown[]) => profile.serialise(blocks as never, {});

  it("writes an unknown block as a paragraph with its text, and keeps its children", () => {
    const bytes = writes([{ type: "embed", props: { url: "x" }, content: [{ type: "text", text: "caption", styles: {} }], children: [p("child")] }]);
    expect(parsed(bytes).blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: "caption" }], children: [{ type: "paragraph", content: [{ type: "text", text: "child" }] }] }]);
  });

  it("writes an unknown inline element as its text, and drops an unknown style, prop, and wrong value", () => {
    const bytes = writes([
      {
        type: "paragraph",
        props: { unknown: 1, textColor: "#ff0000" },
        content: [
          { type: "mention", props: { id: "1" }, text: "@bob" },
          { type: "text", text: " x", styles: { sparkle: true, bold: true, textColor: "magenta" } },
        ],
      },
    ]);
    expect(parsed(bytes).blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: "@bob" }, { type: "text", text: " x", styles: { bold: true } }] }]);
  });

  it("writes a table with no grid as a paragraph with its text", () => {
    const bytes = writes([{ type: "table", content: { type: "tableContent", rows: [{ cells: [{ type: "tableCell", content: [{ type: "text", text: "a" }] }] }, { cells: [] }] } }, { type: "table", content: 7 }]);
    expect(parsed(bytes).blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: "a\n" }] }, { type: "paragraph" }]);
  });

  it("never throws for a value that is not a block, and writes only what parse accepts", () => {
    const bytes = writes([null, 1, "a", [], { type: 5 }]);
    expect(() => parsed(bytes)).not.toThrow();
  });
});
