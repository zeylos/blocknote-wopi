import { toString as mdastToString } from "mdast-util-to-string";
import { eolNormalisedEqual, nodeTypeDelta, parse } from "./judge";
import { lossFlags } from "./loss";

type Node = { type: string; children?: Node[]; value?: string; checked?: boolean | null; depth?: number; url?: string; title?: string | null; align?: (string | null)[] };

const J = JSON.stringify;
const ws = (s: string) => s.replace(/\s+/g, " ").trim();

function collect<T>(root: Node, pred: (n: Node) => boolean, map: (n: Node) => T): T[] {
  const out: T[] = [];
  const visit = (n: Node) => {
    if (pred(n)) out.push(map(n));
    for (const child of n.children ?? []) visit(child);
  };
  visit(root);
  return out;
}

const text = (n: Node) => mdastToString(n);

export const CHECKS: Record<string, (root: Node) => unknown> = {
  "code content": (r) => collect(r, (n) => n.type === "code", (n) => (n.value ?? "").replace(/\s+$/, "")),
  "math content": (r) => collect(r, (n) => n.type === "math" || n.type === "inlineMath", (n) => (n.value ?? "").trim()),
  "task state": (r) => collect(r, (n) => n.type === "listItem" && n.checked != null, (n) => n.checked),
  "heading depth": (r) => collect(r, (n) => n.type === "heading", (n) => n.depth),
  "inline code": (r) => collect(r, (n) => n.type === "inlineCode", (n) => ws(n.value ?? "")),
  "emphasis/strong/strike text": (r) => collect(r, (n) => ["emphasis", "strong", "delete"].includes(n.type), (n) => `${n.type}:${ws(text(n))}`).sort(),
  "link url/title": (r) => collect(r, (n) => ["link", "image", "definition"].includes(n.type), (n) => `${n.type}|${n.url}|${n.title ?? ""}`).sort(),
  "table alignment": (r) => collect(r, (n) => n.type === "table", (n) => (n.align ?? []).map((a) => a ?? "-").join(",")),
  "table shape": (r) => collect(r, (n) => n.type === "table", (n) => (n.children ?? []).map((row) => (row.children ?? []).length).join("x")),
  "list start/ordered": (r) => collect(r, (n) => n.type === "list", (n) => `${String((n as { ordered?: boolean }).ordered)}:${(n as { ordered?: boolean }).ordered ? ((n as { start?: number }).start ?? 1) : ""}`),
  "hard breaks": (r) => collect(r, (n) => n.type === "break", () => 1).length,
  "block text": (r) => collect(r, (n) => ["paragraph", "heading", "tableCell"].includes(n.type), (n) => ws(text(n))),
};

const ALERT_LINE = /^ {0,3}>[ \t]*\[!([A-Za-z]+)\][ \t]*$/gm;
const alerts = (s: string): string[] => (s.replace(/\r\n/g, "\n").match(ALERT_LINE) ?? []).map((x) => x.replace(/^[ >\t]+/, "").trim());

/** Flags of the strict check: the base loss and ext flags (with the language fix) plus the 12 checks and the alert check. */
export function strictFlags(src: string, out: string): string[] {
  if (src === out) return [];
  const flags: string[] = [];
  let base: { loss: string[]; ext: string[] } = { loss: [], ext: [] };
  if (!eolNormalisedEqual(src, out)) base = lossFlags(src, out, nodeTypeDelta(src, out), true);
  const ts = parse(src) as unknown as Node;
  const to = parse(out) as unknown as Node;
  for (const [name, check] of Object.entries(CHECKS)) if (J(check(ts)) !== J(check(to))) flags.push(name);
  if (J(alerts(src)) !== J(alerts(out))) flags.push("alert marker");
  return [...new Set([...base.loss, ...base.ext, ...flags])];
}
