import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const corpus = join(root, "tests", "corpus");
const indexDir = join(corpus, "real-index");

// Some source groups hold the repository in a sub-folder of the saved tree.
const wrapperPrefix = { "repos-tech2": "repo/", "repos-nc": "src/" };

const usage = `Usage: node scripts/fetch-corpus.mjs [options]

Rebuild the foreign corpus files from the index files in tests/corpus/real-index.
Each repository is fetched at the commit listed in pins.tsv.

Options:
  --out <dir>          Output folder. Default: tests/corpus/real
  --cache <dir>        Clone folder. Default: tests/corpus/.cache
  --only <owner/repo>  Process only this repository. Repeatable.
  --help               Show this text.
`;

function parseArgs(argv) {
  const opts = { out: join(corpus, "real"), cache: join(corpus, ".cache"), only: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(usage);
      process.exit(0);
    }
    if (arg !== "--out" && arg !== "--cache" && arg !== "--only") {
      console.error(`Unknown option: ${arg}`);
      process.exit(2);
    }
    const value = argv[++i];
    if (value === undefined) {
      console.error(`Missing value for ${arg}`);
      process.exit(2);
    }
    if (arg === "--only") opts.only.push(value);
    else opts[arg.slice(2)] = resolve(value);
  }
  return opts;
}

function readTsv(file, header) {
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
  return lines.slice(header ? 1 : 0).map((line) => line.split("\t"));
}

const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

function git(dir, args) {
  return execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function cloneRepo(repo, cache, sha) {
  const dir = join(cache, repo.replace("/", "__"));
  const url = `https://github.com/${repo}.git`;
  const exists = existsSync(join(dir, ".git"));
  if (!sha) {
    console.log(`WARNING ${repo}: no pin in pins.tsv, using HEAD`);
    if (exists) return dir;
    mkdirSync(cache, { recursive: true });
    execFileSync("git", ["clone", "--depth", "1", "--single-branch", "--quiet", url, dir], {
      env: gitEnv,
      stdio: ["ignore", "ignore", "pipe"],
    });
    return dir;
  }
  if (exists && git(dir, ["rev-parse", "HEAD"]) === sha) return dir;
  if (!exists) {
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "--quiet"]);
    git(dir, ["remote", "add", "origin", url]);
  }
  git(dir, ["fetch", "--quiet", "--depth", "1", "origin", sha]);
  git(dir, ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", sha]);
  return dir;
}

function splitSource(source) {
  const parts = source.split("/");
  if (parts[0] !== "$SP" || parts.length < 4) return null;
  const key = `${parts[1]}/${parts[2]}`;
  let path = parts.slice(3).join("/");
  const prefix = wrapperPrefix[parts[1]];
  if (prefix && path.startsWith(prefix) && path.length > prefix.length) {
    path = path.slice(prefix.length);
  }
  return { key, path };
}

const opts = parseArgs(process.argv.slice(2));
const keyToRepo = new Map(readTsv(join(indexDir, "map.tsv"), false).map(([key, repo]) => [key, repo]));
const pins = new Map(readTsv(join(indexDir, "pins.tsv"), false).map(([repo, sha]) => [repo, sha]));
const rows = readTsv(join(indexDir, "INDEX.tsv"), true);

const stats = { copied: 0, mismatch: 0, missing: 0, failedClones: 0 };
const byRepo = new Map();
for (const [name, source, bytes] of rows) {
  const split = splitSource(source);
  const repo = split && keyToRepo.get(split.key);
  if (!repo) {
    console.log(`MISSING ${name}: no repository for source ${source}`);
    stats.missing++;
    continue;
  }
  if (opts.only.length > 0 && !opts.only.includes(repo)) continue;
  if (!byRepo.has(repo)) byRepo.set(repo, []);
  byRepo.get(repo).push({ name, path: split.path, bytes: Number(bytes) });
}

mkdirSync(opts.out, { recursive: true });
for (const [repo, files] of byRepo) {
  let dir;
  try {
    dir = cloneRepo(repo, opts.cache, pins.get(repo));
  } catch (error) {
    const reason = String(error.stderr ?? error.message).trim().split("\n").pop();
    console.log(`CLONE FAILED ${repo}: ${reason}`);
    stats.failedClones++;
    stats.missing += files.length;
    continue;
  }
  for (const { name, path, bytes } of files) {
    const from = join(dir, path);
    if (!existsSync(from)) {
      console.log(`MISSING ${name}: ${repo}/${path}`);
      stats.missing++;
      continue;
    }
    copyFileSync(from, join(opts.out, name));
    stats.copied++;
    const size = statSync(from).size;
    if (size !== bytes) {
      console.log(`SIZE MISMATCH ${name}: expected ${bytes}, got ${size} (${repo}/${path})`);
      stats.mismatch++;
    }
  }
}

console.log(
  `Summary: copied ${stats.copied}, size mismatches ${stats.mismatch}, missing ${stats.missing}, failed clones ${stats.failedClones}`,
);
process.exit(stats.mismatch + stats.missing + stats.failedClones > 0 ? 1 : 0);
