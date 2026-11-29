import { describe, expect, it } from "vitest";
import { archiveEntries, assetEntries, assetFile, docsArchive, documentJson, documentOfArchive } from "../helpers/docsArchive";

describe("the archive helpers of the tests", () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

  it("writes info.json, document.json, and the assets, and reads them back", () => {
    const asset = assetFile(bytes, "png");
    const archive = docsArchive(documentJson([{ type: "paragraph" }]), { assets: [asset] });
    const entries = archiveEntries(archive);
    expect(Object.keys(entries).sort()).toEqual([asset.entry, "document.json", "info.json"]);
    expect(JSON.parse(new TextDecoder().decode(entries["info.json"]!))).toEqual({ format: 1, schema: 1, generator: "blocknote-wopi" });
    expect(JSON.parse(new TextDecoder().decode(documentOfArchive(archive)))).toEqual({ format: 1, schema: 1, blocks: [{ type: "paragraph" }] });
    expect([...entries[asset.entry]!]).toEqual([...bytes]);
    expect(assetEntries(archive)).toEqual([asset.entry]);
  });
});
