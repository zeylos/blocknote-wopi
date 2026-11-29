import type { CHANGE_KINDS } from "./check-result";
import type { BlockNoteSchema, BlockSchema, InlineContentSchema, PartialBlock, StyleSchema } from "@blocknote/core";
import type { DefaultReactSuggestionItem } from "@blocknote/react";

export type ProfileId = "md" | "txt" | "docs";

export type ProfileBlock = PartialBlock<BlockSchema, InlineContentSchema, StyleSchema>;
export type AnyBlockNoteSchema = BlockNoteSchema<BlockSchema, InlineContentSchema, StyleSchema>;

/** File-level facts that are not in the blocks. All values are strings, so that a `Y.Map` can hold them. */
export type ProfileMeta = Readonly<Record<string, string>>;

export type ParseErrorCode =
  | "too-large"
  | "too-deep"
  | "too-complex"
  | "not-utf8"
  | "invalid"
  | "newer"
  | "unsupported"
  | "too-slow"
  | "internal";

export interface ParseError {
  code: ParseErrorCode;
  message: string;
}

/** What the editor can say about a change of the file at the first save. */
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export type BlockLabel = "paragraph" | "heading" | "list" | "quote" | "footnote" | "code" | "math" | "html" | "table" | "divider" | "definition" | "front-matter";

export interface CheckItem {
  kind: ChangeKind;
  /** The line of the change in the file, or null when the change has no place. */
  line: number | null;
  from?: BlockLabel;
  to?: BlockLabel;
}

/**
 * The check at open: does the conversion keep the content and the structure of this file?
 * `none`: yes. `mild`: yes, but a detail of the look changes. `risky`: no. `unchecked`: the check did not end.
 * `items` holds the first entries (risky first). `total` counts all changes.
 */
export type CheckResult =
  | { class: "none" }
  | { class: "mild" | "risky"; items: CheckItem[]; total: number }
  | { class: "unchecked"; reason: "too-slow" | "failed" };

export type ParseResult =
  | { ok: true; blocks: ProfileBlock[]; meta: ProfileMeta; check?: CheckResult }
  | { ok: false; error: ParseError };

/**
 * A parse, and the check at open that reuses the internal result of this parse (the tree and the blocks).
 * `check` is absent for a profile with no check. It can throw: the caller must catch.
 */
export interface ParseRun {
  result: ParseResult;
  check?: () => CheckResult;
}

/** What the editor offers for a file type. The editor layer must hide every other feature. */
export interface ProfileFeatures {
  /** Block types that the slash menu and the block type select can offer. */
  readonly blockTypes: readonly string[];
  readonly headingLevels: readonly (1 | 2 | 3 | 4 | 5 | 6)[];
  /** Styles that the toolbar can offer. */
  readonly styles: readonly string[];
  readonly links: boolean;
  readonly tables: boolean;
  readonly images: boolean;
  /** True: the file type holds video, audio, and file blocks. The page then stores assets as for images. Absent means false. */
  readonly media?: boolean;
  readonly textColor: boolean;
  readonly backgroundColor: boolean;
  readonly textAlignment: boolean;
  /** Block types that can hold child blocks (Tab indents a block under its previous sibling). */
  readonly childrenAllowedUnder: readonly string[];
  /** False: the page shows no formatting toolbar, no slash menu, no side menu, and no link toolbar. */
  readonly menus: boolean;
  /** True: heading blocks can be toggle headings (`isToggleable`). Absent means false. */
  readonly toggleHeadings?: boolean;
  /** True: tables have merged cells, cell colours, and header rows. The editor gets the `tables` options for them. Absent means false. */
  readonly richTables?: boolean;
  /** True: the file type turns link-like text into a link, so the save estimate counts it as an inline element. Absent means the value of `links`. */
  readonly autolinks?: boolean;
  /** Block types that wrap their content in a second block when the open path counts them (a list item and its paragraph). Absent means `childrenAllowedUnder`. */
  readonly wrapperBlocks?: readonly string[];
}

/** The count limits of the open path. The page layer reads them here and not from the folder of a profile. */
export interface ProfileLimits {
  /** Most blocks in a document. */
  readonly maxBlocks: number;
  /** Most elements in a document: blocks, inline elements that are not plain text, and table cells. */
  readonly maxNodes: number;
  /** Most inline elements in one block. */
  readonly maxInlineNodes: number;
  /** Deepest nesting of blocks. 0 means that the profile has no child blocks. */
  readonly maxNesting: number;
  /** Most cells in one table. 0 means that the profile has no table. */
  readonly maxTableCells: number;
  /** The limits below belong to profiles that draw formulas or diagrams. Absent means no limit. */
  readonly maxFormulaChars?: number;
  readonly maxMathBlockChars?: number;
  readonly maxFormulaDepth?: number;
  readonly maxFormulasInBlock?: number;
  readonly maxFormulas?: number;
  readonly maxMathBlocks?: number;
  readonly maxDiagramChars?: number;
  readonly maxDiagramLines?: number;
  readonly maxDiagrams?: number;
  /** Most video, audio, and file blocks together. */
  readonly maxMediaBlocks?: number;
}

/** The parts of a profile that need the editor libraries. They exist after `Profile.load()` ended. */
export interface ProfileExtras {
  /** Slash menu items that the profile adds to the default items. */
  slashItems(editor: never): DefaultReactSuggestionItem[];
  /** Sections for the editor dictionary (strings of the blocks that the profile adds). */
  dictionary(locale: "en" | "fr"): Record<string, unknown>;
}

export interface Profile {
  readonly id: ProfileId;
  /** Lower-case file name extensions with a leading dot. */
  readonly extensions: readonly string[];
  /** Editor name for the relay `JOIN`. It equals `id`. */
  readonly editor: string;
  /** Changes when the schema or the way that it stores data changes. Clients with another version must not edit. */
  readonly schemaVersion: number;
  /** Largest file that `parse` accepts, in bytes. The page does not push a save above it. */
  readonly maxBytes: number;
  /** Throws before `load()` ended, for a profile that has a `load`. */
  readonly schema: AnyBlockNoteSchema;
  /**
   * Present when the schema needs big libraries. The page calls it, and waits, before it makes a session. A call after the first
   * one gives the same promise. A profile with no `load` has its schema at once.
   */
  readonly load?: () => Promise<void>;
  /** Present when the profile adds slash menu items or dictionary sections. Absent before `load()` ended. */
  readonly extras?: ProfileExtras;
  readonly features: ProfileFeatures;
  /**
   * How the page reads pasted content. `markdown`: as Markdown text or as HTML. `plain`: as plain text, one paragraph for each line.
   * `rich`: the paste keeps the structure and the styles that the schema has. The handler for it is not built yet: until then
   * a `rich` profile takes the plain path, and an image file or an image with no text gives the notice for a dropped medium.
   */
  readonly paste: "markdown" | "plain" | "rich";
  readonly limits: ProfileLimits;
  /** Never throws. A failure returns a typed error, and the file then opens read-only as plain text. */
  parse(bytes: Uint8Array): ParseResult;
  /**
   * Deterministic: the same blocks and meta give the same bytes. Never throws. A block type or an inline type
   * that the profile does not know is written as its text content: a paragraph for a block, plain text for an inline.
   */
  serialise(blocks: readonly ProfileBlock[], meta: ProfileMeta): Uint8Array;
  /**
   * Optional. Converts the file to blocks and back and reports what the first save would change. Never throws.
   * It reads the file again. A caller that has just parsed the file must use the `check` of the `ParseRun` from `parsers.ts`.
   */
  check?(bytes: Uint8Array): CheckResult;
}
