// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { markdownProfile } from "../../src/profiles/markdown";
import { translator } from "../../src/app/i18n";
import { saveRefusalKey } from "../../src/app/saveRefusal";

const refusalOf = (text: string) => {
  const result = markdownProfile.parse(new TextEncoder().encode(text));
  if (result.ok) throw new Error("The profile accepted the file.");
  return result.error;
};

// The detail text of the profile picks the notice, so these tests use the real refusals of the profile.
describe("the notice for a file that the open path refuses", () => {
  it("names a file above the size limit", () => {
    expect(saveRefusalKey(refusalOf("a".repeat(1024 * 1024 + 1)))).toBe("saveRefusedSize");
  });

  it("names too many inline parts in one paragraph", () => {
    expect(saveRefusalKey(refusalOf(`${"**a** ".repeat(4100)}\n`))).toBe("saveRefusedInline");
  });

  it("names 4100 plain web addresses as inline parts, and the text mentions links", () => {
    const addresses = Array.from({ length: 4100 }, (_, i) => `www.a${i}.com`).join(" ");
    const key = saveRefusalKey(refusalOf(`${addresses}\n`));
    expect(key).toBe("saveRefusedInline");
    expect(translator("en")(key)).toContain("links");
    expect(translator("fr")(key)).toContain("liens");
  });

  it("names the bytes that a link copies into its atoms as links in a paragraph", () => {
    const error = refusalOf(`[${"![r][]".repeat(100)}](https://e.org/${"p".repeat(10_000)})\n\n[r]: u\n`);
    expect(error.message).toMatch(/^The links and inline elements/);
    expect(saveRefusalKey(error)).toBe("saveRefusedInline");
  });

  it("names a table that is too large", () => {
    const row = `|${"a|".repeat(101)}`;
    const table = [row, `|${"-|".repeat(101)}`, ...Array.from({ length: 100 }, () => row)].join("\n");
    expect(saveRefusalKey(refusalOf(`${table}\n`))).toBe("saveRefusedTable");
  });

  it("names too many blocks", () => {
    expect(saveRefusalKey(refusalOf("a\n\n".repeat(17_001)))).toBe("saveRefusedBlocks");
  });

  it("names too many elements as too many blocks", () => {
    const error = refusalOf("*a* *b* *c* *d*\n\n".repeat(10_000));
    expect(error.message).toMatch(/elements/);
    expect(saveRefusalKey(error)).toBe("saveRefusedBlocks");
  });

  it("names a nesting that is too deep", () => {
    const error = refusalOf(`${"> ".repeat(101)}x\n`);
    expect(error.code).toBe("too-deep");
    expect(saveRefusalKey(error)).toBe("saveRefusedDeep");
  });

  it("gives one generic text for an unknown code or detail", () => {
    expect(saveRefusalKey({ code: "other", message: "A table is too large." })).toBe("saveRefusedUnknown");
    expect(saveRefusalKey({ code: "too-complex", message: "m" })).toBe("saveRefusedUnknown");
  });
});
