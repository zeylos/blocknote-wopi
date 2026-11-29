import { createHash } from "node:crypto";

// A package passes when its licence expression holds a permitted licence in each place that the expression requires. Any id that is
// not in this list is not permitted, and so is an expression that does not follow the SPDX grammar.
export const PERMITTED = [
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "Apache-2.0",
  "MPL-2.0",
  "Unlicense",
  "CC0-1.0",
  "CC-BY-4.0",
  "BlueOak-1.0.0",
  "Python-2.0",
];
const PERMITTED_IDS = new Set(PERMITTED.map((id) => id.toLowerCase()));

// An exception after `WITH` is accepted only when it widens a permitted licence.
export const PERMITTED_EXCEPTIONS = ["LLVM-exception"];
const PERMITTED_EXCEPTION_IDS = new Set(PERMITTED_EXCEPTIONS.map((id) => id.toLowerCase()));

class Malformed extends Error {}

const isOperator = (token) => /^(OR|AND|WITH)$/i.test(token ?? "");
const is = (token, word) => token?.toUpperCase() === word;

/**
 * Reads the expression and says if it is acceptable. `OR` needs one permitted branch, `AND` needs each part permitted, and `WITH`
 * needs a permitted licence and a permitted exception. A malformed expression is not acceptable.
 */
export function acceptable(expression, extra = []) {
  if (typeof expression !== "string") return false;
  const permittedIds = extra.length > 0 ? new Set([...PERMITTED_IDS, ...extra.map((id) => id.toLowerCase())]) : PERMITTED_IDS;
  const tokens = expression.replace(/\(/g, " ( ").replace(/\)/g, " ) ").split(/\s+/).filter(Boolean);
  let i = 0;
  function parseOr() {
    let ok = parseAnd();
    while (is(tokens[i], "OR")) {
      i++;
      const right = parseAnd();
      ok = ok || right;
    }
    return ok;
  }
  function parseAnd() {
    let ok = parseLeaf();
    while (is(tokens[i], "AND")) {
      i++;
      const right = parseLeaf();
      ok = ok && right;
    }
    return ok;
  }
  function parseLeaf() {
    const token = tokens[i++];
    if (token === undefined || token === ")" || isOperator(token)) throw new Malformed(`unexpected ${token ?? "end"}`);
    if (token === "(") {
      const ok = parseOr();
      if (tokens[i++] !== ")") throw new Malformed("a bracket is not closed");
      return ok;
    }
    // "SEE LICENSE IN <file>" names a file, not a licence. It is well formed and never permitted.
    if (is(token, "SEE")) {
      if (!is(tokens[i], "LICENSE") || !is(tokens[i + 1], "IN") || tokens[i + 2] === undefined || isOperator(tokens[i + 2]) || /^[()]$/.test(tokens[i + 2])) throw new Malformed("SEE needs LICENSE IN and a file");
      i += 3;
      return false;
    }
    const permitted = permittedIds.has(token.toLowerCase());
    if (is(tokens[i], "WITH")) {
      const exception = tokens[i + 1];
      if (exception === undefined || exception === "(" || exception === ")" || isOperator(exception)) throw new Malformed("WITH needs an exception");
      i += 2;
      return permitted && PERMITTED_EXCEPTION_IDS.has(exception.toLowerCase());
    }
    return permitted;
  }
  try {
    const ok = parseOr();
    if (i !== tokens.length) throw new Malformed("a token follows the expression");
    return ok;
  } catch (error) {
    if (error instanceof Malformed) return false;
    throw error;
  }
}

/** The text of a licence file with the line ends, the end of each line, and the outer blank lines normalised. */
export const normalisedLicenceText = (text) =>
  text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();

export const digestOf = (text) => createHash("sha256").update(normalisedLicenceText(text)).digest("hex");

/**
 * Packages whose registry entry and `package.json` have no licence field, but whose licence file grants a permitted licence.
 * An entry holds for one name and one range of versions, and the script reads the file of the installed package: the SHA-256 digest
 * of the normalised text must equal the stored value, so a text with an added clause does not pass.
 */
export const LICENCE_FILE_ENTRIES = [
  {
    name: "khroma",
    // Mermaid depends on it. The 2.1 series has a licence file and no licence field.
    versionPattern: /^2\.1\.\d+$/,
    licence: "MIT",
    file: "license",
    sha256: "5135f3f7607134fae453693e070d5afb8704957fa2f4388dd4abdc14b99aebfb",
  },
];

/** The licence that an entry proves for this package from its licence file text, or null. */
export function licenceFromFile(name, version, fileText) {
  const entry = LICENCE_FILE_ENTRIES.find((item) => item.name === name && item.versionPattern.test(version));
  if (!entry || fileText === null) return null;
  return digestOf(fileText) === entry.sha256 ? entry.licence : null;
}

/** The lines `from` to `to` (1-based, inclusive) of a text, or the whole text when `lines` is absent. */
const excerpt = (text, lines) => (lines ? text.replace(/\r\n?/g, "\n").split("\n").slice(lines[0] - 1, lines[1]).join("\n") : text);

/**
 * Packages whose licence field is wrong or incomplete, but whose files prove a licence that the list permits. An entry holds for one
 * name, one range of versions, and one exact field value. Each proof file must give the stored SHA-256 digest (after `excerpt` and the
 * normalisation of the text). `permits` names an id that is not in `PERMITTED` and that holds for this package only.
 */
export const LICENCE_CORRECTIONS = [
  {
    name: "duck",
    // `mammoth` needs it through `lop`. The field says `BSD`, which is no SPDX id. The file is the BSD 2-clause text.
    versionPattern: /^0\.1\.\d+$/,
    declared: "BSD",
    licence: "BSD-2-Clause",
    permits: [],
    files: [{ file: "LICENSE", sha256: "98ddb3a3cae0dd1334435e0b82f1291c097bf6a4f0c13a740943c715d7249347" }],
  },
  {
    name: "pako",
    // `jszip` needs it, and `mammoth` needs `jszip`. LICENSE is MIT. The notice in the header of `lib/zlib/deflate.js` is the zlib licence.
    versionPattern: /^1\.0\.11$/,
    declared: "(MIT AND Zlib)",
    licence: "(MIT AND Zlib)",
    permits: ["Zlib"],
    files: [
      { file: "LICENSE", sha256: "9bce71206bb197a44eea817bf9c4091118b153cbe09f7544ed7e5abc536d5bcc" },
      { file: "lib/zlib/deflate.js", lines: [3, 20], sha256: "4125652cdbd6fdba9b60c839df6abeb3fc9da98fca00b4cab15157951e080804" },
    ],
  },
];

/** The corrected licence that the files of this package prove, or null. `readFile` gives the text of a file of the package, or null. */
export function correctedLicence(name, version, declared, readFile) {
  const entry = LICENCE_CORRECTIONS.find((item) => item.name === name && item.versionPattern.test(version) && item.declared === declared);
  if (!entry) return null;
  for (const proof of entry.files) {
    const text = readFile(proof.file);
    if (text === null || digestOf(excerpt(text, proof.lines)) !== proof.sha256) return null;
  }
  return acceptable(entry.licence, entry.permits) ? entry.licence : null;
}
