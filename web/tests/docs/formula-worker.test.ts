import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { formulaFault } from "../../src/profiles/docs/guards";
import { MAX_MARKUP_CHARS } from "../../src/profiles/docs/formula-protocol";
import { renderRequest } from "../../src/profiles/docs/katex-core";
import { ORDINARY_FORMULAS } from "../helpers/ordinaryFormulas";

const root = resolve(__dirname, "../..");
const docs = join(root, "src/profiles/docs");

describe("the ordinary formulas", () => {
  for (const source of ORDINARY_FORMULAS) {
    it(`draws with no error, inside the guard and the cap: ${source.slice(0, 60)}`, () => {
      expect(formulaFault(source, false)).toBeNull();
      const reply = renderRequest({ id: 1, source, displayMode: false });
      expect(reply.ok ? "ok" : `${reply.reason}: ${reply.message}`).toBe("ok");
      expect(reply.ok && reply.markup.length).toBeLessThan(MAX_MARKUP_CHARS / 5);
      expect(renderRequest({ id: 2, source, displayMode: true }).ok).toBe(true);
    });
  }
});

const IMPORT = /^[ \t]*(?:import|export)\s+(?!type\b)(?:[^;]*?\sfrom\s+)?["']([^"']+)["']/gm;
const DYNAMIC = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

function resolveFile(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  return [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((candidate) => existsSync(candidate)) ?? null;
}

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
        if (specifier.startsWith(".")) {
          const next = resolveFile(file, specifier);
          if (next) queue.push(next);
        } else packages.add(specifier);
      }
    }
  }
  return { files, packages };
}

describe("the formula worker and the page", () => {
  it("the worker file reaches KaTeX and no other package: no BlockNote, no React, no Mermaid", () => {
    const { packages, files } = graph("src/profiles/docs/katex.worker.ts");
    expect([...packages]).toEqual(["katex"]);
    expect([...files].map((file) => file.slice(docs.length + 1)).sort()).toEqual(["formula-protocol.ts", "katex-core.ts", "katex.worker.ts"]);
  });

  it("no file of the page code of the docs profile imports KaTeX, except the core of the worker", () => {
    const names = readdirSync(docs).filter((name) => /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name));
    for (const name of names) {
      const text = readFileSync(join(docs, name), "utf8");
      const imports = [...text.matchAll(IMPORT), ...text.matchAll(DYNAMIC)].map((match) => match[1]!);
      if (name === "katex-core.ts") expect(imports).toContain("katex");
      else expect(imports.filter((specifier) => /^katex($|\/)/.test(specifier)), name).toEqual([]);
      if (name !== "katex-core.ts") expect(text, name).not.toMatch(/\brenderToString\b|\bkatex\.render\b/);
    }
  });

  it("the page reaches the worker only through `new URL`, never through an import", () => {
    const { files, packages } = graph("src/profiles/docs/formula-service.ts");
    expect([...files].some((file) => /katex(-core|\.worker)/.test(file))).toBe(false);
    expect([...packages].filter((name) => /katex/.test(name))).toEqual([]);
    expect(readFileSync(join(docs, "formula-service.ts"), "utf8")).toMatch(/new Worker\(new URL\("\.\/katex\.worker\.ts", import\.meta\.url\), \{ type: "module" \}\)/);
  });

  it("the copy path, the views, and the schema do not reach KaTeX on the main thread", () => {
    for (const entry of ["src/profiles/docs/math.tsx", "src/profiles/docs/formula-copy.ts", "src/profiles/docs/index.ts"]) {
      const { files } = graph(entry);
      expect([...files].filter((file) => /katex-core|katex\.worker/.test(file)), entry).toEqual([]);
    }
  });
});
