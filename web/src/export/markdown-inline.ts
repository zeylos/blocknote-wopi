import {
  charAt,
  charBefore,
  codeSpan,
  escapeAttribute,
  escapeHtml,
  escapeText,
  fixLineStart,
  fixTextEnd,
  isAlnum,
  leftFlanking,
  linkDestination,
  mathSpan,
  rightFlanking,
} from "./markdown-escape";
import { safeHref } from "../import/inline";

/** `block`: lines of a paragraph. `line`: one line (a heading). `cell`: a GFM table cell. `html`: a cell of an HTML table. */
export type InlineMode = "block" | "line" | "cell" | "html";
export type Lose = (key: string, count?: number) => void;

const BOLD = 1;
const ITALIC = 2;
const STRIKE = 4;
const UNDERLINE = 8;

interface Leaf {
  kind: "text" | "code" | "math" | "br";
  text: string;
  flags: number;
  link: number;
}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : null);

/** Line ends become `\n`, and a null character becomes the replacement character, as a Markdown parser does. */
export const clean = (text: string): string => text.replace(/\r\n?/g, "\n").replace(/\0/g, "�");

function readRun(item: unknown, link: number, mode: InlineMode, lose: Lose): Leaf[] {
  const run = typeof item === "string" ? { text: item } : rec(item);
  if (!run) return [];
  const styles = rec(run["styles"]) ?? {};
  let flags = 0;
  if (styles["bold"] === true) flags |= BOLD;
  if (styles["italic"] === true) flags |= ITALIC;
  if (styles["strike"] === true) flags |= STRIKE;
  if (styles["underline"] === true) flags |= UNDERLINE;
  for (const key of ["textColor", "backgroundColor"]) if (typeof styles[key] === "string" && styles[key] !== "default") lose("colour");
  const raw = typeof run["text"] === "string" ? run["text"] : "";
  const text = mode === "line" ? clean(raw).replace(/\n/g, " ") : clean(raw);
  const kind = styles["code"] === true ? "code" : "text";
  const leaves: Leaf[] = [];
  text.split("\n").forEach((part, k) => {
    if (k) leaves.push({ kind: "br", text: "", flags: 0, link: -1 });
    if (part !== "") leaves.push({ kind, text: part, flags, link });
  });
  return leaves;
}

function readLeaves(content: unknown, mode: InlineMode, lose: Lose, hrefs: string[]): Leaf[] {
  const leaves: Leaf[] = [];
  if (typeof content === "string") content = [content];
  if (!Array.isArray(content)) return leaves;
  for (const item of content) {
    const node = rec(item);
    if (node && node["type"] === "link") {
      const id = hrefs.push(typeof node["href"] === "string" ? node["href"] : "") - 1;
      if (Array.isArray(node["content"])) for (const part of node["content"]) leaves.push(...readRun(part, id, mode, lose));
    } else if (node && node["type"] === "math") {
      const tex = typeof node["content"] === "string" ? clean(node["content"]) : "";
      leaves.push({ kind: "math", text: tex, flags: 0, link: -1 });
    } else if (node && node["type"] !== "text" && typeof node["type"] === "string") {
      leaves.push(...readRun({ text: textOfUnknown(node) }, -1, mode, lose));
    } else leaves.push(...readRun(item, -1, mode, lose));
  }
  return leaves;
}

function textOfUnknown(node: Rec): string {
  if (!Array.isArray(node["content"])) return "";
  return node["content"].map((part: unknown) => (typeof part === "string" ? part : String(rec(part)?.["text"] ?? ""))).join("");
}

function mergeLeaves(leaves: Leaf[]): Leaf[] {
  const out: Leaf[] = [];
  for (const leaf of leaves) {
    const last = out[out.length - 1];
    if (last && last.kind === leaf.kind && (leaf.kind === "text" || leaf.kind === "code") && last.flags === leaf.flags && last.link === leaf.link) last.text += leaf.text;
    else out.push({ ...leaf });
  }
  return out;
}

// A line end keeps the marks that both of its neighbours share, so that one bold or link span stays one span.
function markBreaks(leaves: Leaf[]): void {
  for (let i = 0; i < leaves.length; i++) {
    if ((leaves[i] as Leaf).kind !== "br") continue;
    let end = i;
    while (end + 1 < leaves.length && (leaves[end + 1] as Leaf).kind === "br") end++;
    const before = leaves[i - 1];
    const after = leaves[end + 1];
    if (before && after) {
      const flags = before.flags & after.flags;
      const link = before.link === after.link ? before.link : -1;
      for (let j = i; j <= end; j++) {
        const leaf = leaves[j] as Leaf;
        leaf.flags = flags;
        leaf.link = link;
      }
    }
    i = end;
  }
}

type Node = { t: "leaf"; leaf: Leaf } | { t: "wrap"; key: string; id: number; children: Node[] };
interface Item {
  leaf: Leaf;
  keys: string[];
}

