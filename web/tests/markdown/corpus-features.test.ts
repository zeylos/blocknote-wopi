// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { profile, roundtrip, viaYjs } from "./support/pipeline";
import { readFeatureCorpus } from "./support/corpus";
import { semanticEqual } from "./support/judge";
import { strictFlags } from "./support/strict";

const files = readFeatureCorpus();
const encoder = new TextEncoder();

function roundtripBytes(bytes: Uint8Array): Uint8Array {
  const result = profile.parse(bytes);
  if (!result.ok) throw new Error(result.error.message);
  return profile.serialise(viaYjs(result.blocks), result.meta);
}

describe("feature corpus", () => {
  const crashes: string[] = [];
  const rows = files.flatMap(({ name, text }) => {
    try {
      const out1 = roundtrip(text);
      const out2 = roundtrip(out1);
      return [{ name, semantic: semanticEqual(text, out1, false), stable: out1 === out2, strict: strictFlags(text, out1) }];
    } catch {
      crashes.push(name);
      return [];
    }
  });

  it("round-trips every file without a crash", () => {
    expect(crashes).toEqual([]);
  });

  it("keeps the semantic equality of 54 files", () => {
    expect(rows.filter((r) => !r.semantic).map((r) => r.name)).toEqual(["25-table-align.md"]);
    expect(rows.filter((r) => r.semantic)).toHaveLength(54);
  });

  it("writes the same bytes at the second save for every file", () => {
    expect(rows.filter((r) => !r.stable).map((r) => r.name)).toEqual([]);
  });

  it("flags only the table alignment in strict mode", () => {
    const flagged = rows.filter((r) => r.strict.length);
    expect(flagged.map((r) => [r.name, r.strict])).toEqual([["25-table-align.md", expect.arrayContaining(["table alignment"])]]);
  });
});

describe("file envelope", () => {
  const byName = (name: string) => files.find((f) => f.name === name)?.text as string;

  it("keeps the CRLF line ending at the first save", () => {
    const text = byName("52-crlf.md");
    expect(text).toContain("\r\n");
    const bytes = encoder.encode(text);
    expect(roundtripBytes(bytes)).toEqual(bytes);
    const parsed = profile.parse(bytes);
    expect(parsed.ok && parsed.meta["eol"]).toBe("crlf");
  });

  it("keeps a missing final newline at the first save", () => {
    const text = byName("51-no-final-newline.md");
    expect(text.endsWith("\n")).toBe(false);
    const bytes = encoder.encode(text);
    expect(roundtripBytes(bytes)).toEqual(bytes);
    const parsed = profile.parse(bytes);
    expect(parsed.ok && parsed.meta["finalNewline"]).toBe("0");
  });

  it("keeps the byte order mark at the first save", () => {
    const bytes = encoder.encode("\uFEFF# Title\n\nBody text.\n");
    expect(roundtripBytes(bytes)).toEqual(bytes);
    const parsed = profile.parse(bytes);
    expect(parsed.ok && parsed.meta["bom"]).toBe("1");
  });

  it("keeps a byte order mark with CRLF and no final newline", () => {
    const bytes = encoder.encode("\uFEFFone\r\n\r\ntwo");
    expect(roundtripBytes(bytes)).toEqual(bytes);
  });
});
