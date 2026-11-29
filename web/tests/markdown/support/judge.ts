import type { Nodes, Root } from "mdast";
import { isDeepStrictEqual } from "node:util";
import { toString } from "mdast-util-to-string";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

// The experiment judge also used remark-directive. It is not installed, so semantic equality here is a little more lenient.
const processor = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ["yaml"]).use(remarkMath);
export const parse = (markdown: string): Root => processor.parse(markdown);

type Loose = Record<string, unknown> & { type: string; children?: Loose[]; value?: string };

const ws = (s: string) => s.replace(/\s+/g, " ");
export const collapse = (s: string) => ws(s).trim();

export function walkNodes(node: Nodes, visit: (n: Nodes) => void): void {
  visit(node);
  if ("children" in node) for (const child of node.children) walkNodes(child as Nodes, visit);
}

function clean(node: Loose, loose: boolean, defs: Map<string, Loose>): Loose {
  const n: Loose = { ...node };
  delete n["position"];
  delete n["label"];
  if (loose) {
    delete n["spread"];
    delete n["start"];
    delete n["data"];
    if ((n.type === "link" || n.type === "image" || n.type === "definition") && n["title"] == null) delete n["title"];
    if (n.type === "linkReference" || n.type === "imageReference") {
      const def = defs.get(String(n["identifier"]));
      if (def) {
        n.type = n.type === "linkReference" ? "link" : "image";
        n["url"] = def["url"];
        if (def["title"] != null) n["title"] = def["title"];
        delete n["identifier"];
        delete n["referenceType"];
      }
    }
    if (n.type === "break") return { type: "text", value: " " };
  }
  if (n.children) {
    let kids = n.children.map((child) => clean(child, loose, defs));
    if (loose) kids = kids.filter((child) => child.type !== "definition");
    const out: Loose[] = [];
    for (const child of kids) {
      if (child.type === "text") child.value = ws(child.value ?? "");
      const last = out[out.length - 1];
      if (child.type === "text" && last && last.type === "text") last.value = ws((last.value ?? "") + (child.value ?? ""));
      else out.push(child);
    }
    n.children = out.filter((child) => !(child.type === "text" && child.value === ""));
  } else if (n.type === "text" || n.type === "inlineCode") n.value = ws(n.value ?? "");
  return n;
}

export function normalise(markdown: string, loose = false): Loose {
  const tree = parse(markdown);
  const defs = new Map<string, Loose>();
  walkNodes(tree, (n) => {
    if (n.type === "definition" && !defs.has(n.identifier)) defs.set(n.identifier, n as unknown as Loose);
  });
  return clean(tree as unknown as Loose, loose, defs);
}

/** Equal after remark normalisation: whitespace runs, positions, and reference spelling do not count. */
export const semanticEqual = (a: string, b: string, loose = false): boolean => isDeepStrictEqual(normalise(a, loose), normalise(b, loose));

function histogram(markdown: string): Record<string, number> {
  const h: Record<string, number> = {};
  walkNodes(parse(markdown), (n) => {
    h[n.type] = (h[n.type] ?? 0) + 1;
  });
  return h;
}

/** Node counts of `out` minus those of `src`: negative means a construct was lost. */
export function nodeTypeDelta(src: string, out: string): Record<string, number> {
  const a = histogram(src);
  const b = histogram(out);
  const delta: Record<string, number> = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const v = (b[key] ?? 0) - (a[key] ?? 0);
    if (v) delta[key] = v;
  }
  return delta;
}

export const visibleText = (markdown: string): string => toString(parse(markdown));

export const eolNormalisedEqual = (a: string, b: string): boolean => {
  const f = (s: string) => s.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  return f(a) === f(b);
};
