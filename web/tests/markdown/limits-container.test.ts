// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { checkLines } from "../../src/profiles/markdown/limits";
import { profile } from "./support/pipeline";

const lines = (markdown: string) => checkLines(markdown)?.code ?? null;
const deepList = (n: number) => `${"- ".repeat(n)}x\n`;
const deepQuote = (n: number) => `${">".repeat(n)} x\n`;
const chain = `${"> ".repeat(150)}x\n`;

describe("a fence or an HTML block ends with its container", () => {
  it("ends a fence in a quote at the first line with no quote marker", () => {
    expect(lines(`> \`\`\`\n\npara\n\n${deepList(3000)}`)).toBe("too-deep");
    expect(lines(`> \`\`\`\npara\n${deepList(3000)}`)).toBe("too-deep");
  });

  it("ends a fence in a list item at the first line that is left of the item", () => {
    expect(lines(`- \`\`\`\n\npara\n\n${deepQuote(1000)}`)).toBe("too-deep");
    expect(lines(`1. \`\`\`\n   code\npara\n${deepQuote(1000)}`)).toBe("too-deep");
  });

  it("ends a fence that sits on a continuation line of a list item", () => {
    expect(lines(`- a\n\n  \`\`\`\n\npara\n\n${deepList(3000)}`)).toBe("too-deep");
  });

  it("ends an HTML block in a quote and in a list item", () => {
    expect(lines(`> <script>\n\npara\n\n${deepList(3000)}`)).toBe("too-deep");
    expect(lines(`- <script>\npara\n${deepQuote(1000)}`)).toBe("too-deep");
  });

  it("ends a fence in a quote that sits in a list item", () => {
    expect(lines(`- > \`\`\`\n  >\n\npara\n\n${deepList(3000)}`)).toBe("too-deep");
  });

  it("refuses the file from the line scan, so the parser does not run on it", () => {
    const text = `> \`\`\`\n\npara\n\n${deepList(3000)}`;
    expect(profile.parse(new TextEncoder().encode(text))).toMatchObject({ ok: false, error: { code: "too-deep" } });
  });

  it("keeps a fence open while its container goes on", () => {
    expect(lines(`> \`\`\`\n> ${chain}> \`\`\`\n`)).toBeNull();
    expect(lines(`> \`\`\`\n>\n> ${chain}`)).toBeNull();
    expect(lines(`- \`\`\`\n  ${chain}  \`\`\`\n`)).toBeNull();
    expect(lines(`- \`\`\`\n\n  ${chain}`)).toBeNull();
    expect(lines(`> - \`\`\`\n>   ${chain}>   \`\`\`\n`)).toBeNull();
    expect(lines(`- a\n\n  \`\`\`\n  ${chain}  \`\`\`\n`)).toBeNull();
    expect(lines(`- \`\`\`\n  x\n  ${chain}  \`\`\`\n`)).toBeNull();
  });

  it("keeps an HTML block open while its container goes on", () => {
    expect(lines(`> <script>\n> ${chain}> </script>\n`)).toBeNull();
    expect(lines(`- <script>\n  ${chain}  </script>\n`)).toBeNull();
  });

  it("keeps a fence at the top level open to its end", () => {
    expect(lines(`\`\`\`\n\npara\n\n${deepList(3000)}`)).toBeNull();
  });
});
