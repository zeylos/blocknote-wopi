import { checkMarkdown } from "./check";
import { markdownFeatures } from "./features";
import { LIMITS } from "./limits";
import { parse } from "./parse";
import { serialise } from "./serialise";
import { markdownSchema } from "./schema";
import type { AnyBlockNoteSchema, Profile } from "../types";

export const markdownProfile: Profile = {
  id: "md",
  extensions: [".md"],
  editor: "md",
  schemaVersion: 1,
  maxBytes: LIMITS.maxBytes,
  schema: markdownSchema as unknown as AnyBlockNoteSchema,
  features: markdownFeatures,
  paste: "markdown",
  limits: {
    maxBlocks: LIMITS.maxBlocks,
    maxNodes: LIMITS.maxNodes,
    maxInlineNodes: LIMITS.maxInlineNodes,
    maxNesting: LIMITS.maxNesting,
    maxTableCells: LIMITS.maxTableCells,
  },
  parse,
  serialise,
  check: checkMarkdown,
};
