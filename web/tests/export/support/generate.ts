export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Next = () => number;
const pick = <T>(next: Next, list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
const between = (next: Next, low: number, high: number) => low + Math.floor(next() * (high - low + 1));

const WORDS = ["alpha", "beta", "x", "12", "snake_case", "a_b", "é", "漢字", "😀", "(paren)", "end.", "http://example.org/a_b", "www.example.com", "a@b.co"];
const SPECIAL = ["*", "_", "`", "[", "]", "(", ")", "<", ">", "&", "$", "|", "#", "\\", "+", "-", "=", "!", ":", '"', "'", "~", "1.", "---", "# ", "> ", "- ", "&amp;", "<b>", "\\*", "$$", "``", "***"];
const SPACES = [" ", " ", " ", "  ", "\t", "\n", "\n\n"];
const COLOURS = ["red", "blue", "gray", "default"];
const EMOJI = ["💡", "ℹ️", "⚠️", "📌", "❌", "🚀", "🔥", "✅", ""];
const TEX = ["x^2", "a_b", "\\frac{a}{b}", "a|b", "\\$", "$x", "x$", "\\\\", "  y  ", "<", "&", "a`b"];

function textOf(next: Next): string {
  const parts: string[] = [];
  const n = between(next, 0, 6);
  for (let i = 0; i < n; i++) parts.push(pick(next, next() < 0.45 ? WORDS : next() < 0.7 ? SPECIAL : SPACES));
  return parts.join(next() < 0.5 ? " " : "");
}

function run(next: Next): unknown {
  const styles: Record<string, unknown> = {};
  for (const style of ["bold", "italic", "underline", "strike", "code"]) if (next() < 0.18) styles[style] = true;
  if (next() < 0.08) styles["textColor"] = pick(next, COLOURS);
  return { type: "text", text: textOf(next), ...(Object.keys(styles).length ? { styles } : {}) };
}

export function inline(next: Next, allowLinks = true): unknown[] {
  const out: unknown[] = [];
  const n = between(next, 0, 6);
  for (let i = 0; i < n; i++) {
    const roll = next();
    if (roll < 0.1 && allowLinks) out.push({ type: "link", href: pick(next, ["https://a.org/x", "https://a.org/a(b)", "https://a.org/a\\b", "mailto:a@b.co", "https://a.org/?q=1&r=<2>"]), content: Array.from({ length: between(next, 1, 3) }, () => run(next)) });
    else if (roll < 0.17) out.push({ type: "math", content: pick(next, TEX) });
    else out.push(run(next));
  }
  return out;
}

const cell = (next: Next, rich: boolean) => {
  const props: Record<string, unknown> = {};
  if (rich && next() < 0.25) props["colspan"] = between(next, 2, 3);
  if (rich && next() < 0.25) props["rowspan"] = between(next, 2, 3);
  if (rich && next() < 0.2) props["backgroundColor"] = pick(next, COLOURS);
  if (next() < 0.2) props["textAlignment"] = pick(next, ["left", "center", "right", "justify"]);
  return { type: "tableCell", content: inline(next), ...(Object.keys(props).length ? { props } : {}) };
};

function table(next: Next): unknown {
  const rich = next() < 0.4;
  const cols = between(next, 1, 4);
  const rows = Array.from({ length: between(next, 1, 4) }, () => ({ cells: Array.from({ length: between(next, 1, cols) }, () => cell(next, rich)) }));
  return {
    type: "table",
    content: { type: "tableContent", ...(next() < 0.6 ? { headerRows: between(next, 0, 2) } : {}), ...(next() < 0.3 ? { headerCols: 1 } : {}), rows },
  };
}

export function blocks(next: Next, depth = 0, count = between(next, 1, 5)): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < count; i++) {
    const type = pick(next, ["paragraph", "paragraph", "heading", "bulletListItem", "numberedListItem", "checkListItem", "toggleListItem", "quote", "codeBlock", "divider", "table", "image", "callout", "pageBreak", "mathBlock", "diagram"]);
    const props: Record<string, unknown> = {};
    let content: unknown;
    switch (type) {
      case "heading":
        props["level"] = between(next, 1, 6);
        break;
      case "numberedListItem":
        if (next() < 0.3) props["start"] = between(next, 0, 12);
        break;
      case "checkListItem":
        if (next() < 0.5) props["checked"] = true;
        break;
      case "callout":
        props["emoji"] = pick(next, EMOJI);
        break;
      case "codeBlock":
        if (next() < 0.7) props["language"] = pick(next, ["typescript", "text", "c++", "a b", "x`y", ""]);
        break;
      case "image":
        props["url"] = pick(next, ["asset:00000000000000000000000000000001", "asset:00000000000000000000000000000002", "asset:ff", ""]);
        if (next() < 0.6) props["caption"] = textOf(next).replace(/\n/g, " ");
        if (next() < 0.4) props["name"] = textOf(next).replace(/\n/g, " ");
        break;
      default:
    }
    if (["paragraph", "heading", "bulletListItem", "numberedListItem", "checkListItem", "toggleListItem", "quote", "callout"].includes(type)) content = inline(next);
    else if (["codeBlock", "mathBlock", "diagram"].includes(type)) content = [{ type: "text", text: textOf(next) + (next() < 0.3 ? "\n```\n$$\n" + textOf(next) : "") }];
    const block: Record<string, unknown> = type === "table" ? (table(next) as Record<string, unknown>) : { type };
    if (Object.keys(props).length) block["props"] = props;
    if (content !== undefined) block["content"] = content;
    if (depth < 4 && next() < 0.3 && !["divider", "pageBreak"].includes(type)) block["children"] = blocks(next, depth + 1, between(next, 1, 3));
    out.push(block);
  }
  return out;
}