const keysOf = (leaf: Leaf): string[] => {
  const keys: string[] = [];
  if (leaf.link >= 0) keys.push(`L${leaf.link}`);
  if (leaf.flags & BOLD) keys.push("b");
  if (leaf.flags & ITALIC) keys.push("i");
  if (leaf.flags & STRIKE) keys.push("s");
  if (leaf.flags & UNDERLINE) keys.push("u");
  return keys;
};

// The longest run of leaves that share a mark opens first, so one bold span over a link stays one span.
function nest(items: Item[], counter: { n: number }): Node[] {
  const out: Node[] = [];
  let i = 0;
  while (i < items.length) {
    const first = items[i] as Item;
    if (first.keys.length === 0) {
      out.push({ t: "leaf", leaf: first.leaf });
      i++;
      continue;
    }
    let best = "";
    let bestLength = 0;
    for (const key of first.keys) {
      let j = i + 1;
      while (j < items.length && (items[j] as Item).keys.includes(key)) j++;
      if (j - i > bestLength) {
        best = key;
        bestLength = j - i;
      }
    }
    const slice = items.slice(i, i + bestLength).map((item) => ({ leaf: item.leaf, keys: item.keys.filter((key) => key !== best) }));
    const id = ++counter.n;
    out.push({ t: "wrap", key: best, id, children: nest(slice, counter) });
    i += bestLength;
  }
  return out;
}

const textLeaf = (text: string): Node => ({ t: "leaf", leaf: { kind: "text", text, flags: 0, link: -1 } });

// A parser does not open or close an emphasis span next to white space, so the white space moves out of the span.
function hoist(nodes: Node[]): Node[] {
  const out: Node[] = [];
  for (const node of nodes) {
    if (node.t === "leaf") {
      out.push(node);
      continue;
    }
    node.children = hoist(node.children);
    if (node.key.startsWith("L")) {
      out.push(node);
      continue;
    }
    let lead = "";
    let trail = "";
    const first = node.children[0];
    if (first && first.t === "leaf" && first.leaf.kind === "text") {
      const m = /^\s+/.exec(first.leaf.text);
      if (m) {
        lead = m[0];
        first.leaf = { ...first.leaf, text: first.leaf.text.slice(lead.length) };
      }
    }
    const last = node.children[node.children.length - 1];
    if (last && last.t === "leaf" && last.leaf.kind === "text") {
      const m = /\s+$/.exec(last.leaf.text);
      if (m) {
        trail = m[0];
        last.leaf = { ...last.leaf, text: last.leaf.text.slice(0, last.leaf.text.length - trail.length) };
      }
    }
    node.children = node.children.filter((child) => !(child.t === "leaf" && child.leaf.kind === "text" && child.leaf.text === ""));
    if (lead) out.push(textLeaf(lead));
    if (node.children.length) out.push(node);
    if (trail) out.push(textLeaf(trail));
  }
  return out;
}

interface Piece {
  s: string;
  /** The id of the emphasis wrapper that this piece opens or closes, when it is a Markdown delimiter. */
  w?: number;
  role?: "open" | "close";
  mark?: string;
}

const TAGS: Record<string, [string, string]> = { b: ["<strong>", "</strong>"], i: ["<em>", "</em>"], s: ["<del>", "</del>"], u: ["<u>", "</u>"] };
const DELIMITERS: Record<string, string> = { b: "**", i: "*", s: "~~" };

interface Emit {
  mode: InlineMode;
  hrefs: string[];
  html: ReadonlySet<number>;
}

function emitNodes(nodes: Node[], emit: Emit, pieces: Piece[]): void {
  const table = emit.mode === "cell";
  const html = emit.mode === "html";
  for (const node of nodes) {
    if (node.t === "leaf") {
      const { kind, text } = node.leaf;
      if (kind === "br") pieces.push({ s: block(emit.mode) ? "\\\n" : "<br>" });
      else if (kind === "code") pieces.push({ s: html ? `<code>${escapeHtml(text)}</code>` : codeSpan(text, table) });
      else if (kind === "math") {
        const span = html ? (text.trim() === "" ? "" : escapeHtml(`$${text.replace(/\s+/g, " ").trim()}$`)) : mathSpan(text, table);
        if (span !== "") pieces.push({ s: span, mark: "math" });
      } else pieces.push({ s: html ? escapeHtml(text) : escapeText(text, table) });
      continue;
    }
    if (node.key.startsWith("L")) {
      const href = safeHref(emit.hrefs[Number(node.key.slice(1))] ?? "");
      if (href === null) {
        emitNodes(node.children, emit, pieces);
        continue;
      }
      pieces.push({ s: html ? `<a href="${escapeAttribute(href)}">` : "[" });
      emitNodes(node.children, emit, pieces);
      pieces.push({ s: html ? "</a>" : `](${linkDestination(href)})` });
      continue;
    }
    const tags = TAGS[node.key] as [string, string];
    if (html || node.key === "u" || emit.html.has(node.id)) {
      pieces.push({ s: tags[0] });
      emitNodes(node.children, emit, pieces);
      pieces.push({ s: tags[1] });
    } else {
      const mark = DELIMITERS[node.key] as string;
      pieces.push({ s: mark, w: node.id, role: "open", mark: mark.charAt(0) });
      emitNodes(node.children, emit, pieces);
      pieces.push({ s: mark, w: node.id, role: "close", mark: mark.charAt(0) });
    }
  }
}

