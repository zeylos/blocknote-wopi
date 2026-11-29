import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYDoc, yDocToBlocks } from "@blocknote/core/yjs";
import * as Y from "yjs";
import { markdownProfile } from "../../../src/profiles/markdown";
import type { ProfileBlock, ProfileMeta } from "../../../src/profiles";
import { installDomPolyfills } from "./dom";

installDomPolyfills();

export const profile = markdownProfile;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

export type Schema = typeof profile.schema;
let headlessEditor: BlockNoteEditor | undefined;
export const headless = (): BlockNoteEditor => (headlessEditor ??= BlockNoteEditor.create({ schema: profile.schema }) as unknown as BlockNoteEditor);

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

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

export function open(markdown: string): Opened {
  const result = profile.parse(encoder.encode(markdown));
  if (!result.ok) throw new Error(`parse failed: ${result.error.code}: ${result.error.message}`);
  return { blocks: viaYjs(result.blocks), meta: result.meta };
}

export const save = (blocks: readonly ProfileBlock[], meta: ProfileMeta): string => decoder.decode(profile.serialise(blocks, meta));

/** File to blocks to Yjs to blocks to file. */
export function roundtrip(markdown: string): string {
  const { blocks, meta } = open(markdown);
  return save(blocks, meta);
}
