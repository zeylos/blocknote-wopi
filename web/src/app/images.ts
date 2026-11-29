import type { BlockNoteEditor, BlockSchema, InlineContentSchema, StyleSchema } from "@blocknote/core";
import { ImageUploadError, MISSING_IMAGE, assetIdOf, sniffImageType, type AssetClient, type ImageNotice } from "./assets";
import type { LooseBlock } from "./paste";
import { headOf, isVideoType, sniffMediaType, type UploadKind } from "./sniff";
import { PASTE_LIMITS, PasteLimitError } from "./pasteLimits";

type Editor = BlockNoteEditor<BlockSchema, InlineContentSchema, StyleSchema>;

const NAME_MAX = 255;

/** A name that the profile accepts: no lone surrogate, at most 255 characters. */
export function safeName(name: string): string {
  const clean = name.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "");
  return [...clean].slice(0, NAME_MAX).join("");
}

const noticeOf = (error: unknown): [ImageNotice, string | undefined] => (error instanceof ImageUploadError ? [error.notice, error.detail] : ["failed", undefined]);

const KIND_OF_BLOCK: Readonly<Record<string, UploadKind>> = { image: "image", video: "media", audio: "media", file: "file" };

/**
 * Removes the empty file block that BlockNote inserted for an upload that failed. A block that holds an address stays. When the
 * block is the only block of the document, it becomes an empty paragraph, because a document cannot have no block.
 */
function removePlaceholder(editor: Editor | undefined, blockId: string | undefined): void {
  if (!editor || !blockId) return;
  try {
    const block = editor.getBlock(blockId) as { type: string; props: { url?: string } } | undefined;
    if (!block || KIND_OF_BLOCK[block.type] === undefined || (block.props.url ?? "") !== "") return;
    if (editor.document.length === 1) editor.updateBlock(blockId, { type: "paragraph", props: {} } as never);
    else editor.removeBlocks([blockId]);
  } catch (error) {
    console.error("image upload:", error);
  }
}

/**
 * The `uploadFile` option of the editor. The type of the block decides the kind of the upload. A success gives the props of the block. A failure removes the empty block,
 * tells the user, and throws, so BlockNote keeps its own error text in the file panel.
 */
export function createUploadFile(assets: AssetClient, getEditor: () => Editor | undefined, notify: (notice: ImageNotice, detail?: string) => void) {
  return async (file: File, blockId?: string): Promise<{ props: { url: string; name: string } }> => {
    try {
      const type = blockId ? (getEditor()?.getBlock(blockId) as { type?: string } | undefined)?.type : undefined;
      const asset = await assets.upload(file, KIND_OF_BLOCK[type ?? ""] ?? "image");
      return { props: { url: `asset:${asset.id}`, name: safeName(asset.name) } };
    } catch (error) {
      notify(...noticeOf(error));
      removePlaceholder(getEditor(), blockId);
      throw error;
    }
  };
}

/**
 * A capture handler for a drop on the editor. BlockNote picks the block type `file` for a dropped file that is not an image, and
 * the schema has no such block. The handler stops the whole drop when one file has no image type, and it tells the user.
 * It returns true when it stopped the drop.
 */
export function refuseFileDrop(event: { dataTransfer: DataTransfer | null; preventDefault(): void; stopPropagation(): void }, notify: (notice: ImageNotice) => void): boolean {
  const data = event.dataTransfer;
  if (!data || ![...data.types].includes("Files")) return false;
  const files = [...data.items].filter((item) => item.kind === "file");
  if (files.every((item) => item.type.startsWith("image/"))) return false;
  event.preventDefault();
  event.stopPropagation();
  notify("image-type");
  return true;
}

const ADDRESS = /^\s*blob:/i;
const OPENING = /^\s*(?:blob|asset):/i;

/**
 * The HTML of a copy with the `blob:` addresses made by this page replaced by `asset:<id>`. Such an address means nothing in
 * another document, and any other `blob:` or SVG `data:` value is removed. A link never holds a `blob:` or an `asset:` address:
 * a click on it would open an address that means nothing to the browser.
 */
