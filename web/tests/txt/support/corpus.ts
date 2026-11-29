import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface CorpusFile {
  name: string;
  bytes: Uint8Array;
}

const CORPUS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "corpus");

function readDir(dir: string): CorpusFile[] {
  return readdirSync(dir)
    .sort()
    .map((name) => ({ name, bytes: new Uint8Array(readFileSync(join(dir, name))) }));
}

export const readFeatureCorpus = (): CorpusFile[] => readDir(join(CORPUS, "txt-features"));

export const realCorpusHint = "Run node scripts/fetch-txt-corpus.mjs, or set BN_TXT_CORPUS_DIR, to run the foreign text corpus tests.";

/** Returns null when the folder is absent or empty. `BN_TXT_CORPUS_DIR` overrides the default `tests/corpus/txt-real`. */
export function readRealCorpus(): CorpusFile[] | null {
  const dir = process.env["BN_TXT_CORPUS_DIR"] ?? join(CORPUS, "txt-real");
  if (!existsSync(dir)) return null;
  const files = readDir(dir);
  return files.length > 0 ? files : null;
}
