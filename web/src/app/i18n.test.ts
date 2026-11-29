import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dictionaryKeys, describeChange, pickLocale, refusalKey, translator } from "./i18n";
import type { BlockLabel, ChangeKind, ParseErrorCode } from "../profiles";
import { userColour } from "./colour";

describe("pickLocale", () => {
  it("picks French and English by the first supported language", () => {
    expect(pickLocale(["fr-FR", "en"])).toBe("fr");
    expect(pickLocale(["FR"])).toBe("fr");
    expect(pickLocale(["de", "fr-CA"])).toBe("fr");
    expect(pickLocale(["en-GB"])).toBe("en");
    expect(pickLocale(["en", "fr"])).toBe("en");
  });

  it("falls back to English", () => {
    expect(pickLocale([])).toBe("en");
    expect(pickLocale(["ja", "de"])).toBe("en");
  });
});

describe("translator", () => {
  it("fills the values", () => {
    expect(translator("en")("unknownEditor", { editor: "docs" })).toContain('"docs"');
    expect(translator("fr")("unknownEditor", { editor: "docs" })).toContain("« docs »");
  });

  it("gives French and English texts that differ", () => {
    const en = translator("en");
    const fr = translator("fr");
    expect(en("statusSaved")).toBe("Saved");
    expect(fr("statusSaved")).toBe("Enregistré");
    expect(fr("statusReadOnly")).toBe("Lecture seule");
  });

  it("has a message for each parse error code", () => {
    const codes = Object.keys({
      "too-large": 0,
      "too-deep": 0,
      "too-complex": 0,
      "not-utf8": 0,
      invalid: 0,
      newer: 0,
      unsupported: 0,
      "too-slow": 0,
      internal: 0,
    } satisfies Record<ParseErrorCode, 0>);
    for (const locale of ["en", "fr"] as const) {
      const t = translator(locale);
      for (const code of codes) {
        expect(refusalKey(code)).not.toBe("refusedUnknown");
        expect(t(refusalKey(code)).length).toBeGreaterThan(10);
      }
      expect(t(refusalKey("something-else"))).toBe(t("refusedUnknown"));
    }
  });
});

