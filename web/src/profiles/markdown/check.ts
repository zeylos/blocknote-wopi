import type { Nodes, Root, RootContent, PhrasingContent, Table } from "mdast";
import type { MdBlock } from "./blocks";
import { MILD_KINDS } from "../check-result";
import { openEnvelope } from "./envelope";
import { readMarkdown } from "./read";
import { parseMarkdown } from "./remark";
import { blocksToMarkdown } from "./serialise";
import { alertHead } from "./to-blocks";
import type { BlockLabel, ChangeKind, CheckItem, CheckResult, ProfileBlock } from "../types";

/** Entries that the result keeps. The message of the page shows them all. */
export const MAX_ITEMS = 5;
// Above this product of two sequence lengths the diff pairs the blocks by index, to bound the time.
const MAX_DIFF_CELLS = 4_000_000;

/** What the check compares for one leaf block of the Markdown tree. */
export interface Rec {
  /** The containers of the block: `quote`, `ul`, `ol`, `fn`. A list item is `ul` or `ol`. */
  path: string;
  type: string;
  line: number;
  /** The words, with one space for each run of white space. */
  text: string;
  /** The inline styles for each character, as run lengths, with no link. */
  styles: string;
  /** The source form of each math span in order: `M` for `$$x$$`, `m` for `$x$`. */
  forms: string;
  /** The link of each character, as run lengths. */
  linkRuns: string;
  /** The link addresses and titles in order. */
  links: string;
  /** The exact content of a code, math, HTML, or front matter block. */
  code: string;
  /** The language of a code block, or the alignment of the columns of a table. */
  attr: string;
  /** The state of a task item that starts with this block. */
  checked: boolean | null;
  /** This block is the first block of a list item. */
  itemStart: boolean;
  /** The start number of the ordered list that this block starts, or an empty string. */
  start: string;
}

// Only the white space of Markdown collapses: a no-break space or another Unicode space is content.
const MARKDOWN_SPACE = /[ \t\n\r\f\v]/;

class Inline {
  text = "";
  private forms = "";
  private lastSpace = true;
  private runs: { style: string; link: string; length: number }[] = [];

  add(value: string, style = "", link = ""): void {
    for (const ch of value) {
      const space = MARKDOWN_SPACE.test(ch);
      if (space && this.lastSpace) continue;
      this.lastSpace = space;
      this.put(space ? " " : ch, style, link);
    }
  }

  math(value: string, form: "M" | "m", style: string, link: string): void {
    this.forms += form;
    this.add(value, style, link);
  }

  separator(mark: string): void {
    this.lastSpace = true;
    this.put(mark, "", "");
  }

  hardBreak(): void {
    this.lastSpace = true;
    this.put("\n", "", "");
  }

  private put(ch: string, style: string, link: string): void {
    this.text += ch;
    const last = this.runs[this.runs.length - 1];
    if (last && last.style === style && last.link === link) last.length += ch.length;
    else this.runs.push({ style, link, length: ch.length });
  }

  finish(): Pick<Rec, "text" | "styles" | "forms" | "linkRuns" | "links"> {
    // A trailing space comes from the end of a line, so it is not content.
    if (this.text.endsWith(" ")) {
      this.text = this.text.slice(0, -1);
      const last = this.runs[this.runs.length - 1];
      if (last && --last.length === 0) this.runs.pop();
    }
    const links: string[] = [];
    for (const run of this.runs) if (run.link && links[links.length - 1] !== run.link) links.push(run.link);
    return {
      text: this.text,
      forms: this.forms,
      styles: this.runs.map((r) => `${r.style}:${r.length}`).join(","),
      linkRuns: this.runs.map((r) => `${r.link ? 1 : 0}:${r.length}`).join(","),
      links: links.join("\n"),
    };
  }
}

const sortChars = (value: string) => [...value].sort().join("");

const LITERAL_URL = /^(?:https?:\/\/|www\.)/i;

