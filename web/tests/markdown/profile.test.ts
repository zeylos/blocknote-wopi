// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { profileById, profileForFileName, profiles } from "../../src/profiles";
import type { ProfileBlock } from "../../src/profiles";
import { LIMITS } from "../../src/profiles/markdown/limits";
import { profile, viaYjs } from "./support/pipeline";

const encoder = new TextEncoder();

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

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const roundtripBytes = (bytes: Uint8Array): Uint8Array => {
  const result = profile.parse(bytes);
  if (!result.ok) throw new Error(result.error.message);
  return profile.serialise(viaYjs(result.blocks), result.meta);
};

describe("profile lookup", () => {
  it("finds the profile by file name", () => {
    expect(profileForFileName("a.md")).toBe(profile);
    expect(profileForFileName("A.MD")).toBe(profile);
    expect(profileForFileName("dir.d/x.md")).toBe(profile);
  });

  it("finds no profile for another extension or no extension", () => {
    expect(profileForFileName("a.csv")).toBeUndefined();
    expect(profileForFileName("md")).toBeUndefined();
    expect(profileForFileName("dir.md/readme")).toBeUndefined();
  });

  it("finds the profile by id", () => {
    expect(profileById("md")).toBe(profile);
    expect(profileById("nope")).toBeUndefined();
    expect(profiles).toContain(profile);
  });

  it("states its identity", () => {
    expect(profile.id).toBe("md");
    expect(profile.editor).toBe(profile.id);
    expect(Number.isInteger(profile.schemaVersion)).toBe(true);
    expect(profile.schemaVersion).toBeGreaterThan(0);
    expect(profile.extensions).toEqual([".md"]);
    for (const extension of profile.extensions) expect(extension).toMatch(/^\.[a-z0-9]+$/);
  });
});

describe("parse errors", () => {
  it("returns not-utf8 for invalid UTF-8 bytes", () => {
    const result = profile.parse(new Uint8Array([0x61, 0xff, 0xfe, 0x62]));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("not-utf8");
      expect(result.error.message).not.toBe("");
    }
  });

  it("returns too-large for one byte above the limit", () => {
    const result = profile.parse(new Uint8Array(LIMITS.maxBytes + 1).fill(0x61));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("too-large");
  });

  it("accepts exactly the limit of small valid text", { timeout: 120_000 }, () => {
    const line = `${"word ".repeat(40).trimEnd()}\n\n`;
    const text = line.repeat(Math.floor(LIMITS.maxBytes / line.length));
    const bytes = encoder.encode(text.padEnd(LIMITS.maxBytes, "\n"));
    expect(bytes.length).toBe(LIMITS.maxBytes);
    expect(profile.parse(bytes).ok).toBe(true);
  });

  it("opens the valid UTF-8 of 200 seeded random byte arrays and refuses the rest", { timeout: 60_000 }, () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (let seed = 1; seed <= 200; seed++) {
      const bytes = seededBytes(seed, 1 + (seed * 37) % 400);
      const result = profile.parse(bytes);
      let utf8 = true;
      try {
        decoder.decode(bytes);
      } catch {
        utf8 = false;
      }
      expect(result.ok).toBe(utf8);
      if (!result.ok) expect(result.error.code).toBe("not-utf8");
    }
  });

  it("opens 200 seeded random ASCII texts", { timeout: 60_000 }, () => {
    const alphabet = "ab *_#>-`[]()!\n\t|~$:^<>&\\0123456789.";
    for (let seed = 1; seed <= 200; seed++) {
      const raw = seededBytes(1000 + seed, 1 + (seed * 53) % 300);
      const text = Array.from(raw, (b) => alphabet[b % alphabet.length]).join("");
      expect(profile.parse(encoder.encode(text)).ok).toBe(true);
    }
  });
});

