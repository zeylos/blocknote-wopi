export type LineEnd = "lf" | "crlf" | "cr";

export interface Line {
  text: string;
  /** The line end before this line. Empty for the first line. */
  before: LineEnd | "";
}

export interface FileMeta {
  bom: string;
  eol: LineEnd;
  finalNewline: string;
  /** The final line end, only when it differs from `eol`. */
  finalEol?: LineEnd;
}

export interface Opened {
  lines: Line[];
  meta: FileMeta;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

export const LINE_END_TEXT: Record<LineEnd, string> = { lf: "\n", crlf: "\r\n", cr: "\r" };

export const isLineEnd = (value: unknown): value is LineEnd => value === "lf" || value === "crlf" || value === "cr";

/** Returns null when the bytes are not valid UTF-8. */
export function decode(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export const encode = (text: string): Uint8Array => encoder.encode(text);

/** One line of the file is one entry. A text that ends with a line end has no empty last line. An empty text has no line. */
export function readLines(source: string): Opened {
  const bom = source.startsWith("\uFEFF");
  const text = bom ? source.slice(1) : source;
  const lines: Line[] = [];
  const counts = { lf: 0, crlf: 0, cr: 0 };
  const pattern = /\r\n|\n|\r/g;
  let start = 0;
  let before: LineEnd | "" = "";
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const end: LineEnd = match[0] === "\n" ? "lf" : match[0] === "\r" ? "cr" : "crlf";
    counts[end]++;
    lines.push({ text: text.slice(start, match.index), before });
    before = end;
    start = match.index + match[0].length;
  }
  const eol: LineEnd = counts.cr > counts.lf && counts.cr > counts.crlf ? "cr" : counts.crlf > counts.lf ? "crlf" : "lf";
  const meta: FileMeta = { bom: bom ? "1" : "0", eol, finalNewline: "0" };
  if (start < text.length) lines.push({ text: text.slice(start), before });
  else if (before !== "") {
    meta.finalNewline = "1";
    if (before !== eol) meta.finalEol = before;
  }
  return { lines, meta };
}
