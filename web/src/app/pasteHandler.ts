import type { BlockNoteEditor, BlockSchema, InlineContentSchema, StyleSchema } from "@blocknote/core";
import { TextSelection } from "prosemirror-state";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from "y-prosemirror";
import type * as Y from "yjs";
import type { ParseResult, Profile, ProfileBlock } from "../profiles";
import type { AssetClient, ImageNotice } from "./assets";
import { MAX_PASTED_IMAGES, hasImageBlock, pasteFiles as pasteAnyFiles, pasteImageFiles, resolveImageBlocks } from "./images";
import { parseInWorker } from "./parse/parse-in-worker";
import { formulaLimit, diagramFault } from "../profiles/docs/guards";
import { byteLength, looksLikeMarkdown, prepareHtml, sanitise, tableAsInline, textOfBlocks, textOfHtml, withoutIds, type LooseBlock } from "./paste";
import { focusFirstCell, insertAtCursor, insertInline, insertLines, insertPlain, isLiteralTarget, linesOf, mergeTargetInline, selectionFormulas, selectionInCell, selectionInline, selectionInSource, splitLines } from "./pasteInsert";
import { PASTE_LIMITS, PasteLimitError, brokenLimit, emptyTally, nestingAt, tallyBlocks, tallyDocument } from "./pasteLimits";

type Editor = BlockNoteEditor<BlockSchema, InlineContentSchema, StyleSchema>;

interface PasteContext {
  event: ClipboardEvent;
  editor: Editor;
  /** Not used: the default handler of BlockNote puts text into HTML with no escape. */
  defaultPasteHandler?: unknown;
}

/** `plain`: the editor pasted the text with no format. `refused`: the editor pasted nothing. */
export type PasteNotice = "plain" | "refused" | "unreadable" | "selection";

// BlockNote 0.57 looks for the block under the mouse at each change. A block with a React node view (callout, math, diagram) has no
// content element until React has drawn it, so the side menu plugin throws after the change is applied. The change stays valid.
const isUndrawnBlockError = (error: unknown): boolean => error instanceof Error && error.message.startsWith("Block root is missing its HTML element");

const linesOfText = (text: string): string[] => splitLines(text).filter((line) => line !== "");

export interface PasteOptions {
  /** Called when a paste or a drop removed an image or another medium. */
  onMediaDropped: () => void;
  /** Called when a paste could not keep its format, or could not go in at all. */
  onNotice?: (notice: PasteNotice) => void;
  /** Parses the bytes of a long Markdown text. The default is the parse worker, with a time limit. */
  parseLarge?: (bytes: Uint8Array) => Promise<ParseResult>;
  /** The images of the file. A `rich` profile with image blocks needs it: without it each pasted image is dropped. */
  assets?: AssetClient;
  /** Called when a paste or a drop of an image failed, or dropped an image. */
  onImageNotice?: (notice: ImageNotice, detail?: string) => void;
}

// The names of the modes of VS Code that differ from the name of the fence.
const FENCE_NAMES: Readonly<Record<string, string>> = { typescriptreact: "tsx", javascriptreact: "jsx", shellscript: "sh", plaintext: "" };

