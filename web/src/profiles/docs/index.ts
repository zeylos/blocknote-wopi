import { checkDocs } from "./check";
import { docsFeatures } from "./features";
import { LIMITS } from "./limits";
import { parse } from "./parse";
import { serialise } from "./serialise";
import { FORMAT_VERSION, SCHEMA_VERSION } from "./shape";
import type { AnyBlockNoteSchema, Profile, ProfileExtras } from "../types";

interface Loaded {
  schema: AnyBlockNoteSchema;
  extras: ProfileExtras;
}

let loaded: Loaded | undefined;
let loading: Promise<void> | undefined;

// The schema holds KaTeX and Mermaid. A dynamic import makes them separate files that only a `.docs` page fetches.
function load(): Promise<void> {
  loading ??= import("./schema").then((module) => {
    loaded = { schema: module.docsSchema, extras: { slashItems: module.docsSlashItems, dictionary: module.docsDictionary } };
  });
  return loading;
}

export const docsProfile: Profile = {
  id: "docs",
  extensions: [".docs"],
  editor: "docs",
  schemaVersion: SCHEMA_VERSION,
  maxBytes: LIMITS.maxBytes,
  get schema(): AnyBlockNoteSchema {
    if (!loaded) throw new Error("The schema of the docs profile is not loaded. Call load() first.");
    return loaded.schema;
  },
  get extras(): ProfileExtras | undefined {
    return loaded?.extras;
  },
  load,
  features: docsFeatures,
  paste: "rich",
  limits: {
    maxBlocks: LIMITS.maxBlocks,
    maxNodes: LIMITS.maxNodes,
    maxInlineNodes: LIMITS.maxInlineNodes,
    maxNesting: LIMITS.maxNesting,
    maxTableCells: LIMITS.maxTableCells,
    maxFormulaChars: LIMITS.maxFormulaChars,
    maxMathBlockChars: LIMITS.maxMathBlockChars,
    maxFormulaDepth: LIMITS.maxFormulaDepth,
    maxFormulasInBlock: LIMITS.maxFormulasInBlock,
    maxFormulas: LIMITS.maxFormulas,
    maxMathBlocks: LIMITS.maxMathBlocks,
    maxDiagramChars: LIMITS.maxDiagramChars,
    maxDiagramLines: LIMITS.maxDiagramLines,
    maxDiagrams: LIMITS.maxDiagrams,
    maxMediaBlocks: LIMITS.maxMediaBlocks,
  },
  parse,
  serialise,
  check: checkDocs,
};

export { FORMAT_VERSION };
