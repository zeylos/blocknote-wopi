import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYXmlFragment, yXmlFragmentToBlocks } from "@blocknote/core/yjs";
import type * as Y from "yjs";
import { validCheckResult } from "../profiles";
import { profileEditorOptions } from "./editorOptions";
import type { CheckResult, ParseResult, Profile, ProfileBlock, ProfileMeta } from "../profiles";

/** Name of the Y.XmlFragment that holds the blocks. */
export const FRAGMENT_NAME = "blocknote";
/** Name of the Y.Map that holds the `meta` record of the profile and the keys that start with `$`. */
export const META_NAME = "meta";
/** Key of the refusal mark in the meta map. It holds the `ParseErrorCode`. No profile uses this key. */
export const REFUSED_KEY = "$refused";

/** Key of the check result in the meta map: a JSON text of a `CheckResult`. The seeder writes it only for a file with a change. */
export const CHECK_KEY = "$check";
/** Key of the choice "Edit anyway" in the meta map: a JSON text of an `Acceptance`. A writer sets it. */
export const ACCEPTED_KEY = "$accepted";

// The id that BlockNote gives to the first block of an empty collaborative document.
const INITIAL_BLOCK_ID = "initialBlockId";

const headless = new WeakMap<Profile, BlockNoteEditor>();

function headlessEditor(profile: Profile): BlockNoteEditor {
  let editor = headless.get(profile);
  if (!editor) {
    editor = BlockNoteEditor.create(profileEditorOptions(profile) as never) as unknown as BlockNoteEditor;
    headless.set(profile, editor);
  }
  return editor;
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Writes the result of `profile.parse` into a fresh document. A refused file gets the mark and no blocks. */
export function seedDocument(profile: Profile, doc: Y.Doc, result: ParseResult): void {
  const meta = doc.getMap<string>(META_NAME);
  doc.transact(() => {
    if (!result.ok) {
      meta.set(REFUSED_KEY, result.error.code);
      return;
    }
    const blocks = result.blocks.length > 0 ? result.blocks : [{ type: "paragraph", id: INITIAL_BLOCK_ID } as ProfileBlock];
    blocksToYXmlFragment(headlessEditor(profile), blocks as never, doc.getXmlFragment(FRAGMENT_NAME));
    for (const [key, value] of Object.entries(result.meta)) meta.set(key, value);
    if (result.check && result.check.class !== "none") meta.set(CHECK_KEY, JSON.stringify(result.check));
  });
}

export interface Acceptance {
  id: string;
  name: string;
}

/**
 * The check result that the seeder stored, or null for a file with no change. A value that the page cannot read counts as
 * "unchecked", so that the document stays read-only.
 */
export function checkOf(doc: Y.Doc): CheckResult | null {
  const raw = doc.getMap<string>(META_NAME).get(CHECK_KEY);
  if (raw === undefined) return null;
  try {
    // Any writer can store any JSON here, so only a complete and known shape is accepted.
    const value = validCheckResult(JSON.parse(raw));
    if (value) return value;
  } catch {
    // The same answer as for a wrong shape.
  }
  return { class: "unchecked", reason: "failed" };
}

export function acceptanceOf(doc: Y.Doc): Acceptance | null {
  const raw = doc.getMap<string>(META_NAME).get(ACCEPTED_KEY);
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(raw) as Partial<Acceptance>;
    return { id: String(value.id ?? ""), name: String(value.name ?? "") };
  } catch {
    return { id: "", name: "" };
  }
}

/** True while the check forbids the edit: a risky or unchecked file that no writer has accepted. */
export function isLocked(doc: Y.Doc): boolean {
  const check = checkOf(doc);
  return (check?.class === "risky" || check?.class === "unchecked") && acceptanceOf(doc) === null;
}

/** The code of the refusal mark, or null for a document that the profile opened. */
export function refusalOf(doc: Y.Doc): string | null {
  return doc.getMap<string>(META_NAME).get(REFUSED_KEY) ?? null;
}

export function metaOf(doc: Y.Doc): ProfileMeta {
  const out: Record<string, string> = {};
  for (const [key, value] of doc.getMap<string>(META_NAME).entries()) if (!key.startsWith("$")) out[key] = value;
  return out;
}

export function blocksOf(profile: Profile, doc: Y.Doc): ProfileBlock[] {
  const fragment = doc.getXmlFragment(FRAGMENT_NAME);
  if (fragment.length === 0) return [];
  return plain(yXmlFragmentToBlocks(headlessEditor(profile), fragment)) as unknown as ProfileBlock[];
}

/**
 * The file bytes of the shared document, from the Yjs data and not from the live editor.
 * It returns null for a refused document and for a locked one: nothing must be written then.
 */
export function serialiseDocument(profile: Profile, doc: Y.Doc): Uint8Array | null {
  return serialiseWithBlocks(profile, doc)?.bytes ?? null;
}

/** Like `serialiseDocument`, and it also gives the blocks that it serialised. */
export function serialiseWithBlocks(profile: Profile, doc: Y.Doc): { bytes: Uint8Array; blocks: ProfileBlock[] } | null {
  if (refusalOf(doc) !== null || isLocked(doc)) return null;
  const blocks = blocksOf(profile, doc);
  return { bytes: profile.serialise(blocks, metaOf(doc)), blocks };
}