const block = (mode: InlineMode) => mode === "block" || mode === "line";

const COMMENT = "<!-- -->";

// `$x$` next to a letter, a digit, or a dollar sign is not math for some parsers, so an empty comment separates them.
function separateMath(pieces: Piece[]): Piece[] {
  const out: Piece[] = [];
  const needs = (ch: string | undefined) => isAlnum(ch) || ch === "$";
  pieces.forEach((piece, k) => {
    if (piece.mark === "math") {
      const before = pieces[k - 1]?.s;
      const after = pieces[k + 1]?.s;
      if (before && needs(charBefore(before, before.length)) && out[out.length - 1]?.s !== COMMENT) out.push({ s: COMMENT });
      out.push(piece);
      if (after && needs(charAt(after, 0))) out.push({ s: COMMENT });
      return;
    }
    out.push(piece);
  });
  return out;
}

// The ids of the wrappers whose delimiter runs a CommonMark parser would not read as a span.
function failingWrappers(pieces: Piece[]): Set<number> {
  const failed = new Set<number>();
  let text = "";
  const starts: number[] = [];
  for (const piece of pieces) {
    starts.push(text.length);
    text += piece.s;
  }
  for (let k = 0; k < pieces.length; k++) {
    const piece = pieces[k] as Piece;
    if (!piece.role) continue;
    let end = k;
    const run = [piece];
    while (end + 1 < pieces.length) {
      const next = pieces[end + 1] as Piece;
      if (!next.role || next.mark !== piece.mark || starts[end + 1] !== (starts[end] as number) + (pieces[end] as Piece).s.length) break;
      run.push(next);
      end++;
    }
    const from = starts[k] as number;
    const to = (starts[end] as number) + (pieces[end] as Piece).s.length;
    const before = charBefore(text, from);
    const after = charAt(text, to);
    const opens = run.filter((p) => p.role === "open");
    const closes = run.filter((p) => p.role === "close");
    if (opens.length && closes.length) for (const p of opens) failed.add(p.w as number);
    else if (opens.length && !leftFlanking(before, after)) for (const p of opens) failed.add(p.w as number);
    else if (closes.length && !rightFlanking(before, after)) for (const p of closes) failed.add(p.w as number);
    k = end;
  }
  return failed;
}

function assemble(tree: Node[], emit: Emit): string {
  const pieces: Piece[] = [];
  emitNodes(tree, emit, pieces);
  return separateMath(pieces).map((p) => p.s).join("");
}

function writeMarkdown(tree: Node[], mode: InlineMode, hrefs: string[]): string {
  const html = new Set<number>();
  for (let pass = 0; pass < 8; pass++) {
    const pieces: Piece[] = [];
    emitNodes(tree, { mode, hrefs, html }, pieces);
    const joined = separateMath(pieces);
    const failed = failingWrappers(joined);
    const before = html.size;
    for (const id of failed) html.add(id);
    if (html.size === before) return joined.map((p) => p.s).join("");
  }
  const all = new Set<number>();
  const mark = (nodes: Node[]) => {
    for (const node of nodes) {
      if (node.t !== "wrap") continue;
      all.add(node.id);
      mark(node.children);
    }
  };
  mark(tree);
  return assemble(tree, { mode, hrefs, html: all });
}

/** Writes inline content as Markdown, or as inline HTML in the mode `html`. */
export function renderInline(content: unknown, mode: InlineMode, lose: Lose): string {
  const hrefs: string[] = [];
  let leaves = readLeaves(content, mode, lose, hrefs);
  if (leaves.length === 0) return "";
  leaves = mergeLeaves(leaves);
  markBreaks(leaves);
  if (block(mode)) {
    let edges = 0;
    while (leaves[0]?.kind === "br") {
      leaves.shift();
      edges++;
    }
    while (leaves[leaves.length - 1]?.kind === "br") {
      leaves.pop();
      edges++;
    }
    if (edges) lose("edge-break", edges);
  }
  const empty = leaves.filter((leaf) => leaf.kind !== "math" || leaf.text.trim() !== "");
  if (empty.length !== leaves.length) lose("empty-formula", leaves.length - empty.length);
  leaves = empty;
  const items = leaves.map((leaf) => ({ leaf, keys: keysOf(leaf) }));
  const tree = hoist(nest(items, { n: 0 }));
  if (mode === "html") return assemble(tree, { mode, hrefs, html: new Set() });
  const text = writeMarkdown(tree, mode, hrefs);
  if (mode === "block") {
    const lines = text.split("\n").map(fixLineStart);
    return fixTextEnd(lines.join("\n"));
  }
  const start = text.startsWith(" ") ? `&#32;${text.slice(1)}` : text.startsWith("\t") ? `&#9;${text.slice(1)}` : text;
  return fixTextEnd(start);
}
