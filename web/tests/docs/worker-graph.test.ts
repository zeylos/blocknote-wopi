import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");

const IMPORT = /^[ \t]*(?:import|export)\s+(?!type\b)(?:[^;]*?\sfrom\s+)?["']([^"']+)["']/gm;
const DYNAMIC = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

function resolveFile(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  return [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((candidate) => existsSync(candidate)) ?? null;
}

/** Every file and every package that the static and dynamic imports of `entry` reach. Type-only imports do not count. */
function graph(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = [resolve(root, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    const text = readFileSync(file, "utf8");
    for (const pattern of [IMPORT, DYNAMIC]) {
      for (const match of text.matchAll(pattern)) {
        const specifier = match[1]!;
        if (specifier.endsWith(".css")) files.add(resolve(dirname(file), specifier));
        else if (specifier.startsWith(".")) {
          const next = resolveFile(file, specifier);
          if (next) queue.push(next);
        } else packages.add(specifier);
      }
    }
  }
  return { files, packages };
}

const FORBIDDEN = /^(@blocknote\/|react($|\/)|react-dom|katex|mermaid|@mantine\/|prosemirror|@tiptap\/|y-prosemirror)/;

describe("the parse worker", () => {
  for (const entry of ["src/profiles/docs/parse.ts", "src/profiles/parsers.ts", "src/app/parse/parse.worker.ts"]) {
    it(`${entry} reaches no editor package, no React, no KaTeX, and no Mermaid`, () => {
      const { packages, files } = graph(entry);
      expect([...packages].filter((name) => FORBIDDEN.test(name))).toEqual([]);
      expect([...files].filter((file) => /\/docs\/(schema|callout|dictionary)\./.test(file) || file.endsWith(".css"))).toEqual([]);
    });
  }

  it("the walk finds the imports that it must: the docs parse reaches its own modules", () => {
    const { files } = graph("src/profiles/parsers.ts");
    expect([...files].some((file) => file.endsWith("docs/canonical.ts"))).toBe(true);
    expect([...files].some((file) => file.endsWith("docs/measure.ts"))).toBe(true);
  });

  it("the walk sees the schema of the profile through the dynamic import of the index", () => {
    const { files, packages } = graph("src/profiles/docs/index.ts");
    expect([...files].some((file) => file.endsWith("docs/schema.tsx"))).toBe(true);
    expect([...packages]).toContain("@blocknote/math-block");
    expect([...packages]).toContain("@blocknote/diagram-block");
  });

  it("the page code reaches the schema only through the dynamic import", () => {
    const text = readFileSync(resolve(root, "src/profiles/docs/index.ts"), "utf8");
    expect(text).toMatch(/import\("\.\/schema"\)/);
    expect(text).not.toMatch(/^import .*["']\.\/schema["']/m);
    for (const file of ["src/app/menus.tsx", "src/app/editorOptions.ts", "src/app/CollabEditor.tsx", "src/app/model.ts"]) {
      expect(readFileSync(resolve(root, file), "utf8"), file).not.toMatch(/math-block|diagram-block|katex|mermaid/);
    }
  });
});
