// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { ProfileBlock, ProfileMeta } from "../../src/profiles";
import { open, profile, roundtrip, save, viaYjs } from "./support/pipeline";

const META: ProfileMeta = { eol: "lf", finalNewline: "1", bom: "0" };
const raw = new TextDecoder("utf-8", { ignoreBOM: true });
const bytesRoundtrip = (markdown: string): string => {
  const { blocks, meta } = open(markdown);
  return raw.decode(profile.serialise(blocks, meta));
};
const kinds = (markdown: string) => open(markdown).blocks.map((b) => b.type);
const fm = (value: string, kind?: string): ProfileBlock =>
  ({ type: "frontMatter", props: kind ? { kind } : {}, content: [{ type: "text", text: value, styles: {} }], children: [] }) as unknown as ProfileBlock;
const para = (value: string): ProfileBlock =>
  ({ type: "paragraph", props: {}, content: [{ type: "text", text: value, styles: {} }], children: [] }) as unknown as ProfileBlock;

describe("front matter needs a closing fence", () => {
  const SOURCE = "---\n\npara\n\n- a\n\n> q\n";

  it("reads a lone opening fence as a divider, so that lists and quotes stay", () => {
    expect(kinds(SOURCE)).toEqual(["divider", "paragraph", "bulletListItem", "quote"]);
  });

  it("saves the lists and quotes with no escape", () => {
    const out = roundtrip(SOURCE);
    expect(out).toBe("***\n\npara\n\n- a\n\n> q\n");
    expect(out).not.toContain("\\");
    expect(roundtrip(out)).toBe(out);
  });

  it("reads the text up to the next fence line as front matter, also when it is far below", () => {
    const source = `---\nintro\n\n- a\n\n> q\n\n${"filler\n\n".repeat(50)}---\n\n- b\n`;
    expect(kinds(source)).toEqual(["frontMatter", "bulletListItem"]);
    expect(roundtrip(source)).toBe(source);
  });

  it("keeps real front matter byte for byte", () => {
    const source = "---\ntitle: x\n---\n\n# Title\n\n- a\n";
    expect(kinds(source)).toEqual(["frontMatter", "heading", "bulletListItem"]);
    expect(roundtrip(source)).toBe(source);
  });

  it("accepts spaces after a fence, and an empty block", () => {
    expect(kinds("---  \na: 1\n---\t\ntext\n")).toEqual(["frontMatter", "paragraph"]);
    expect(kinds("---\n---\ntext\n")).toEqual(["frontMatter", "paragraph"]);
  });

  it("does not read a closing fence that has other text on its line", () => {
    expect(kinds("---\n\n--- x\n\n- a\n")).toEqual(["divider", "paragraph", "bulletListItem"]);
  });

  it("handles CRLF line ends", () => {
    const fenced = "---\r\ntitle: x\r\n---\r\n\r\n- a\r\n";
    expect(kinds(fenced)).toEqual(["frontMatter", "bulletListItem"]);
    expect(roundtrip(fenced)).toBe(fenced);
    const bare = "---\r\n\r\npara\r\n\r\n- a\r\n\r\n> q\r\n";
    expect(kinds(bare)).toEqual(["divider", "paragraph", "bulletListItem", "quote"]);
    expect(roundtrip(bare)).toBe("***\r\n\r\npara\r\n\r\n- a\r\n\r\n> q\r\n");
  });

  it("handles a byte order mark", () => {
    const fenced = "﻿---\ntitle: x\n---\n\n- a\n";
    expect(kinds(fenced)).toEqual(["frontMatter", "bulletListItem"]);
    expect(bytesRoundtrip(fenced)).toBe(fenced);
    expect(kinds("﻿---\n\npara\n\n- a\n")).toEqual(["divider", "paragraph", "bulletListItem"]);
  });
});

describe("TOML front matter", () => {
  const SOURCE = '+++\ntitle = "x"\ndraft = true\n+++\n\n# Post\n\n- a\n';

  it("loads as its own kind of front matter block", () => {
    const [first] = open(SOURCE).blocks;
    expect(first?.type).toBe("frontMatter");
    expect(first?.props).toMatchObject({ kind: "toml" });
    expect(kinds(SOURCE)).toEqual(["frontMatter", "heading", "bulletListItem"]);
  });

  it("keeps an untouched file byte for byte", () => {
    expect(roundtrip(SOURCE)).toBe(SOURCE);
  });

  it("writes an edited block with its fences and its lines", () => {
    const { blocks, meta } = open(SOURCE);
    const [first, ...rest] = blocks;
    const edited = [fm('title = "y"\ndraft = true', "toml"), ...rest];
    expect(first?.type).toBe("frontMatter");
    expect(save(viaYjs(edited), meta)).toBe('+++\ntitle = "y"\ndraft = true\n+++\n\n# Post\n\n- a\n');
  });

  it("reads a lone opening fence as text", () => {
    expect(kinds("+++\n\n- a\n")).toEqual(["paragraph", "bulletListItem"]);
  });

  it("handles CRLF and a byte order mark", () => {
    const source = '﻿+++\r\ntitle = "x"\r\n+++\r\n\r\ntext\r\n';
    expect(kinds(source)).toEqual(["frontMatter", "paragraph"]);
    expect(bytesRoundtrip(source)).toBe(source);
  });

  it("writes TOML text that holds a fence line as a code block", () => {
    const out = save(viaYjs([fm("a = 1\n+++\nb = 2", "toml"), para("x")]), META);
    expect(out).toBe("```toml\na = 1\n+++\nb = 2\n```\n\nx\n");
  });

  it("does not turn a first paragraph that starts with a fence line into front matter", () => {
    const out = save(viaYjs([para("+++\nx"), para("+++")]), META);
    expect(profile.parse(new TextEncoder().encode(out)).ok).toBe(true);
    expect(kinds(out)).not.toContain("frontMatter");
  });
});

describe("front matter that holds a fence line", () => {
  it("writes YAML text with a --- line as a code block, so that the file keeps its shape", () => {
    const out = save(viaYjs([fm("a: 1\n---\nb: 2"), para("x")]), META);
    expect(out).toBe("```yaml\na: 1\n---\nb: 2\n```\n\nx\n");
    expect(kinds(out)).toEqual(["codeBlock", "paragraph"]);
    expect(roundtrip(out)).toBe(out);
  });

  it("writes a fence line with trailing spaces as a code block", () => {
    expect(save(viaYjs([fm("a: 1\n---  \nb: 2")]), META)).toBe("```yaml\na: 1\n---  \nb: 2\n```\n");
  });

  it("writes front matter that is not the first block as a code block", () => {
    expect(save(viaYjs([para("x"), fm("a: 1")]), META)).toBe("x\n\n```yaml\na: 1\n```\n");
  });

  it("writes front matter with no fence line inside as front matter", () => {
    expect(save(viaYjs([fm("a: 1"), para("x")]), META)).toBe("---\na: 1\n---\n\nx\n");
  });
});
