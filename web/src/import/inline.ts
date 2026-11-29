import { LIMIT_STRING } from "../profiles/docs/shape";

export type Style = { bold?: true; italic?: true; underline?: true; strike?: true; code?: true };

/** One piece of inline content before it gets its final shape. An image piece holds a finished image block. */
export type Piece =
  | { kind: "text"; text: string; styles: Style; href: string | null }
  | { kind: "math"; tex: string }
  | { kind: "image"; block: unknown };

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export const clean = (text: string): string => text.replace(LONE_SURROGATE, "�");

const OPEN_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** The address when it is an `http`, `https`, or `mailto` address that fits the docs profile, else null. */
export function safeHref(href: string): string | null {
  const value = href.trim();
  if (value.length === 0 || value.length > LIMIT_STRING.href || /[\s\p{Cc}]/u.test(value)) return null;
  try {
    return OPEN_PROTOCOLS.has(new URL(value).protocol) ? clean(value) : null;
  } catch {
    return null;
  }
}

export const text = (value: string, styles: Style = {}, href: string | null = null): Piece => ({ kind: "text", text: clean(value), styles, href });

/** The inline content of a block: runs, links, and formulas. Image pieces are not part of it. */
export function inlineOf(pieces: readonly Piece[]): unknown[] {
  const out: unknown[] = [];
  let link: { type: "link"; href: string; content: unknown[] } | null = null;
  for (const piece of pieces) {
    if (piece.kind === "image") continue;
    if (piece.kind === "math") {
      link = null;
      if (piece.tex !== "") out.push({ type: "math", content: clean(piece.tex) });
      continue;
    }
    if (piece.text === "") continue;
    const run = Object.keys(piece.styles).length > 0 ? { type: "text", text: piece.text, styles: piece.styles } : { type: "text", text: piece.text };
    if (piece.href === null) {
      link = null;
      out.push(run);
    } else if (link && link.href === piece.href) link.content.push(run);
    else {
      link = { type: "link", href: piece.href, content: [run] };
      out.push(link);
    }
  }
  return out;
}

export type Segment = { inline: Piece[] } | { block: unknown };

/** Cuts the pieces at each image. The image blocks keep their place in the order. */
export function segments(pieces: readonly Piece[]): Segment[] {
  const out: Segment[] = [];
  let run: Piece[] = [];
  for (const piece of pieces) {
    if (piece.kind === "image") {
      if (run.length > 0) out.push({ inline: run });
      run = [];
      out.push({ block: piece.block });
    } else run.push(piece);
  }
  if (run.length > 0) out.push({ inline: run });
  return out;
}

const ITEM_TYPES = new Set(["bulletListItem", "numberedListItem", "checkListItem", "toggleListItem"]);

const withContent = (type: string, props: Record<string, unknown>, content: unknown[], children: unknown[]): Record<string, unknown> => ({
  type,
  ...(Object.keys(props).length > 0 ? { props } : {}),
  ...(content.length > 0 ? { content } : {}),
  ...(children.length > 0 ? { children } : {}),
});

/**
 * Makes the blocks for a block that holds inline content. A paragraph is cut at each image. For any other type the text stays in one
 * block, and the image blocks follow it: inside a list item as children, else as the next blocks.
 */
export function holderBlocks(type: string, props: Record<string, unknown>, pieces: readonly Piece[], children: unknown[]): unknown[] {
  const cut = segments(pieces);
  if (type === "paragraph") {
    if (cut.length === 0) return [withContent(type, props, [], children)];
    const out: unknown[] = [];
    cut.forEach((part, index) => {
      const last = index === cut.length - 1;
      if ("block" in part) out.push(part.block);
      else out.push(withContent(type, props, inlineOf(part.inline), last ? children : []));
    });
    // The children go after the last block, also when that block is an image.
    const tail = cut[cut.length - 1];
    if (tail && "block" in tail && children.length > 0) out.push(...children);
    return out;
  }
  const images = cut.flatMap((part) => ("block" in part ? [part.block] : []));
  const content = inlineOf(cut.flatMap((part) => ("inline" in part ? part.inline : [])));
  if (ITEM_TYPES.has(type)) return [withContent(type, props, content, [...images, ...children])];
  return [withContent(type, props, content, children), ...images];
}

/** The text of inline content: runs, links, and formulas. */
export function plainOf(content: readonly unknown[]): string {
  let out = "";
  for (const item of content as { text?: string; content?: unknown }[]) {
    if (typeof item.text === "string") out += item.text;
    else if (typeof item.content === "string") out += item.content;
    else if (Array.isArray(item.content)) out += plainOf(item.content);
  }
  return out;
}
