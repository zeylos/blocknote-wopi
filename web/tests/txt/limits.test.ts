// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { LIMITS } from "../../src/profiles/txt/limits";
import { bytesOf, profile } from "./support/pipeline";

const refusal = (text: string) => {
  const result = profile.parse(bytesOf(text));
  return result.ok ? null : result.error;
};

describe("limits", () => {
  it("accepts the largest count of lines", () => {
    expect(refusal("\n".repeat(LIMITS.maxBlocks))).toBeNull();
    expect(refusal("a\n".repeat(LIMITS.maxBlocks - 1) + "a")).toBeNull();
  });

  it("refuses one line above the limit with too-complex", () => {
    for (const text of ["\n".repeat(LIMITS.maxBlocks + 1), "a\n".repeat(LIMITS.maxBlocks) + "a", "a\r\n".repeat(LIMITS.maxBlocks + 1), "\r".repeat(LIMITS.maxBlocks + 1)]) {
      const error = refusal(text);
      expect(error?.code).toBe("too-complex");
      expect(error?.message).toContain(String(LIMITS.maxBlocks));
    }
  });

  it("accepts one line of the largest file size", () => {
    const result = profile.parse(bytesOf("a".repeat(LIMITS.maxBytes)));
    expect(result.ok && result.blocks.length).toBe(1);
  });

  it("refuses a file above the size limit before it reads the text", () => {
    expect(refusal("a".repeat(LIMITS.maxBytes + 1))?.code).toBe("too-large");
    expect(profile.parse(new Uint8Array(LIMITS.maxBytes + 1).fill(0xff))).toMatchObject({ ok: false, error: { code: "too-large" } });
  });

  it("states limits that the profile object repeats", () => {
    expect(profile.maxBytes).toBe(LIMITS.maxBytes);
    expect(profile.limits.maxBlocks).toBe(LIMITS.maxBlocks);
    expect(profile.limits.maxNesting).toBe(0);
    expect(profile.limits.maxTableCells).toBe(0);
  });
});
