import type { Html, PhrasingContent, Text } from "mdast";
import type { InlineItem, LinkReferenceItem, Props, TextRun } from "./blocks";
import { isLink, isLinkReference, isText } from "./blocks";
import { stringifyMdast } from "./remark";

type Kind = "strong" | "emphasis" | "delete" | "link" | "ref";

interface Wrapper {
  id: string;
  kind: Kind;
  make: (children: PhrasingContent[]) => PhrasingContent;
}

interface Leaf {
  node: PhrasingContent;
  wrappers: Wrapper[];
  order: string[];
  newline?: boolean;
  keepLink?: string;
  atom?: boolean;
}

interface Base {
  kind: "text" | "inlineCode" | "inlineMath";
  wrappers: Wrapper[];
  order: string[];
  double?: boolean;
}

// Only a value that the delimiters cannot change: no dollar sign, no line end, and no space at either end.
const DOUBLE_SAFE = /^[^\s$](?:[^$\n]*[^\s$])?$/;

interface LinkScope {
  head: string | undefined;
  tail: string | undefined;
  mid: string | undefined;
}

const PRIORITY: Kind[] = ["link", "ref", "strong", "emphasis", "delete"];
const WRAP_STYLE: Record<"strong" | "emphasis" | "delete", string> = { strong: "bold", emphasis: "italic", delete: "strike" };

const rawDouble = new WeakSet<object>();

const text = (value: string): Text => ({ type: "text", value });

const baseKind = (entry: string) => entry.split("~")[0];

// A wrapper must not span a leaf that sits inside a link which the first leaf lacks, when the order says the link is outside the wrapper.
function opensOuterLink(first: Leaf, leaf: Leaf, w: Wrapper): boolean {
  const own = leaf.order.findIndex((e) => baseKind(e) === w.kind);
  return leaf.wrappers.some((l) => {
    if ((l.kind !== "link" && l.kind !== "ref") || first.wrappers.some((x) => x.id === l.id)) return false;
    const at = leaf.order.findIndex((e) => baseKind(e) === l.kind);
    return at !== -1 && own !== -1 && at < own;
  });
}

