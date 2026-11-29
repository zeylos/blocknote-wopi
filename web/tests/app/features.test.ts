// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core";
import { getDefaultSlashMenuItems } from "@blocknote/core/extensions";
import { describe, expect, it } from "vitest";
import { allowsBlock, canIndentUnder, filterBlockTypeItems, filterSlashItems, toolbarKeyAllowed } from "../../src/app/features";
import { markdownFeatures } from "../../src/profiles/markdown/features";
import { markdownProfile } from "../../src/profiles/markdown";
import type { ProfileFeatures } from "../../src/profiles";
import { installDomPolyfills } from "../markdown/support/dom";

installDomPolyfills();

const rich: ProfileFeatures = {
  ...markdownFeatures,
  blockTypes: [...markdownFeatures.blockTypes, "image", "file", "toggleListItem"],
  images: true,
  textColor: true,
  backgroundColor: true,
  textAlignment: true,
  styles: [...markdownFeatures.styles, "underline"],
};

describe("slash menu filter", () => {
  it("keeps the items that the .md profile permits, for the real default items", () => {
    const editor = BlockNoteEditor.create({ schema: markdownProfile.schema as never });
    const keys = getDefaultSlashMenuItems(editor as never).map((i) => i.key);
    const kept = filterSlashItems(getDefaultSlashMenuItems(editor as never), markdownFeatures).map((i) => i.key);
    expect(kept).toEqual(
      expect.arrayContaining(["heading", "heading_2", "heading_3", "heading_4", "heading_5", "heading_6", "quote", "numbered_list", "bullet_list", "check_list", "paragraph", "code_block", "table", "divider", "emoji"]),
    );
    for (const key of kept) expect(keys).toContain(key);
    expect(kept.filter((k) => /toggle|image|video|audio|file/.test(k))).toEqual([]);
  });

  it("removes an item that it does not know", () => {
    expect(filterSlashItems([{ key: "something_new" }, { key: "paragraph" }], markdownFeatures)).toEqual([{ key: "paragraph" }]);
  });

  it("offers images and toggles when the profile lists them", () => {
    const keys = filterSlashItems([{ key: "image" }, { key: "toggle_list" }, { key: "video" }], rich).map((i) => i.key);
    expect(keys).toEqual(["image", "toggle_list"]);
  });

  it("limits the heading levels", () => {
    const features: ProfileFeatures = { ...markdownFeatures, headingLevels: [1, 2] };
    expect(filterSlashItems([{ key: "heading" }, { key: "heading_2" }, { key: "heading_3" }], features).map((i) => i.key)).toEqual(["heading", "heading_2"]);
  });
});

describe("block type select filter", () => {
  it("removes toggle headings and unlisted types", () => {
    const items = [
      { type: "paragraph" },
      { type: "heading", props: { level: 2 } },
      { type: "heading", props: { level: 2, isToggleable: true } },
      { type: "toggleListItem" },
      { type: "bulletListItem" },
    ];
    expect(filterBlockTypeItems(items, markdownFeatures)).toEqual([{ type: "paragraph" }, { type: "heading", props: { level: 2 } }, { type: "bulletListItem" }]);
  });

  it("treats a heading with no level as level 1", () => {
    expect(allowsBlock({ ...markdownFeatures, headingLevels: [2] }, "heading", {})).toBe(false);
    expect(allowsBlock(markdownFeatures, "heading", {})).toBe(true);
  });
});

describe("formatting toolbar filter", () => {
  it("offers the styles of the profile and the link button", () => {
    for (const key of ["blockTypeSelect", "boldStyleButton", "italicStyleButton", "strikeStyleButton", "codeStyleButton", "createLinkButton", "nestBlockButton", "unnestBlockButton"]) {
      expect(toolbarKeyAllowed(key, markdownFeatures), key).toBe(true);
    }
  });

  it("hides colour, alignment, underline, files, cell merge, and comments for .md", () => {
    for (const key of ["underlineStyleButton", "colorStyleButton", "textAlignLeftButton", "textAlignCenterButton", "textAlignRightButton", "fileCaptionButton", "replaceFileButton", "fileDeleteButton", "tableCellMergeButton", "addCommentButton", "addTiptapCommentButton", "somethingNew"]) {
      expect(toolbarKeyAllowed(key, markdownFeatures), key).toBe(false);
    }
  });

  it("offers them when the profile lists them", () => {
    for (const key of ["underlineStyleButton", "colorStyleButton", "textAlignLeftButton", "fileCaptionButton"]) expect(toolbarKeyAllowed(key, rich), key).toBe(true);
  });

  it("hides the link button when links are off", () => {
    expect(toolbarKeyAllowed("createLinkButton", { ...markdownFeatures, links: false })).toBe(false);
  });
});

describe("indent rule", () => {
  it("permits an indent under the types that can hold children", () => {
    expect(canIndentUnder(markdownFeatures, "bulletListItem")).toBe(true);
    expect(canIndentUnder(markdownFeatures, "quote")).toBe(true);
    expect(canIndentUnder(markdownFeatures, "paragraph")).toBe(false);
    expect(canIndentUnder(markdownFeatures, "heading")).toBe(false);
    expect(canIndentUnder(markdownFeatures, undefined)).toBe(false);
  });
});
