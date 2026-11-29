import type { ExportBlocks, ExportOptions, ExportResources } from "../../../src/export/types";
import { canonicalBlocks, type BlockOut } from "../../../src/profiles/docs/canonical";
import { PNG } from "./check";

export type Exporter = (blocks: ExportBlocks, resources: ExportResources, options: ExportOptions) => Promise<string>;

/** Resources for an export test: each `asset:` address gives a PNG, and a formula or a diagram gives nothing. */
export const fakeResources: ExportResources = {
  image: (url) => Promise.resolve(url.startsWith("asset:") ? { bytes: PNG, type: "image/png", width: 1, height: 1 } : null),
  mathml: () => Promise.resolve(null),
  diagram: () => Promise.resolve(null),
};

export const exportOptions: ExportOptions = { title: "Round trip", language: "en" };

// What Markdown cannot carry (the loss table): colours, alignment, widths, header flags, toggles, and the emoji of a callout.
// Also normalised: an empty inline formula (loss `empty-formula`), and an image with no stored bytes (loss `image-missing`).
const DROPPED_PROPS = new Set(["textColor", "backgroundColor", "textAlignment", "isToggleable", "emoji", "showPreview", "previewWidth", "name"]);
const DROPPED_STYLES = new Set(["textColor", "backgroundColor"]);
const LISTS = new Set(["bulletListItem", "numberedListItem", "checkListItem", "toggleListItem"]);

type Loose = Record<string, unknown>;

const sameStyles = (a: Loose, b: Loose): boolean => JSON.stringify(a["styles"] ?? {}) === JSON.stringify(b["styles"] ?? {});

// The export moves white space out of a styled run (a parser does not close emphasis after white space), and Markdown reads a null character as U+FFFD.
function splitRun(item: Loose): Loose[] {
  const text = String(item["text"] ?? "").replace(/\0/g, "\uFFFD");
  const styles = item["styles"] as Loose | undefined;
  const plain = (value: string): Loose => ({ type: "text", text: value });
  if (!styles || Object.keys(styles).length === 0) return [plain(text)];
  if (styles["code"] === true) return [{ type: "text", text, styles }];
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text) as RegExpExecArray;
  const [, lead = "", core = "", trail = ""] = match;
  if (core === "") return [plain(text)];
  return [...(lead ? [plain(lead)] : []), { type: "text", text: core, styles }, ...(trail ? [plain(trail)] : [])];
}

function cleanInline(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  const out: Loose[] = [];
  const push = (run: Loose) => {
    const last = out[out.length - 1];
    if (last && last["type"] === "text" && run["type"] === "text" && sameStyles(last, run)) last["text"] = String(last["text"]) + String(run["text"]);
    else out.push(run);
  };
  for (const item of content as Loose[]) {
    if (item["type"] === "link") push({ ...item, content: cleanInline(item["content"]) });
    else if (item["type"] === "math" && item["content"] === "") continue;
    else if (item["type"] !== "text") push(item);
    else {
      const styles = Object.fromEntries(Object.entries((item["styles"] ?? {}) as Loose).filter(([key]) => !DROPPED_STYLES.has(key)));
      for (const run of splitRun({ ...item, styles })) if (run["text"] !== "") push(run);
    }
  }
  return out;
}

function cleanTable(content: Loose): Loose {
  const rows = (content["rows"] as { cells: Loose[] }[]).map((row) => ({
    cells: row.cells.map((cell) => {
      const props = Object.fromEntries(Object.entries((cell["props"] ?? {}) as Loose).filter(([key]) => !DROPPED_PROPS.has(key)));
      return { type: "tableCell", content: cleanInline(cell["content"]), ...(Object.keys(props).length > 0 ? { props } : {}) };
    }),
  }));
  return { type: "tableContent", rows };
}

const isAsset = (block: BlockOut): boolean => String(block.props?.["url"] ?? "").startsWith("asset:");
const isStored = (block: BlockOut): boolean => isAsset(block) || String(block.props?.["url"] ?? "").startsWith("import:");

/** The blocks without what Markdown loses. A block that is not a list item has its children as following blocks. Empty paragraphs and stored images go. An image with no bytes stays as its italic caption. */
export function normalise(blocks: readonly BlockOut[]): unknown[] {
  const out: unknown[] = [];
  for (const block of blocks) {
    if (block.type === "image" && isStored(block)) continue;
    if (block.type === "image") {
      const label = [block.props?.["caption"], block.props?.["name"], "image"].map((value) => String(value ?? "").replace(/\s+/g, " ").trim()).find(Boolean);
      out.push({ type: "paragraph", content: [{ type: "text", text: label, styles: { italic: true } }] });
      continue;
    }
    const props = Object.fromEntries(Object.entries(block.props ?? {}).filter(([key]) => !DROPPED_PROPS.has(key)));
    const type = block.type === "toggleListItem" ? "bulletListItem" : block.type;
    const kids = normalise(block.children ?? []);
    const content = block.type === "table" ? cleanTable(block.content as unknown as Loose) : cleanInline(block.content);
    const empty = type === "paragraph" && (!Array.isArray(content) || content.length === 0) && kids.length === 0;
    if (empty) continue;
    const item: Loose = { type, ...(Object.keys(props).length > 0 ? { props } : {}), ...(content === undefined ? {} : { content }) };
    if (LISTS.has(block.type)) {
      if (kids.length > 0) item["children"] = kids;
      out.push(item);
    } else {
      out.push(item, ...kids);
    }
  }
  return out;
}

export const canonical = (blocks: unknown): BlockOut[] => canonicalBlocks(blocks, { strict: false });

/** The image blocks that the import must read back: the count of images with an `asset:` address. */
export const resolvableImages = (blocks: readonly BlockOut[]): number =>
  blocks.reduce((total, block) => total + (block.type === "image" && isAsset(block) ? 1 : 0) + resolvableImages(block.children ?? []), 0);

/** The image blocks that the import wrote, with an `import:` address. */
export const importedImageBlocks = (blocks: readonly BlockOut[]): number =>
  blocks.reduce((total, block) => total + (block.type === "image" && String(block.props?.["url"] ?? "").startsWith("import:") ? 1 : 0) + importedImageBlocks(block.children ?? []), 0);
