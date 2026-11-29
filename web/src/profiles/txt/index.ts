import { checkTxt } from "./check";
import { txtFeatures } from "./features";
import { LIMITS } from "./limits";
import { parse } from "./parse";
import { serialise } from "./serialise";
import { txtSchema } from "./schema";
import type { AnyBlockNoteSchema, Profile } from "../types";

export const txtProfile: Profile = {
  id: "txt",
  extensions: [".txt"],
  editor: "txt",
  schemaVersion: 1,
  maxBytes: LIMITS.maxBytes,
  schema: txtSchema as unknown as AnyBlockNoteSchema,
  features: txtFeatures,
  paste: "plain",
  limits: { maxBlocks: LIMITS.maxBlocks, maxNodes: 2 * LIMITS.maxBlocks, maxInlineNodes: 4_000, maxNesting: 0, maxTableCells: 0 },
  parse,
  serialise,
  check: checkTxt,
};
