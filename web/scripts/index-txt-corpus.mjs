import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const corpus = join(root, "tests", "corpus");
const cache = join(corpus, ".cache");
const MAX_BYTES = 256 * 1024;
const LIMIT = 150;
const NAMES = new Set(["LICENSE", "LICENCE", "COPYING", "NOTICE", "AUTHORS", "CHANGELOG"]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const pins = new Map(
  readFileSync(join(corpus, "real-index", "pins.tsv"), "utf8").split("\n").filter(Boolean).map((line) => line.split("\t")),
);

const wanted = (path) => {
  const name = basename(path);
  if (/\.txt$/i.test(name)) return true;
  return NAMES.has(name) || [...NAMES].some((n) => name === `${n}.txt`);
};

const stats = { candidates: 0, tooLarge: 0, notUtf8: 0, empty: 0 };
const files = [];
for (const dirName of readdirSync(cache).sort()) {
  const dir = join(cache, dirName);
  const repo = dirName.replace("__", "/");
  if (!existsSync(join(dir, ".git")) || !pins.has(repo)) continue;
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  if (head !== pins.get(repo)) {
    console.log(`SKIP ${repo}: the clone is not at the pin`);
    continue;
  }
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  for (const path of tracked.filter(wanted)) {
    stats.candidates++;
    const full = join(dir, path);
    if (!statSync(full).isFile()) continue;
    const bytes = readFileSync(full);
    if (bytes.length > MAX_BYTES) {
      stats.tooLarge++;
      continue;
    }
    try {
      decoder.decode(bytes);
    } catch {
      stats.notUtf8++;
      continue;
    }
    const text = bytes.toString("utf8");
    files.push({
      repo,
      path,
      bytes: bytes.length,
      sha: createHash("sha256").update(bytes).digest("hex"),
      special: text.startsWith("﻿") || text.includes("\r"),
      size: bytes.length,
    });
  }
}

// All files with a byte order mark or a CR first. Then the rest in size order, spread over the size range and over the repositories.
const chosen = files.filter((f) => f.special);
const rest = files.filter((f) => !f.special).sort((a, b) => a.size - b.size || (a.repo + a.path).localeCompare(b.repo + b.path));
const room = Math.max(0, LIMIT - chosen.length);
const step = rest.length / Math.max(1, room);
for (let i = 0; i < room && i * step < rest.length; i++) chosen.push(rest[Math.floor(i * step)]);
chosen.sort((a, b) => (a.repo + a.path).localeCompare(b.repo + b.path));

const lines = ["name\trepo\tpath\tbytes\tsha256"];
for (const [i, f] of chosen.entries()) {
  const name = `${String(i + 1).padStart(3, "0")}-${f.repo.replace("/", "__")}-${basename(f.path)}`.replace(/[^A-Za-z0-9._-]/g, "_");
  lines.push([name, f.repo, f.path, f.bytes, f.sha].join("\t"));
}
writeFileSync(join(corpus, "txt-index", "INDEX.tsv"), `${lines.join("\n")}\n`);
console.log(`candidates ${stats.candidates}, above 256 KiB ${stats.tooLarge}, not UTF-8 ${stats.notUtf8}, valid ${files.length}, with CR or byte order mark ${files.filter((f) => f.special).length}, indexed ${chosen.length}`);
