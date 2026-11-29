import type { ProfileFeatures } from "../profiles";

// The slash menu key of each default item and the block type that it inserts.
const SLASH_BLOCK: Readonly<Record<string, { type: string; level?: number; toggle?: boolean }>> = {
  paragraph: { type: "paragraph" },
  heading: { type: "heading", level: 1 },
  heading_2: { type: "heading", level: 2 },
  heading_3: { type: "heading", level: 3 },
  heading_4: { type: "heading", level: 4 },
  heading_5: { type: "heading", level: 5 },
  heading_6: { type: "heading", level: 6 },
  toggle_heading: { type: "heading", level: 1, toggle: true },
  toggle_heading_2: { type: "heading", level: 2, toggle: true },
  toggle_heading_3: { type: "heading", level: 3, toggle: true },
  quote: { type: "quote" },
  toggle_list: { type: "toggleListItem" },
  numbered_list: { type: "numberedListItem" },
  bullet_list: { type: "bulletListItem" },
  check_list: { type: "checkListItem" },
  code_block: { type: "codeBlock" },
  table: { type: "table" },
  divider: { type: "divider" },
  image: { type: "image" },
  video: { type: "video" },
  audio: { type: "audio" },
  file: { type: "file" },
};

// Items that insert text, not a block type.
const SLASH_TEXT = new Set(["emoji"]);

/** True when the file type stores assets: images, or media blocks. */
export const storesAssets = (features: ProfileFeatures): boolean => features.images || features.media === true;

/** True for a profile whose only block is a plain paragraph with no style and no link. */
export const isPlainText = (features: ProfileFeatures): boolean =>
  features.blockTypes.length === 1 && features.blockTypes[0] === "paragraph" && features.styles.length === 0 && !features.links;

export function allowsBlock(features: ProfileFeatures, type: string, props: Readonly<Record<string, unknown>> = {}): boolean {
  if (!features.blockTypes.includes(type)) return false;
  if (type === "heading") {
    if (props["isToggleable"] === true && features.toggleHeadings !== true) return false;
    const level = typeof props["level"] === "number" ? props["level"] : 1;
    return (features.headingLevels as readonly number[]).includes(level);
  }
  return true;
}

/** Keeps the slash menu items that the profile permits. An item that this module does not know is removed. */
export function filterSlashItems<T extends object>(items: readonly T[], features: ProfileFeatures): T[] {
  return items.filter((item) => {
    const key = (item as { key?: string }).key ?? "";
    if (SLASH_TEXT.has(key)) return true;
    const block = SLASH_BLOCK[key];
    if (block === undefined) return false;
    return allowsBlock(features, block.type, block.level === undefined ? {} : { level: block.level, ...(block.toggle ? { isToggleable: true } : {}) });
  });
}

/** Keeps the items of the block type select that the profile permits. */
export function filterBlockTypeItems<T extends { type: string; props?: Readonly<Record<string, unknown>> }>(
  items: readonly T[],
  features: ProfileFeatures,
): T[] {
  return items.filter((item) => allowsBlock(features, item.type, item.props));
}

// The React key of each default button of the formatting toolbar.
const TOOLBAR_RULES: Readonly<Record<string, (f: ProfileFeatures) => boolean>> = {
  blockTypeSelect: () => true,
  boldStyleButton: (f) => f.styles.includes("bold"),
  italicStyleButton: (f) => f.styles.includes("italic"),
  underlineStyleButton: (f) => f.styles.includes("underline"),
  strikeStyleButton: (f) => f.styles.includes("strike"),
  codeStyleButton: (f) => f.styles.includes("code"),
  textAlignLeftButton: (f) => f.textAlignment,
  textAlignCenterButton: (f) => f.textAlignment,
  textAlignRightButton: (f) => f.textAlignment,
  colorStyleButton: (f) => f.textColor || f.backgroundColor,
  createLinkButton: (f) => f.links,
  tableCellMergeButton: (f) => f.richTables === true,
  nestBlockButton: () => true,
  unnestBlockButton: () => true,
  fileCaptionButton: (f) => storesAssets(f),
  replaceFileButton: (f) => storesAssets(f),
  fileRenameButton: (f) => storesAssets(f),
  fileDeleteButton: (f) => storesAssets(f),
  // The page swaps the button of BlockNote for its own: the button of BlockNote opens the address in a new tab, and an active file could run.
  fileDownloadButton: (f) => f.media === true,
  filePreviewButton: (f) => storesAssets(f),
};

/** True when the formatting toolbar can show the default button with this React key. */
export function toolbarKeyAllowed(key: string, features: ProfileFeatures): boolean {
  return TOOLBAR_RULES[key]?.(features) ?? false;
}

/** True when Tab can indent a block under a previous sibling of this type. */
export function canIndentUnder(features: ProfileFeatures, previousSiblingType: string | undefined): boolean {
  return previousSiblingType !== undefined && features.childrenAllowedUnder.includes(previousSiblingType);
}

// Blocks whose own Tab handler runs before the indent: cells move, code inserts spaces.
export const TAB_OWNER_BLOCKS: ReadonlySet<string> = new Set(["table", "codeBlock"]);
