const ALNUM = /^[\p{L}\p{N}]$/u;
const PUNCT = /^[\p{P}\p{S}]$/u;
const SPACE = /^\s$/u;

export const isAlnum = (ch: string | undefined): boolean => ch !== undefined && ALNUM.test(ch);

/** The code point at index `i`, or `undefined` outside the string. */
export function charAt(text: string, i: number): string | undefined {
  if (i < 0 || i >= text.length) return undefined;
  const point = text.codePointAt(i);
  return point === undefined ? undefined : String.fromCodePoint(point);
}

/** The code point that ends before index `i`. */
export function charBefore(text: string, i: number): string | undefined {
  if (i <= 0 || i > text.length) return undefined;
  const low = text.charCodeAt(i - 1);
  if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
    const high = text.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(i - 2, i);
  }
  return text.charAt(i - 1);
}

// A line start or end counts as white space, as in the CommonMark rules for delimiter runs.
const isSpace = (ch: string | undefined) => ch === undefined || SPACE.test(ch);

// micromark reads an astral character as two code units, and neither unit is punctuation, so it does not treat an emoji as
// punctuation as cmark does. A delimiter must work under both readings.
const isPunct = (ch: string | undefined, micromark: boolean) => ch !== undefined && !(micromark && ch.length > 1) && PUNCT.test(ch);

export function leftFlanking(before: string | undefined, after: string | undefined): boolean {
  if (isSpace(after)) return false;
  return [false, true].every((m) => !isPunct(after, m) || isSpace(before) || isPunct(before, m));
}

export function rightFlanking(before: string | undefined, after: string | undefined): boolean {
  if (isSpace(before)) return false;
  return [false, true].every((m) => !isPunct(before, m) || isSpace(after) || isPunct(after, m));
}

const ALWAYS_ESCAPED = new Set(["\\", "`", "*", "[", "]", "<", "~", "$"]);

const escapeUnderscore = (text: string, i: number): string => (isAlnum(charBefore(text, i)) && isAlnum(charAt(text, i + 1)) ? "_" : "\\_");

// The next three functions stop the autolink literals of GFM, which would run on past a closing delimiter.
const escapeColon = (text: string, i: number): string => (/[psPS]/.test(text.charAt(i - 1)) && text.charAt(i + 1) === "/" ? "\\:" : ":");

const escapeDot = (text: string, i: number): string =>
  /^[Ww]{3}$/.test(text.slice(Math.max(0, i - 3), i)) && /[-.\w]/.test(text.charAt(i + 1)) && !isAlnum(text.charAt(i - 4) || undefined) ? "\\." : ".";

const escapeAt = (text: string, i: number): string => (/[-+.\w]/.test(text.charAt(i - 1)) && /[-.\w]/.test(text.charAt(i + 1)) ? "\\@" : "@");

function escapeAmpersand(text: string, i: number): string {
  const next = text.charAt(i + 1);
  return next !== "" && /\s/.test(next) ? "&" : "\\&";
}

const CONTEXT_ESCAPES: ReadonlyMap<string, (text: string, i: number) => string> = new Map([
  ["_", escapeUnderscore],
  [":", escapeColon],
  [".", escapeDot],
  ["@", escapeAt],
  ["&", escapeAmpersand],
]);

function escapeChar(text: string, i: number, table: boolean): string {
  const ch = text.charAt(i);
  if (ALWAYS_ESCAPED.has(ch)) return `\\${ch}`;
  if (ch === "|") return table ? "\\|" : ch;
  const contextual = CONTEXT_ESCAPES.get(ch);
  return contextual ? contextual(text, i) : ch;
}

export function escapeText(text: string, table: boolean): string {
  let out = "";
  for (let i = 0; i < text.length; i++) out += escapeChar(text, i, table);
  return out;
}

