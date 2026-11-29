import type { BlockNoteEditor } from "@blocknote/core";
import { exportDocx } from "../../export/docx";
import { ExportTooLarge, MAX_OUTPUT_BYTES, exportMarkdownWithLosses } from "../../export/markdown";
import type { ImportResult } from "../../export/types";
import { importDocx } from "../../import/docx";
import { ImportRefused } from "../../import/errors";
import { IMPORT_LIMITS } from "../../import/limits";
import { importMarkdown } from "../../import/markdown";
import type { Profile, ProfileBlock } from "../../profiles";
import type { AssetClient } from "../assets";
import { ImageUploadError } from "../assets";
import { hadCursor } from "../editorCursor";
import { dictionaryKeys, type Locale, type TextKey, type Translate } from "../i18n";
import type { LooseBlock } from "../paste";
import { createPlacer } from "../pasteHandler";
import { CellSelection } from "prosemirror-tables";
import { isLiteralTarget } from "../pasteInsert";
import { PasteLimitError } from "../pasteLimits";
import { pageResources } from "./resources";

// These modules are static here on purpose. The build keeps a module that the first load shares with two or more lazy chunks in a
// common chunk, and then a `.md` page loads that chunk. One lazy `transfer` chunk keeps the shared modules in the first-load chunk.

export interface FileTarget {
  profile: Profile;
  editor: BlockNoteEditor;
  editable: boolean;
  assets: AssetClient | undefined;
  locale: Locale;
  fileName: string;
}

/** What the user reads after an export or an import: one sentence, and the list of what changed. */
export interface FileNotice {
  message: string;
  details: string[];
  /** The refusal reason or the broken limit. Its presence marks a refusal or a failure. */
  reason?: string;
}

export const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const MARKDOWN_TYPE = "text/markdown;charset=utf-8";

// The ranges hold the control characters, which no file system accepts in a name.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_NAME = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

/** The name of the file without its type, as the title of the export. */
export function documentTitle(fileName: string): string {
  const base = fileName.replace(/\.[^./\\ ]{1,8}$/, "").trim();
  return base === "" ? "document" : base;
}

/** A name that each file system takes: no path mark, no reserved character, no end dot, and at most 120 characters. */
export function downloadName(fileName: string, extension: string): string {
  const base = documentTitle(fileName).replace(FORBIDDEN_NAME, "_").replace(/\s+/g, " ").replace(/^[. ]+/, "").slice(0, 120).replace(/[. ]+$/, "");
  return `${base === "" ? "document" : base}.${extension}`;
}

/** Gives the bytes to the browser as a file. The address of the Blob ends after one minute. */
export function download(data: BlobPart, type: string, name: string): void {
  const address = URL.createObjectURL(new Blob([data], { type }));
  const link = document.createElement("a");
  link.href = address;
  link.download = name;
  link.rel = "noopener";
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(address), 60_000);
}

const isKey = (key: string): key is TextKey => (dictionaryKeys as string[]).includes(key);

/** The sentence for one loss key of an export or an import, with its count when the count is above one. */
export function lossText(t: Translate, prefix: "exportMdLoss" | "exportDocxLoss" | "importLoss", loss: { key: string; count: number }): string {
  const key = `${prefix}.${loss.key}`;
  const text = isKey(key) ? t(key) : t("lossUnknown");
  return loss.count > 1 ? `${text} ${t("lossCount", { count: String(loss.count) })}` : text;
}

/** The blocks of the document in the shape of `document.json`: the profile writes the editor blocks and reads them again. */
function documentBlocks({ profile, editor }: FileTarget): unknown[] {
  const run = profile.parse(profile.serialise(editor.document as unknown as ProfileBlock[], {}));
  if (!run.ok) throw new Error(`The document does not pass the parse: ${run.error.message}`);
  return run.blocks;
}

