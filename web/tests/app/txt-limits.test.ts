// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { translator, type TextKey } from "../../src/app/i18n";
import { brokenInSaved, tallyDocument } from "../../src/app/pasteLimits";
import { textPos, viewOf } from "../markdown/support/editor";
import { open } from "./support/paste";
import { saveRefusalKey } from "../../src/app/saveRefusal";
import { markdownProfile } from "../../src/profiles/markdown";
import { txtProfile } from "../../src/profiles/txt";

const holdsInline = (type: string) => type === "paragraph";
const paragraphOf = (text: string) => [{ type: "paragraph", content: [{ type: "text", text, styles: {} }], children: [] }];
const addresses = (count: number) => Array.from({ length: count }, (_, i) => `www.a${i}.com a${i}@example.com https://a${i}.example`).join(" ");

describe("the estimate of the saved document for a profile with no links", () => {
  it("counts no link-like text for txt: 5000 addresses in one line pass", () => {
    expect(brokenInSaved(paragraphOf(addresses(5000)), txtProfile.features, txtProfile.limits, holdsInline)).toBeNull();
  });

  it("still counts the same text for Markdown", () => {
    expect(brokenInSaved(paragraphOf(addresses(5000)), markdownProfile.features, markdownProfile.limits, holdsInline)).toBe("inline");
  });

  it("uses the limits of the profile: too many lines", () => {
    const lines = Array.from({ length: txtProfile.limits.maxBlocks + 1 }, () => paragraphOf("x")[0]!);
    expect(brokenInSaved(lines, txtProfile.features, txtProfile.limits, holdsInline)).toBe("blocks");
    expect(brokenInSaved(lines.slice(1), txtProfile.features, txtProfile.limits, holdsInline)).toBeNull();
  });

  it("counts a hard break as a line for a plain paste profile: 17000 lines and one hard break fail", () => {
    const max = txtProfile.limits.maxBlocks;
    const lines = Array.from({ length: max }, () => paragraphOf("x")[0]!);
    const broken = [...lines.slice(1), paragraphOf("a\nb")[0]!];
    const check = (blocks: typeof lines) => brokenInSaved(blocks, txtProfile.features, txtProfile.limits, holdsInline, txtProfile.paste === "plain");
    expect(check(lines)).toBeNull();
    expect(check([...lines.slice(2), paragraphOf("a\nb")[0]!])).toBeNull();
    expect(check(broken)).toBe("blocks");
    expect(check(lines.slice(1))).toBeNull();
  });

  it("uses the limits that it gets, not a fixed number", () => {
    const lines = Array.from({ length: 11 }, () => paragraphOf("x")[0]!);
    expect(brokenInSaved(lines, txtProfile.features, { ...txtProfile.limits, maxBlocks: 10 }, holdsInline)).toBe("blocks");
  });
});

describe("the notice for a txt file that the open path refuses", () => {
  const refusal = (text: string) => {
    const result = txtProfile.parse(new TextEncoder().encode(text));
    if (result.ok) throw new Error("The profile accepted the file.");
    return result.error;
  };

  it("names too many lines with its own text in English and French", () => {
    const error = refusal("a\n".repeat(txtProfile.limits.maxBlocks + 1));
    expect(error.message).toMatch(/^The file has more than 17000 lines\./);
    const key: TextKey = saveRefusalKey(error);
    expect(key).toBe("saveRefusedLines");
    expect(translator("en")(key)).toContain("lines");
    expect(translator("fr")(key)).toContain("lignes");
  });

  it("names a file above the size limit", () => {
    expect(saveRefusalKey(refusal("a".repeat(txtProfile.maxBytes + 1)))).toBe("saveRefusedSize");
  });
});

describe("the line count of the estimate for a plain text profile", () => {
  const check = (blocks: ReturnType<typeof paragraphOf>) => brokenInSaved(blocks, txtProfile.features, txtProfile.limits, holdsInline, true);
  const lines = (count: number) => Array.from({ length: count }, () => paragraphOf("x")[0]!);

  it.each([
    ["a lone CR", "a\rb"],
    ["a CRLF", "a\r\nb"],
    ["an LF", "a\nb"],
  ])("counts %s as one line end", (_name, text) => {
    const max = txtProfile.limits.maxBlocks;
    expect(check([...lines(max - 2), ...paragraphOf(text)])).toBeNull();
    expect(check([...lines(max - 1), ...paragraphOf(text)])).toBe("blocks");
  });

  it("counts the CR of a document of the editor as a line end", async () => {
    const o = await open("ab\n", txtProfile);
    try {
      const view = viewOf(o.editor as never);
      view.dispatch(view.state.tr.insertText("e\rv\r\nil", textPos(o.editor as never, "ab", 1)));
      expect(tallyDocument(view.state.doc, txtProfile.features, true).blocks).toBe(1 + 2);
    } finally {
      o.el.remove();
    }
  });
});