export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const escapeAttribute = (text: string): string => escapeHtml(text).replace(/"/g, "&quot;");

function shortestFence(text: string, mark: string): number {
  const used = new Set<number>();
  let run = 0;
  for (let i = 0; i <= text.length; i++) {
    if (text.charAt(i) === mark) run++;
    else {
      if (run) used.add(run);
      run = 0;
    }
  }
  let n = 1;
  while (used.has(n)) n++;
  return n;
}

export function codeSpan(text: string, table: boolean): string {
  const body = table ? text.replace(/\|/g, "\\|") : text;
  const fence = "`".repeat(shortestFence(text, "`"));
  const pad = body.startsWith("`") || body.endsWith("`") || (body.startsWith(" ") && body.endsWith(" ") && /\S/.test(body));
  return pad ? `${fence} ${body} ${fence}` : `${fence}${body}${fence}`;
}

/** TeX for a table cell: a pipe would split the cell, and `\vert` means the same. */
export function texForCell(tex: string): string {
  return tex.replace(/\\\\|\\\||\|/g, (m) => (m === "\\\\" ? m : m === "|" ? "\\vert " : "\\Vert "));
}

/** A bracket in TeX would start an autolink or raw HTML for a reader without math, and `\lt` and `\gt` mean the same. */
export function texForMarkdown(tex: string): string {
  return tex.replace(/[<>]/g, (c) => (c === "<" ? "\\lt " : "\\gt "));
}

export function mathSpan(tex: string, table: boolean): string {
  const source = texForMarkdown(table ? texForCell(tex) : tex).replace(/\s+/g, " ").trim();
  if (source === "") return "";
  const mark = "$".repeat(shortestFence(source, "$"));
  const pad = mark.length > 1 && (source.startsWith("$") || source.endsWith("$"));
  return pad ? `${mark} ${source} ${mark}` : `${mark}${source}${mark}`;
}

/** A fence for a block that is longer than each run of `mark` inside the text. */
export function blockFence(text: string, mark: string, least: number): string {
  let longest = 0;
  let run = 0;
  for (let i = 0; i <= text.length; i++) {
    if (text.charAt(i) === mark) run++;
    else {
      longest = Math.max(longest, run);
      run = 0;
    }
  }
  return mark.repeat(Math.max(least, longest + 1));
}

/** A link address in the form that works in a Markdown link. */
export function linkDestination(href: string): string {
  const clean = href.replace(/[\r\n]/g, (c) => (c === "\n" ? "%0A" : "%0D"));
  if (clean !== "" && /^[^\s<>()\\]+$/.test(clean)) return clean;
  return `<${clean.replace(/[<>\\]/g, (c) => `\\${c}`)}>`;
}

const LINE_STARTS: ReadonlyArray<readonly [RegExp, (line: string) => string]> = [
  [/^#{1,6}(?=[ \t]|$)/, (l) => `\\${l}`],
  [/^>/, (l) => `\\${l}`],
  [/^[-+](?=[ \t]|$)/, (l) => `\\${l}`],
  [/^\+\+\+/, (l) => `\\${l}`],
  [/^=+[ \t]*$/, (l) => `\\${l}`],
  [/^(?=[-:| \t]*-)[-:|][-:| \t]*$/, (l) => `\\${l}`],
  [/^\d{1,9}[.)](?=[ \t]|$)/, (l) => l.replace(/^(\d+)/, "$1\\")],
];

/** Writes the white space at a line start as a character reference, and escapes text that would open a block. */
export function fixLineStart(line: string): string {
  let out = line;
  if (out.startsWith(" ")) out = `&#32;${out.slice(1)}`;
  else if (out.startsWith("\t")) out = `&#9;${out.slice(1)}`;
  for (const [pattern, fix] of LINE_STARTS) if (pattern.test(out)) return fix(out);
  return out;
}

/** Writes the last white space character of a text as a character reference, as a parser would drop it. */
export function fixTextEnd(text: string): string {
  const last = text.charAt(text.length - 1);
  if (last === " ") return `${text.slice(0, -1)}&#32;`;
  if (last === "\t") return `${text.slice(0, -1)}&#9;`;
  return text;
}