describe("the message for too-complex", () => {
  it("covers a table, a document, and a paragraph, in English and in French", () => {
    expect(translator("en")("refused.too-complex")).toMatch(/too many elements/);
    expect(translator("en")("refused.too-complex")).toMatch(/table/);
    expect(translator("en")("refused.too-complex")).toMatch(/document/);
    expect(translator("fr")("refused.too-complex")).toMatch(/trop d'éléments/);
    expect(translator("fr")("refused.too-complex")).toMatch(/tableau/);
    expect(translator("fr")("refused.too-complex")).toMatch(/document/);
  });
});

describe("the sentence for a change", () => {
  const kinds = Object.keys({
    structure: 0,
    lost: 0,
    added: 0,
    text: 0,
    code: 0,
    link: 0,
    inline: 0,
    "math-form": 0,
    task: 0,
    alert: 0,
    align: 0,
    "align-left": 0,
    columns: 0,
    unstable: 0,
    failed: 0,
  } satisfies Record<ChangeKind, 0>) as ChangeKind[];
  const labels = Object.keys({
    paragraph: 0,
    heading: 0,
    list: 0,
    quote: 0,
    footnote: 0,
    code: 0,
    math: 0,
    html: 0,
    table: 0,
    divider: 0,
    definition: 0,
    "front-matter": 0,
  } satisfies Record<BlockLabel, 0>) as BlockLabel[];

  it("names the block and the line, in English and in French", () => {
    const item = { kind: "structure", line: 12, from: "list", to: "paragraph" } as const;
    expect(describeChange(translator("en"), item)).toBe("A list near line 12 becomes plain text.");
    expect(describeChange(translator("fr"), item)).toBe("Une liste près de la ligne 12 devient du texte simple.");
  });

  it("has a text for each kind and each block, with and without a line", () => {
    for (const locale of ["en", "fr"] as const) {
      const t = translator(locale);
      for (const kind of kinds) {
        for (const line of [3, null]) {
          const text = describeChange(t, { kind, line, from: "table", to: "list" });
          expect(text, `${locale} ${kind}`).not.toMatch(/[{}]|undefined/);
          expect(text.length).toBeGreaterThan(10);
          expect(text, `${locale} ${kind}`).not.toMatch(/^change\./i);
        }
      }
      for (const label of labels) {
        expect(t(`block.${label}`).length).toBeGreaterThan(3);
        expect(t(`block.${label}`), `${locale} ${label}`).not.toBe(`block.${label}`);
      }
    }
  });
});

describe("userColour", () => {
  it("is stable for a user id", () => {
    const first = userColour("alice");
    for (let i = 0; i < 50; i++) expect(userColour("alice")).toBe(first);
  });

  it("gives a 6-digit colour that the cursor plugin accepts", () => {
    const ids = ["alice", "bob", "carol", "", "ü", "a".repeat(500), ...Array.from({ length: 400 }, (_, i) => `user-${i}`)];
    for (const id of ids) expect(userColour(id)).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("separates the test users", () => {
    expect(new Set(["alice", "bob", "carol"].map(userColour)).size).toBe(3);
  });
});

describe("the dictionaries", () => {
  const dir = import.meta.dirname;
  const sources = [".", "file"]
    .flatMap((sub) => readdirSync(join(dir, sub)).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && f !== "i18n.ts").map((f) => readFileSync(join(dir, sub, f), "utf8")))
    .join("\n");

  it("has no text that the app does not use", () => {
    const unused = dictionaryKeys.filter((key) => !/^(refused|block|change|imageNotice|exportMdLoss|exportDocxLoss|importLoss|importReason|importLimit)\./.test(key) && key !== "refusedUnknown" && !sources.includes(`"${key}"`));
    expect(unused).toEqual([]);
  });

  it("has a text for each loss key of the export and the import modules", () => {
    const keys = new Set<string>(dictionaryKeys);
    const mdLoss = ["colour", "alignment", "toggle", "nesting", "list-number", "callout-emoji", "empty-paragraph", "empty-formula", "edge-break", "unknown-block", "media", "image-missing", "image-width", "column-width", "empty-table", "table-header"];
    const docxLoss = ["image-missing", "image-webp", "image-type", "diagram-source", "formula-source", "link-text", "block-unknown", "media", "text-control"];
    const importLoss = ["html", "footnote", "link-dropped", "image-remote", "image-in-cell", "image-type", "image-size", "image-missing", "nested-table", "table-merge", "table-flat", "docx-list-start", "docx-notes", "docx-comments", "docx-equations", "docx-text-boxes", "docx-element", "docx-other", "media", "upload-refused", "upload-busy", "upload-failed", "store-full"];
    const reasons = ["too-large", "too-complex", "too-deep", "too-slow", "not-a-docx", "unsafe", "failed", "document"];
    const missing = [
      ...mdLoss.map((key) => `exportMdLoss.${key}`),
      ...docxLoss.map((key) => `exportDocxLoss.${key}`),
      ...importLoss.map((key) => `importLoss.${key}`),
      ...reasons.map((key) => `importReason.${key}`),
    ].filter((key) => !keys.has(key));
    expect(missing).toEqual([]);
  });

  it("has the same keys in English and French, with different texts for each notice", () => {
    const en = translator("en");
    const fr = translator("fr");
    for (const key of dictionaryKeys) {
      expect(fr(key).length, key).toBeGreaterThan(0);
      expect(fr(key), key).not.toBe(en(key));
    }
  });
});

describe("userColour contrast", () => {
  const channel = (hex: string, i: number) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (hex: string) => 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
  const ratio = (a: string, b: string) => {
    const [x, y] = [luminance(a), luminance(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };

  it("gives white text a ratio of at least 4.5 on every cursor colour", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) seen.add(userColour(`user-${i}`));
    expect(seen.size).toBeGreaterThanOrEqual(10);
    for (const colour of seen) expect(ratio(colour, "#ffffff"), colour).toBeGreaterThanOrEqual(4.5);
  });

  it("gives the grey text and the error text of the bar a ratio of at least 4.5", () => {
    const css = readFileSync(join(import.meta.dirname, "app.css"), "utf8");
    const rule = (selector: string) => {
      for (const chunk of css.split("}")) {
        const [selectors = "", body = ""] = chunk.split("{");
        if (selectors.split(",").some((s) => s.trim() === selector)) {
          const value = /(?:^|[\s;])color:\s*(#[0-9a-f]{6}|var\(--[\w-]+\))/.exec(body)?.[1];
          const token = value && /^var\((--[\w-]+)\)$/.exec(value)?.[1];
          return token ? new RegExp(`${token}:\\s*(#[0-9a-f]{6})`).exec(css)?.[1] : value;
        }
      }
    };
    for (const selector of [".connection", ".connection-offline"]) {
      expect(ratio(rule(selector)!, "#ffffff"), selector).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("gives the text and the buttons of a notice a ratio of at least 4.5 on each notice colour", () => {
    const css = readFileSync(join(import.meta.dirname, "app.css"), "utf8");
    const token = (name: string) => {
      const value = new RegExp(`${name}:\\s*(#[0-9a-f]{6})`).exec(css)?.[1];
      if (!value) throw new Error(`no token ${name}`);
      return value;
    };
    const colourOf = (selector: string) => {
      for (const chunk of css.split("}")) {
        const [selectors = "", body = ""] = chunk.split("{");
        if (selectors.split(",").some((s) => s.trim() === selector)) {
          const name = /(?:^|[\s;])color:\s*var\((--[\w-]+)\)/.exec(body)?.[1];
          if (name) return token(name);
        }
      }
      throw new Error(`no colour for ${selector}`);
    };
    const grounds = ["info", "caution", "error"].map((level) => token(`--bw-${level}-bg`));
    expect(grounds).toHaveLength(3);
    const muted = [colourOf(".notice details"), colourOf(".notice-close")];
    const normal = colourOf(".notice");
    for (const ground of grounds) {
      for (const colour of [...muted, normal]) expect(ratio(colour, ground), `${colour} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
    const surface = token("--bw-surface");
    expect(ratio(colourOf(".bw-button"), surface), "button").toBeGreaterThanOrEqual(4.5);
    expect(ratio(colourOf(".bw-button:disabled"), surface), "disabled button").toBeGreaterThanOrEqual(4.5);
    expect(ratio(token("--bw-accent-text"), token("--bw-accent")), "primary button").toBeGreaterThanOrEqual(4.5);
  });
});
