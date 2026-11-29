import { docsProfile } from "../../../src/profiles/docs";
import type { ProfileBlock } from "../../../src/profiles";

await docsProfile.load?.();

export const profile = docsProfile;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const bytesOf = (text: string): Uint8Array => encoder.encode(text);
export const textOf = (bytes: Uint8Array): string => decoder.decode(bytes);

/** The text of a `document.json` for the given blocks. */
export const documentText = (blocks: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({ format: 1, schema: 1, ...extra, blocks });

export function parsed(text: string | Uint8Array): { blocks: ProfileBlock[] } {
  const result = profile.parse(typeof text === "string" ? bytesOf(text) : text);
  if (!result.ok) throw new Error(`refused: ${result.error.code}: ${result.error.message}`);
  return { blocks: result.blocks };
}

export function refusal(text: string | Uint8Array): { code: string; message: string } | null {
  const result = profile.parse(typeof text === "string" ? bytesOf(text) : text);
  return result.ok ? null : result.error;
}

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { blocksOf, seedDocument } from "../../../src/app/model";

export const FEATURES_DIR = join(import.meta.dirname, "..", "..", "corpus", "docs-features");

export interface FeatureFile {
  name: string;
  bytes: Uint8Array;
}

export const featureFiles = (): FeatureFile[] =>
  readdirSync(FEATURES_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ name, bytes: new Uint8Array(readFileSync(join(FEATURES_DIR, name))) }));

/** The blocks through a Yjs document, as the product stores them: seed, then read. */
export function viaYjs(blocks: ProfileBlock[]): ProfileBlock[] {
  const doc = new Y.Doc();
  seedDocument(profile, doc, { ok: true, blocks, meta: {} });
  const received = new Y.Doc();
  Y.applyUpdate(received, Y.encodeStateAsUpdate(doc));
  return blocksOf(profile, received);
}
