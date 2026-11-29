import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface CorpusFile {
  name: string;
  text: string;
}

const FEATURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "corpus", "features");

function readDir(dir: string): CorpusFile[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
}

export const readFeatureCorpus = (): CorpusFile[] => readDir(FEATURES_DIR);

export const realCorpusHint = "Set BN_CORPUS_DIR to the foreign corpus directory to run the foreign-corpus tests.";

/** Returns null when `BN_CORPUS_DIR` is absent, missing, or holds no Markdown file. */
export function readRealCorpus(): CorpusFile[] | null {
  const dir = process.env["BN_CORPUS_DIR"];
  if (!dir || !existsSync(dir)) return null;
  const files = readDir(dir);
  return files.length ? files : null;
}
