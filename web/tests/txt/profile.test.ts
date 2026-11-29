// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { profileById, profileForFileName, profiles } from "../../src/profiles";
import { markdownProfile } from "../../src/profiles/markdown";
import { parsers } from "../../src/profiles/parsers";
import { LIMITS } from "../../src/profiles/txt/limits";
import { bytesOf, direct, profile, viaYjs } from "./support/pipeline";

function seededBytes(seed: number, length: number): Uint8Array {
  let state = seed >>> 0;
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    bytes[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  return bytes;
}

const arr = (bytes: Uint8Array): number[] => Array.from(bytes);

const metaOf = (text: string) => {
  const result = profile.parse(bytesOf(text));
  return result.ok ? result.meta : null;
};

describe("profile lookup", () => {
  it("finds the profile by file name", () => {
    expect(profileForFileName("a.txt")).toBe(profile);
    expect(profileForFileName("A.TXT")).toBe(profile);
    expect(profileForFileName("dir.d/x.txt")).toBe(profile);
    expect(profileForFileName("a.md")).toBe(markdownProfile);
  });

  it("finds no profile for another extension or no extension", () => {
    expect(profileForFileName("txt")).toBeUndefined();
    expect(profileForFileName("dir.txt/readme")).toBeUndefined();
    expect(profileForFileName("a.text")).toBeUndefined();
  });

  it("finds the profile by id", () => {
    expect(profileById("txt")).toBe(profile);
    expect(profiles).toContain(profile);
  });

  it("has a parser for the worker", () => {
    expect(parsers.txt?.checks).toBe(true);
    expect(parsers.txt?.run(bytesOf("a\r\nb")).result).toEqual(profile.parse(bytesOf("a\r\nb")));
  });
});

describe("identity and fields", () => {
  it("states its identity", () => {
    expect(profile.id).toBe("txt");
    expect(profile.editor).toBe("txt");
    expect(profile.schemaVersion).toBe(1);
    expect(profile.extensions).toEqual([".txt"]);
    expect(profile.maxBytes).toBe(256 * 1024);
  });

  it("has the fields for the page", () => {
    expect(profile.paste).toBe("plain");
    expect(profile.features.menus).toBe(false);
    expect(markdownProfile.paste).toBe("markdown");
    expect(markdownProfile.features.menus).toBe(true);
    expect(profile.limits.maxBlocks).toBe(LIMITS.maxBlocks);
    expect(profile.limits.maxNodes).toBe(2 * LIMITS.maxBlocks);
    expect(profile.limits.maxInlineNodes).toBe(4_000);
    expect(markdownProfile.limits.maxBlocks).toBe(LIMITS.maxBlocks);
    for (const value of Object.values(profile.limits)) expect(Number.isInteger(value)).toBe(true);
  });

  it("has a schema with one block type, no style, and no link", () => {
    const schema = profile.schema as unknown as { blockSpecs: Record<string, unknown>; styleSpecs: Record<string, unknown>; inlineContentSpecs: Record<string, unknown> };
    expect(Object.keys(schema.blockSpecs)).toEqual(["paragraph"]);
    expect(Object.keys(schema.styleSpecs)).toEqual([]);
    expect(Object.keys(schema.inlineContentSpecs)).toEqual(["text"]);
    expect(profile.features.blockTypes).toEqual(["paragraph"]);
    expect(profile.features.styles).toEqual([]);
    expect(profile.features.links).toBe(false);
  });
});

describe("parse errors", () => {
  it("returns not-utf8 for invalid UTF-8 bytes", () => {
    for (const bytes of [[0x61, 0xff, 0xfe, 0x62], [0xc3], [0xed, 0xa0, 0x80], [0xc0, 0x80]]) {
      const result = profile.parse(new Uint8Array(bytes));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("not-utf8");
        expect(result.error.message).not.toBe("");
      }
    }
  });

  it("returns not-utf8 for UTF-16 with a byte order mark", () => {
    const le = new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x0a, 0x00]);
    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x61, 0x00, 0x0a]);
    for (const bytes of [le, be]) {
      const result = profile.parse(bytes);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("not-utf8");
    }
  });

  it("returns too-large for one byte above the limit", () => {
    const result = profile.parse(new Uint8Array(LIMITS.maxBytes + 1).fill(0x61));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("too-large");
  });

  it("accepts a file of exactly the limit", () => {
    expect(profile.parse(new Uint8Array(LIMITS.maxBytes).fill(0x61)).ok).toBe(true);
  });

  it("never throws for 300 seeded random byte arrays", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const result = profile.parse(seededBytes(seed, 1 + ((seed * 37) % 400)));
      if (result.ok) expect(Array.isArray(result.blocks)).toBe(true);
      else expect(["too-large", "too-complex", "not-utf8"]).toContain(result.error.code);
    }
  });

  it("never throws for random ASCII text with line ends", () => {
    const alphabet = "ab \t\r\n#-*";
    for (let seed = 1; seed <= 200; seed++) {
      const raw = seededBytes(1000 + seed, 1 + ((seed * 53) % 300));
      const bytes = bytesOf(Array.from(raw, (b) => alphabet[b % alphabet.length]).join(""));
      expect(arr(direct(bytes))).toEqual(arr(bytes));
    }
  });
});

