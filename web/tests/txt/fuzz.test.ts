// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { bytesOf, direct, roundtrip, textOf } from "./support/pipeline";
import { profile } from "./support/pipeline";

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = ["a", "b", "Z", " ", "  ", "\t", " ", "é", "é", "א", "\u{1F600}", "#", "-", "*", "[", "]", "(", ")", "<", ">", "\u0000", "\u0001", "\u001B", "\u007F", "\u0085", " ", " ", "﻿", "\u000B", "\u000C", "​"];
const ENDS = ["\n", "\r\n", "\r"];

function sample(next: () => number): string {
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  const skew = next();
  const lines = Math.floor(next() * 12);
  let out = next() < 0.2 ? "﻿" : "";
  for (let i = 0; i < lines; i++) {
    const length = Math.floor(next() * 8);
    for (let j = 0; j < length; j++) out += pick(PIECES);
    out += i === lines - 1 && next() < 0.3 ? "" : skew < 0.5 ? pick(ENDS) : ENDS[0]!;
  }
  return out;
}

describe("seeded fuzz", () => {
  it("writes the input back for 3000 random texts (parse and serialise)", () => {
    const next = random(20260101);
    const bad: string[] = [];
    for (let i = 0; i < 3000; i++) {
      const text = sample(next);
      const result = profile.parse(bytesOf(text));
      if (!result.ok) {
        bad.push(`refused ${JSON.stringify(text)}`);
        continue;
      }
      if (textOf(profile.serialise(result.blocks, result.meta)) !== text) bad.push(JSON.stringify(text));
      if (profile.check?.(bytesOf(text)).class !== "none") bad.push(`check ${JSON.stringify(text)}`);
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it("writes the input back for 300 random texts through the Y.Doc", () => {
    const next = random(77);
    const bad: string[] = [];
    for (let i = 0; i < 300; i++) {
      const text = sample(next);
      if (roundtrip(text) !== text) bad.push(JSON.stringify(text));
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it("gives the same bytes in the direct path for random valid bytes", () => {
    const next = random(5);
    for (let i = 0; i < 300; i++) {
      const text = sample(next);
      expect(Array.from(direct(bytesOf(text)))).toEqual(Array.from(bytesOf(text)));
    }
  });
});
