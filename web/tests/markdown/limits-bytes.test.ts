import type { Root } from "mdast";
import { afterEach, describe, expect, it } from "vitest";
import { LIMITS, measureTree } from "../../src/profiles/markdown/limits";
import { parseMarkdown } from "../../src/profiles/markdown/remark";
import { parse } from "../../src/profiles/markdown/parse";

const tree = (markdown: string): Root => parseMarkdown(markdown);
const bytes = (markdown: string) => measureTree(tree(markdown)).inlineBytes;
const refusal = (markdown: string) => {
  const result = parse(new TextEncoder().encode(markdown));
  return result.ok ? null : result.error;
};

const saved = { ...LIMITS };
afterEach(() => Object.assign(LIMITS, saved));

describe("the byte budget of the inline leaves", () => {
  it("counts the carried address of each leaf in a link, and the own values of each atom", () => {
    expect(bytes("plain text\n")).toBe(0);
    expect(bytes("[a](12345)\n")).toBe(5);
    expect(bytes("[a `b` c](12345)\n")).toBe(15);
    expect(bytes("[a **b** c](12345)\n")).toBe(5 + (5 + 32) + 5);
    expect(bytes("[![a](1)![a](1)](12345)\n")).toBe(2 * (5 + 1 + 1));
  });

  it("counts the title and the label, and the own address of an atom", () => {
    expect(bytes('[a](1 "123")\n')).toBe(4);
    expect(bytes("![alt](12345)\n")).toBe(8);
    expect(bytes('![alt](12345 "123")\n')).toBe(11);
    expect(bytes("![alt][Lab]\n\n[lab]: u\n")).toBe(3 + 3 + 3);
    expect(bytes("[a][Lab]\n\n[lab]: u\n")).toBe(3 + 3);
    expect(bytes("a<b>c\n")).toBe(3);
  });

  it("counts the bytes of UTF-8, not the characters", () => {
    expect(bytes("![é€😀](u)\n")).toBe(1 + 2 + 3 + 4);
  });

  it("counts the chain of a leaf only inside two wrappers or more", () => {
    expect(bytes("*a* **b**\n")).toBe(0);
    expect(bytes("*a **b***\n")).toBe(32);
    expect(bytes("*a **b ~~c~~***\n")).toBe(32 + 48);
  });

  it("is zero for a block that holds no inline leaf, and ignores code and HTML blocks", () => {
    expect(bytes("```\n[a](12345)\n```\n\n<div>x</div>\n\n[r]: 12345\n")).toBe(0);
  });

  it("refuses a file above the limit with too-complex, and accepts a file at the limit", () => {
    LIMITS.maxInlineBytes = 10;
    expect(refusal("[a](12345) [b](12345)\n")).toBeNull();
    const error = refusal("[a](12345) [b](123456)\n");
    expect(error?.code).toBe("too-complex");
    expect(error?.message).toBe(`The links and inline elements of the document repeat more than ${saved.maxInlineBytes} bytes of data.`);
  });

  it("refuses 3990 image references in one link of 200 000 bytes", () => {
    const markdown = `[${"![r][]".repeat(3_990)}](https://e.org/${"p".repeat(200_000)})\n\n[r]: u\n`;
    expect(new TextEncoder().encode(markdown).length).toBeLessThan(LIMITS.maxBytes);
    expect(refusal(markdown)?.code).toBe("too-complex");
  });

  it("stops the sum at the first leaf above the limit", () => {
    LIMITS.maxInlineBytes = 10;
    const measure = measureTree(tree(`[${"`a` ".repeat(100)}](1234567)\n`));
    expect(measure.error?.code).toBe("too-complex");
    expect(measure.inlineBytes).toBeLessThan(30);
  });

  it("keeps a table cell, a list item, and a quote in the sum", () => {
    expect(bytes("|a|b|\n|-|-|\n|[x](123)|y|\n")).toBe(3);
    expect(bytes("- [x](123)\n")).toBe(3);
    expect(bytes("> [x](123)\n")).toBe(3);
  });
});
