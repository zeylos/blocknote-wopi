import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc, yDocToBlocks } from "@blocknote/core/yjs";
import * as Y from "yjs";
import { txtProfile } from "../../../src/profiles/txt";
import type { ProfileBlock, ProfileMeta } from "../../../src/profiles";
import { installDomPolyfills } from "./dom";

installDomPolyfills();

export const profile = txtProfile;
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

let headlessEditor: BlockNoteEditor | undefined;
export const headless = (): BlockNoteEditor => (headlessEditor ??= BlockNoteEditor.create({ schema: profile.schema }) as unknown as BlockNoteEditor);

export const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const bytesOf = (text: string): Uint8Array => encoder.encode(text);
export const textOf = (bytes: Uint8Array): string => decoder.decode(bytes);

/** Blocks through a Yjs document and back, as the product stores them. */
export function viaYjs(blocks: readonly ProfileBlock[]): ProfileBlock[] {
  const editor = headless();
  const sent = Y.encodeStateAsUpdate(blocksToYDoc(editor, blocks as never));
  const received = new Y.Doc();
  Y.applyUpdate(received, sent);
  return plain(yDocToBlocks(editor, received)) as unknown as ProfileBlock[];
}

export interface Opened {
  blocks: ProfileBlock[];
  meta: ProfileMeta;
}

export function open(text: string | Uint8Array): Opened {
  const result = profile.parse(typeof text === "string" ? encoder.encode(text) : text);
  if (!result.ok) throw new Error(`parse failed: ${result.error.code}: ${result.error.message}`);
  return { blocks: viaYjs(result.blocks.length > 0 ? result.blocks : [{ type: "paragraph" } as ProfileBlock]), meta: result.meta };
}

export const save = (blocks: readonly ProfileBlock[], meta: ProfileMeta): string => textOf(profile.serialise(blocks, meta));

/** File to blocks to Yjs to blocks to file. */
export function roundtrip(text: string | Uint8Array): string {
  const { blocks, meta } = open(text);
  return save(blocks, meta);
}

/** File to blocks to file, with no editor. */
export function direct(bytes: Uint8Array): Uint8Array {
  const result = profile.parse(bytes);
  if (!result.ok) throw new Error(result.error.message);
  return profile.serialise(result.blocks, result.meta);
}
