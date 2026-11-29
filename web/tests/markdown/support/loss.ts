import { parse } from "./judge";

type Node = { type: string; children?: Node[]; value?: string; alt?: string; url?: string; lang?: string | null; meta?: string | null; checked?: boolean | null };
type Delta = Record<string, number>;

export interface LossResult {
  loss: string[];
  ext: string[];
}

const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function walk(node: Node, visit: (n: Node) => void): void {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

function textOf(root: Node, skipHtml: boolean): string {
  const keep: string[] = [];
  walk(root, (n) => {
    if (skipHtml && (n.type === "html" || n.type === "yaml")) return;
    if (!n.children && n.value !== undefined) keep.push(n.value);
    else if (n.type === "image" && n.alt) keep.push(n.alt);
  });
  return keep.join(" ");
}

function collect<T>(root: Node, pick: (n: Node) => T | undefined): T[] {
  const out: T[] = [];
  walk(root, (n) => {
    const v = pick(n);
    if (v !== undefined) out.push(v);
  });
  return out;
}

const codeMeta = (r: Node) => collect<[string, string]>(r, (n) => (n.type === "code" ? [n.lang ?? "", n.meta ?? ""] : undefined));
const urls = (r: Node) => collect<string>(r, (n) => (n.type === "link" || n.type === "image" ? (n.url as string) : undefined)).sort();
const vals = (r: Node, types: string[]) => collect<string>(r, (n) => (types.includes(n.type) ? (n.value ?? "").replace(/\s+$/, "") : undefined));
const checks = (r: Node) => collect<boolean | null>(r, (n) => (n.type === "listItem" ? (n.checked ?? null) : undefined));
const J = JSON.stringify;

export const ALERT = /^> \[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/m;

/** Port of the benchmark `lossFlags`. `delta` is `nodeTypeDelta(src, out)`. */
export function lossFlags(src: string, out: string, delta: Delta, fixLang: boolean): LossResult {
  const ts = parse(src) as unknown as Node;
  const to = parse(out) as unknown as Node;
  const d = (k: string) => delta[k] ?? 0;
  const loss: string[] = [];
  if (d("yaml") < 0) loss.push("yaml");
  if (d("html") < 0) loss.push("html");
  if (d("table") < 0) loss.push("table");
  const us = urls(ts);
  const uo = urls(to);
  if (d("link") + d("linkReference") < 0 || us.length > uo.length) loss.push("link lost");
  if (J(us) !== J(uo) && us.length === uo.length) loss.push("url changed");
  if (d("footnoteDefinition") < 0 || d("footnoteReference") < 0) loss.push("footnote");
  if (d("math") < 0 || d("inlineMath") < 0) loss.push("math lost");
  if (d("delete") < 0) loss.push("strike");
  const cm = codeMeta(ts);
  let co = codeMeta(to);
  if (fixLang && cm.length === co.length) co = co.map((x, i) => (cm[i]?.[0] === "" && x[0] === "text" ? ["", x[1]] : x));
  if (cm.length === co.length) {
    if (cm.some((x, i) => x[0] !== co[i]?.[0])) loss.push("code lang");
    else if (cm.some((x, i) => x[1] !== co[i]?.[1])) loss.push("code meta");
  } else if (J(cm) !== J(co)) loss.push("code blocks");
  const sourceWords = words(textOf(ts, true));
  const outWords = new Map<string, number>();
  for (const w of words(textOf(to, false))) outWords.set(w, (outWords.get(w) ?? 0) + 1);
  let miss = 0;
  for (const w of sourceWords) {
    const count = outWords.get(w) ?? 0;
    if (count) outWords.set(w, count - 1);
    else miss++;
  }
  if (miss / Math.max(1, sourceWords.length) > 0.005) loss.push("words");
  const ext: string[] = [];
  const a = vals(ts, ["code"]);
  const b = vals(to, ["code"]);
  if (a.length === b.length && J(a) !== J(b)) ext.push("code value");
  const m1 = vals(ts, ["math", "inlineMath"]);
  const m2 = vals(to, ["math", "inlineMath"]);
  if (m1.length === m2.length && J(m1) !== J(m2)) ext.push("math value");
  if (ALERT.test(src) && !ALERT.test(out)) ext.push("alert marker");
  const c1 = checks(ts);
  const c2 = checks(to);
  if (c1.length === c2.length && J(c1) !== J(c2)) ext.push("task state");
  return { loss, ext };
}
