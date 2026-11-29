import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PERMITTED, acceptable, licenceFromFile } from "../../scripts/licence-expression.mjs";

describe("the licence expression", () => {
  it("accepts each permitted licence", () => {
    for (const id of PERMITTED) expect(acceptable(id), id).toBe(true);
    expect(acceptable("(MIT)")).toBe(true);
    expect(acceptable("mit")).toBe(true);
    expect(acceptable("(MIT AND Zlib)", ["Zlib"])).toBe(true);
    expect(acceptable("(MIT AND Zlib)")).toBe(false);
  });

  it("accepts an OR with one permitted branch", () => {
    for (const expression of ["(MIT OR CC0-1.0)", "(MIT OR GPL-3.0)", "GPL-3.0 OR MIT", "Apache-2.0 OR PROPRIETARY", "(MPL-2.0 OR Apache-2.0)", "MIT OR SEE LICENSE IN LICENSE.md", "BUSL-1.1 OR (ISC AND MIT)", "Custom OR MIT"]) {
      expect(acceptable(expression), expression).toBe(true);
    }
  });

  it("refuses an AND with one part that is not permitted", () => {
    for (const expression of ["MIT AND GPL-2.0", "MIT AND BUSL-1.1", "(MIT OR ISC) AND SSPL-1.0", "ISC AND (GPL-3.0 OR AGPL-3.0)"]) {
      expect(acceptable(expression), expression).toBe(false);
    }
    expect(acceptable("MIT AND ISC AND BSD-3-Clause")).toBe(true);
  });

  it("refuses a licence that is not in the list", () => {
    for (const expression of ["GPL-3.0", "AGPL-3.0-only", "LGPL-2.1-or-later", "BUSL-1.1", "SSPL-1.0", "CC-BY-NC-4.0", "Elastic-2.0", "Custom: foo", "Apache-2.0+", "MIT-0", "GPL-3.0 OR AGPL-3.0"]) {
      expect(acceptable(expression), expression).toBe(false);
    }
  });

  it("refuses a package whose only other choice is not a licence", () => {
    for (const expression of ["GPL-3.0 OR PROPRIETARY", "GPL-3.0-only OR UNLICENSED", "GPL-3.0 OR SEE LICENSE IN LICENSE", "PROPRIETARY", "proprietary", "UNLICENSED", "COMMERCIAL", "SEE LICENSE IN LICENSE.md", "(PROPRIETARY OR UNLICENSED)"]) {
      expect(acceptable(expression), expression).toBe(false);
    }
  });

  it("handles WITH: a permitted licence needs a permitted exception", () => {
    expect(acceptable("Apache-2.0 WITH LLVM-exception")).toBe(true);
    expect(acceptable("GPL-2.0-only WITH Classpath-exception-2.0")).toBe(false);
    expect(acceptable("MIT WITH Classpath-exception-2.0")).toBe(false);
    expect(acceptable("MIT WITH")).toBe(false);
    expect(acceptable("MIT WITH OR ISC")).toBe(false);
    expect(acceptable("GPL-2.0-only WITH LLVM-exception")).toBe(false);
    for (const expression of ["MIT WITH OR OR MIT", "ISC OR MIT WITH (", "ISC OR MIT WITH )"]) expect(acceptable(expression), expression).toBe(false);
    expect(acceptable("GPL-2.0-only WITH Classpath-exception-2.0 OR MIT")).toBe(true);
  });

  it("refuses a malformed expression, also when its tokens are permitted", () => {
    for (const expression of ["", "   ", "MIT AND", "AND MIT", "OR MIT", "MIT OR", "(MIT", "MIT)", "()", "(MIT OR)", "MIT Apache-2.0", "MIT OR OR ISC", "MIT AND OR ISC", "MIT (ISC)", "SEE LICENSE", "SEE LICENSE IN", "MIT OR SEE LICENSE IN", "MIT OR OR OR MIT", "MIT OR SEE LICENSE IN OR OR MIT", "MIT OR SEE LICENSE IN ("]) {
      expect(acceptable(expression), JSON.stringify(expression)).toBe(false);
    }
    expect(acceptable(undefined as never)).toBe(false);
    expect(acceptable(null as never)).toBe(false);
  });
});

const MIT_TEXT = `The MIT License (MIT)

Copyright (c) 2019-present Fabio Spampinato, Andrew Maney

Permission is hereby granted, free of charge, to any person obtaining a
copy of this software and associated documentation files (the "Software"),
to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
`;

describe("a licence proven by the licence file", () => {
  it("gives MIT for the khroma 2.1 series when the digest of the text equals the stored digest", () => {
    expect(licenceFromFile("khroma", "2.1.0", MIT_TEXT)).toBe("MIT");
    expect(licenceFromFile("khroma", "2.1.7", MIT_TEXT)).toBe("MIT");
  });

  it("ignores line ends, spaces at the end of a line, and blank lines around the text", () => {
    expect(licenceFromFile("khroma", "2.1.0", `\n\n${MIT_TEXT.replace(/\n/g, "  \r\n")}\n\n`)).toBe("MIT");
    expect(licenceFromFile("khroma", "2.1.0", MIT_TEXT.replace(/\n/g, "\r"))).toBe("MIT");
  });

  it("gives nothing for the MIT text with an added clause or a changed word", () => {
    expect(licenceFromFile("khroma", "2.1.0", `${MIT_TEXT}\nYou must also pay the author.\n`)).toBeNull();
    expect(licenceFromFile("khroma", "2.1.0", MIT_TEXT.replace("free of charge", "for a fee"))).toBeNull();
    expect(licenceFromFile("khroma", "2.1.0", MIT_TEXT.replace("Permission is hereby granted", "Permission is hereby granted, but only on Mondays"))).toBeNull();
  });

  it("gives nothing for another version, another package, a missing file, or another text", () => {
    expect(licenceFromFile("khroma", "2.2.0", MIT_TEXT)).toBeNull();
    expect(licenceFromFile("khroma", "3.0.0", MIT_TEXT)).toBeNull();
    expect(licenceFromFile("khroma", "2.1.0-beta", MIT_TEXT)).toBeNull();
    expect(licenceFromFile("other", "2.1.0", MIT_TEXT)).toBeNull();
    expect(licenceFromFile("khroma", "2.1.0", null)).toBeNull();
    expect(licenceFromFile("khroma", "2.1.0", "All rights reserved.")).toBeNull();
  });

  it("holds for the installed khroma", () => {
    const folder = resolve(__dirname, "../../node_modules/khroma");
    if (!existsSync(folder)) return;
    const { version } = JSON.parse(readFileSync(resolve(folder, "package.json"), "utf8")) as { version: string };
    expect(licenceFromFile("khroma", version, readFileSync(resolve(folder, "license"), "utf8"))).toBe("MIT");
  });
});
