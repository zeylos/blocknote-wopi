// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { FRAGMENT_NAME, META_NAME, REFUSED_KEY, blocksOf, metaOf, refusalOf, seedDocument, serialiseDocument } from "../../src/app/model";
import { markdownProfile } from "../../src/profiles/markdown";
import { installDomPolyfills } from "../markdown/support/dom";
import { readFeatureCorpus } from "../markdown/support/corpus";

installDomPolyfills();

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array | null) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes ?? new Uint8Array());

function seeded(text: string | Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  seedDocument(markdownProfile, doc, markdownProfile.parse(typeof text === "string" ? encode(text) : text));
  return doc;
}

function copyOf(doc: Y.Doc): Y.Doc {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  return other;
}

describe("seed and serialise helpers", () => {
  it("names the fragment and the meta map in one place", () => {
    const doc = seeded("# T\n");
    expect(doc.share.has(FRAGMENT_NAME)).toBe(true);
    expect(doc.share.has(META_NAME)).toBe(true);
    expect(doc.getXmlFragment(FRAGMENT_NAME).length).toBe(1);
  });

  it("gives back the bytes of the file after a seed with no edit", () => {
    for (const { name, text } of readFeatureCorpus()) {
      const direct = markdownProfile.parse(encode(text));
      if (!direct.ok) throw new Error(`${name}: ${direct.error.message}`);
      const expected = decode(markdownProfile.serialise(direct.blocks, direct.meta));
      expect(decode(serialiseDocument(markdownProfile, seeded(text))), name).toBe(expected);
    }
  });

  it("keeps the file-level facts in the meta map", () => {
    const doc = seeded("﻿a\r\nb");
    expect(metaOf(doc)).toEqual({ eol: "crlf", finalNewline: "0", bom: "1" });
    expect(decode(serialiseDocument(markdownProfile, doc))).toBe("﻿a\r\nb");
  });

  it("gives the same bytes on every client for the same document", () => {
    const text = "---\ntitle: x\n---\n\n# T\n\nwrapped\nline\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n  - two\n";
    const first = seeded(text);
    const second = copyOf(first);
    const third = copyOf(second);
    const bytes = decode(serialiseDocument(markdownProfile, first));
    expect(decode(serialiseDocument(markdownProfile, second))).toBe(bytes);
    expect(decode(serialiseDocument(markdownProfile, third))).toBe(bytes);
  });

  it("reads the blocks from the shared data and not from an editor", () => {
    const blocks = blocksOf(markdownProfile, seeded("# T\n\ntext\n"));
    expect(blocks.map((b) => b.type)).toEqual(["heading", "paragraph"]);
  });

  it("turns zero bytes into one empty paragraph with the id of an empty collaborative document", () => {
    const doc = seeded(new Uint8Array());
    const blocks = blocksOf(markdownProfile, doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ id: "initialBlockId", type: "paragraph" });
    expect(decode(serialiseDocument(markdownProfile, doc))).toBe("");
  });

  it("returns no blocks for an empty fragment", () => {
    expect(blocksOf(markdownProfile, new Y.Doc())).toEqual([]);
  });
});

describe("a file that the profile refuses", () => {
  const refused = () => seeded(new Uint8Array([0xff, 0xfe, 0x41]));

  it("writes the error code into the meta map and no blocks", () => {
    const doc = refused();
    expect(doc.getMap<string>(META_NAME).get(REFUSED_KEY)).toBe("not-utf8");
    expect(refusalOf(doc)).toBe("not-utf8");
    expect(doc.getXmlFragment(FRAGMENT_NAME).length).toBe(0);
    expect(metaOf(doc)).toEqual({});
  });

  it("disables the serialise function for the document", () => {
    expect(serialiseDocument(markdownProfile, refused())).toBeNull();
  });

  it("returns null also when the document holds blocks, because the mark alone decides", () => {
    const doc = seeded("# Title\n\ntext\n");
    expect(serialiseDocument(markdownProfile, doc)).not.toBeNull();
    doc.getMap<string>(META_NAME).set(REFUSED_KEY, "too-large");
    expect(serialiseDocument(markdownProfile, doc)).toBeNull();
    expect(serialiseDocument(markdownProfile, copyOf(doc))).toBeNull();
  });

  it("returns null and not an empty file for a refused document", () => {
    const bytes = serialiseDocument(markdownProfile, refused());
    expect(bytes).toBeNull();
    expect(bytes).not.toEqual(new Uint8Array());
  });

  it("shows the mark on every client that gets the document", () => {
    expect(refusalOf(copyOf(refused()))).toBe("not-utf8");
  });

  it("records each reason of the profile", () => {
    expect(refusalOf(seeded(new Uint8Array(1100 * 1024).fill(97)))).toBe("too-large");
    expect(refusalOf(seeded("> ".repeat(150) + "x\n"))).toBe("too-deep");
  });

  it("does not mark a file that the profile opens", () => {
    expect(refusalOf(seeded("# T\n"))).toBeNull();
  });
});