function lossNotice(t: Translate, name: string, prefix: "exportMdLoss" | "exportDocxLoss", counts: Map<string, number>): FileNotice | null {
  if (counts.size === 0) return null;
  return { message: t("exportLosses", { name }), details: [...counts].map(([key, count]) => lossText(t, prefix, { key, count })) };
}

/** Makes the file and gives it to the browser. It gives a notice when some content is in another form, or when the export fails. */
export async function exportFile(kind: "docx" | "markdown", target: FileTarget, t: Translate): Promise<FileNotice | null> {
  const options = { title: documentTitle(target.fileName), language: target.locale };
  try {
    const blocks = documentBlocks(target);
    const fontFamily = target.editor.domElement ? getComputedStyle(target.editor.domElement).fontFamily : undefined;
    const resources = pageResources(target.assets, fontFamily);
    if (kind === "docx") {
      const counts = new Map<string, number>();
      const bytes = await exportDocx(blocks, resources, { ...options, onLoss: (key) => counts.set(key, (counts.get(key) ?? 0) + 1) });
      const name = downloadName(target.fileName, "docx");
      download(bytes as BlobPart, DOCX_TYPE, name);
      return lossNotice(t, name, "exportDocxLoss", counts);
    }
    try {
      const made = await exportMarkdownWithLosses(blocks, resources, options);
      const name = downloadName(target.fileName, "md");
      download(made.text, MARKDOWN_TYPE, name);
      return lossNotice(t, name, "exportMdLoss", new Map(made.losses.map((loss) => [loss.key, loss.count])));
    } catch (error) {
      if (!(error instanceof ExportTooLarge)) throw error;
      return { message: t("exportTooLarge", { limit: String(MAX_OUTPUT_BYTES / MIB) }), details: [], reason: "too-large" };
    }
  } catch (error) {
    console.error("export:", error);
    return { message: t("exportFailed"), details: [], reason: "failed" };
  }
}

const MIB = 1024 * 1024;

const LIMIT_FIELDS: Record<string, keyof Profile["limits"]> = {
  blocks: "maxBlocks",
  nodes: "maxNodes",
  inline: "maxInlineNodes",
  table: "maxTableCells",
  depth: "maxNesting",
  formulas: "maxFormulas",
  "formulas-in-block": "maxFormulasInBlock",
  "math-blocks": "maxMathBlocks",
  diagrams: "maxDiagrams",
  "media-blocks": "maxMediaBlocks",
  "formula-length": "maxFormulaChars",
  "math-block-length": "maxMathBlockChars",
  "formula-depth": "maxFormulaDepth",
  "diagram-length": "maxDiagramChars",
  "diagram-lines": "maxDiagramLines",
};

/** The limit key of `brokenLimit` as a key of the texts. */
const limitKey = (broken: string): string => (broken === "formulas in one block" ? "formulas-in-block" : broken.replaceAll(" ", "-"));

function limitDetail(t: Translate, profile: Profile, broken: string | undefined): string {
  const key = limitKey(broken ?? "");
  const field = LIMIT_FIELDS[key];
  const value = field ? profile.limits[field] : undefined;
  if (value !== undefined) return t(`importLimit.${key}` as TextKey, { value: String(value) });
  // A limit with a fixed value has a text with no value. Any other key gets the generic text.
  const fixed = `importLimit.${key}`;
  return isKey(fixed) && !t(fixed).includes("{value}") ? t(fixed) : t("importReason.document");
}

/** The localized key for the limit texts that the import modules give in English. */
function limitKeyOfText(limit: string): TextKey | null {
  if (/images in all/i.test(limit)) return "importLimit.images-size";
  if (/^\d+ images?$/i.test(limit)) return "importLimit.images";
  return null;
}

function refusedNotice(t: Translate, locale: Locale, name: string, reason: string, limit?: string): FileNotice {
  const key = `importReason.${reason}`;
  const details = [isKey(key) ? t(key) : t("importReason.failed")];
  if (limit) {
    const known = limitKeyOfText(limit);
    // The other limit texts are English: a page in another language shows the localized reason only.
    if (known) details.push(t(known));
    else if (locale === "en") details.push(`${t("importLimit")} ${limit}`);
  }
  return { message: t("importRefused", { name }), details, reason };
}