// The longest run of leaves that share a wrapper opens first, so "**a [b](u).**" keeps one strong node.
// A leaf's `order` settles ties, because flat styles carry no nesting order.
function nestLeaves(leaves: Leaf[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  let i = 0;
  while (i < leaves.length) {
    const leaf = leaves[i] as Leaf;
    if (leaf.wrappers.length === 0) {
      out.push(leaf.node);
      i++;
      continue;
    }
    let best: { w: Wrapper; len: number; rank: number } | null = null;
    for (const w of leaf.wrappers) {
      let j = i;
      while (j < leaves.length && (leaves[j] as Leaf).wrappers.some((x) => x.id === w.id) && !(j > i && opensOuterLink(leaf, leaves[j] as Leaf, w))) j++;
      const rank = ((leaf.order.findIndex((e) => e.split("~")[0] === w.kind) + 1 || 99) * 10) + PRIORITY.indexOf(w.kind);
      if (!best || j - i > best.len || (j - i === best.len && rank < best.rank)) best = { w, len: j - i, rank };
    }
    const chosen = best as { w: Wrapper; len: number };
    const run = leaves.slice(i, i + chosen.len).map((l) => ({ ...l, wrappers: l.wrappers.filter((x) => x.id !== chosen.w.id) }));
    out.push(chosen.w.make(nestLeaves(run)));
    i += chosen.len;
  }
  return out;
}

function mergeText(nodes: PhrasingContent[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  for (const node of nodes) {
    const last = out[out.length - 1];
    if (node.type === "text" && last && last.type === "text") last.value += node.value;
    else out.push(node);
    if ("children" in node) node.children = mergeText(node.children as PhrasingContent[]);
  }
  return out;
}

// A "\n" in BlockNote text is a hard break; in a table cell it is the "<br>" html node.
const newlineNode = (table: boolean): PhrasingContent => (table ? ({ type: "html", value: "<br>" } as Html) : { type: "break" });

// BlockNote keeps no marks on a line break and glues it to the run before it, so every newline is split off
// here and gets its wrappers back in `placeNewlines`.
function runLeaves(
  run: TextRun,
  base: Base,
  table: boolean,
  inside: LinkScope,
  softAt: ReadonlySet<number>,
  start: number,
): Leaf[] {
  // A code or math span keeps its soft breaks inside one node.
  if (base.kind !== "text" && !run.text.includes("\n")) {
    const value = Array.from(run.text, (ch, k) => (softAt.has(start + k) ? "\n" : ch)).join("");
    return [{ node: spanNode(base, value), wrappers: base.wrappers, order: base.order }];
  }
  const pieces: { text: string; soft: boolean }[] = [];
  let from = 0;
  for (let k = 0; k < run.text.length; k++) {
    if (!softAt.has(start + k)) continue;
    pieces.push({ text: run.text.slice(from, k), soft: false }, { text: "\n", soft: true });
    from = k + 1;
  }
  pieces.push({ text: run.text.slice(from), soft: false });

  const leaves: Leaf[] = [];
  for (const piece of pieces) {
    if (piece.soft) {
      leaves.push({ node: text("\n"), wrappers: base.wrappers, order: base.order });
      continue;
    }
    const parts = piece.text.split("\n");
    const first = parts.findIndex((p) => p !== "");
    const last = parts.findLastIndex((p) => p !== "");
    parts.forEach((part, k) => {
      if (k) {
        const keepLink = first === -1 || k <= first ? inside.head : k > last ? inside.tail : inside.mid;
        leaves.push({ node: newlineNode(table), wrappers: [], order: [], newline: true, keepLink });
      }
      if (part === "") return;
      leaves.push({ node: base.kind === "text" ? text(part) : spanNode(base, part), wrappers: base.wrappers, order: base.order });
    });
  }
  return leaves;
}

// A newline stays inside the emphasis wrappers that its two non-newline neighbours share,
// and inside a link only when it lay inside the link item.
function placeNewlines(leaves: Leaf[]): void {
  const isLinkKind = (w: Wrapper) => w.kind === "link" || w.kind === "ref";
  for (let k = 0; k < leaves.length; k++) {
    if (!(leaves[k] as Leaf).newline) continue;
    let end = k;
    while (end + 1 < leaves.length && (leaves[end + 1] as Leaf).newline) end++;
    const prev = leaves[k - 1];
    const next = leaves[end + 1];
    if (prev && next) {
      for (let j = k; j <= end; j++) {
        const leaf = leaves[j] as Leaf;
        leaf.wrappers = prev.wrappers.filter((w) => next.wrappers.some((x) => x.id === w.id) && (!isLinkKind(w) || w.id === leaf.keepLink));
        leaf.order = prev.order;
      }
    }
    k = end;
  }
}

// The editor puts a mark on an atom, but Yjs keeps no mark of a non-text node. A run of atoms takes the wrappers that
// the leaves on both sides share, so that one bold span or one link stays one span after the user applies it.
function joinAtoms(leaves: Leaf[]): void {
  const isLinkKind = (w: Wrapper) => w.kind === "link" || w.kind === "ref";
  for (let k = 0; k < leaves.length; k++) {
    if (!(leaves[k] as Leaf).atom) continue;
    let end = k;
    while (end + 1 < leaves.length && ((leaves[end + 1] as Leaf).atom || (leaves[end + 1] as Leaf).newline)) end++;
    let before = k - 1;
    while (before >= 0 && (leaves[before] as Leaf).newline) before--;
    let after = end + 1;
    while (after < leaves.length && (leaves[after] as Leaf).newline) after++;
    const prev = leaves[before];
    const next = leaves[after];
    if (prev && next) {
      const shared = prev.wrappers.filter((w) => next.wrappers.some((x) => x.id === w.id));
      for (let j = k; j <= end; j++) {
        const leaf = leaves[j] as Leaf;
        if (!leaf.atom) continue;
        const isLinkNode = leaf.node.type === "link" || leaf.node.type === "linkReference";
        const added = shared.filter((w) => !(isLinkKind(w) && isLinkNode) && !leaf.wrappers.some((x) => (isLinkKind(x) && isLinkKind(w)) || x.kind === w.kind));
        if (added.length === 0) continue;
        leaf.wrappers = [...leaf.wrappers, ...added];
        if (leaf.order.length === 0) leaf.order = prev.order;
      }
    }
    k = end;
  }
}

function doubleMath(value: string): Html {
  const node: Html = { type: "html", value: `$$${value}$$` };
  rawDouble.add(node);
  return node;
}

// A break next to a span is a separate leaf, so it never changes the form of the span.
function spanNode(base: Base, value: string): PhrasingContent {
  if (base.kind === "inlineMath" && base.double && DOUBLE_SAFE.test(value)) return doubleMath(value);
  return { type: base.kind, value } as PhrasingContent;
}

const isMath = (node: PhrasingContent | undefined) => !!node && ((node.type as string) === "inlineMath" || rawDouble.has(node));

// A raw "$$x$$" that touches another math span joins it ("$$x$$$y$" is plain text), so it takes the "$x$" form.
function splitMathSpans(nodes: PhrasingContent[]): PhrasingContent[] {
  return nodes.map((node, k) => {
    if ("children" in node) return { ...node, children: splitMathSpans(node.children as PhrasingContent[]) } as PhrasingContent;
    if (!rawDouble.has(node) || !(isMath(nodes[k - 1]) || isMath(nodes[k + 1]))) return node;
    return { type: "inlineMath", value: (node as Html).value.slice(2, -2) } as unknown as PhrasingContent;
  });
}

// A break at the start or end of a paragraph has no Markdown form: a lone "\\" there is literal text.
function trimBreaks(leaves: Leaf[]): void {
  while (leaves.length && (leaves[0] as Leaf).newline) leaves.shift();
  while (leaves.length && (leaves[leaves.length - 1] as Leaf).newline) leaves.pop();
}

const isBreak = (node: PhrasingContent | undefined) =>
  !!node && (node.type === "break" || (node.type === "html" && node.value === "<br>"));

// remark-stringify writes a space that flanks an emphasis mark as a character reference, and the
// result is no longer emphasis. The space moves out of the mark instead.
function hoistSpace(nodes: PhrasingContent[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  for (const node of nodes) {
    if (node.type !== "strong" && node.type !== "emphasis" && node.type !== "delete") {
      if ("children" in node) node.children = hoistSpace(node.children as PhrasingContent[]);
      out.push(node);
      continue;
    }
    const kids = hoistSpace(node.children);
    const firstKid = kids[0];
    const lastKid = kids[kids.length - 1];
    let lead = "";
    let trail = "";
    if (firstKid?.type === "text") {
      const m = /^\s+/.exec(firstKid.value);
      if (m) {
        lead = m[0];
        firstKid.value = firstKid.value.slice(lead.length);
      }
    }
    if (lastKid?.type === "text") {
      const m = /\s+$/.exec(lastKid.value);
      if (m) {
        trail = m[0];
        lastKid.value = lastKid.value.slice(0, lastKid.value.length - trail.length);
      }
    }
    const kept = kids.filter((k) => !(k.type === "text" && k.value === ""));
    if (lead) out.push(text(lead));
    if (kept.length) out.push({ ...node, children: kept } as PhrasingContent);
    if (trail) out.push(text(trail));
  }
  return out;
}

// Spaces at a line edge have no meaning in Markdown, and a stringifier would write them as character references.
function trimLineEdges(nodes: PhrasingContent[], atStart = true, atEnd = true): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  nodes.forEach((node, k) => {
    const prev = nodes[k - 1];
    const next = nodes[k + 1];
    const start = k === 0 ? atStart : isBreak(prev);
    const end = k === nodes.length - 1 ? atEnd : isBreak(next);
    if ("children" in node && (node.type === "strong" || node.type === "emphasis" || node.type === "delete" || node.type === "link" || node.type === "linkReference")) {
      out.push({ ...node, children: trimLineEdges(node.children, start, end) } as PhrasingContent);
      return;
    }
    if (node.type !== "text") {
      out.push(node);
      return;
    }
    let value = node.value;
    if (start) value = value.replace(/^[ \t]+/, "");
    if (end) value = value.replace(/[ \t]+$/, "");
    if (value !== "") out.push({ ...node, value });
  });
  return out;
}

// An HTML line that starts a block would end the paragraph, and the stringifier then replaces the break with a
// backslash and a space. The break joins the HTML node, and four spaces of indent keep the line in the paragraph.
const breakKeptCache = new Map<string, boolean>();

function breakKept(value: string): boolean {
  const known = breakKeptCache.get(value);
  if (known !== undefined) return known;
  const kept = stringifyMdast({ type: "root", children: [{ type: "paragraph", children: [text("a"), { type: "break" }, { type: "html", value }] }] }).startsWith("a\\\n");
  if (breakKeptCache.size >= 500) breakKeptCache.clear();
  breakKeptCache.set(value, kept);
  return kept;
}

function joinBreakToHtml(nodes: PhrasingContent[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  let breaks = 0;
  for (const node of nodes) {
    if (node.type === "break") {
      breaks++;
      out.push(node);
      continue;
    }
    if (node.type === "html" && breaks > 0 && !breakKept(node.value)) {
      // The stringifier mangles a break that comes right before a raw node, so all the breaks join the node.
      out.length -= breaks;
      out.push({ type: "html", value: `${"\\\n".repeat(breaks)}    ${node.value}` });
    } else if ("children" in node) out.push({ ...node, children: joinBreakToHtml(node.children as PhrasingContent[]) } as PhrasingContent);
    else out.push(node);
    breaks = 0;
  }
  return out;
}

export interface InlineFromOptions {
  table?: boolean;
  /** Offsets in the flat text of the spaces that must be written as soft line breaks. */
  softOffsets?: readonly number[];
  /** False where a hard break has no Markdown form (an ATX heading): the stringifier then writes a space. */
  lineBreaks?: boolean;
}

// An inline type that the profile does not know is written as its text, so that a save never throws.
function textOfUnknown(item: { content?: unknown }): string {
  if (!Array.isArray(item.content)) return "";
  return item.content.map((part: unknown) => (typeof part === "string" ? part : String((part as { text?: unknown }).text ?? ""))).join("");
}

const orderOf = (nest: unknown): string[] => (typeof nest === "string" && nest ? nest.split(">") : []);
const entryOf = (nest: unknown, kind: string) => orderOf(nest).find((e) => e.split("~")[0] === kind) ?? kind;

function addWrappers(styles: Props, link: Wrapper | null): Wrapper[] {
  const ws: Wrapper[] = [];
  if (link) ws.push(link);
  for (const kind of ["strong", "emphasis", "delete"] as const) {
    if (styles[WRAP_STYLE[kind]]) ws.push({ id: entryOf(styles["nest"], kind), kind, make: (children) => ({ type: kind, children }) as PhrasingContent });
  }
  return ws;
}

const linkWrapper = (kind: "link" | "ref", a: Props, nest: unknown): Wrapper =>
  kind === "link"
    ? {
        id: `l\0${a["href"]}\0${a["title"] ?? ""}\0${entryOf(nest, "link")}`,
        kind: "link",
        make: (children) => ({ type: "link", url: String(a["href"]), title: (a["title"] as string | undefined) ?? null, children }),
      }
    : {
        id: `r\0${a["identifier"]}\0${a["label"]}\0${a["referenceType"]}\0${entryOf(nest, "ref")}`,
        kind: "ref",
        make: (children) => ({
          type: "linkReference",
          identifier: String(a["identifier"]),
          label: (a["label"] as string | undefined) ?? null,
          referenceType: a["referenceType"] as "full" | "collapsed" | "shortcut",
          children,
        }),
      };

function baseOf(styles: Props, link: Wrapper | undefined, table: boolean): Base {
  return {
    kind: styles["code"] ? "inlineCode" : styles["inlineMath"] ? "inlineMath" : "text",
    wrappers: addWrappers(styles, link ?? null),
    order: orderOf(styles["nest"]),
    double: !!styles["mathDouble"] && !table,
  };
}

function atomWrappers(p: Props): Wrapper[] {
  const ws: Wrapper[] = [];
  if (p["href"] !== undefined) ws.push(linkWrapper("link", { href: p["href"], title: p["linkTitle"] }, p["nest"]));
  else if (p["refId"] !== undefined) ws.push(linkWrapper("ref", { identifier: p["refId"], label: p["refLabel"], referenceType: p["refType"] }, p["nest"]));
  ws.push(...addWrappers({ bold: p["bold"], italic: p["italic"], strike: p["strike"], nest: p["nest"] }, null));
  return ws;
}

function atomNode(item: InlineItem, p: Props): PhrasingContent | null {
  switch (item.type) {
    case "inlineImage":
      return { type: "image", url: String(p["url"]), alt: String(p["alt"] ?? ""), title: (p["title"] as string | undefined) ?? null };
    case "imageReference":
      return {
        type: "imageReference",
        identifier: String(p["identifier"]),
        label: (p["label"] as string | undefined) ?? null,
        alt: String(p["alt"] ?? ""),
        referenceType: p["referenceType"] as "full" | "collapsed" | "shortcut",
      };
    case "footnoteReference":
      return { type: "footnoteReference", identifier: String(p["identifier"]), label: (p["label"] as string | undefined) ?? null };
    case "htmlInline":
      return { type: "html", value: String(p["value"]) };
    case "emptyLinkReference":
      return {
        type: "linkReference",
        identifier: String(p["identifier"]),
        label: (p["label"] as string | undefined) ?? null,
        referenceType: p["referenceType"] as "full" | "collapsed" | "shortcut",
        children: [],
      };
    case "emptyLink":
      return { type: "link", url: String(p["url"]), title: (p["title"] as string | undefined) ?? null, children: [] };
    default: {
      const value = textOfUnknown(item as { content?: unknown });
      return value ? { type: "text", value } : null;
    }
  }
}

export function inlineFromBlocks(content: readonly (InlineItem | string)[] | undefined, options: InlineFromOptions = {}): PhrasingContent[] {
  const table = options.table ?? false;
  const softAt = new Set(options.softOffsets ?? []);
  const leaves: Leaf[] = [];
  let cursor = 0;

  const addRun = (run: TextRun, linkOf?: (nest: unknown) => Wrapper, k = 0, count = 1) => {
    const styles: Props = run.styles;
    const link = linkOf?.(styles["nest"]);
    const base = baseOf(styles, link, table);
    const scope: LinkScope = { head: k > 0 ? link?.id : undefined, tail: k < count - 1 ? link?.id : undefined, mid: link?.id };
    for (const leaf of runLeaves(run, base, table, scope, softAt, cursor)) leaves.push(leaf);
    cursor += run.text.length;
  };

  for (const item of content ?? []) {
    if (typeof item === "string") {
      addRun({ type: "text", text: item, styles: {} });
      continue;
    }
    if (isText(item)) {
      addRun(item);
      continue;
    }
    if (isLink(item)) {
      // BlockNote merges adjacent links with one href, so each run carries its own title.
      item.content.forEach((r, k) =>
        addRun(r, (nest) => linkWrapper("link", { href: item.href, title: r.styles["linkTitle"] }, nest), k, item.content.length),
      );
      continue;
    }
    if (isLinkReference(item)) {
      const lw = (nest: unknown) => linkWrapper("ref", (item as LinkReferenceItem).props, nest);
      item.content.forEach((r, k) => addRun(r, lw, k, item.content.length));
      continue;
    }
    const p: Props = item.props ?? {};
    const ws = atomWrappers(p);
    cursor += 1;
    const node = atomNode(item, p);
    if (node) leaves.push({ node, wrappers: ws, order: orderOf(p["nest"]), atom: true });
  }
  if (!table) trimBreaks(leaves);
  joinAtoms(leaves);
  placeNewlines(leaves);
  const nodes = splitMathSpans(trimLineEdges(hoistSpace(mergeText(nestLeaves(leaves)))));
  return options.lineBreaks === false ? nodes : joinBreakToHtml(nodes);
}
