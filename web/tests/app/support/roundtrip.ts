import * as Y from "yjs";
import { blocksOf, seedDocument, serialiseDocument } from "../../../src/app/model";
import type { Profile, ProfileBlock } from "../../../src/profiles";

// The codec derives the blank-line hints of a list from the file, so a pasted list gets them only after the round trip.
const IGNORED_KEYS = new Set(["id", "spread", "loose", "sameNumber"]);

function withoutIds(blocks: unknown): unknown {
  return JSON.parse(JSON.stringify(blocks), (key, value: unknown) => (IGNORED_KEYS.has(key) ? undefined : value));
}

/** The blocks of a document, and the blocks after the file round trip: serialise, then parse. */
export function roundTrip(profile: Profile, doc: Y.Doc): { before: unknown; after: unknown; text: string } {
  const bytes = serialiseDocument(profile, doc);
  if (bytes === null) throw new Error("The document does not serialise.");
  const parsed = profile.parse(bytes);
  if (!parsed.ok) throw new Error(`The saved file does not parse: ${parsed.error.message}`);
  const again = new Y.Doc();
  seedDocument(profile, again, parsed);
  return { before: withoutIds(blocksOf(profile, doc) as ProfileBlock[]), after: withoutIds(blocksOf(profile, again)), text: new TextDecoder().decode(bytes) };
}
