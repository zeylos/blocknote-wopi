export interface TocHeading {
  id: string;
  level: 1 | 2 | 3;
  text: string;
}

interface LooseBlock {
  id?: unknown;
  type?: unknown;
  props?: { level?: unknown };
  content?: unknown;
  children?: unknown;
}

const TOC_MAX_LEVEL = 3;
export const TOC_MAX_ENTRIES = 2000;
const ENTRY_CHARS = 200;
const TITLE_CHARS = 500;
// A heading can hold far more text than the panel shows, so the reading of the text stops early.
const RAW_CHARS = 5000;

/** The text cut at `max` characters, with an ellipsis. It never splits a surrogate pair. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
}

export const entryLabel = (text: string): string => shorten(text, ENTRY_CHARS);

/** The plain text of inline content. A link and a custom inline node give the text that they hold. */
export function inlineText(content: unknown, limit = Infinity): string {
  if (typeof content === "string") return content.slice(0, limit);
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const node of content as { type?: unknown; text?: unknown; content?: unknown }[]) {
    if (out.length >= limit) break;
    if (node === null || typeof node !== "object") continue;
    if (typeof node.text === "string") out += node.text.slice(0, limit - out.length);
    else out += inlineText(node.content, limit - out.length);
  }
  return out;
}

/** The headings of levels 1 to 3 in document order. A child block counts. A heading with no text does not. */
export function extractHeadings(blocks: readonly unknown[]): TocHeading[] {
  const found: TocHeading[] = [];
  const stack: unknown[][] = [[...blocks].reverse()];
  while (stack.length > 0) {
    const level = stack[stack.length - 1]!;
    const next = level.pop() as LooseBlock | undefined;
    if (next === undefined) {
      stack.pop();
      continue;
    }
    if (next.type === "heading" && typeof next.id === "string") {
      const depth = next.props?.level;
      const text = inlineText(next.content, RAW_CHARS).replace(/\s+/g, " ").trim();
      if (typeof depth === "number" && depth >= 1 && depth <= TOC_MAX_LEVEL && text !== "") found.push({ id: next.id, level: depth as 1 | 2 | 3, text: shorten(text, TITLE_CHARS) });
    }
    if (Array.isArray(next.children) && next.children.length > 0) stack.push([...(next.children as unknown[])].reverse());
  }
  return found;
}

export function sameHeadings(a: readonly TocHeading[], b: readonly TocHeading[]): boolean {
  return a.length === b.length && a.every((h, i) => h.id === b[i]!.id && h.level === b[i]!.level && h.text === b[i]!.text);
}

export interface TocView {
  scrollTop: number;
  height: number;
  line: number;
  atEnd: boolean;
}

/** The index of the active heading: the last one at or above the line, else the first. At the end of the scroller, the last one in the view. */
export function activeIndex(tops: readonly number[], view: TocView): number {
  if (tops.length === 0) return -1;
  const limit = view.atEnd ? view.scrollTop + view.height : view.scrollTop + view.line;
  let low = 0;
  let high = tops.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (view.atEnd ? tops[middle]! < limit : tops[middle]! <= limit) low = middle + 1;
    else high = middle;
  }
  return low === 0 ? 0 : low - 1;
}