export function cleanCopiedHtml(html: string, assets: Pick<AssetClient, "idOfAddress">): string {
  if (!/blob:|asset:|data:image\/svg\+xml/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const element of doc.body.querySelectorAll("*")) {
    for (const attribute of [...element.attributes]) {
      if (/^(?:xlink:)?href$/i.test(attribute.name) && OPENING.test(attribute.value)) {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (!/blob:|data:image\/svg\+xml/i.test(attribute.value)) continue;
      const id = ADDRESS.test(attribute.value) ? assets.idOfAddress(attribute.value.trim()) : null;
      if (id !== null && attribute.name === "src") element.setAttribute("src", `asset:${id}`);
      else element.removeAttribute(attribute.name);
    }
  }
  return doc.body.innerHTML;
}

/** Rewrites the HTML types of the clipboard data of a copy or a cut. */
export function cleanCopyData(data: DataTransfer | null, assets: Pick<AssetClient, "idOfAddress">): void {
  if (!data) return;
  for (const type of ["blocknote/html", "text/html"]) {
    const html = data.getData(type);
    if (!html) continue;
    const clean = cleanCopiedHtml(html, assets);
    if (clean !== html) data.setData(type, clean);
  }
}

const DATA_URL = /^data:(image\/[a-z0-9.+-]+)?(;[^,]*)?,/i;

/** The bytes of an image `data:` address, or null. The size check comes before the decode. */
export function bytesOfDataUrl(url: string, maxBytes: number): Uint8Array | null {
  const head = DATA_URL.exec(url);
  if (!head || !/;base64$/i.test(head[2] ?? "")) return null;
  const body = url.slice(head[0].length);
  if (body.length > Math.ceil((maxBytes * 4) / 3) + 4) return null;
  try {
    const text = atob(body.replace(/\s+/g, ""));
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    return bytes.length <= maxBytes ? bytes : null;
  } catch {
    return null;
  }
}

export interface ResolvedImages {
  blocks: LooseBlock[];
  /** True when an image or another medium did not go in. */
  dropped: boolean;
  /** True when a dropped image was an SVG. */
  svg: boolean;
  /** True when a dropped image had an `http` or `https` address. */
  remote: boolean;
}

/** The most images that one paste can upload. */
export const MAX_PASTED_IMAGES = 20;

async function resolveUrl(url: unknown, assets: AssetClient | undefined, notes: { uploads: number; svg: boolean }): Promise<string | null> {
  if (!assets || typeof url !== "string" || url === "") return null;
  const id = assetIdOf(url);
  if (id !== null) return (await assets.has(id)) ? url : null;
  if (!url.startsWith("data:")) return null;
  if (/^data:image\/svg\+xml[;,]/i.test(url)) {
    notes.svg = true;
    return null;
  }
  const bytes = notes.uploads >= MAX_PASTED_IMAGES ? null : bytesOfDataUrl(url, assets.maxBytes);
  const type = bytes ? sniffImageType(bytes) : null;
  if (!bytes || type === null) return null;
  if (type === "image/svg+xml") {
    notes.svg = true;
    return null;
  }
  notes.uploads++;
  try {
    return `asset:${(await assets.upload(new Blob([bytes as BlobPart]))).id}`;
  } catch {
    return null;
  }
}

/** The block types that hold an asset address. */
const ASSET_BLOCKS: ReadonlySet<string> = new Set(["image", "video", "audio", "file"]);

async function resolveHeld(url: unknown, assets: AssetClient | undefined): Promise<string | null> {
  const id = assetIdOf(url);
  return assets && id !== null && (await assets.has(id)) ? (url as string) : null;
}

/**
 * Decides the address of each image, video, audio, and file block. An `asset:<id>` of this file stays when the server holds it.
 * An image `data:` address of the five types becomes an upload. Every other address is dropped with its block. A video, audio,
 * or file block that the server does not hold is a block of another file, and it counts as remote. Text and children never go.
 */
export async function resolveImageBlocks(blocks: readonly LooseBlock[], assets: AssetClient | undefined): Promise<ResolvedImages> {
  const notes = { uploads: 0, svg: false };
  let dropped = false;
  let remote = false;
  const walk = async (list: readonly LooseBlock[], depth: number): Promise<LooseBlock[]> => {
    if (depth > PASTE_LIMITS.maxStructureDepth) throw new PasteLimitError("The blocks are nested too deep.");
    const out: LooseBlock[] = [];
    for (const block of list) {
      const children = block.children && block.children.length > 0 ? await walk(block.children, depth + 1) : [];
      if (!ASSET_BLOCKS.has(block.type)) {
        out.push({ ...block, children });
        continue;
      }
      const url = block.type === "image" ? await resolveUrl(block.props?.["url"], assets, notes) : await resolveHeld(block.props?.["url"], assets);
      if (url === null) {
        dropped = true;
        const address = block.props?.["url"];
        if ((typeof address === "string" && /^https?:/i.test(address)) || block.type !== "image") remote = true;
        const caption = block.props?.["caption"];
        if (typeof caption === "string" && caption !== "") out.push({ type: "paragraph", content: [{ type: "text", text: caption, styles: {} }], children: [] });
        out.push(...children);
      } else out.push({ ...block, props: { ...block.props, url }, children });
    }
    return out;
  };
  return { blocks: await walk(blocks, 0), dropped, svg: notes.svg, remote };
}

/** True when some block of the tree is an image, a video, an audio file, or a file. */
export function hasImageBlock(blocks: readonly LooseBlock[], depth = 0): boolean {
  if (depth > PASTE_LIMITS.maxStructureDepth) throw new PasteLimitError("The blocks are nested too deep.");
  return blocks.some((block) => ASSET_BLOCKS.has(block.type) || hasImageBlock(block.children ?? [], depth + 1));
}

/**
 * Pastes image files. Each file gets an image block that holds the name, and the upload then sets its address. The checks of the
 * size and of the first bytes come before the block, so a bad file leaves nothing in the document.
 */
export async function pasteImageFiles(editor: Editor, files: readonly File[], assets: AssetClient, notify: (notice: ImageNotice, detail?: string) => void): Promise<void> {
  const images = files.filter((file) => file.type.startsWith("image/"));
  if (images.length !== files.length) notify("image-type");
  for (const file of images.slice(0, MAX_PASTED_IMAGES)) {
    try {
      await assets.check(file);
    } catch (error) {
      notify(...noticeOf(error));
      continue;
    }
    const name = safeName(file.name);
    const current = editor.getTextCursorPosition().block as { content?: unknown };
    const empty = Array.isArray(current.content) && current.content.length === 0;
    const placeholder = { type: "image", props: { name } } as never;
    const id = empty ? editor.updateBlock(current as never, placeholder).id : editor.insertBlocks([placeholder], current as never, "after")[0]!.id;
    try {
      const result = await (editor as unknown as { uploadFile(file: File, id: string): Promise<{ props: object }> }).uploadFile(file, id);
      if (editor.getBlock(id)) editor.updateBlock(id, result as never);
    } catch {
      // The upload function removed the block and told the user.
    }
  }
  if (images.length > MAX_PASTED_IMAGES) notify("dropped");
}

/** The bytes that a file store holds when the page has no answer of the server and no launch value. */
const DEFAULT_BUDGET = 100 * 1024 * 1024;

type FileBlock = "image" | "video" | "audio" | "file";

interface Planned {
  file: File;
  block: FileBlock;
  name: string;
}

/** Decides the block type of a file from its first bytes, and runs the checks that need no request. The type of the browser never counts. */
async function planFile(file: File, assets: AssetClient): Promise<Planned> {
  const head = await headOf(file);
  if (sniffImageType(head) !== null) {
    await assets.check(file);
    return { file, block: "image", name: safeName(file.name) };
  }
  const type = sniffMediaType(head);
  const block: FileBlock = type === null ? "file" : isVideoType(type) ? "video" : "audio";
  await assets.checkLarge(file, block === "file" ? "file" : "media");
  return { file, block, name: safeName(file.name) };
}

/** The blocks that the pastes in progress of an editor still have to insert. The count check of the next paste adds them to the document. */
const reserved = new WeakMap<object, Set<LooseBlock>>();

async function planAll(files: readonly File[], assets: AssetClient, notify: (notice: ImageNotice, detail?: string) => void): Promise<Planned[]> {
  const planned: Planned[] = [];
  for (const file of files.slice(0, MAX_PASTED_IMAGES)) {
    try {
      planned.push(await planFile(file, assets));
    } catch (error) {
      notify(...noticeOf(error));
    }
  }
  return planned;
}

const fitsBudget = (planned: readonly Planned[], assets: AssetClient): boolean => {
  const total = planned.reduce((sum, item) => sum + (assets.keeps(item.file) ? 0 : item.file.size), 0);
  return total <= (assets.budget ?? DEFAULT_BUDGET) - (assets.used ?? 0);
};

/** Inserts the placeholder block of a file, and gives its id. It throws when the editor refuses the block. */
function placeBlock(editor: Editor, { block, name }: Planned, after: { id: string }, before: { id: string } | undefined, replace: boolean): string {
  // A block that a failed upload or another user removed cannot be an anchor: the file goes after the cursor block then.
  const target = editor.getBlock(after.id) ? after : before && editor.getBlock(before.id) ? before : (editor.getTextCursorPosition().block as { id: string });
  const placeholder = { type: block, props: { name } } as never;
  return replace && target === after ? editor.updateBlock(target as never, placeholder).id : editor.insertBlocks([placeholder], target as never, "after")[0]!.id;
}

/** Uploads the file into its block. It gives true when the block stayed in the document. */
async function uploadPlaced(editor: Editor, file: File, id: string): Promise<boolean> {
  try {
    const result = await (editor as unknown as { uploadFile(file: File, id: string): Promise<{ props: object }> }).uploadFile(file, id);
    if (!editor.getBlock(id)) return false;
    editor.updateBlock(id, result as never);
    return true;
  } catch {
    // The upload function removed the block and told the user. The next file goes after the last block that stayed.
    return false;
  }
}

/**
 * Puts each file of a paste or a drop in the document as a block: an image, a video, an audio file, or a file, by the first bytes. The
 * checks of the size and of the type, and the check of the sum against the room of the store, come before the first block and the first
 * upload, so a refused paste leaves nothing in the document. The first 20 files go in, in order, after the cursor block.
 */
export async function pasteFiles(
  editor: Editor,
  files: readonly File[],
  assets: AssetClient,
  notify: (notice: ImageNotice, detail?: string) => void,
  accept?: (blocks: LooseBlock[]) => boolean,
): Promise<void> {
  const planned = await planAll(files, assets, notify);
  const mine = planned.map(({ block }): LooseBlock => ({ type: block, props: {}, children: [] }));
  const held = reserved.get(editor) ?? new Set<LooseBlock>();
  reserved.set(editor, held);
  if (planned.length > 0 && accept && !accept([...held, ...mine])) return;
  if (!fitsBudget(planned, assets)) {
    notify("file-too-large");
    return;
  }
  const cursor = editor.getTextCursorPosition().block as { id: string; type: string; content?: unknown };
  let after: { id: string } = cursor;
  let replace = cursor.type === "paragraph" && Array.isArray(cursor.content) && cursor.content.length === 0;
  // The block before an empty paragraph that a file replaces: the anchor of the next file when the first upload fails and removes the paragraph.
  const before = replace ? (editor.getPrevBlock(cursor as never) as { id: string } | undefined) : undefined;
  for (const reservation of mine) held.add(reservation);
  try {
    for (const [index, item] of planned.entries()) {
      let id: string;
      try {
        id = placeBlock(editor, item, after, before, replace);
      } catch (error) {
        console.error("file paste:", error);
        notify("failed");
        held.delete(mine[index]!);
        continue;
      }
      replace = false;
      held.delete(mine[index]!);
      if (await uploadPlaced(editor, item.file, id)) after = { id };
    }
  } finally {
    for (const reservation of mine) held.delete(reservation);
  }
  if (files.length > MAX_PASTED_IMAGES) notify("dropped");
}

/**
 * The capture handler for a drop on the editor of a profile with media blocks. It takes each drop that holds files, so BlockNote
 * never makes a block of its own (it has no kind, no count limit, and no check of the room). The files go in at the drop place.
 * It returns true when it took the drop.
 */
export function takeFileDrop(
  event: { dataTransfer: DataTransfer | null; clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
  editor: Editor,
  assets: AssetClient | undefined,
  notify: (notice: ImageNotice, detail?: string) => void,
  moveCursor: (editor: Editor, x: number, y: number) => void,
  accept?: (blocks: LooseBlock[]) => boolean,
): boolean {
  const data = event.dataTransfer;
  if (!data || ![...data.types].includes("Files")) return false;
  event.preventDefault();
  event.stopPropagation();
  const files = [...data.files];
  if (files.length === 0) return true;
  if (!assets) {
    notify("failed");
    return true;
  }
  moveCursor(editor, event.clientX, event.clientY);
  pasteFiles(editor, files, assets, notify, accept).catch((error: unknown) => {
    console.error("drop:", error);
    notify("failed");
  });
  return true;
}

/**
 * Draws each image block of the editor that holds `asset:<id>` and shows the missing image. BlockNote resolves an address one time
 * when it draws the block, so a server that holds the asset again needs a new resolve.
 */
export function redrawImages(editor: Editor, id: string, resolve: (url: string) => Promise<string>): void {
  const root = editor.domElement;
  if (!root) return;
  const pictures = new Map<string, Element>();
  for (const element of root.querySelectorAll("[data-id]")) pictures.set(element.getAttribute("data-id") ?? "", element);
  const walk = (blocks: readonly { id: string; type: string; props?: { url?: unknown }; children?: readonly never[] }[], depth: number): void => {
    if (depth > PASTE_LIMITS.maxStructureDepth) return;
    for (const block of blocks) {
      const url = block.props?.url;
      const picture = block.type === "image" && assetIdOf(url) === id ? pictures.get(block.id)?.querySelector("img") : null;
      if (picture && picture.getAttribute("src") === MISSING_IMAGE) {
        void resolve(url as string).then((address) => {
          if (address !== MISSING_IMAGE) picture.src = address;
        });
      }
      walk((block.children ?? []) as never, depth + 1);
    }
  };
  walk(editor.document as never, 0);
}
