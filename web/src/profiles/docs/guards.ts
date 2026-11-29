import { DIAGRAM_BOUNDS, LIMITS } from "./limits";

// The pure checks for the source of a formula and of a diagram. The parse, the paste, and the render of the editor share them.

const isLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/** The deepest nesting of `{`, `\left`, and `\begin` in a TeX source. An escaped brace (`\{`) opens no group. */
export function formulaDepth(source: string): number {
  let depth = 0;
  let deepest = 0;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code === 123) {
      if (++depth > deepest) deepest = depth;
    } else if (code === 125) {
      if (depth > 0) depth--;
    } else if (code === 92) {
      let end = i + 1;
      while (end < source.length && isLetter(source.charCodeAt(end))) end++;
      if (end === i + 1) {
        i++;
        continue;
      }
      const word = source.slice(i + 1, end);
      if (word === "left" || word === "begin") {
        if (++depth > deepest) deepest = depth;
      } else if ((word === "right" || word === "end") && depth > 0) depth--;
      i = end - 1;
    }
  }
  return deepest;
}

// The KaTeX commands that define a macro or change the state of the parser (`functions/def.ts`, `macros.ts`). A macro can expand to megabytes of markup.
const STATE_WORDS = new Set([
  "def", "gdef", "edef", "xdef", "let", "futurelet", "global", "long",
  "newcommand", "renewcommand", "providecommand", "expandafter", "noexpand", "message", "errmessage", "show",
]);

/** True if the source holds a command that defines a macro or changes the state of the parser. A name with `@` is internal to KaTeX. */
export function definesMacro(source: string): boolean {
  for (let i = source.indexOf("\\"); i >= 0 && i < source.length; i = source.indexOf("\\", i + 1)) {
    let end = i + 1;
    while (end < source.length) {
      const code = source.charCodeAt(end);
      if (!isLetter(code) && code !== 64) break;
      end++;
    }
    if (end === i + 1) {
      i++;
      continue;
    }
    const word = source.slice(i + 1, end);
    if (STATE_WORDS.has(word) || word.includes("@")) return true;
    i = end - 1;
  }
  return false;
}

export type FormulaLimit = "long" | "deep";
export type FormulaFault = FormulaLimit | "macro";

/** The first limit that a formula breaks, or null. The parser, the paste check, and the save estimate refuse a file for this limit. `block` selects the length limit of a math block. */
export function formulaLimit(source: string, block: boolean): FormulaLimit | null {
  if (source.length > (block ? LIMITS.maxMathBlockChars : LIMITS.maxFormulaChars)) return "long";
  return formulaDepth(source) > LIMITS.maxFormulaDepth ? "deep" : null;
}

/** The first reason why the page does not draw a formula, or null. A macro is not a limit of the file: the file opens and keeps the text. */
export function formulaFault(source: string, block: boolean): FormulaFault | null {
  return formulaLimit(source, block) ?? (definesMacro(source) ? "macro" : null);
}

export function lineCount(source: string): number {
  let lines = 1;
  for (let at = source.indexOf("\n"); at >= 0; at = source.indexOf("\n", at + 1)) lines++;
  return lines;
}

export type DiagramFault = "long" | "image" | "config" | "nodeData" | "heavy" | "type";

