import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const corpus = join(root, "tests", "corpus");
const usage = `Usage: node scripts/fetch-txt-corpus.mjs [--out <dir>] [--cache <dir>]

Copy the foreign text files of tests/corpus/txt-index/INDEX.tsv from the clones in the cache folder, and check the sha256 of each file.
The script makes no network request. Run node scripts/fetch-corpus.mjs first to make the clones.
Defaults: --out tests/corpus/txt-real, --cache tests/corpus/.cache
`;

const args = process.argv.slice(2);
let out = join(corpus, "txt-real");
let cache = join(corpus, ".cache");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--help") {
    process.stdout.write(usage);
    process.exit(0);
  } else if (args[i] === "--out" && args[i + 1]) out = resolve(args[++i]);
  else if (args[i] === "--cache" && args[i + 1]) cache = resolve(args[++i]);
  else {
    console.error(`Unknown option: ${args[i]}`);
    process.exit(2);
  }
}

const rows = readFileSync(join(corpus, "txt-index", "INDEX.tsv"), "utf8").split("\n").filter(Boolean).slice(1).map((line) => line.split("\t"));
mkdirSync(out, { recursive: true });
let copied = 0;
let bad = 0;
for (const [name, repo, path, bytes, sha] of rows) {
  const from = join(cache, repo.replace("/", "__"), path);
  if (!existsSync(from)) {
    console.log(`MISSING ${name}: ${repo}/${path}`);
    bad++;
    continue;
  }
  const data = readFileSync(from);
  if (data.length !== Number(bytes) || createHash("sha256").update(data).digest("hex") !== sha) {
    console.log(`HASH MISMATCH ${name}: ${repo}/${path}`);
    bad++;
    continue;
  }
  copyFileSync(from, join(out, name));
  copied++;
}
console.log(`Summary: copied ${copied}, failed ${bad}`);
process.exit(bad > 0 ? 1 : 0);
