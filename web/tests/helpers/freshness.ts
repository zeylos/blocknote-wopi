import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

interface Newest {
  path: string;
  mtimeMs: number;
}

/** The newest file under these paths. A missing path counts as empty. */
export function newestFile(paths: string[]): Newest | null {
  let newest: Newest | null = null;
  const visit = (path: string): void => {
    if (!existsSync(path)) return;
    const stat = statSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) if (!SKIPPED_DIRS.has(entry)) visit(join(path, entry));
    } else if (!newest || stat.mtimeMs > newest.mtimeMs) {
      newest = { path, mtimeMs: stat.mtimeMs };
    }
  };
  for (const path of paths) visit(path);
  return newest;
}

/** An error text when the build is absent or older than the newest source. It is null when the build is current. */
export function staleBuild(build: string, sources: string[], hint: string): string | null {
  if (!existsSync(build)) return `${build} is missing: ${hint}`;
  const source = newestFile(sources);
  if (source && source.mtimeMs > statSync(build).mtimeMs) return `${build} is older than ${source.path}: ${hint}`;
  return null;
}