describe("meta", () => {
  it("reports the file facts as strings", () => {
    expect(metaOf("a\n")).toEqual({ eol: "lf", finalNewline: "1", bom: "0" });
    expect(metaOf("a\r\nb\r\n")).toEqual({ eol: "crlf", finalNewline: "1", bom: "0" });
    expect(metaOf("a\rb")).toEqual({ eol: "cr", finalNewline: "0", bom: "0" });
    expect(metaOf("﻿a\n")).toEqual({ eol: "lf", finalNewline: "1", bom: "1" });
    expect(metaOf("")).toEqual({ eol: "lf", finalNewline: "0", bom: "0" });
  });

  it("takes the majority line end, and LF for a tie", () => {
    expect(metaOf("a\nb\r\nc\r\n")?.eol).toBe("crlf");
    expect(metaOf("a\nb\r\n")?.eol).toBe("lf");
    expect(metaOf("a\rb\rc\nd\r\n")?.eol).toBe("cr");
    expect(metaOf("a\rb\n")?.eol).toBe("lf");
    expect(metaOf("a\rb\r\n")?.eol).toBe("crlf");
  });

  it("keeps the final line end only when it is not the majority", () => {
    expect(metaOf("a\r\nb\r\nc\n")).toEqual({ eol: "crlf", finalNewline: "1", bom: "0", finalEol: "lf" });
  });

  it("puts a line end that differs from the majority in a block prop", () => {
    const result = profile.parse(bytesOf("a\nb\r\nc\nd\n"));
    expect(result.ok && result.blocks.map((b) => (b as { props?: unknown }).props)).toEqual([undefined, undefined, { eol: "crlf" }, undefined]);
  });
});

describe("blocks", () => {
  it("makes one paragraph for each line", () => {
    const result = profile.parse(bytesOf("one\n\n  two  \n"));
    expect(result.ok && result.blocks.map((b) => ((b.content as unknown as { text: string }[] | undefined)?.[0]?.text ?? ""))).toEqual(["one", "", "  two  "]);
    expect(result.ok && result.blocks[1]?.content).toEqual([]);
  });

  it("makes no block for an empty file", () => {
    const result = profile.parse(new Uint8Array());
    expect(result.ok && result.blocks).toEqual([]);
  });

  it("makes one empty paragraph for a file of one line end", () => {
    const result = profile.parse(bytesOf("\n"));
    expect(result.ok && result.blocks.length).toBe(1);
  });

  it("keeps markup text literal", () => {
    const text = "# x\n- x\n**b**\n[a](b)\n<div>\n";
    const result = profile.parse(bytesOf(text));
    expect(result.ok && result.blocks.every((b) => b.type === "paragraph")).toBe(true);
    expect(arr(direct(bytesOf(text)))).toEqual(arr(bytesOf(text)));
  });

  it("does not mutate the input bytes", () => {
    const bytes = bytesOf("a\r\nb");
    const copy = new Uint8Array(bytes);
    profile.parse(bytes);
    expect(arr(bytes)).toEqual(arr(copy));
  });
});

describe("the empty file", () => {
  it("writes zero bytes for a zero-byte file, also after the seed of one empty paragraph", () => {
    const result = profile.parse(new Uint8Array());
    if (!result.ok) throw new Error("refused");
    expect(arr(profile.serialise(result.blocks, result.meta))).toEqual([]);
    expect(arr(profile.serialise(viaYjs([{ type: "paragraph" } as never]), result.meta))).toEqual([]);
  });

  it("keeps the difference between an empty file and a file of one line end", () => {
    for (const text of ["", "\n", "\r\n", "\r", "\n\n"]) {
      const result = profile.parse(bytesOf(text));
      if (!result.ok) throw new Error("refused");
      const blocks = result.blocks.length > 0 ? viaYjs(result.blocks) : viaYjs([{ type: "paragraph" } as never]);
      expect(arr(profile.serialise(blocks, result.meta)), JSON.stringify(text)).toEqual(arr(bytesOf(text)));
    }
  });

  it("writes only a byte order mark for a file of only a byte order mark", () => {
    expect(direct(bytesOf("﻿"))).toEqual(bytesOf("﻿"));
  });
});

describe("features", () => {
  it("names only block types of the schema", () => {
    const { blockSpecs } = profile.schema as unknown as { blockSpecs: Record<string, unknown> };
    for (const type of profile.features.blockTypes) expect(Object.keys(blockSpecs)).toContain(type);
    expect(profile.features.childrenAllowedUnder).toEqual([]);
    expect(profile.features.headingLevels).toEqual([]);
  });

  it("offers no formatting", () => {
    const f = profile.features;
    expect([f.tables, f.images, f.textColor, f.backgroundColor, f.textAlignment, f.links, f.menus]).toEqual([false, false, false, false, false, false, false]);
  });
});
