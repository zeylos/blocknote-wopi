import type { PhrasingContent } from "mdast";
import type { AtomItem, InlineItem, LinkItem, LinkReferenceItem, Props, Styles, TextRun } from "./blocks";
import { encodeWrap } from "./wrap";

const STYLE_OF = { strong: "bold", emphasis: "italic", delete: "strike" } as const;
const WRAPPERS: Record<string, string> = { strong: "strong", emphasis: "emphasis", delete: "delete", link: "link", linkReference: "ref" };
const ATOM_FLAGS = ["href", "linkTitle", "refId", "refLabel", "refType", "bold", "italic", "strike"] as const;

interface Ctx {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  href?: string;
  linkTitle?: string;
  refId?: string;
  refLabel?: string;
  refType?: string;
  chain: string[];
}

interface Leaf {
  text?: string;
  atom?: string;
  props?: Props;
  ctx: Ctx;
  extra?: Styles;
}

type Marked = PhrasingContent & { gen?: number };
type Wrapper = Extract<PhrasingContent, { type: "strong" | "emphasis" | "delete" | "link" | "linkReference" }> & { gen?: number };

export interface InlineResult {
  content: InlineItem[];
  /** Offsets, in the flat text, of the spaces that were soft line breaks. */
  softOffsets: number[];
}

const needsNest = (chain: string[]) => chain.length > 1 || chain.some((entry) => entry.includes("~"));
const sameStyles = (a: Styles, b: Styles) => JSON.stringify(a) === JSON.stringify(b);

// BlockNote merges two runs with equal styles even when a hard break separates them, so a wrapper
// that follows a same-type wrapper across a break gets a generation number that keeps the runs apart.
function markGenerations(children: Marked[]): void {
  let last: Marked | null = null;
  for (const child of children) {
    if (WRAPPERS[child.type]) {
      child.gen = last && last.type === child.type ? ((last.gen ?? 0) + 1) % 2 : 0;
      last = child;
    } else if (child.type !== "break") last = null;
  }
}

export function inlineToBlocks(children: PhrasingContent[], options: { table?: boolean; source?: string } = {}): InlineResult {
  const table = options.table ?? false;
  const leaves: Leaf[] = [];
  const softOffsets: number[] = [];
  // A wrapper that opens right after a break takes the break count as generation: BlockNote glues the break
  // to the run before it, so any two wrappers of the same kind on both sides would otherwise merge.
  // An atom splits the same way: the save joins the two runs around an atom when their wrapper identifiers are equal,
  // which is right for a mark that the user applies, and wrong for two source spans.
  let breaks = 0;
  let afterBreak = false;
  let afterAtom = false;
  let beforeAtom: string[] = [];
  let position = 0;
  const emit = (leaf: Leaf, soft = false) => {
    if (leaf.text === "") return;
    afterBreak = leaf.text === "\n";
    afterAtom = leaf.atom !== undefined;
    if (afterBreak || afterAtom) breaks++;
    else beforeAtom = leaf.ctx.chain;
    if (soft) softOffsets.push(position);
    position += leaf.atom ? 1 : (leaf.text?.length ?? 0);
    leaves.push(leaf);
  };

  // A line ending inside a code or math span renders as a space; it is recorded as a soft break.
  const emitSpan = (value: string, ctx: Ctx, extra: Styles) => {
    const text = value.replace(/\r?\n/g, " ");
    for (let k = 0; k < value.length; k++) if (value[k] === "\n") softOffsets.push(position + k - (value.slice(0, k).match(/\r/g)?.length ?? 0));
    emit({ text, ctx, extra });
  };

  const emitText = (value: string, ctx: Ctx): void => {
    if (table || !value.includes("\n")) return emit({ text: value, ctx });
    value.split("\n").forEach((part, k) => {
      if (k) emit({ text: " ", ctx }, true);
      emit({ text: part, ctx });
    });
  };

  const walkWrapper = (node: Wrapper, ctx: Ctx): void => {
    const wrapper = WRAPPERS[node.type];
    const split = afterBreak || (afterAtom && beforeAtom.some((e) => e.split("~")[0] === wrapper));
    const gen = (node.gen ?? 0) + (split ? 2 * breaks : 0);
    const entry = wrapper + (gen ? `~${gen}` : "");
    switch (node.type) {
      case "strong":
      case "emphasis":
      case "delete":
        for (const child of node.children) walk(child, { ...ctx, [STYLE_OF[node.type]]: true, chain: [...ctx.chain, entry] });
        return;
      case "link":
        if (node.children.length === 0) {
          return emit({ atom: "emptyLink", props: { url: node.url, title: node.title ?? undefined }, ctx });
        }
        for (const child of node.children) {
          walk(child, { ...ctx, href: node.url, linkTitle: node.title ?? undefined, chain: [...ctx.chain, entry] });
        }
        return;
      case "linkReference":
        if (node.children.length === 0) {
          return emit({
            atom: "emptyLinkReference",
            props: { identifier: node.identifier, label: node.label ?? undefined, referenceType: node.referenceType },
            ctx,
          });
        }
        for (const child of node.children) {
          walk(child, { ...ctx, refId: node.identifier, refLabel: node.label ?? undefined, refType: node.referenceType, chain: [...ctx.chain, entry] });
        }
        return;
    }
  };

  const walkLeaf = (node: Marked, ctx: Ctx): void => {
    switch (node.type) {
      case "text":
        return emitText(node.value, ctx);
      case "inlineCode":
        return emitSpan(node.value, ctx, { code: true });
      case "inlineMath" as string: {
        // GitHub reads `$$x$$` inside a paragraph as display math, so the source form stays.
        const start = node.position?.start.offset;
        const double = start !== undefined && (options.source ?? "").startsWith("$$", start);
        return emitSpan((node as unknown as { value: string }).value, ctx, double ? { inlineMath: true, mathDouble: true } : { inlineMath: true });
      }
      case "break":
        return emit({ text: "\n", ctx });
      case "image":
        return emit({ atom: "inlineImage", props: { url: node.url, alt: node.alt ?? "", title: node.title ?? undefined }, ctx });
      case "imageReference":
        return emit({
          atom: "imageReference",
          props: { identifier: node.identifier, label: node.label ?? undefined, alt: node.alt ?? "", referenceType: node.referenceType },
          ctx,
        });
      case "footnoteReference":
        return emit({ atom: "footnoteReference", props: { identifier: node.identifier, label: node.label ?? undefined }, ctx });
      case "html":
        if (table && node.value === "<br>") return emit({ text: "\n", ctx });
        return emit({ atom: "htmlInline", props: { value: node.value }, ctx });
      default:
        throw new Error(`unsupported inline mdast node: ${(node as { type: string }).type}`);
    }
  };

  const walk = (node: Marked, ctx: Ctx): void => {
    if ("children" in node) markGenerations(node.children as Marked[]);
    switch (node.type) {
      case "strong":
      case "emphasis":
      case "delete":
      case "link":
      case "linkReference":
        return walkWrapper(node, ctx);
      default:
        return walkLeaf(node, ctx);
    }
  };
  markGenerations(children as Marked[]);
  for (const child of children) walk(child, { chain: [] });

  return { content: groupLeaves(leaves), softOffsets };
}