function fenceName(mode: unknown): string {
  const name = typeof mode === "string" ? (FENCE_NAMES[mode] ?? mode) : "";
  return /^[A-Za-z0-9_+#.-]{1,40}$/.test(name) ? name : "";
}

function vscodeMode(raw: string): unknown {
  try {
    return (JSON.parse(raw) as { mode?: unknown }).mode;
  } catch {
    return undefined;
  }
}

/** Makes the code block with our own code, from the text as it is. The language is the mode of the editor that copied it. */
const codeBlockOf = (text: string, mode: unknown): LooseBlock => ({
  type: "codeBlock",
  props: { language: fenceName(mode), meta: "" },
  content: [{ type: "text", text: text.replace(/\r\n?/g, "\n"), styles: {} }],
  children: [],
});

/** The text of a clipboard with no `text/plain`: the Markdown source, or the text of the HTML. */
function plainOfOther(data: DataTransfer, onMedia: () => void): string {
  const markdown = data.getData("text/markdown");
  if (markdown) return markdown;
  const html = data.getData("blocknote/html") || data.getData("text/html");
  if (!html) return "";
  try {
    return textOfHtml(html, onMedia);
  } catch {
    return "";
  }
}

interface CellReport {
  /** An image or another medium went out. */
  media: boolean;
  /** A structure became text, or a block with no text went out. */
  flattened: boolean;
}

const LINE_BREAK = { type: "text", text: "\n", styles: {} };

/** The inline content of one block for a table cell, or an empty list. */
function ownInline(block: LooseBlock, report: CellReport): unknown[] {
  switch (block.type) {
    case "image":
    case "video":
    case "audio":
    case "file":
      report.media = true;
      return [];
    case "pageBreak":
    case "divider":
      report.flattened = true;
      return [];
    case "table":
      report.flattened = true;
      return tableAsInline(block.content as never);
    case "codeBlock":
    case "mathBlock":
    case "diagram":
      report.flattened = true;
      return Array.isArray(block.content) ? block.content : [];
    default:
      return Array.isArray(block.content) ? block.content : [];
  }
}

/**
 * The inline content that a table cell can hold, from pasted blocks: the inline content of each block, with a hard break between
 * two blocks. A block that a cell cannot hold gives its text, or nothing when it has no text. The children of a block follow it.
 */
function inlineOfBlocks(blocks: readonly LooseBlock[], report: CellReport): unknown[] {
  const parts: unknown[][] = [];
  const walk = (list: readonly LooseBlock[], depth: number): void => {
    if (depth > PASTE_LIMITS.maxStructureDepth) throw new PasteLimitError("The blocks are nested too deep.");
    for (const block of list) {
      const own = ownInline(block, report);
      if (own.length > 0) parts.push(own);
      if (block.children && block.children.length > 0) {
        report.flattened = true;
        walk(block.children, depth + 1);
      }
    }
  };
  walk(blocks, 0);
  return parts.flatMap((part, index) => (index === 0 ? part : [LINE_BREAK, ...part]));
}

interface SavedSelection {
  from: unknown;
  to: unknown;
  /** Set when the editor has no Yjs binding: the positions are valid only for this document. */
  doc?: unknown;
}

/** The selection of the editor as Yjs relative positions, so that edits of the user or of others do not move it. */
function saveSelection(editor: Editor): SavedSelection | null {
  const view = editor.prosemirrorView;
  if (!view) return null;
  const { from, to } = view.state.selection;
  const sync = ySyncPluginKey.getState(view.state) as { type?: Y.XmlFragment; binding?: { mapping: Map<never, never> } } | undefined;
  if (!sync?.type || !sync.binding) return { from, to, doc: view.state.doc };
  return {
    from: absolutePositionToRelativePosition(from, sync.type, sync.binding.mapping),
    to: absolutePositionToRelativePosition(to, sync.type, sync.binding.mapping),
  };
}

/** Puts the selection back. False when the editor is gone, read-only, or has lost the place. */
function restoreSelection(editor: Editor, saved: SavedSelection | null): boolean {
  const view = editor.prosemirrorView;
  if (!saved || !view || view.isDestroyed || !editor.isEditable) return false;
  let from: number | null;
  let to: number | null;
  if (saved.doc !== undefined) {
    if (view.state.doc !== saved.doc) return false;
    from = saved.from as number;
    to = saved.to as number;
  } else {
    const sync = ySyncPluginKey.getState(view.state) as { type: Y.XmlFragment; doc: Y.Doc; binding: { mapping: Map<never, never> } };
    from = relativePositionToAbsolutePosition(sync.doc, sync.type, saved.from as never, sync.binding.mapping);
    to = relativePositionToAbsolutePosition(sync.doc, sync.type, saved.to as never, sync.binding.mapping);
  }
  if (from === null || to === null) return false;
  const doc = view.state.doc;
  const clamp = (pos: number) => Math.max(0, Math.min(doc.content.size, pos));
  editor.transact((tr) => void tr.setSelection(TextSelection.between(tr.doc.resolve(clamp(from)), tr.doc.resolve(clamp(to)))));
  return true;
}

/** The checks and the insert that a paste and an import share. They know the limits of the profile and the strict parse of its blocks. */
export function createPlacer(profile: Profile) {
  const features = profile.features;
  const rich = profile.paste === "rich";

  /** The document after the paste must pass the parse of the profile: the save gate would refuse it later. */
  function checkWholeDocument(editor: Editor, blocks: LooseBlock[]): void {
    if (!rich) return;
    const existing = editor.document as unknown as ProfileBlock[];
    const run = profile.parse(profile.serialise([...existing, ...(blocks as unknown as ProfileBlock[])], {}));
    if (!run.ok) throw new PasteLimitError(`The document would not pass the parse: ${run.error.message}`);
  }

  function checkLimits(editor: Editor, blocks: LooseBlock[]): void {
    const { existing, base } = editor.transact((tr) => ({ existing: tallyDocument(tr.doc, features), base: nestingAt(tr.doc, tr.selection.from) }));
    const mergeTarget = mergeTargetInline(editor, blocks);
    const pasted = tallyBlocks(blocks, features, { baseDepth: base });
    // One pasted paragraph merges into the block of the caret, so the inline nodes of both add up.
    pasted.maxInline += mergeTarget;
    const broken = brokenLimit(existing, pasted, profile.limits);
    if (broken) throw new PasteLimitError(`The document would break the limit "${broken}".`, broken);
  }

  function insertBlocks(editor: Editor, blocks: LooseBlock[]): void {
    try {
      insertAtCursor(editor, blocks);
    } catch (error) {
      if (!isUndrawnBlockError(error)) throw error;
    }
  }

  function placeBlocks(editor: Editor, blocks: LooseBlock[]): void {
    checkLimits(editor, blocks);
    checkWholeDocument(editor, blocks);
    insertBlocks(editor, blocks);
  }

  /**
   * Repairs the blocks to what the shape of the profile knows, then reads them again with the strict parse. The save of the
   * profile repairs a prop with a wrong value, a block of an unknown type, and a style that the shape lacks. The strict parse
   * then refuses what breaks a count limit.
   */
  function canonicalBlocks(editor: Editor, blocks: LooseBlock[]): LooseBlock[] {
    const schemaTypes = new Set(Object.keys(editor.schema.blockSchema));
    const repaired = withoutIds(sanitise(blocks, features, schemaTypes));
    const run = profile.parse(profile.serialise(repaired as unknown as ProfileBlock[], {}));
    if (!run.ok) throw new PasteLimitError(`The pasted blocks do not pass the parse: ${run.error.message}`);
    return run.blocks as unknown as LooseBlock[];
  }

  /** Puts the blocks in, after the limits. It returns false when no block is left. */
  function placeRich(editor: Editor, blocks: LooseBlock[]): boolean {
    const clean = canonicalBlocks(editor, blocks);
    if (clean.length === 0) return false;
    placeBlocks(editor, clean);
    return true;
  }

  return { checkLimits, checkWholeDocument, insertBlocks, placeBlocks, canonicalBlocks, placeRich };
}

/**
 * The paste handler of the editor. A profile with `paste: "plain"` takes the text of each clipboard and puts each line in its own
 * paragraph. Otherwise every paste goes through the profile: Markdown text goes through the codec, and HTML
 * goes through the sanitiser, so the shared document never holds a feature that the file type cannot store.
 * A paste never throws and never loses text: when the rich form fails or breaks a limit of the open path, the text of
 * `text/plain` goes in with no format. The handler never calls the default handler of BlockNote.
 */
export function createPasteHandler(profile: Profile, options: PasteOptions) {
  const features = profile.features;
  const rich = profile.paste === "rich";
  const { checkLimits, checkWholeDocument, placeBlocks, canonicalBlocks, placeRich } = createPlacer(profile);
  const notice = (kind: PasteNotice) => options.onNotice?.(kind);
  // A profile that stores images tells the user about an image that did not go in with its own notice.
  const mediaDropped = () => (rich ? options.onImageNotice?.("dropped") : options.onMediaDropped());

  /** True when the text makes a formula, a math block, or a diagram break its length or depth limit. */
  function sourceTooLarge(editor: Editor, text: string): boolean {
    return editor.transact((tr) => {
      const { $from, $to } = tr.selection;
      const name = $from.parent.type.name;
      if (name !== "mathBlock" && name !== "math" && name !== "diagram") return false;
      const next = $from.parent.textBetween(0, $from.parentOffset) + text.replace(/\r\n?/g, "\n") + $to.parent.textBetween($to.parentOffset, $to.parent.content.size);
      return name === "diagram" ? diagramFault(next) === "long" : formulaLimit(next, name === "mathBlock") !== null;
    });
  }

  /** Pastes the text with no format. It refuses a text that cannot fit in the file. */
  function pastePlain(editor: Editor, text: string): boolean {
    if (text === "") return true;
    if (byteLength(text) > profile.maxBytes) return false;
    if (profile.paste === "plain") {
      const added = linesOf(text) - 1;
      const existing = editor.transact((tr) => tallyDocument(tr.doc, features, true));
      if (brokenLimit(existing, { ...emptyTally(), blocks: added, nodes: added }, profile.limits)) return false;
      insertLines(editor, text);
      return true;
    }
    if (isLiteralTarget(editor)) {
      if (rich && sourceTooLarge(editor, text)) return false;
      // A line break of a table cell is one inline node of the open path. A line of a code block is not.
      if (selectionInCell(editor) && selectionInline(editor) + linesOf(text) - 1 > profile.limits.maxInlineNodes) return false;
    } else {
      const blocks = editor.transact((tr) => tallyDocument(tr.doc, features).blocks);
      if (blocks + linesOf(text) > profile.limits.maxBlocks) return false;
      if (rich) {
        try {
          checkWholeDocument(
            editor,
            linesOfText(text).map((line) => ({ type: "paragraph", content: [{ type: "text", text: line, styles: {} }], children: [] })),
          );
        } catch (error) {
          if (!(error instanceof PasteLimitError)) throw error;
          return false;
        }
      }
    }
    insertPlain(editor, text);
    return true;
  }

  /** The text goes in with no format, and the user gets a notice when this is a fall back from a rich paste. */
  function fallBack(editor: Editor, text: string, tell: boolean | "unreadable"): void {
    if (!pastePlain(editor, text)) notice("refused");
    else if (tell && text !== "") notice(tell === "unreadable" ? "unreadable" : "plain");
  }

  // A limit gives the notice "plain". Any other error means that the clipboard content could not be read.
  const tellOf = (error: unknown): "unreadable" | true => (error instanceof PasteLimitError ? true : "unreadable");

  function blocksOfMarkdown(editor: Editor, result: ParseResult): LooseBlock[] | null {
    if (!result.ok || result.blocks.length === 0) return null;
    const schemaTypes = new Set(Object.keys(editor.schema.blockSchema));
    // The codec made these blocks, so the sanitiser only repairs what a block of the file type cannot hold at this place.
    return withoutIds(sanitise(result.blocks as unknown as LooseBlock[], features, schemaTypes));
  }

  function pasteParsed(editor: Editor, result: ParseResult, text: string, tell: boolean): void {
    const blocks = blocksOfMarkdown(editor, result);
    if (!blocks) return fallBack(editor, text, tell);
    try {
      placeBlocks(editor, blocks);
    } catch (error) {
      if (!(error instanceof PasteLimitError)) console.error("paste:", error);
      fallBack(editor, text, tellOf(error));
    }
  }

  /** A long text goes to the worker. The editor stays usable, and the result goes in at the place that the user chose. */
  function pasteMarkdownAsync(editor: Editor, text: string): void {
    const saved = saveSelection(editor);
    const bytes = new TextEncoder().encode(text);
    const parse = options.parseLarge ?? ((data: Uint8Array) => parseInWorker(profile.id, data, { timeoutMs: PASTE_LIMITS.parseTimeoutMs }));
    parse(bytes).then(
      (result) => finish(result),
      () => finish(null),
    );
    function finish(result: ParseResult | null): void {
      try {
        const view = editor.prosemirrorView;
        if (!view || view.isDestroyed) return;
        if (!editor.isEditable) return notice("refused");
        const placed = restoreSelection(editor, saved);
        if (!result || !placed) return fallBack(editor, text, true);
        pasteParsed(editor, result, text, true);
      } catch (error) {
        console.error("paste:", error);
        try {
          fallBack(editor, text, tellOf(error));
        } catch {
          notice("refused");
        }
      }
    }
  }

  function pasteMarkdown(editor: Editor, text: string, tell: boolean): void {
    if (byteLength(text) > profile.maxBytes) return fallBack(editor, text, tell);
    if (byteLength(text) > PASTE_LIMITS.maxMainThreadMarkdownBytes) return pasteMarkdownAsync(editor, text);
    pasteParsed(editor, profile.parse(new TextEncoder().encode(text)), text, tell);
  }

  function pasteHtml(editor: Editor, html: string, plain: string): void {
    const cleaned = prepareHtml(html);
    if (cleaned.media) options.onMediaDropped();
    const parsed = editor.tryParseHTMLToBlocks(cleaned.html) as unknown as LooseBlock[];
    const schemaTypes = new Set(Object.keys(editor.schema.blockSchema));
    const blocks = withoutIds(sanitise(parsed, features, schemaTypes));
    if (blocks.length === 0) {
      if (!cleaned.media) fallBack(editor, plain, false);
      return;
    }
    placeBlocks(editor, blocks);
  }

  /** The blocks that BlockNote reads from the HTML of a clipboard, with the images still undecided. */
  function richBlocksOf(editor: Editor, html: string): { blocks: LooseBlock[]; media: boolean } {
    const cleaned = prepareHtml(html, { keepImages: true });
    return { blocks: editor.tryParseHTMLToBlocks(cleaned.html) as unknown as LooseBlock[], media: cleaned.media };
  }

  function pasteFiles(editor: Editor, files: File[]): void {
    const assets = options.assets;
    if (!assets) return mediaDropped();
    const tell = (kind: ImageNotice, detail?: string) => options.onImageNotice?.(kind, detail);
    const refuse = (error: unknown): void => {
      console.error("paste:", error);
      tell("failed");
    };
    if (features.media === true) {
      const accept = (blocks: LooseBlock[]): boolean => {
        try {
          checkLimits(editor, blocks);
          return true;
        } catch (error) {
          if (!(error instanceof PasteLimitError)) throw error;
          notice("refused");
          return false;
        }
      };
      pasteAnyFiles(editor, files, assets, tell, accept).catch(refuse);
      return;
    }
    const blocks = files.filter((file) => file.type.startsWith("image/")).slice(0, MAX_PASTED_IMAGES).map(() => ({ type: "image", props: {}, children: [] }));
    try {
      checkLimits(editor, blocks);
    } catch (error) {
      if (!(error instanceof PasteLimitError)) throw error;
      return notice("refused");
    }
    pasteImageFiles(editor, files, assets, tell).catch(refuse);
  }

  /** The text of HTML with images: each image is decided, then the blocks go in at the place that the user chose. */
  function pasteRichAsync(editor: Editor, blocks: LooseBlock[], dropped: boolean, plain: string, files: File[]): void {
    const saved = saveSelection(editor);
    resolveImageBlocks(blocks, options.assets).then(
      (resolved) => finish(resolved.blocks, dropped || resolved.dropped, resolved.remote, resolved.svg),
      () => finish(null, true, false, false),
    );
    function finish(result: LooseBlock[] | null, lost: boolean, remote: boolean, svg: boolean): void {
      try {
        const view = editor.prosemirrorView;
        if (!view || view.isDestroyed) return;
        if (!editor.isEditable) return notice("refused");
        restoreSelection(editor, saved);
        const placed = result !== null && placeRich(editor, result);
        // An image file of the clipboard takes the place of an image that the HTML named with an address that the page cannot use.
        if (lost && (placed || files.length === 0)) {
          if (svg && rich) options.onImageNotice?.("image-svg");
          else if (remote && rich) options.onImageNotice?.("dropped-remote");
          else mediaDropped();
        }
        if (!placed) {
          if (files.length > 0) return pasteFiles(editor, files);
          if (plain) fallBack(editor, plain, false);
        }
      } catch (error) {
        if (!(error instanceof PasteLimitError)) console.error("paste:", error);
        try {
          fallBack(editor, plain, tellOf(error));
        } catch {
          notice("refused");
        }
      }
    }
  }

  /**
   * The paste of a profile with rich content. The order is the internal type of BlockNote, `text/html`, the image files, and
   * `text/plain`. Plain text goes in as paragraphs and is never read as Markdown or HTML.
   */
  function pasteRich(editor: Editor, data: DataTransfer, plain: string): void {
    const types = [...data.types];
    if (types.includes("vscode-editor-data") && plain) {
      try {
        placeBlocks(editor, [canonicalBlocks(editor, [codeBlockOf(plain, vscodeMode(data.getData("vscode-editor-data")))])[0]!]);
      } catch (error) {
        if (!(error instanceof PasteLimitError)) console.error("paste:", error);
        fallBack(editor, plain, tellOf(error));
      }
      return;
    }
    const files = [...(data.files ?? [])];
    const html = data.getData("blocknote/html") || data.getData("text/html");
    if (html) {
      const { blocks, media } = richBlocksOf(editor, html);
      if (hasImageBlock(blocks)) return pasteRichAsync(editor, blocks, media, plain, files);
      if (placeRich(editor, blocks)) return media ? mediaDropped() : undefined;
      if (files.length > 0) return pasteFiles(editor, files);
      if (plain) return fallBack(editor, plain, false);
      if (media) mediaDropped();
      return;
    }
    if (files.length > 0) return pasteFiles(editor, files);
    if (plain) return fallBack(editor, plain, false);
    if (types.includes("Files")) mediaDropped();
  }

  /** Plain text for a code block, a source, or a cell. A cell drops one last line end, which a copy of a block adds. */
  function pasteLiteralPlain(editor: Editor, data: DataTransfer, plain: string): void {
    const text = plain || data.getData("text/markdown");
    if (text === "") return [...data.types].includes("Files") ? mediaDropped() : notice("refused");
    const cell = !selectionInSource(editor);
    if (!pastePlain(editor, cell ? text.replace(/(?:\r\n|\r|\n)$/, "") : text)) notice("refused");
  }

  function pasteSourceHtml(editor: Editor, data: DataTransfer, plain: string, html: string): void {
    let media = false;
    const onMedia = () => (media = true);
    const text = textOfBlocks(html, onMedia) ?? textOfHtml(html, onMedia);
    if (text === "") return media ? mediaDropped() : pasteLiteralPlain(editor, data, plain);
    if (!pastePlain(editor, text)) return notice("refused");
    if (media) mediaDropped();
  }

  function pasteCellHtml(editor: Editor, data: DataTransfer, plain: string, html: string): void {
    const { blocks, media } = richBlocksOf(editor, html);
    const report: CellReport = { media, flattened: false };
    const inline = inlineOfBlocks(blocks, report);
    if (inline.length === 0) {
      if (report.media) return mediaDropped();
      return report.flattened ? notice("plain") : pasteLiteralPlain(editor, data, plain);
    }
    const content = canonicalBlocks(editor, [{ type: "paragraph", content: inline, children: [] }])[0]?.content;
    if (!Array.isArray(content)) throw new PasteLimitError("The pasted content has no inline content.");
    const existing = editor.transact((tr) => tallyDocument(tr.doc, features));
    const pasted = tallyBlocks([{ type: "paragraph", content, children: [] }], features);
    pasted.blocks = 0;
    pasted.nodes -= 1;
    pasted.maxInline += selectionInline(editor);
    pasted.maxFormulasInBlock += selectionFormulas(editor);
    const broken = brokenLimit(existing, pasted, profile.limits);
    if (broken) throw new PasteLimitError(`The cell would break the limit "${broken}".`);
    insertInline(editor, content);
    if (report.media) mediaDropped();
    if (report.flattened) notice("plain");
  }

  /**
   * The paste into a code block, a source, or a table cell of a profile with rich content. A cell takes the inline content of HTML.
   * A code block or a source takes the text of the blocks of the internal type only. Any other clipboard gives `text/plain` as it is,
   * and the text of the HTML only when `text/plain` is absent.
   */
  function pasteRichLiteral(editor: Editor, data: DataTransfer, plain: string): void {
    const types = [...data.types];
    const vscode = types.includes("vscode-editor-data");
    const source = selectionInSource(editor);
    const html = vscode ? "" : data.getData("blocknote/html") || (source && plain !== "" ? "" : data.getData("text/html"));
    if (!html) return pasteLiteralPlain(editor, data, plain);
    try {
      if (source) pasteSourceHtml(editor, data, plain, html);
      else pasteCellHtml(editor, data, plain, html);
    } catch (error) {
      if (!(error instanceof PasteLimitError)) console.error("paste:", error);
      notice("refused");
    }
  }

  function pasteTextTarget(editor: Editor, data: DataTransfer, plain: string, types: readonly string[]): void {
    let media = false;
    // The Markdown profile keeps its older notice: its literal target gives "refused" for HTML with only an image.
    const onMedia = () => {
      if (profile.paste === "markdown") return;
      media = true;
      mediaDropped();
    };
    const text = plain || plainOfOther(data, onMedia);
    if (text === "") {
      if (media) return;
      if (types.includes("Files")) mediaDropped();
      else notice("refused");
    } else if (!pastePlain(editor, text)) notice("refused");
  }

  function pasteVscode(editor: Editor, data: DataTransfer, plain: string): void {
    const mode = vscodeMode(data.getData("vscode-editor-data"));
    if (mode === "markdown") return plain ? pasteMarkdown(editor, plain, true) : undefined;
    if (!plain) return;
    try {
      placeBlocks(editor, [codeBlockOf(plain, mode)]);
    } catch (error) {
      if (!(error instanceof PasteLimitError)) console.error("paste:", error);
      fallBack(editor, plain, tellOf(error));
    }
  }

  function paste(editor: Editor, data: DataTransfer): void {
    const types = [...data.types];
    const plain = data.getData("text/plain");
    // The scans below cost more than the size of the text, so a text that cannot be saved goes out first.
    if (byteLength(plain) > profile.maxBytes || byteLength(data.getData("text/markdown")) > profile.maxBytes) return notice("refused");
    if (focusFirstCell(editor) === "refused") return notice("selection");
    const literal = isLiteralTarget(editor);
    if (rich) return literal ? pasteRichLiteral(editor, data, plain) : pasteRich(editor, data, plain);
    // A plain profile, and a literal target (code, math, a table cell), take the text as it is.
    if (profile.paste !== "markdown" || literal) return pasteTextTarget(editor, data, plain, types);
    if (types.includes("vscode-editor-data")) return pasteVscode(editor, data, plain);
    const internal = data.getData("blocknote/html");
    const markdown = internal ? "" : data.getData("text/markdown");
    const html = internal || data.getData("text/html");
    if (markdown) return pasteMarkdown(editor, markdown, true);
    if (html) return pasteHtml(editor, html, plain);
    if (plain) return looksLikeMarkdown(plain) ? pasteMarkdown(editor, plain, false) : fallBack(editor, plain, false);
    if (types.includes("Files")) options.onMediaDropped();
  }

  return ({ event, editor }: PasteContext): boolean | undefined => {
    const data = event.clipboardData;
    if (!data) return true;
    try {
      paste(editor, data);
    } catch (error) {
      if (!(error instanceof PasteLimitError)) console.error("paste:", error);
      try {
        const text = data.getData("text/plain") || plainOfOther(data, profile.paste !== "markdown" ? mediaDropped : () => undefined);
        if (text === "") notice("refused");
        else fallBack(editor, text, tellOf(error));
      } catch (again) {
        console.error("paste:", again);
        notice("refused");
      }
    }
    return true;
  };
}
