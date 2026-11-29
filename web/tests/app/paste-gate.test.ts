// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as pasteModule from "../../src/app/paste";
import { markdownProfile } from "../../src/profiles/markdown";
import { select, textPos } from "../markdown/support/editor";
import { blocksJson, fileText, open, paste, type Opened } from "./support/paste";

vi.mock("../../src/app/paste", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/app/paste")>();
  return { ...original, looksLikeMarkdown: vi.fn(original.looksLikeMarkdown) };
});

const encode = (text: string) => new TextEncoder().encode(text);
const LIMIT = markdownProfile.maxBytes;

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
  vi.mocked(pasteModule.looksLikeMarkdown).mockClear();
});

async function start(markdown: string): Promise<Opened> {
  current = await open(markdown);
  return current;
}

const reopens = (o: Opened) => {
  const result = markdownProfile.parse(encode(fileText(o)));
  return result.ok ? null : result.error.message;
};

describe("4100 short lines in a block that holds plain text", () => {
  const lines = Array.from({ length: 4100 }, (_, i) => `l${i}`).join("\n");

  it.each([
    ["a code block", "```\nab\n```\n"],
    ["a math block", "$$\nab\n$$\n"],
  ])("goes into %s with no notice", async (_name, markdown) => {
    const o = await start(markdown);
    select(o.editor as never, textPos(o.editor as never, "ab", 2));
    paste(o, { "text/plain": lines });
    expect(o.onNotice).not.toHaveBeenCalled();
    expect(blocksJson(o)).toContain("l4099");
    expect(reopens(o)).toBeNull();
  });

  it("still counts the line breaks in a table cell", async () => {
    const o = await start("| aa | bb |\n|----|----|\n| cc | dd |\n");
    select(o.editor as never, textPos(o.editor as never, "cc", 2));
    paste(o, { "text/plain": lines });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(reopens(o)).toBeNull();
  });
});

describe("a clipboard text above the size limit", () => {
  const big = `[${"x".repeat(LIMIT)}`;

  it("is refused before any scan of the text, for a plain text in a paragraph", async () => {
    const o = await start("first\n");
    o.editor.setTextCursorPosition(o.editor.document[0]!, "end");
    paste(o, { "text/plain": big });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(pasteModule.looksLikeMarkdown).not.toHaveBeenCalled();
    expect(fileText(o)).toBe("first\n");
  });

  it("is refused before any scan of the text, for a Markdown type, and in a code block", async () => {
    const o = await start("first\n\n```\nab\n```\n");
    o.editor.setTextCursorPosition(o.editor.document[0]!, "end");
    paste(o, { "text/markdown": big, "text/plain": "short" });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    o.onNotice.mockClear();
    select(o.editor as never, textPos(o.editor as never, "ab", 2));
    paste(o, { "text/plain": big });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(pasteModule.looksLikeMarkdown).not.toHaveBeenCalled();
  });

  it("measures the size in bytes: a text of two-byte characters above the limit is refused", async () => {
    const o = await start("first\n");
    o.editor.setTextCursorPosition(o.editor.document[0]!, "end");
    paste(o, { "text/plain": "é".repeat(LIMIT / 2 + 1) });
    expect(o.onNotice).toHaveBeenCalledWith("refused");
    expect(pasteModule.looksLikeMarkdown).not.toHaveBeenCalled();
  });

  it("scans a text that fits", async () => {
    const o = await start("first\n");
    o.editor.setTextCursorPosition(o.editor.document[0]!, "end");
    paste(o, { "text/plain": "some words" });
    expect(pasteModule.looksLikeMarkdown).toHaveBeenCalledOnce();
    expect(o.onNotice).not.toHaveBeenCalled();
  });
});