// GFM reads a bare address as a link only after white space or one of `*`, `_`, `~`, `(`. The Markdown parser of the
// page is more generous, so a bare address after another character (for example `src="https://...`) is no link for the host.
function isLinkForHost(node: Extract<PhrasingContent, { type: "link" }>, source: string): boolean {
  const offset = node.position?.start.offset;
  if (offset === undefined) return true;
  const first = source.charAt(offset);
  if (first === "[" || first === "<" || !LITERAL_URL.test(source.slice(offset, offset + 8))) return true;
  return offset === 0 || /[\s*_~(]/.test(source.charAt(offset - 1));
}

/** The text that the tree came from, and whether a bare address that the host would not read is no link. */
interface View {
  source: string;
  hostLinks: boolean;
}

const NO_VIEW: View = { source: "", hostLinks: false };

// `$$x$$` and `$x$` are one node type in the tree. GitHub shows the first as display math, so a change of form is reported.
function isDoubleMath(node: PhrasingContent, source: string): boolean {
  const start = node.position?.start.offset;
  return start !== undefined && source.startsWith("$$", start);
}

const withMark = (style: string, mark: string) => (style.includes(mark) ? style : sortChars(style + mark));

function addLeaf(node: PhrasingContent, out: Inline, style: string, link: string, view: View): void {
  switch (node.type) {
    case "text":
      out.add(node.value, style, link);
      break;
    case "inlineCode":
      out.add(node.value, withMark(style, "c"), link);
      break;
    case "image":
      out.add(`[img ${node.url} ${node.alt ?? ""} ${node.title ?? ""}]`, style, link);
      break;
    case "imageReference":
      out.add(`[img ref ${node.identifier} ${node.alt ?? ""}]`, style, link);
      break;
    case "footnoteReference":
      out.add(`[^${node.identifier}]`, style, link);
      break;
    case "html":
      out.add(node.value, style, link);
      break;
    default: {
      const other = node as { type: string; value?: unknown };
      if (other.type === "inlineMath" && typeof other.value === "string") out.math(other.value, isDoubleMath(node, view.source) ? "M" : "m", withMark(style, "m"), link);
      else throw new Error(`unsupported inline node: ${other.type}`);
    }
  }
}

function addInline(nodes: readonly PhrasingContent[], out: Inline, style: string, link: string, view: View = NO_VIEW): void {
  for (const node of nodes) {
    switch (node.type) {
      case "strong":
        addInline(node.children, out, withMark(style, "b"), link, view);
        break;
      case "emphasis":
        addInline(node.children, out, withMark(style, "i"), link, view);
        break;
      case "delete":
        addInline(node.children, out, withMark(style, "s"), link, view);
        break;
      case "link":
        addInline(node.children, out, style, view.hostLinks && !isLinkForHost(node, view.source) ? link : `${node.url}\n${node.title ?? ""}`, view);
        break;
      case "linkReference":
        addInline(node.children, out, style, `ref ${node.identifier}`, view);
        break;
      case "break":
        out.hardBreak();
        break;
      default:
        addLeaf(node, out, style, link, view);
    }
  }
}

const NO_FIELDS = { text: "", styles: "", linkRuns: "", links: "", forms: "", code: "", attr: "", checked: null, itemStart: false, start: "" } as const;

function tableRec(table: Table, path: string, view: View): Rec {
  const width = Math.max(0, ...table.children.map((row) => row.children.length));
  const out = new Inline();
  for (const row of table.children) {
    for (let i = 0; i < width; i++) {
      const cell = row.children[i];
      if (cell) addInline(cell.children as PhrasingContent[], out, "", "", view);
      out.separator("\u0001");
    }
    out.separator("\u0002");
  }
  const align = Array.from({ length: width }, (_, i) => table.align?.[i] ?? "none");
  return { ...NO_FIELDS, path, type: "table", line: table.position?.start.line ?? 0, ...out.finish(), attr: `${table.children[0]?.children.length ?? 0}|${align.join(",")}` };
}

type Base = typeof NO_FIELDS & { path: string; line: number };

function inlineParts(children: PhrasingContent[], view: View): ReturnType<Inline["finish"]> {
  const inline = new Inline();
  addInline(children, inline, "", "", view);
  return inline.finish();
}

function collectLeaf(node: RootContent, base: Base, path: string, out: Rec[], view: View): void {
  switch (node.type) {
    case "paragraph": {
      const parts = inlineParts(node.children, view);
      if (parts.text !== "") out.push({ ...base, type: "paragraph", ...parts });
      break;
    }
    case "heading":
      out.push({ ...base, type: `heading${node.depth}`, ...inlineParts(node.children, view) });
      break;
    case "thematicBreak":
      out.push({ ...base, type: "divider" });
      break;
    case "code":
      out.push({ ...base, type: "code", code: node.value.replace(/\s+$/, ""), attr: `${node.lang ?? ""} ${node.meta ?? ""}` });
      break;
    case "html":
      out.push({ ...base, type: "html", code: node.value.replace(/\s+$/, "") });
      break;
    case "yaml":
    case "toml":
      out.push({ ...base, type: "front-matter", code: node.value, attr: node.type });
      break;
    case "definition":
      out.push({ ...base, type: "definition", text: node.identifier, links: `${node.url}\n${node.title ?? ""}` });
      break;
    case "table":
      out.push(tableRec(node, path, view));
      break;
    default: {
      const other = node as { type: string; value?: unknown };
      if (other.type === "math" && typeof other.value === "string") {
        out.push({ ...base, type: "math", code: other.value.replace(/\s+$/, ""), attr: String((node as { meta?: string }).meta ?? "") });
      } else throw new Error(`unsupported block node: ${other.type}`);
    }
  }
}

function quoteChildren(node: Extract<RootContent, { type: "blockquote" }>, path: string, view: View): readonly RootContent[] {
  const head = alertHead(node, view.source, path === "");
  // A tag line with trailing spaces ends with a hard break. The save writes a newline there, which GitHub reads the same.
  const first = node.children[0];
  return head?.hardBreak && first?.type === "paragraph" ? [{ ...first, children: first.children.map((c, i) => (i === 1 ? { type: "text" as const, value: " " } : c)) }, ...node.children.slice(1)] : node.children;
}

function collectList(node: Extract<RootContent, { type: "list" }>, base: Base, path: string, out: Rec[], view: View): void {
  for (const [index, item] of node.children.entries()) {
    const first = out.length;
    collect(item.children, `${path}>${node.ordered ? "ol" : "ul"}`, out, view);
    if (out.length === first) out.push({ ...base, line: item.position?.start.line ?? base.line, path: `${path}>${node.ordered ? "ol" : "ul"}`, type: "empty-item" });
    const head = out[first];
    if (!head) continue;
    head.itemStart = true;
    if (node.ordered && index === 0) head.start = String(node.start ?? 1);
    if (item.checked != null && head.checked === null) head.checked = item.checked;
  }
}

function collect(nodes: readonly RootContent[], path: string, out: Rec[], view: View): void {
  for (const node of nodes) {
    const line = "position" in node ? (node.position?.start.line ?? 0) : 0;
    const base = { ...NO_FIELDS, path, line };
    switch (node.type) {
      case "blockquote":
        collect(quoteChildren(node, path, view), `${path}>quote`, out, view);
        break;
      case "footnoteDefinition":
        out.push({ ...base, type: "footnote-start", text: node.identifier });
        collect(node.children, `${path}>fn`, out, view);
        break;
      case "list":
        collectList(node, base, path, out, view);
        break;
      default:
        collectLeaf(node, base, path, out, view);
    }
  }
}

/**
 * `source` is the text that `tree` came from. With `hostLinks`, a bare address that the host would not read is no link.
 * Without `source`, a tag line of a note reads as one with a hard break from trailing spaces.
 */
export const recordsOf = (tree: Root, source = "", hostLinks = source !== ""): Rec[] => {
  const out: Rec[] = [];
  collect(tree.children, "", out, { source, hostLinks });
  return out;
};

const keyOf = (r: Rec): string => [r.path, r.type, r.text, r.styles, r.forms, r.linkRuns, r.links, r.code, r.attr, r.checked, r.itemStart, r.start].join("\u0000");

const CONTAINER_LABEL: Record<string, BlockLabel> = { ul: "list", ol: "list", quote: "quote", fn: "footnote" };

function labelOf(r: Rec): BlockLabel {
  const type = r.type.startsWith("heading") ? "heading" : r.type;
  const inner = r.path.slice(r.path.lastIndexOf(">") + 1);
  switch (type) {
    case "paragraph":
    case "empty-item":
    case "footnote-start":
      return CONTAINER_LABEL[inner] ?? "paragraph";
    case "heading":
    case "code":
    case "math":
    case "html":
    case "table":
    case "definition":
    case "divider":
    case "front-matter":
      return type;
    default:
      return "paragraph";
  }
}

const structureOf = (r: Rec): string => `${r.path}\u0000${r.type}\u0000${r.itemStart}\u0000${r.start}`;

function alignKind(a: string, b: string): ChangeKind | null {
  if (a === b) return null;
  const left = a.split("|")[1]!.split(",");
  const right = b.split("|")[1]!.split(",");
  if (left.length !== right.length) return "align";
  return left.every((x, i) => x === right[i] || (x === "left" && right[i] === "none")) ? "align-left" : "align";
}

function classify(a: Rec, b: Rec): CheckItem | null {
  const item = (kind: ChangeKind, extra: Partial<CheckItem> = {}): CheckItem => ({ kind, line: a.line, ...extra });
  if (structureOf(a) !== structureOf(b)) return item("structure", { from: labelOf(a), to: labelOf(b) });
  if (a.type === "table" && a.attr.split("|")[0] !== b.attr.split("|")[0]) return item("columns");
  if (a.text !== b.text) return item("text");
  if (a.code !== b.code) return item("code", { from: labelOf(a) });
  if (a.type === "table") {
    const kind = alignKind(a.attr, b.attr);
    if (kind) return item(kind);
  } else if (a.attr !== b.attr) return item("code", { from: labelOf(a) });
  if (a.links !== b.links) return item("link");
  if (a.styles !== b.styles || a.linkRuns !== b.linkRuns) return item("inline");
  if (a.checked !== b.checked) return item("task");
  if (a.forms !== b.forms) return item(a.forms.length === b.forms.length ? "math-form" : "inline");
  return null;
}

/** Pairs of equal blocks as index pairs, in order. */
function matchedPairs(a: readonly string[], b: readonly string[]): [number, number][] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const pairs: [number, number][] = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);
  const n = endA - start;
  const m = endB - start;
  if (n > 0 && m > 0 && n * m <= MAX_DIFF_CELLS) {
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = a[start + i] === b[start + j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        pairs.push([start + i, start + j]);
        i++;
        j++;
      } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) i++;
      else j++;
    }
  }
  for (let k = 0; endA + k < a.length; k++) pairs.push([endA + k, endB + k]);
  return pairs;
}