// The image shape of Mermaid, a `url()` or an `image-set()` in a style, and an `@import` ask for a file when the diagram is drawn, so the page does not draw a diagram that names one.
const FILE_REQUEST = /\bimg\s*:|\burl\s*\(|\b(?:-webkit-)?image-set\s*\(|@import/i;

// The front matter expression of Mermaid 11 (`diagram-api/regexes.ts`), applied to the text after `cleanupText` (`preprocess.ts`). The guard must find the same lines as Mermaid.
export const FRONT_MATTER = /^([^\S\n\r]*)-{3}\s*[\n\r](.*?)[\n\r]\1-{3}\s*[\n\r]+/s;
const mermaidText = (code: string): string =>
  code.replace(/\r\n?/g, "\n").replace(/<(\w+)([^>]*)>/g, (_match, tag: string, attributes: string) => `<${tag}${attributes.replace(/="([^"]*)"/g, "='$1'")}>`);

// YAML reads an anchor, an alias, a tag, a block scalar, a collection, a directive, or a reserved node only at the start of a plain scalar.
// The guard refuses a plain value that starts with one of these characters. Inside a plain or a quoted value, they are text.
const PLAIN_START_INDICATOR = /^[&*!|>{[%@`]/;
const PLAIN_START = /^[-?:](?: |$)/;
const SINGLE_QUOTED = /^'(?:[^']|'')*'$/;
const DOUBLE_QUOTED = /^"[^"\\]*"$/;
const KEY = /^[A-Za-z0-9_][A-Za-z0-9_-]*/;
// A control character (tab included), a Unicode line break, or a byte order mark. The YAML reader treats them in ways that the guard does not follow.
// eslint-disable-next-line no-control-regex
const ODD_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/;

function skipSpaces(text: string, from: number): number {
  let at = from;
  while (text.charCodeAt(at) === 32) at++;
  return at;
}

/** True if a line of the front matter is empty, a comment, or `key: value` with a value that cannot start an anchor, an alias, a tag, a block scalar, or a collection. */
function frontMatterLine(line: string): boolean {
  if (ODD_CHARACTER.test(line)) return false;
  const start = skipSpaces(line, 0);
  let end = line.length;
  while (end > start && line.charCodeAt(end - 1) === 32) end--;
  const text = line.slice(start, end);
  if (text === "" || text.startsWith("#")) return true;
  const key = KEY.exec(text)?.[0];
  if (key === undefined || text[key.length] !== ":") return false;
  const rest = text.slice(key.length + 1);
  if (rest === "") return true;
  if (rest[0] !== " ") return false;
  const value = rest.slice(skipSpaces(rest, 0));
  if (value[0] === "'") return SINGLE_QUOTED.test(value);
  if (value[0] === '"') return DOUBLE_QUOTED.test(value);
  return !PLAIN_START_INDICATOR.test(value) && !PLAIN_START.test(value);
}

interface NodeScan {
  depth: number;
  start: boolean;
  quoted: boolean;
}

function nodeDataEnd(text: string, at: number): number {
  let end = at + 2;
  for (let quoted = false; end < text.length && (quoted || text[end] !== "}"); end++) if (text[end] === '"') quoted = !quoted;
  return end;
}

/** The index of the closing quote that matches the quote at `open`, or -1 when the text has no close or a double-quoted text has a backslash. */
function quoteEnd(text: string, open: number, char: string): number {
  let close = open + 1;
  for (; close < text.length; close++) {
    if (char === '"' && text[close] === "\\") return -1;
    if (text[close] !== char) continue;
    if (char === "'" && text[close + 1] === "'") close++;
    else break;
  }
  return close >= text.length ? -1 : close;
}

function stepNodeData(scan: NodeScan, char: string, next: string | undefined): void {
  if (char === "{" || char === "[") {
    scan.depth++;
    scan.start = true;
  } else if (char === "}" || char === "]") {
    scan.depth = Math.max(0, scan.depth - 1);
    scan.start = false;
  } else if (char === ",") scan.start = true;
  else if (char === ":" && (scan.quoted || next === undefined || next === " ")) scan.start = true;
  else if (char === "?" && next === " ") scan.start = true;
  else scan.start = false;
  scan.quoted = false;
}

function scanNodeData(text: string, at: number, end: number): boolean {
  const scan: NodeScan = { depth: 0, start: true, quoted: false };
  for (let i = at + 1; i < text.length && (i <= end || scan.depth > 0); i++) {
    const char = text[i]!;
    if (char === " " || char === "\n") continue;
    if (scan.start) {
      if (char === "&" || char === "*" || char === "!") return true;
      if (char === "'" || char === '"') {
        const close = quoteEnd(text, i, char);
        if (close === -1) return true;
        i = close;
        scan.start = false;
        scan.quoted = true;
        continue;
      }
    }
    stepNodeData(scan, char, text[i + 1]);
  }
  return false;
}

// Mermaid reads node data (`@{ ... }`) of flowchart, sequence, and kanban diagrams with the same YAML reader. A data with a line end is block YAML, which the scan does not follow, so the guard refuses it.
// The scan follows the YAML flow rules: a node starts after `{`, `[`, `,`, or a `:` indicator, and only there YAML reads an anchor, an alias, or a tag. A quote opens a text only at the start of a node.
// The lexer of the flowchart and the kanban ends the data at the first `}` outside double quotes, and the lexer of the sequence diagram at the first `}`. The scan covers the longer range.
function nodeDataFault(text: string): boolean {
  for (let at = text.indexOf("@{"); at >= 0; at = text.indexOf("@{", at + 2)) {
    const end = nodeDataEnd(text, at);
    if (ODD_CHARACTER.test(text.slice(at, end + 1))) return true;
    if (scanNodeData(text, at, end)) return true;
  }
  return false;
}

/** True if Mermaid would read YAML in the front matter that the guard does not accept: more than plain `key: value` lines. */
function frontMatterFault(code: string): boolean {
  const front = FRONT_MATTER.exec(mermaidText(code));
  if (!front) return false;
  const indent = front[1]!;
  return !front[2]!.split("\n").every((line) => frontMatterLine(indent !== "" && line.startsWith(indent) ? line.slice(indent.length) : line));
}

// The directive and comment expressions of Mermaid 11 (`diagram-api/regexes.ts`, `diagram-api/comments.ts`).
const DIRECTIVE = /%{2}{\s*(?:(\w+)\s*:|(\w+))\s*(?:(\w+)|((?:(?!}%{2}).|\r?\n)*))?\s*(?:}%{2})?/gi;
// Mermaid decodes a directive as JSON, so a JSON escape for one letter hides a key from a text rule. A directive has no backslash.
// `themeCSS` and `fontFamily` can ask for a file: the CSP of the page blocks the load, and the guard refuses them as a second defence.
const THEME_CSS = /themeCSS/i;

/** True if the front matter or a directive holds what the guard does not accept: more than plain `key: value` lines, a backslash in a directive, or the key `themeCSS`. */
function configFault(code: string): boolean {
  const text = mermaidText(code);
  if (frontMatterFault(code)) return true;
  const front = FRONT_MATTER.exec(text)?.[2] ?? "";
  if (THEME_CSS.test(front)) return true;
  for (const directive of text.matchAll(DIRECTIVE)) if (directive[0].includes("\\") || THEME_CSS.test(directive[0])) return true;
  return false;
}
const COMMENT_LINE = /^\s*%%(?!{)[^\n]+\n?/gm;
const ANY_COMMENT = /\s*%%.*\n/gm;

// One pass of `preprocessDiagram` of Mermaid. `parse` and `render` run it two times: the second pass finds a front matter or a directive that the first pass uncovers.
const preprocessPass = (code: string): string => mermaidText(code).replace(FRONT_MATTER, "").replace(DIRECTIVE, "").replace(COMMENT_LINE, "").trimStart();

/** The text of the source before the first pass, after it, and after the second pass. The guard scans each of them. */
const mermaidPasses = (code: string): string[] => {
  const first = preprocessPass(code);
  return [code, first, preprocessPass(first)];
};

/** The text that the parser of the diagram reads, and the type that Mermaid finds in it. Mermaid removes the front matter, the directives, and the comments two times, then reads the type at the start. */
function diagramParts(code: string): { body: string; kind: string } {
  const body = mermaidPasses(code)[2]!;
  const typed = body.replace(FRONT_MATTER, "").replace(DIRECTIVE, "").replace(ANY_COMMENT, "\n");
  return { body, kind: /^\s*([A-Za-z][\w-]*)/.exec(typed)?.[1]?.toLowerCase() ?? "" };
}

const LINK = /[xo<]?[-=.~]{2,}[xo>]?/g;

/** An upper bound of the edges of a flowchart: each `&` list multiplies, and each chain adds the products of its neighbours. */
export function flowchartEdges(body: string): number {
  let edges = 0;
  for (const line of body.split(/[\n;]/)) {
    const parts = line.split(LINK);
    if (parts.length < 2) continue;
    const counts = parts.map((part) => 1 + (part.match(/&/g)?.length ?? 0));
    for (let i = 1; i < counts.length; i++) edges += counts[i - 1]! * counts[i]!;
  }
  return edges;
}

/** The words of a block diagram and the deepest nesting of `block:` and `end`. */
export function blockSize(body: string): { words: number; depth: number } {
  let words = 0;
  let depth = 0;
  let deepest = 0;
  for (const word of body.split(/\s+/)) {
    if (word === "") continue;
    words++;
    if (word === "block" || word.startsWith("block:")) deepest = Math.max(deepest, ++depth);
    else if (word === "end" && depth > 0) depth--;
  }
  return { words, depth: deepest };
}

const PACKET_FIELD = /^\s*(\+)?\s*(\d+)(?:\s*-\s*(\d+))?\s*:/;

/** The bits that the fields of a packet diagram span, added up. A `+n` field spans n bits, and `a-b` spans b - a + 1. */
export function packetBits(body: string): number {
  let bits = 0;
  for (const line of body.split("\n")) {
    const field = PACKET_FIELD.exec(line);
    if (!field) continue;
    const first = Number(field[2]);
    bits += field[1] ? first : Math.max(1, Number(field[3] ?? first) - first + 1);
  }
  return bits;
}

/** An upper bound of the nodes and the edges of a flowchart: each part of a statement (split at `;`, line ends, links, and `&`) counts one. */
export function flowchartParts(body: string): number {
  let parts = 0;
  for (const line of body.split(/[\n;]/)) {
    for (const piece of line.split(LINK)) for (const node of piece.split("&")) if (node.trim() !== "") parts++;
  }
  return parts + flowchartEdges(body);
}

const DURATION = /^(\d+(?:\.\d+)?)(ms|[yMwdhms])$/;
const DAYS_OF: Record<string, number> = { y: 366, M: 31, w: 7, d: 1, h: 1 / 24, m: 1 / 1440, s: 1 / 86_400, ms: 1 / 86_400_000 };
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// The statements of the gantt lexer (`ganttDiagram`, case-insensitive). A rule that ends at `#` or `;` leaves the rest of the line to the task rule, which has no end at `;` or `#`.
// Only a keyword at the start of a statement is a statement. The guard reads a keyword only at the start of a line or after another statement, and it uses `[^\S\n]` for the space after it.
const GANTT_WHOLE_LINE = /^\s*(?:(?:title|section)[^\S\n][^\n]*|(?:accTitle|accDescr)[^\S\n]*:[^\n]*)/i;
const GANTT_TODAY = /^\s*todayMarker[^\S\n][^\n;]*/i;
const GANTT_UNTIL_HASH = /^\s*(?:dateFormat|axisFormat|tickInterval|includes|excludes|accDescription)[^\S\n][^#;\n]*/i;
const GANTT_BARE = /^\s*(?:gantt|inclusiveEndDates|topAxis|weekday[^\S\n]+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|weekend[^\S\n]+(?:friday|saturday))\b/i;
// A keyword at a line end takes its argument from the next line (`\s` matches a line end), so the guard reads the next line with no statement rule.
const GANTT_PENDING = /\b(?:title|section|todayMarker|dateFormat|axisFormat|tickInterval|includes|excludes|accDescription|accTitle|accDescr|weekday|weekend)\s*:?$/i;

/** The task statements of a gantt body: each part with a `:` of the text that follows the statements at the start of a line. A line that is not surely a statement counts as tasks. */
function* ganttTasks(body: string): Generator<string> {
  let pending = false;
  for (const line of body.split("\n")) {
    let rest = line;
    while (!pending) {
      if (GANTT_WHOLE_LINE.test(rest)) {
        rest = "";
        break;
      }
      const match = GANTT_TODAY.exec(rest) ?? GANTT_UNTIL_HASH.exec(rest) ?? GANTT_BARE.exec(rest);
      if (match === null) break;
      rest = rest.slice(match[0].length);
    }
    if (line.trim() !== "") pending = GANTT_PENDING.test(line.trimEnd());
    for (const part of rest.split(/[;#]/)) if (part.includes(":")) yield part;
  }
}

/** The number of tasks of a gantt body. */
export function ganttTaskCount(body: string): number {
  return [...ganttTasks(body)].length;
}

const GANTT_EXCLUDES = /\b(?:excludes|weekend)\b/i;
// `getTasks` compiles the tasks again for each pass, up to 11 passes, while a task waits for one that it cannot find yet: an `after` that forms a cycle, or names a task that is later in the text.
const GANTT_PASSES = 11;
const WEEKDAYS = new Set(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);
// A day of the walk costs 15 to 30 us. Each excluded date adds about 0.15 % to this cost (measured: 100 dates, +15 %).
const DATE_WEIGHT = 1 / 100;

/** The longest `dateFormat` in a gantt body, in characters. Mermaid parses each date of a task with it. */
export function ganttFormatLength(body: string): number {
  let longest = 0;
  for (const found of body.matchAll(/dateFormat\s+([^#;\n]*)/gi)) longest = Math.max(longest, found[1]!.trim().length);
  return longest;
}

/**
 * The steps that Mermaid takes for a gantt chart that has `excludes` or `weekend`, or 0 for a chart that has neither. `fixTaskDates` goes through each day from the start
 * to the end of each task and moves the end one day for each excluded day: a task of d days takes d * 7 / (7 - w) steps for w excluded days of the week, plus one step
 * for each excluded date. Each step compares the day with each excluded item. A chart with an `after` that names a task not yet defined counts 11 times, because of the passes
 * of `getTasks`. An end that is neither a duration nor a strict `YYYY-MM-DD` date counts as infinite, and a strict date counts as 0 steps (Mermaid does not walk a manual end).
 */
export function ganttWalk(body: string): number {
  if (!GANTT_EXCLUDES.test(body)) return 0;
  const items = [...body.matchAll(/excludes\s+([^#;\n]*)/gi)].flatMap((line) => line[1]!.split(/[\s,]+/).filter((item) => item !== "" && item.toLowerCase() !== "weekends"));
  const names = new Set(items.map((item) => item.toLowerCase()).filter((item) => WEEKDAYS.has(item)));
  const dates = items.filter((item) => !WEEKDAYS.has(item.toLowerCase())).length;
  const excludedDays = Math.min(6, names.size + (/\bweekends\b/i.test(body) ? 2 : 0));
  const spread = 7 / (7 - excludedDays);
  const defined = new Set<string>();
  let waits = false;
  let steps = 0;
  for (const task of ganttTasks(body)) {
    const tokens = task
      .slice(task.indexOf(":") + 1)
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token !== "" && !/^(?:done|active|crit|milestone|vert)$/.test(token));
    for (const token of tokens) {
      const after = /^after\s+(.*)$/i.exec(token);
      if (after && after[1]!.split(/\s+/).some((id) => !defined.has(id))) waits = true;
    }
    if (tokens.length === 3) defined.add(tokens[0]!);
    const last = tokens[tokens.length - 1];
    if (last === undefined) continue;
    let days: number;
    const duration = DURATION.exec(last);
    if (duration) days = Number(duration[1]) * DAYS_OF[duration[2]!]!;
    else if (/^until\s/i.test(last)) return Number.POSITIVE_INFINITY;
    // Mermaid does not walk a manual end (a strict YYYY-MM-DD date). Each other end form walks each day and is not readable here.
    else if (ISO_DATE.test(last)) days = 0;
    else return Number.POSITIVE_INFINITY;
    steps += days * spread + dates;
  }
  return steps * (1 + dates * DATE_WEIGHT) * (waits ? GANTT_PASSES : 1);
}

/** True if a gantt body breaks a bound: a long `dateFormat`, or too many steps of the walk with `excludes`. */
function ganttHeavy(body: string): boolean {
  if (ganttFormatLength(body) > DIAGRAM_BOUNDS.maxGanttFormat) return true;
  return GANTT_EXCLUDES.test(body) && ganttWalk(body) > DIAGRAM_BOUNDS.maxGanttSteps;
}

/** True if the source breaks a bound of its diagram type (`limits.ts`): the layout of these types costs seconds for a text inside the length limit. */
function heavy(kind: string, body: string, source: string): boolean {
  if (kind.startsWith("graph") || kind.startsWith("flowchart")) {
    // The hand-drawn look takes about two times as long. It comes from the front matter or from a directive.
    const weight = /handDrawn/i.test(source) ? 2 : 1;
    return flowchartEdges(body) > DIAGRAM_BOUNDS.maxFlowchartEdges || flowchartParts(body) * weight > DIAGRAM_BOUNDS.maxFlowchartParts;
  }
  if (kind.startsWith("gantt")) return ganttHeavy(body);
  if (kind.startsWith("block")) {
    const { words, depth } = blockSize(body);
    return words > DIAGRAM_BOUNDS.maxBlockWords || depth > DIAGRAM_BOUNDS.maxBlockDepth;
  }
  // `bitsPerRow` makes a row of one bit, so the same bits give 32 times more rows.
  if (kind.startsWith("packet")) return packetBits(body) > DIAGRAM_BOUNDS.maxPacketBits || /bitsPerRow/i.test(source);
  if (kind.startsWith("venn")) return (body.match(/\bset\b/gi)?.length ?? 0) > DIAGRAM_BOUNDS.maxVennSets;
  return false;
}

/** The first limit that a diagram source breaks, or null. */
export function diagramFault(source: string): DiagramFault | null {
  if (source.length > LIMITS.maxDiagramChars || lineCount(source) > LIMITS.maxDiagramLines) return "long";
  if (FILE_REQUEST.test(source)) return "image";
  // The page trims the source and removes the handler lines before Mermaid reads it: the guard reads each text that Mermaid can get.
  const stripped = withoutHandlers(source);
  const texts = new Set([source, source.trim(), stripped, stripped.trim()]);
  // Each pass of Mermaid can uncover a front matter, a directive, or a node data that the text before it hides.
  const scanned = new Set([...texts].flatMap(mermaidPasses));
  for (const text of scanned) if (configFault(text)) return "config";
  for (const text of scanned) if (nodeDataFault(mermaidText(text))) return "nodeData";
  let fault: DiagramFault | null = null;
  for (const text of texts) {
    const { body, kind } = diagramParts(text);
    // The swimlane layout took 20 s (Chromium) and 49 s (Firefox) for 793 characters with cycles.
    if (kind.startsWith("swimlane")) return "type";
    if (heavy(kind, body, text)) fault = "heavy";
  }
  return fault;
}

// A `click` line and a `link` line of a sequence diagram make an event handler that the page policy blocks. The page draws the diagram without them.
const HANDLER_LINES = /^[ \t]*(?:click[ \t]+\S+[ \t]+(?:call\b|href\b|["'])|links?[ \t]+[^\s:]+[ \t]*:).*$/gim;

export const withoutHandlers = (source: string): string => source.replace(HANDLER_LINES, "");