type UploadLoss = "upload-refused" | "upload-busy" | "upload-failed" | "store-full";

// These answers end the whole import: the writer lost the right to write, or the session ended.
const FATAL_UPLOAD = new Set(["read-only", "session", "editor-mismatch"]);

function uploadLoss(error: unknown): UploadLoss | "fatal" {
  if (!(error instanceof ImageUploadError)) return "upload-failed";
  if (error.notice === "file-too-large") return "store-full";
  if (FATAL_UPLOAD.has(error.notice)) return "fatal";
  if (error.notice === "image-type" || error.notice === "image-too-large" || error.notice === "image-dimensions" || error.notice === "image-svg") return "upload-refused";
  return error.notice === "network" || error.status === 429 || error.status === 503 ? "upload-busy" : "upload-failed";
}

/** Sends each image of the import to the server, one at a time, and writes the `asset:` address in its block. A lost image leaves its caption. */
async function uploadImages(blocks: unknown[], images: ImportResult["images"], assets: AssetClient | undefined, lose: (key: UploadLoss) => void): Promise<unknown[]> {
  const addresses = new Map<string, string | null>();
  // A full store refuses each later image too, so the import stops the uploads and keeps the images that went up.
  let full = false;
  const addressOf = async (url: string): Promise<string | null> => {
    if (addresses.has(url)) return addresses.get(url)!;
    const image = images.get(url.slice("import:".length));
    let address: string | null = null;
    if (full) lose("store-full");
    else if (image && assets) {
      try {
        address = `asset:${(await assets.upload(new Blob([image.bytes as BlobPart], { type: image.type }))).id}`;
      } catch (error) {
        const kind = uploadLoss(error);
        if (kind === "fatal") throw error;
        if (kind === "store-full") full = true;
        lose(kind);
      }
    } else lose("upload-refused");
    addresses.set(url, address);
    return address;
  };
  const walk = async (list: readonly unknown[]): Promise<unknown[]> => {
    const out: unknown[] = [];
    for (const item of list) {
      const block = item as LooseBlock;
      const children = block.children?.length ? ((await walk(block.children)) as LooseBlock[]) : [];
      const url = block.props?.["url"];
      if (block.type !== "image" || typeof url !== "string" || !url.startsWith("import:")) {
        out.push({ ...block, children });
        continue;
      }
      const address = await addressOf(url);
      if (address !== null) out.push({ ...block, props: { ...block.props, url: address }, children });
      else {
        const caption = block.props?.["caption"];
        if (typeof caption === "string" && caption !== "") out.push({ type: "paragraph", content: [{ type: "text", text: caption, styles: {} }], children: [] });
        out.push(...children);
      }
    }
    return out;
  };
  return walk(blocks);
}

class UnreadableFile extends Error {}
class NotText extends Error {}

async function convertFile(kind: "markdown" | "docx", file: File): Promise<ImportResult> {
  const bound = kind === "docx" ? IMPORT_LIMITS.docxBytes : IMPORT_LIMITS.markdownChars;
  if (file.size > bound) throw new ImportRefused("too-large", kind === "docx" ? `${bound / MIB} MiB for a Word file` : `${bound / MIB} MiB of text`);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new UnreadableFile();
  }
  if (kind === "docx") return importDocx(bytes);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new NotText();
  }
  return importMarkdown(text);
}

/** Puts the caret in an empty block at the end, so that the import makes new blocks and does not join the last paragraph. It gives the id of a block that it added. */
function moveToEnd(editor: BlockNoteEditor): string | null {
  const last = editor.document[editor.document.length - 1];
  if (!last) return null;
  const empty = last.type === "paragraph" && Array.isArray(last.content) && last.content.length === 0 && last.children.length === 0;
  const target = empty ? last : editor.insertBlocks([{ type: "paragraph" }], last, "after")[0]!;
  editor.setTextCursorPosition(target, "end");
  return empty ? null : target.id;
}