export function diffRecords(a: readonly Rec[], b: readonly Rec[]): CheckItem[] {
  const keysA = a.map(keyOf);
  const keysB = b.map(keyOf);
  const pairs = matchedPairs(keysA, keysB);
  pairs.push([a.length, b.length]);
  const items: CheckItem[] = [];
  let i = 0;
  let j = 0;
  for (const [ma, mb] of pairs) {
    const gapA = a.slice(i, ma);
    const gapB = b.slice(j, mb);
    for (let k = 0; k < Math.max(gapA.length, gapB.length); k++) {
      const left = gapA[k];
      const right = gapB[k];
      if (left && right) {
        const found = classify(left, right);
        if (found) items.push(found);
      } else if (left) items.push({ kind: "lost", line: left.line, from: labelOf(left) });
      else if (right) items.push({ kind: "added", line: (gapA[gapA.length - 1] ?? a[i - 1])?.line ?? null, to: labelOf(right) });
    }
    i = ma + 1;
    j = mb + 1;
  }
  return items;
}

interface AlertRef {
  tag: string;
  line: number;
}

// Only a real quote counts: a marker in a code block or in an HTML block is not a quote.
function alertsOf(tree: Root, source: string): AlertRef[] {
  const out: AlertRef[] = [];
  const top = new Set<Nodes>(tree.children);
  const stack: Nodes[] = [tree];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node.type === "blockquote") {
      const head = alertHead(node, source, top.has(node));
      if (head) out.push({ tag: head.tag.toUpperCase(), line: node.position?.start.line ?? 0 });
    }
    if ("children" in node) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return out;
}