const lastTextRun = (out: InlineItem[]): TextRun | undefined => {
  const last = out[out.length - 1];
  return last && last.type === "text" ? (last as TextRun) : undefined;
};

function mergeRun(last: TextRun | undefined, run: TextRun, push: (run: TextRun) => void): void {
  if (last && sameStyles(last.styles, run.styles)) last.text += run.text;
  else push(run);
}

function atomItem(leaf: Leaf): AtomItem {
  const { ctx } = leaf;
  const props: Props = { ...leaf.props };
  for (const key of ATOM_FLAGS) if (ctx[key] !== undefined) props[key] = ctx[key];
  if (needsNest(ctx.chain)) props["nest"] = ctx.chain.join(">");
  return { type: leaf.atom as string, props };
}

function runStyles(leaf: Leaf): Styles {
  const { ctx } = leaf;
  const styles: Styles = { ...leaf.extra };
  for (const key of ["bold", "italic", "strike"] as const) if (ctx[key]) styles[key] = true;
  if (needsNest(ctx.chain)) styles["nest"] = ctx.chain.join(">");
  if (ctx.href !== undefined && ctx.linkTitle !== undefined) styles["linkTitle"] = ctx.linkTitle;
  return styles;
}

function groupKeyOf(ctx: Ctx): string | null {
  if (ctx.href !== undefined) return `l\0${ctx.href}\0${ctx.linkTitle ?? ""}\0${ctx.linkTitle === undefined}`;
  if (ctx.refId !== undefined) return `r\0${ctx.refId}\0${ctx.refLabel}\0${ctx.refType}`;
  return null;
}

function groupItemOf(key: string, ctx: Ctx): LinkItem | LinkReferenceItem {
  return key[0] === "l"
    ? { type: "link", href: ctx.href ?? "", content: [] }
    : { type: "linkReference", props: { identifier: ctx.refId, label: ctx.refLabel, referenceType: ctx.refType }, content: [] };
}

function groupLeaves(leaves: Leaf[]): InlineItem[] {
  const out: InlineItem[] = [];
  let group: { key: string; item: LinkItem | LinkReferenceItem } | null = null;
  const flush = () => {
    if (group) out.push(group.item);
    group = null;
  };
  for (const leaf of leaves) {
    if (leaf.atom) {
      const item = atomItem(leaf);
      flush();
      out.push(item);
      continue;
    }
    const run: TextRun = { type: "text", text: leaf.text ?? "", styles: runStyles(leaf) };
    const key = groupKeyOf(leaf.ctx);
    if (key === null) {
      flush();
      mergeRun(lastTextRun(out), run, (r) => out.push(r));
      continue;
    }
    if (!group || (group as { key: string }).key !== key) {
      flush();
      group = { key, item: groupItemOf(key, leaf.ctx) };
    }
    const content = (group as { item: { content: TextRun[] } }).item.content;
    mergeRun(content[content.length - 1], run, (r) => content.push(r));
  }
  flush();
  return out;
}

/** The block prop that holds the wrap data of loaded inline content. */
export const wrapProp = (result: InlineResult): string => encodeWrap(result.content, result.softOffsets);
