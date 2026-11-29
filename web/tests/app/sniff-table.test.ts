import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sniffMediaType } from "../../src/app/sniff";

// The Go test of `internal/docsfile` reads the same file, so the two sniff tables cannot differ.
interface Table {
  cases: { name: string; hex: string; type: string | null }[];
}

const table = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "internal", "docsfile", "testdata", "sniff-table.json"), "utf8")) as Table;
const bytesOf = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));

describe("the shared sniff table", () => {
  it("holds cases", () => {
    expect(table.cases.length).toBeGreaterThan(20);
    expect(table.cases.some((entry) => entry.hex === "")).toBe(true);
  });

  it.each(table.cases.map((entry) => [entry.name, entry] as const))("gives the same type as the server for %s", (_name, entry) => {
    expect(sniffMediaType(bytesOf(entry.hex))).toBe(entry.type);
  });
});