function alertItems(before: AlertRef[], after: AlertRef[]): CheckItem[] {
  if (before.length === after.length && before.every((x, i) => x.tag === after[i]?.tag)) return [];
  const index = before.findIndex((x, i) => x.tag !== after[i]?.tag);
  return [{ kind: "alert", line: (before[index === -1 ? before.length - 1 : index] ?? before[0])?.line ?? null }];
}

/** The class of a list of changes: risky first, mild last, the first five kept. */
export function summarise(items: CheckItem[]): CheckResult {
  if (items.length === 0) return { class: "none" };
  const risky = items.filter((x) => !MILD_KINDS.has(x.kind));
  const mild = items.filter((x) => MILD_KINDS.has(x.kind));
  return { class: risky.length > 0 ? "risky" : "mild", items: [...risky, ...mild].slice(0, MAX_ITEMS), total: items.length };
}

function compareTrees(before: Root, beforeText: string, after: Root, afterText: string): CheckItem[] {
  return [...diffRecords(recordsOf(before, beforeText), recordsOf(after, afterText, false)), ...alertItems(alertsOf(before, beforeText), alertsOf(after, afterText))];
}

/** The changes between a Markdown text and the text that the first save writes for it. Formatting alone is no change. */
export const compareMarkdown = (before: string, after: string): CheckItem[] => compareTrees(parseMarkdown(before), before, parseMarkdown(after), after);

