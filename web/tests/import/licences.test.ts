import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LICENCE_CORRECTIONS, acceptable, correctedLicence } from "../../scripts/licence-expression.mjs";

const folder = (name: string) => resolve(__dirname, "../../node_modules", name);
const readFrom = (name: string) => (file: string) => (existsSync(resolve(folder(name), file)) ? readFileSync(resolve(folder(name), file), "utf8") : null);
const versionOf = (name: string): string => (JSON.parse(readFileSync(resolve(folder(name), "package.json"), "utf8")) as { version: string }).version;

describe("the licence rules for the dependencies of mammoth", () => {
  it("do not make Zlib a permitted licence for any other package", () => {
    expect(acceptable("(MIT AND Zlib)")).toBe(false);
    expect(acceptable("BSD")).toBe(false);
    expect(acceptable("(MIT AND Zlib)", ["Zlib"])).toBe(true);
  });

  it("prove the licence of the installed duck and pako from their files", () => {
    expect(correctedLicence("duck", versionOf("duck"), "BSD", readFrom("duck"))).toBe("BSD-2-Clause");
    expect(correctedLicence("pako", versionOf("pako"), "(MIT AND Zlib)", readFrom("pako"))).toBe("(MIT AND Zlib)");
  });

  it("refuse a changed file, another version, another declared field, and another package", () => {
    const duckText = readFrom("duck")("LICENSE")!;
    expect(correctedLicence("duck", "0.1.12", "BSD", (file) => (file === "LICENSE" ? `${duckText}\nYou must pay.` : null))).toBeNull();
    expect(correctedLicence("duck", "0.2.0", "BSD", readFrom("duck"))).toBeNull();
    expect(correctedLicence("duck", "0.1.12", "GPL-3.0", readFrom("duck"))).toBeNull();
    expect(correctedLicence("other", "0.1.12", "BSD", readFrom("duck"))).toBeNull();
    expect(correctedLicence("duck", "0.1.12", "BSD", () => null)).toBeNull();
    const zlibText = readFrom("pako")("lib/zlib/deflate.js")!;
    expect(correctedLicence("pako", "1.0.11", "(MIT AND Zlib)", (file) => (file === "lib/zlib/deflate.js" ? zlibText.replace("This software is provided 'as-is'", "This software is provided 'with a fee'") : readFrom("pako")(file)))).toBeNull();
  });

  it("list two entries", () => {
    expect(LICENCE_CORRECTIONS.map((entry) => entry.name)).toEqual(["duck", "pako"]);
  });
});
