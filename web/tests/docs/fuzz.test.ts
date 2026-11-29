import { describe, expect, it } from "vitest";
import { BLOCKS } from "../../src/profiles/docs/shape";
import { bytesOf, documentText, featureFiles, profile, textOf } from "./support/profile";

// A small seeded generator, so a failure repeats.
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % 1_000_000) / 1_000_000;
  };
}

const KEYS = ["type", "props", "content", "children", "text", "styles", "href", "rows", "cells", "id", "format", "schema", "blocks", "colspan", "rowspan", "level", "bold", "textColor", "columnWidths", "headerRows"];
const TYPES = [...Object.keys(BLOCKS), "text", "link", "math", "tableContent", "tableCell", "nope"];
const SCALARS: unknown[] = [null, true, false, 0, 1, 2, -1, 1.5, "", "a", "red", "left", "default", "\ud800", 1e21, "x".repeat(5000)];

function value(next: () => number, depth: number): unknown {
  const kind = next();
  if (depth > 5 || kind < 0.3) return SCALARS[Math.floor(next() * SCALARS.length)];
  if (kind < 0.4) return TYPES[Math.floor(next() * TYPES.length)];
  if (kind < 0.65) return Array.from({ length: Math.floor(next() * 4) }, () => value(next, depth + 1));
  const out: Record<string, unknown> = {};
  for (let i = Math.floor(next() * 5); i > 0; i--) out[KEYS[Math.floor(next() * KEYS.length)]!] = value(next, depth + 1);
  return out;
}

const envelope = (blocks: unknown) => JSON.stringify({ format: 1, schema: 1, blocks });

describe("random input", () => {
  it("never throws for 400 seeded random byte arrays", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const next = random(seed);
      const bytes = new Uint8Array(1 + Math.floor(next() * 300));
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(next() * 256);
      const result = profile.parse(bytes);
      if (!result.ok) expect(["not-utf8", "invalid", "too-large"], `seed ${seed}`).toContain(result.error.code);
    }
  });

  it("never throws for 600 seeded random JSON values, and gives a typed answer", () => {
    const codes = new Set(["invalid", "unsupported", "newer", "too-deep", "too-complex", "too-large", "not-utf8"]);
    for (let seed = 1; seed <= 600; seed++) {
      const text = envelope(value(random(seed), 0));
      const result = profile.parse(bytesOf(text));
      if (!result.ok) expect(codes, `seed ${seed}: ${result.error.code}`).toContain(result.error.code);
    }
  });

  it("never throws for a random value in place of the whole file", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const result = profile.parse(bytesOf(JSON.stringify(value(random(5000 + seed), 0))));
      if (!result.ok) expect(result.error.code, `seed ${seed}`).not.toBe("internal");
    }
  });

  it("never refuses with internal for a mutation of a valid document", () => {
    const base = textOf(featureFiles().find((f) => f.name.startsWith("27"))!.bytes);
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(9000 + seed);
      const chars = [...base];
      for (let i = 1 + Math.floor(next() * 4); i > 0; i--) chars[Math.floor(next() * chars.length)] = `{}[]",:0tf n\\`[Math.floor(next() * 14)]!;
      const result = profile.parse(bytesOf(chars.join("")));
      if (!result.ok) expect(result.error.code, `seed ${seed}`).not.toBe("internal");
    }
  });
});

describe("serialise on random blocks", () => {
  it("never throws, and writes only bytes that parse accepts (200 seeded trees)", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const input = value(random(20_000 + seed), 0);
      const blocks = Array.isArray(input) ? input : [input];
      let bytes: Uint8Array | undefined;
      expect(() => (bytes = profile.serialise(blocks as never, {})), `seed ${seed}`).not.toThrow();
      const result = profile.parse(bytes!);
      // A formula or a diagram above a limit is the one fault that a repair keeps: the save gate refuses it. A fault of the shape is a bug.
      if (!result.ok) expect(["too-complex", "too-deep"], `seed ${seed}: ${result.error.code}: ${result.error.message}`).toContain(result.error.code);
    }
  });

  it("is a fixed point: the bytes of a second save equal the first", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const input = value(random(40_000 + seed), 0);
      const first = profile.serialise((Array.isArray(input) ? input : [input]) as never, {});
      const result = profile.parse(first);
      if (!result.ok) continue;
      expect(textOf(profile.serialise(result.blocks, {})), `seed ${seed}`).toBe(textOf(first));
    }
  });

  it("is a fixed point for the blocks that the parse accepts from random JSON", () => {
    let accepted = 0;
    for (let seed = 1; seed <= 600; seed++) {
      const result = profile.parse(bytesOf(envelope(value(random(seed), 0))));
      if (!result.ok) continue;
      accepted++;
      const saved = profile.serialise(result.blocks, {});
      const again = profile.parse(saved);
      expect(again.ok, `seed ${seed}`).toBe(true);
      if (again.ok) expect(again.blocks, `seed ${seed}`).toEqual(result.blocks);
    }
    expect(accepted).toBeGreaterThan(20);
  });
});

describe("determinism", () => {
  it("gives equal bytes for equal blocks, in any key order of the input", () => {
    const a = { type: "heading", props: { level: 2, textColor: "red" }, content: [{ type: "text", text: "a", styles: { bold: true, italic: true } }] };
    const b = { content: [{ styles: { italic: true, bold: true }, text: "a", type: "text" }], props: { textColor: "red", level: 2 }, type: "heading" };
    expect(textOf(profile.serialise([a] as never, {}))).toBe(textOf(profile.serialise([b] as never, {})));
    expect(documentText([])).toBe('{"format":1,"schema":1,"blocks":[]}');
  });
});
