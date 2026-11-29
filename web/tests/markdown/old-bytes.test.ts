// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import oldBytes from "./support/old-bytes.json";
import { readFeatureCorpus, readRealCorpus } from "./support/corpus";
import { roundtrip } from "./support/pipeline";

// The fixture holds the first 16 hex digits of the SHA-256 of the bytes that the codec writes for each file with no edit.
// A change of the codec must keep these bytes, unless a change lists the file below.
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

// A hard break before an HTML comment is written as a break.
const kept = new Set(["142-repos_tech_hedgedoc_hedgedoc-index.md", "149-repos_products_hedgedoc_hedgedoc-index.md"]);
// These two files have no digest in `features` or `foreign`. `new-bytes` holds the digest of their output, so a change shows.
// Change a digest of `new-bytes` only for a deliberate change of bytes, and name the reason in the commit message.
const newBytes = oldBytes["new-bytes"] as Record<string, string>;

const features = readFeatureCorpus();
const foreign = readRealCorpus();

describe("the bytes of a file that the user does not edit", () => {
  it("has a record for each of the 55 feature files", () => {
    expect(features.map((file) => file.name).sort()).toEqual(Object.keys(oldBytes.features).sort());
  });

  it.each(features.map((file) => [file.name, file.text] as const))("keeps the bytes of the feature file %s", (name, text) => {
    expect(digest(roundtrip(text))).toBe((oldBytes.features as Record<string, string>)[name]);
  });

  const foreignFiles = (foreign ?? []).filter((file) => !kept.has(file.name));
  it.skipIf(foreign === null)("has a record for each foreign file", () => {
    expect((foreign ?? []).map((file) => file.name).sort()).toEqual(Object.keys(oldBytes.foreign).sort());
  });
  it.skipIf(foreign === null)("keeps the bytes of the foreign files", () => {
    const changed = foreignFiles.filter((file) => digest(roundtrip(file.text)) !== (oldBytes.foreign as Record<string, string>)[file.name]);
    expect(changed.map((file) => file.name)).toEqual([]);
  }, 300_000);
  it.skipIf(foreign === null)("keeps the new bytes of the listed exceptions", () => {
    const listed = (foreign ?? []).filter((file) => kept.has(file.name));
    expect(listed.map((file) => file.name).sort()).toEqual(Object.keys(newBytes).sort());
    expect(listed.map((file) => [file.name, digest(roundtrip(file.text))])).toEqual(listed.map((file) => [file.name, newBytes[file.name]]));
  }, 60_000);
});