describe("meta and bytes", () => {
  it("reports meta as a record of strings", () => {
    const result = profile.parse(encoder.encode("a\n"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.meta).sort()).toEqual(["bom", "eol", "finalNewline"]);
    for (const value of Object.values(result.meta)) expect(typeof value).toBe("string");
    expect(result.meta).toEqual({ eol: "lf", finalNewline: "1", bom: "0" });
  });

  it("reports the file facts in meta", () => {
    const meta = (text: string) => {
      const result = profile.parse(encoder.encode(text));
      return result.ok ? result.meta : null;
    };
    expect(meta("a\r\nb\r\n")).toEqual({ eol: "crlf", finalNewline: "1", bom: "0" });
    expect(meta("a\nb")).toEqual({ eol: "lf", finalNewline: "0", bom: "0" });
    expect(meta("\uFEFFa\n")).toEqual({ eol: "lf", finalNewline: "1", bom: "1" });
  });

  it.each([
    ["CRLF", "a\r\nb\r\n"],
    ["no final newline", "a\nb"],
    ["byte order mark", "\uFEFFa\n"],
    ["empty input", ""],
  ])("writes the same bytes back for %s", (_label, text) => {
    const bytes = encoder.encode(text);
    expect(roundtripBytes(bytes)).toEqual(bytes);
  });

  it("serialises the same bytes twice", () => {
    const result = profile.parse(encoder.encode("# T\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(profile.serialise(result.blocks, result.meta)).toEqual(profile.serialise(result.blocks, result.meta));
  });

  it("does not mutate its input", () => {
    const result = profile.parse(encoder.encode("# T\n\ntext *em* [l](http://x.y)\n\n- a\n  - b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const before = JSON.stringify(result.blocks);
    const blocks = deepFreeze(result.blocks);
    const meta = deepFreeze({ ...result.meta });
    expect(() => profile.serialise(blocks, meta)).not.toThrow();
    expect(JSON.stringify(blocks)).toBe(before);
  });
});

describe("features", () => {
  const { blockSpecs, styleSpecs } = profile.schema as unknown as { blockSpecs: Record<string, { config: { content: string } }>; styleSpecs: Record<string, unknown> };

  it("names only block types of the schema", () => {
    for (const type of profile.features.blockTypes) expect(Object.keys(blockSpecs)).toContain(type);
  });

  it("names only styles of the schema", () => {
    for (const style of profile.features.styles) expect(Object.keys(styleSpecs)).toContain(style);
  });

  it("allows children only under block types of the schema", () => {
    for (const type of profile.features.childrenAllowedUnder) expect(Object.keys(blockSpecs)).toContain(type);
  });

  it.each(profile.features.blockTypes.map((type) => [type]))("writes and reads back a %s block", (type) => {
    const content = blockSpecs[type]?.config.content;
    const block: Record<string, unknown> = { type };
    if (type === "heading") block["props"] = { level: 3 };
    if (type === "table") {
      block["content"] = {
        type: "tableContent",
        rows: [{ cells: [{ type: "tableCell", props: {}, content: [{ type: "text", text: "cell", styles: {} }] }] }],
      };
    } else if (content === "inline") {
      block["content"] = [{ type: "text", text: "sample", styles: {} }];
    }
    const stored = viaYjs([block as ProfileBlock]);
    const bytes = profile.serialise(stored, { eol: "lf", finalNewline: "1", bom: "0" });
    const again = profile.parse(bytes);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    const first = again.blocks[0] as ProfileBlock & { props?: { level?: number } };
    expect(first?.type).toBe(type);
    if (type === "heading") expect(first.props?.level).toBe(3);
  });
});

describe("serialise does not throw", () => {
  const META = { eol: "lf", finalNewline: "1", bom: "0" };
  const text = (value: string) => ({ type: "text", text: value, styles: {} });
  const save = (blocks: unknown[]) => new TextDecoder().decode(profile.serialise(blocks as ProfileBlock[], META));

  it("writes an unknown block as a paragraph of its text", () => {
    expect(save([{ type: "mystery", props: {}, content: [text("alpha "), text("beta")], children: [] }])).toBe("alpha beta\n");
  });

  it("keeps the children of an unknown block", () => {
    const child = { type: "paragraph", props: {}, content: [text("kid")], children: [] };
    expect(save([{ type: "mystery", content: [text("top")], children: [child] }])).toBe("top\n\nkid\n");
  });

  it("writes an unknown block with no text as nothing", () => {
    expect(save([{ type: "mystery", children: [] }, { type: "paragraph", content: [text("x")], children: [] }])).toBe("x\n");
  });

  it("writes an unknown inline as its text", () => {
    const inline = { type: "mention", props: {}, content: [text("@bob")] };
    expect(save([{ type: "paragraph", props: {}, content: [text("hi "), inline, text("!")], children: [] }])).toBe("hi @bob!\n");
  });

  it("writes an unknown inline with no text as nothing", () => {
    expect(save([{ type: "paragraph", props: {}, content: [text("a"), { type: "mention", props: {} }, text("b")], children: [] }])).toBe("ab\n");
  });

  it("writes an unknown block inside a list item and a quote", () => {
    const unknown = { type: "mystery", content: [text("deep")], children: [] };
    expect(() => save([{ type: "bulletListItem", props: {}, content: [text("a")], children: [unknown] }, { type: "quote", props: {}, children: [unknown] }])).not.toThrow();
    expect(save([{ type: "bulletListItem", props: {}, content: [text("a")], children: [unknown] }])).toContain("deep");
  });
});
