import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// The Go launch handler replaces this exact string. See internal/launch/launch.go.
const placeholder = '<script type="application/json" id="mw-config">{}</script>';
const dist = new URL("../dist/", import.meta.url).pathname;
const html = readFileSync(join(dist, "index.html"), "utf8");
if (!html.includes(placeholder)) {
  console.error("dist/index.html lost the mw-config placeholder");
  process.exit(1);
}
console.log("dist/index.html keeps the mw-config placeholder");

// The page must not load anything from another origin at run time. These hosts appear in the bundle as XML
// namespaces, as links inside error messages, or in a code path of a dependency that the app does not run
// (the emoji picker of the comments UI, which loads emoji data from a CDN). The e2e test "makes no request to
// another origin" proves that a session makes no such request.
const ALLOWED_HOSTS = new Set([
  "www.w3.org",
  "react.dev",
  "github.com",
  "www.blocknotejs.org",
  "prosemirror.net",
  "mantine.dev",
  "cdn.jsdelivr.net",
]);

// The Mermaid parser (Chevrotain and Langium) holds these addresses in the texts of its error messages and in a comment.
// Nothing requests them. They are allowed only in a file that holds that parser.
const PARSER_TEXT_HOSTS = new Set(["chevrotain.io", "en.wikipedia.org", "langium.org"]);

// The Word libraries hold XML namespaces and the addresses of their own notes. Nothing requests them. They are allowed only in the chunks that hold `docx` or `mammoth`.
const WORD_TEXT_HOSTS = new Set(["schemas.openxmlformats.org", "schemas.microsoft.com", "purl.org", "purl.oclc.org", "answers.microsoft.com", "schemas.zwobble.org", "stuartk.com", "raw.github.com", "stuk.github.io"]);

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

// KaTeX and Mermaid are for `.docs` pages only. The page loads them with a dynamic import, so the entry chunk, the chunks that
// index.html loads at once, and the parse worker must hold neither. These strings are in the code of each one and nowhere else.
const LAZY_MARKERS = [
  ["KaTeX parse error", "KaTeX"],
  ["securityLevel", "Mermaid"],
  ["schemas.openxmlformats.org/wordprocessingml", "docx or mammoth"],
  ["schemas.zwobble.org/mammoth", "mammoth"],
];
const entryFiles = [...html.matchAll(/(?:src|href)="\/?(assets\/[^"]+\.js)"/g)].map((match) => join(dist, match[1]));
if (entryFiles.length === 0) {
  console.error("dist/index.html loads no script");
  process.exit(1);
}
const eager = [...entryFiles, ...files(dist).filter((path) => /[\\/]assets[\\/]parse\.worker-[^\\/]+\.js$/.test(path))];
const leaks = eager.flatMap((path) => LAZY_MARKERS.filter(([marker]) => readFileSync(path, "utf8").includes(marker)).map(([, name]) => `${path.slice(dist.length)} holds ${name}`));
if (leaks.length > 0) {
  console.error(`the first load and the parse worker must not hold KaTeX, Mermaid, docx, or mammoth:\n${leaks.join("\n")}`);
  process.exit(1);
}
console.log(`the first load (${entryFiles.length} scripts) and the parse worker hold no KaTeX, no Mermaid, no docx, and no mammoth`);

// The first load holds the guard, measure, and shape code of the docs profile. When a lazy chunk shares them, the build can
// move them to chunks of their own, and then a `.md` page loads those chunks too.
const splitShared = files(dist).filter((path) => /[\\/]assets[\\/](guards|measure|shape)-[^\\/]+\.js$/.test(path));
if (splitShared.length > 0) {
  console.error(`the guard, measure, and shape code must stay in the first load, but the build made chunks of them:\n${splitShared.map((path) => path.slice(dist.length)).join("\n")}`);
  process.exit(1);
}
console.log("the guard, measure, and shape code stays in the first load");