/**
 * The check at open, for a file that the parse has just read: blocks, file, blocks, file. It compares the Markdown tree
 * of the file with the tree of the file that the first save writes, and the first save with the second one.
 * Formatting that does not change what a reader sees is not a change (a bullet, a list number, a setext heading).
 * `text`, `tree`, and `blocks` are what `readMarkdown` gave for the file. The check does not change them.
 */
export function checkOpened(text: string, tree: Root, blocks: readonly MdBlock[]): CheckResult {
  try {
    const saved = blocksToMarkdown(blocks as unknown as ProfileBlock[]);
    const reread = readMarkdown(saved);
    if (!reread.ok) return { class: "risky", items: [{ kind: "failed", line: null }], total: 1 };
    const items = compareTrees(tree, text, reread.tree, saved);
    if (blocksToMarkdown(reread.blocks as unknown as ProfileBlock[]) !== saved) items.push({ kind: "unstable", line: null });
    return summarise(items);
  } catch {
    return { class: "risky", items: [{ kind: "failed", line: null }], total: 1 };
  }
}

/** The check for a caller that has only the bytes: it reads the file first. The parse worker uses `checkOpened`. */
export function checkMarkdown(bytes: Uint8Array): CheckResult {
  try {
    const envelope = openEnvelope(bytes);
    if (!envelope) return { class: "unchecked", reason: "failed" };
    const read = readMarkdown(envelope.text);
    if (!read.ok) return { class: "risky", items: [{ kind: "failed", line: null }], total: 1 };
    return checkOpened(envelope.text, read.tree, read.blocks);
  } catch {
    return { class: "risky", items: [{ kind: "failed", line: null }], total: 1 };
  }
}
