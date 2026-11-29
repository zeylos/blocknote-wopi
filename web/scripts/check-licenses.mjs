import { existsSync, readFileSync } from "node:fs";
import { LICENCE_FILE_ENTRIES, acceptable, correctedLicence, licenceFromFile } from "./licence-expression.mjs";

const root = new URL("../", import.meta.url);
const lock = JSON.parse(readFileSync(new URL("package-lock.json", root), "utf8"));
const pkgs = lock.packages;

// Resolve a dependency like Node does: look in the nearest node_modules up the path.
function resolve(fromPath, name) {
  let base = fromPath;
  for (;;) {
    const candidate = `${base}${base ? "/" : ""}node_modules/${name}`;
    if (pkgs[candidate]) return candidate;
    if (!base) return null;
    const cut = base.lastIndexOf("/node_modules/");
    base = cut === -1 ? "" : base.slice(0, cut);
  }
}

const seen = new Set();
const queue = [""];
while (queue.length) {
  const path = queue.pop();
  const entry = pkgs[path];
  const deps = {
    ...entry.dependencies,
    ...entry.optionalDependencies,
    ...(path === "" ? {} : entry.peerDependencies),
  };
  for (const name of Object.keys(deps)) {
    const target = resolve(path, name);
    if (target && !seen.has(target)) {
      seen.add(target);
      queue.push(target);
    }
  }
}

function licenseOf(path) {
  const entry = pkgs[path];
  if (entry.license) return entry.license;
  const file = new URL(`${path}/package.json`, root);
  if (!existsSync(file)) return null;
  const meta = JSON.parse(readFileSync(file, "utf8"));
  if (typeof meta.license === "string") return meta.license;
  if (meta.license?.type) return meta.license.type;
  // Old packages use the deprecated "licenses" array.
  if (Array.isArray(meta.licenses) && meta.licenses.length) {
    const ids = meta.licenses.map((l) => (typeof l === "string" ? l : l.type)).filter(Boolean);
    return ids.length ? `(${ids.join(" OR ")})` : null;
  }
  return null;
}

const rows = new Map();
const failures = [];
const dual = [];
const mpl = [];
const fromFile = [];
const corrected = [];

// A package with no licence field can still hold a licence file that an entry of `licence-expression.mjs` proves.
function licenceOfFile(path, name, version) {
  const entry = LICENCE_FILE_ENTRIES.find((item) => item.name === name);
  if (!entry) return null;
  const file = new URL(`${path}/${entry.file}`, root);
  return licenceFromFile(name, version, existsSync(file) ? readFileSync(file, "utf8") : null);
}
for (const path of [...seen].sort()) {
  const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
  const version = pkgs[path].version;
  let license = licenseOf(path);
  if (!license) {
    license = licenceOfFile(path, name, version);
    if (license) fromFile.push(`${name}@${version}: ${license}, proven by its licence file`);
  }
  if (!license) {
    failures.push(`${name}@${version}: no licence`);
    continue;
  }
  rows.set(license, (rows.get(license) ?? 0) + 1);
  if (!acceptable(license)) {
    const proven = correctedLicence(name, version, license, (file) => {
      const url = new URL(`${path}/${file}`, root);
      return existsSync(url) ? readFileSync(url, "utf8") : null;
    });
    if (proven) corrected.push(`${name}@${version}: the field says ${license}, the files prove ${proven}`);
    else failures.push(`${name}@${version}: ${license}`);
  }
  if (/\bOR\b/i.test(license)) dual.push(`${name}@${version}: ${license}`);
  if (/MPL/i.test(license)) mpl.push(`${name}@${version}: ${license}`);
}

console.log(`Production packages: ${seen.size}`);
console.log("\nLicence".padEnd(40) + "Count");
for (const [license, count] of [...rows].sort((a, b) => b[1] - a[1])) {
  console.log(license.padEnd(39) + " " + count);
}
const show = (title, list) => list.length && console.log(`\n${title}:\n  ${list.join("\n  ")}`);
show("Dual or multiple licences (a permissive choice exists)", dual);
show("MPL-2.0 packages (accepted)", mpl);
show("No licence field: the licence file proves the licence", fromFile);
show("Wrong licence field: the files of the package prove a permitted licence", corrected);
if (failures.length) {
  show("FORBIDDEN or missing licences", failures);
  process.exit(1);
}
console.log("\nLicence check passed.");
