// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { profileById, profileForFileName, profiles } from "../../src/profiles";
import { docsProfile } from "../../src/profiles/docs";
import { LIMITS } from "../../src/profiles/docs/limits";
import { markdownProfile } from "../../src/profiles/markdown";
import { parsers } from "../../src/profiles/parsers";
import { txtProfile } from "../../src/profiles/txt";
import { installDomPolyfills } from "../markdown/support/dom";
import { profile } from "./support/profile";

installDomPolyfills();

describe("profile lookup", () => {
  it("finds the profile by file name and by id", () => {
    expect(profileForFileName("a.docs")).toBe(docsProfile);
    expect(profileForFileName("A.DOCS")).toBe(docsProfile);
    expect(profileForFileName("dir.d/x.docs")).toBe(docsProfile);
    expect(profileForFileName("a.md")).toBe(markdownProfile);
    expect(profileForFileName("a.txt")).toBe(txtProfile);
    expect(profileById("docs")).toBe(docsProfile);
    expect(profiles).toContain(docsProfile);
  });

  it("finds no profile for another extension or no extension", () => {
    expect(profileForFileName("docs")).toBeUndefined();
    expect(profileForFileName("dir.docs/readme")).toBeUndefined();
    expect(profileForFileName("a.doc")).toBeUndefined();
    expect(profileForFileName("a.docs.bak")).toBeUndefined();
  });

  it("has a parser with a check for the worker", () => {
    expect(parsers.docs?.checks).toBe(true);
  });
});

describe("identity and fields", () => {
  it("states its identity", () => {
    expect(profile.id).toBe("docs");
    expect(profile.editor).toBe("docs");
    expect(profile.extensions).toEqual([".docs"]);
    expect(profile.schemaVersion).toBe(1);
    expect(profile.maxBytes).toBe(LIMITS.maxBytes);
  });

  it("has the fields for the page", () => {
    expect(profile.paste).toBe("rich");
    expect(profile.features.menus).toBe(true);
    for (const value of Object.values(profile.limits)) expect(Number.isInteger(value)).toBe(true);
    const counts: Record<string, number> = { ...LIMITS };
    delete counts["maxBytes"];
    delete counts["maxInlineBytes"];
    expect(profile.limits).toEqual(counts);
  });

  it("starts at the limits of Markdown for the counts", () => {
    for (const key of ["maxBlocks", "maxNodes", "maxInlineNodes", "maxNesting", "maxTableCells"] as const) expect(profile.limits[key]).toBeLessThanOrEqual(markdownProfile.limits[key]);
  });

  it("has a schema only after load, and the same schema after a second load", async () => {
    expect(profile.schema).toBeDefined();
    const schema = profile.schema;
    await profile.load?.();
    expect(profile.schema).toBe(schema);
    expect(profile.extras?.slashItems).toBeTypeOf("function");
  });

  it("gives the data of the extras: the four slash items, and the dictionary of each language", () => {
    const dictionary = profile.extras!.dictionary("fr") as Record<string, { slash_menu?: { title: string } }>;
    expect(Object.keys(dictionary).sort()).toEqual(["callout", "diagram", "guard", "image", "math", "media"]);
    expect(dictionary["callout"]!.slash_menu!.title).toBe("Encadré");
    expect((profile.extras!.dictionary("en") as typeof dictionary)["callout"]!.slash_menu!.title).toBe("Callout");
  });
});

describe("features", () => {
  it("offers the blocks, the styles, and the colours of the editor", () => {
    const f = profile.features;
    expect(f.blockTypes).toEqual(expect.arrayContaining(["paragraph", "heading", "toggleListItem", "checkListItem", "table", "callout", "pageBreak", "mathBlock", "diagram"]));
    expect(f.blockTypes).toContain("image");
    expect(f.headingLevels).toEqual([1, 2, 3, 4, 5, 6]);
    expect(f.styles).toEqual(["bold", "italic", "underline", "strike", "code"]);
    expect([f.links, f.tables, f.textColor, f.backgroundColor, f.textAlignment, f.toggleHeadings, f.richTables]).toEqual([true, true, true, true, true, true, true]);
  });

  it("stores images", () => {
    expect(profile.features.images).toBe(true);
  });

  it("does not count a link-like text and does not count a wrapper block", () => {
    expect(profile.features.autolinks).toBe(false);
    expect(profile.features.wrapperBlocks).toEqual([]);
  });
});

describe("the other profiles keep their paste mode", () => {
  it("md is markdown and txt is plain", () => {
    expect(markdownProfile.paste).toBe("markdown");
    expect(txtProfile.paste).toBe("plain");
  });
});