// KaTeX runs in the formula worker only. The worker chunk holds KaTeX and no editor code. No other chunk of the page holds KaTeX:
// the entry chunks do not name the worker, and the page bundle (Mermaid too) holds the stub of KaTeX and not the package.
const formulaWorkers = files(dist).filter((path) => /[\\/]assets[\\/]katex\.worker-[^\\/]+\.js$/.test(path));
if (formulaWorkers.length !== 1) {
  console.error(`dist/assets must hold exactly one formula worker file, found ${formulaWorkers.length}`);
  process.exit(1);
}
const formulaWorkerText = readFileSync(formulaWorkers[0], "utf8");
if (!formulaWorkerText.includes("KaTeX parse error")) {
  console.error("the formula worker does not hold KaTeX");
  process.exit(1);
}
const EDITOR_MARKERS = [
  ['Symbol.for("react.', "React"],
  ["ProseMirror", "ProseMirror"],
  ["BlockNote", "BlockNote"],
  ["securityLevel", "Mermaid"],
  ["@blocknote", "BlockNote"],
];
const editorInWorker = EDITOR_MARKERS.filter(([marker]) => formulaWorkerText.includes(marker)).map(([, name]) => name);
if (editorInWorker.length > 0) {
  console.error(`the formula worker must hold no editor code, but it holds: ${[...new Set(editorInWorker)].join(", ")}`);
  process.exit(1);
}
const katexChunks = files(dist).filter((path) => /[\\/]katex-[^\\/]+\.js$/.test(path));
if (katexChunks.length > 0) {
  console.error(`dist must hold no chunk named katex-*.js, but it holds:\n${katexChunks.map((path) => path.slice(dist.length)).join("\n")}`);
  process.exit(1);
}
const mainThreadKatex = files(dist).filter((path) => /\.js$/.test(path) && !formulaWorkers.includes(path) && readFileSync(path, "utf8").includes("KaTeX parse error"));
if (mainThreadKatex.length > 0) {
  console.error(`KaTeX must run only in the formula worker, but these files hold it:\n${mainThreadKatex.map((path) => path.slice(dist.length)).join("\n")}`);
  process.exit(1);
}
const namesWorker = entryFiles.filter((path) => readFileSync(path, "utf8").includes("katex.worker"));
if (namesWorker.length > 0) {
  console.error(`the first load must not name the formula worker:\n${namesWorker.map((path) => path.slice(dist.length)).join("\n")}`);
  process.exit(1);
}
console.log("KaTeX runs in the formula worker only, and the worker holds no editor code");

const problems = [];
const workerFiles = files(dist).filter((path) => /[\\/]assets[\\/]parse\.worker-[^\\/]+\.js$/.test(path));
if (workerFiles.length !== 1) {
  console.error(`dist/assets must hold exactly one parse worker file, found ${workerFiles.length}`);
  process.exit(1);
}
// A worker has no `document`. The "browser" build of decode-named-character-reference uses it at load time.
if (/document\.createElement/.test(readFileSync(workerFiles[0], "utf8"))) {
  console.error("the parse worker calls document.createElement, which a worker cannot do");
  process.exit(1);
}
console.log("dist holds the parse worker file, and it does not use the DOM");
for (const path of files(dist)) {
  if (!/\.(html|js|css|svg)$/.test(path)) continue;
  const text = readFileSync(path, "utf8");
  for (const [url] of text.matchAll(/https?:\/\/[^\s"'`)<>\\]+/g)) {
    const host = new URL(url).hostname;
    const inWordChunk = /[\\/]assets[\\/](docx|mammoth)[^\\/]*\.js$/.test(path) || /schemas\.zwobble\.org\/mammoth|wordprocessingml\/2006\/main/.test(text);
    if (!ALLOWED_HOSTS.has(host) && !(PARSER_TEXT_HOSTS.has(host) && /chevrotain/i.test(text)) && !(WORD_TEXT_HOSTS.has(host) && inWordChunk)) problems.push(`${path.slice(dist.length)}: ${url}`);
  }
  if (path.endsWith(".css") && /url\(\s*["']?(https?:)?\/\//.test(text)) problems.push(`${path.slice(dist.length)}: a remote url() in CSS`);
  if (path.endsWith(".html") && /<(script|link)[^>]+(src|href)=["']https?:/.test(text)) problems.push(`${path.slice(dist.length)}: a remote script or style`);
}
if (problems.length > 0) {
  console.error(`dist holds remote URLs that are not allowed:\n${problems.join("\n")}`);
  process.exit(1);
}
console.log("dist holds no remote URL outside the allow list");
