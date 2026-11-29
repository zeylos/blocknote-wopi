// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { validCheckResult } from "../../src/profiles";
import { checkOpened, checkTxt } from "../../src/profiles/txt/check";
import { parseRun } from "../../src/profiles/txt/parse";
import { bytesOf, profile } from "./support/pipeline";

function opened(text: string) {
  const result = profile.parse(bytesOf(text));
  if (!result.ok) throw new Error("refused");
  return { bytes: bytesOf(text), blocks: result.blocks, meta: result.meta };
}

describe("check at open", () => {
  it.each(["", "a", "a\n", "a\r\nb\nc\r", "﻿a\r\n\r\n", "\n\n", "x\u0000y z\n"])("gives none for %j", (text) => {
    expect(checkTxt(bytesOf(text))).toEqual({ class: "none" });
    expect(profile.check?.(bytesOf(text))).toEqual({ class: "none" });
    const run = parseRun(bytesOf(text));
    expect(run.check?.()).toEqual({ class: "none" });
  });

  it("gives a risky text result with the first line that differs when the meta is wrong", () => {
    const { bytes, blocks, meta } = opened("a\nb\nc\n");
    const result = checkOpened(bytes, blocks, { ...meta, eol: "crlf" });
    expect(result).toEqual({ class: "risky", items: [{ kind: "text", line: 1 }], total: 2 });
    expect(validCheckResult(result)).toEqual(result);
  });

  it("names the line of a change in the middle of the file", () => {
    const { bytes, blocks, meta } = opened("a\r\nb\r\nc\r\nd\r\n");
    const changed = JSON.parse(JSON.stringify(blocks)) as { content: { text: string }[] }[];
    changed[2]!.content[0]!.text = "C";
    const result = checkOpened(bytes, changed as never, meta);
    expect(result).toEqual({ class: "risky", items: [{ kind: "text", line: 3 }], total: 1 });
    changed[3]!.content[0]!.text = "D";
    expect(checkOpened(bytes, changed as never, meta)).toEqual({ class: "risky", items: [{ kind: "text", line: 3 }], total: 2 });
  });

  it("counts the lines that the save adds", () => {
    const { bytes, blocks, meta } = opened("a\r\n");
    const longer = [...blocks, { type: "paragraph", content: [{ type: "text", text: "x", styles: {} }] }, { type: "paragraph", content: [{ type: "text", text: "y", styles: {} }] }];
    expect(checkOpened(bytes, longer as never, meta)).toEqual({ class: "risky", items: [{ kind: "text", line: 2 }], total: 2 });
  });

  it("names the line for a lone CR file and for a lost byte order mark", () => {
    const cr = opened("a\rb\rc\r");
    expect(checkOpened(cr.bytes, cr.blocks, { ...cr.meta, finalNewline: "0" })).toMatchObject({ class: "risky", items: [{ kind: "text", line: 3 }], total: 1 });
    const bom = opened("﻿a\n");
    expect(checkOpened(bom.bytes, bom.blocks, { ...bom.meta, bom: "0" })).toMatchObject({ class: "risky", items: [{ kind: "text", line: 1 }], total: 1 });
  });

  it("gives risky failed when the blocks make the save throw", () => {
    const { bytes, meta } = opened("a\n");
    const hostile = new Proxy([], { get: () => { throw new Error("no"); } });
    expect(checkOpened(bytes, hostile as never, meta)).toEqual({ class: "risky", items: [{ kind: "failed", line: null }], total: 1 });
  });

  it("gives unchecked for a file that the parse refuses for its bytes, as the Markdown check does", () => {
    const unchecked = { class: "unchecked", reason: "failed" };
    expect(checkTxt(new Uint8Array([0xff, 0xfe]))).toEqual(unchecked);
    expect(checkTxt(bytesOf("a".repeat(256 * 1024 + 1)))).toEqual(unchecked);
    expect(profile.check?.(bytesOf("a".repeat(256 * 1024 + 1)))).toEqual(unchecked);
    expect(validCheckResult(unchecked)).toEqual(unchecked);
  });

  it("gives risky failed for a file that the parse refuses for its content", () => {
    expect(checkTxt(bytesOf("a\n".repeat(17_001)))).toEqual({ class: "risky", items: [{ kind: "failed", line: null }], total: 1 });
  });

  it("gives no check for a refused parse", () => {
    expect(parseRun(new Uint8Array([0xff])).check).toBeUndefined();
  });
});
