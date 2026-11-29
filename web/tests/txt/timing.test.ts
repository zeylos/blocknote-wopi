// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { LIMITS } from "../../src/profiles/txt/limits";
import { bytesOf, profile, viaYjs } from "./support/pipeline";

// Each bound guards against a 10 times slowdown. None is a benchmark.
const BOUND_MS = 8000;

function time(bytes: Uint8Array) {
  const t0 = performance.now();
  const result = profile.parse(bytes);
  if (!result.ok) throw new Error(result.error.message);
  const t1 = performance.now();
  profile.check?.(bytes);
  const t2 = performance.now();
  const blocks = viaYjs(result.blocks);
  const t3 = performance.now();
  profile.serialise(blocks, result.meta);
  const t4 = performance.now();
  return { parse: t1 - t0, check: t2 - t1, bind: t3 - t2, serialise: t4 - t3 };
}

describe("time of the worst accepted files", () => {
  it.each([
    ["the largest count of short lines", "short line x\n".repeat(LIMITS.maxBlocks)],
    ["only line ends", "\n".repeat(LIMITS.maxBlocks)],
    ["one line of the largest size", "a".repeat(LIMITS.maxBytes)],
    ["mixed line ends", "ab\r\ncd\nef\r".repeat(5000)],
  ])("converts %s in time", { timeout: 60_000 }, (_label, text) => {
    const t = time(bytesOf(text));
    expect(t.parse).toBeLessThan(BOUND_MS);
    expect(t.check).toBeLessThan(BOUND_MS);
    expect(t.bind).toBeLessThan(BOUND_MS);
    expect(t.serialise).toBeLessThan(BOUND_MS);
  });
});