/** Puts the caret in an empty block after the block that holds the caret or the selected cells, so that an import never splits a code, math or diagram block, or a table. It gives the id of the block that it added. */
function moveAfterSource(editor: BlockNoteEditor): string | null {
  const cells = editor.transact((tr) => (tr.selection instanceof CellSelection ? tr.selection.$anchorCell : null));
  let block: { id: string } | undefined;
  if (cells) {
    for (let depth = cells.depth; depth > 0 && !block; depth--) if (cells.node(depth).type.name === "blockContainer") block = { id: cells.node(depth).attrs["id"] as string };
  } else if (isLiteralTarget(editor as never)) block = editor.getTextCursorPosition().block;
  if (!block) return null;
  const target = editor.insertBlocks([{ type: "paragraph" }], block as never, "after")[0]!;
  editor.setTextCursorPosition(target, "end");
  return target.id;
}

const alive = (editor: BlockNoteEditor): boolean => {
  const view = editor.prosemirrorView;
  return !!view && !view.isDestroyed && editor.isEditable;
};

/** Reads one file of the user, and puts its blocks in at the cursor (at the end when the user never put the caret in the editor). */
export async function importFile(kind: "markdown" | "docx", file: File, target: FileTarget, t: Translate): Promise<FileNotice> {
  const name = file.name;
  const { editor, profile } = target;
  const notEditable = (): FileNotice => ({ message: t("importNotEditable", { name }), details: [], reason: "not-editable" });
  if (!target.editable || !alive(editor)) return notEditable();
  try {
    let result: ImportResult;
    try {
      result = await convertFile(kind, file);
    } catch (error) {
      if (error instanceof UnreadableFile) return { message: t("importUnreadable", { name }), details: [], reason: "unreadable" };
      if (error instanceof NotText) return { message: t("importNotText", { name }), details: [], reason: "not-text" };
      if (error instanceof ImportRefused) return refusedNotice(t, target.locale, name, error.reason, error.limit);
      throw error;
    }
    const counts = new Map<string, number>(result.losses.map((loss) => [loss.key, loss.count]));
    const placer = createPlacer(profile);
    const refusal = (error: unknown): FileNotice => {
      if (!(error instanceof PasteLimitError)) throw error;
      return { message: t("importRefused", { name }), details: [limitDetail(t, profile, error.limit)], reason: error.limit ? limitKey(error.limit) : "document" };
    };
    // The limits run before the upload: a refused import must not leave images in the store of the room.
    try {
      const probe = placer.canonicalBlocks(editor as never, result.blocks as LooseBlock[]);
      placer.checkLimits(editor as never, probe);
      placer.checkWholeDocument(editor as never, probe);
    } catch (error) {
      return refusal(error);
    }
    let blocks: unknown[];
    try {
      blocks = await uploadImages(result.blocks, result.images, target.assets, (key) => counts.set(key, (counts.get(key) ?? 0) + 1));
    } catch {
      return notEditable();
    }
    if (!alive(editor)) return notEditable();
    let added: string | null = null;
    try {
      const clean = placer.canonicalBlocks(editor as never, blocks as LooseBlock[]);
      // Same document as the probe: the checks run before the caret move that adds an empty paragraph.
      placer.checkLimits(editor as never, clean);
      placer.checkWholeDocument(editor as never, clean);
      added = hadCursor(editor) ? moveAfterSource(editor) : moveToEnd(editor);
      placer.insertBlocks(editor as never, clean);
    } catch (error) {
      if (added !== null) editor.removeBlocks([added]);
      return refusal(error);
    }
    if (counts.size === 0) return { message: t("importDone", { name }), details: [] };
    return { message: t("importLosses", { name }), details: [...counts].map(([key, count]) => lossText(t, "importLoss", { key, count })) };
  } catch (error) {
    console.error("import:", error);
    return { message: t("importFailed", { name }), details: [], reason: "failed" };
  }
}
