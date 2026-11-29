import { ATTRIBUTE_URL_NAMES, GEOMETRY, filterValueOk, readDeclarations, readSheet, valueRefusal, type CssRefusal, type Declaration, type Rule } from "./diagramCss";

/** The longest side of the PNG that a diagram becomes. */
export const SVG_MAX_SIDE = 4096;
/** The side of the PNG for an SVG that has no size. */
export const SVG_DEFAULT_SIDE = 1024;
/** The shortest longest side: a very small SVG stays sharp. */
export const SVG_MIN_SIDE = 256;
export const SVG_TIME_LIMIT_MS = 5000;
export const SVG_MAX_ELEMENTS = 10_000;
export const SVG_MAX_DEPTH = 256;
/** The sum of the weights of the features that make a layer, a clip, or many small shapes. */
export const SVG_MAX_COST = 512;
export const SVG_MAX_TEXT = 50_000;
/** The most characters of path data (`d` and `points`) in all. One path of 200 000 arcs took 15 s in Chromium. */
export const SVG_MAX_PATH_DATA = 100_000;
/** The most nested elements that each make a layer (an opacity below 1, a blend mode, or an isolation). The browser draws each layer on its own surface. */
export const SVG_MAX_LAYERS = 4;
/**
 * The most dashes that the strokes of the shapes make, in all. A dash on the canvas costs about 10 microseconds (Chromium and Firefox), so 50 000 dashes take about 0.5 s.
 * A shape makes about its outline length times the dashes for each unit of its dash array. A group passes its dash array to each shape inside. When the check cannot know the array, it counts the worst case.
 */
export const SVG_MAX_DASHES = 50_000;

export type SvgRefusal =
  | { reason: "element" | "attribute" | "property" | "value"; name: string }
  | { reason: "entity" | "parse" | "style" | "clip" | "elements" | "depth" | "cost" | "dashes" | "layers" | "text" | "css" | "instruction" };

// A browser draws an SVG with no bound on the time and on the main thread, so a check must refuse these before the decode.
// An SVG that reuses its own parts (`use`, `pattern`, `filter`, `mask`, `marker`) can cost 2^n for a text of n lines.
const DENIED = new Set(["use", "pattern", "filter", "mask", "marker", "foreignobject", "image", "feimage", "script", "tref", "set", "iframe", "object", "embed", "link"]);
const isDenied = (name: string): boolean => DENIED.has(name) || name.startsWith("animate");

// Our own Mermaid SVG has markers and drop shadow filters. A filter holds a `feDropShadow` only (the tree stage checks it).
const DENIED_TAG_MERMAID = /<(?:[\w.-]+:)?(use|pattern|mask|foreignObject|image|feImage|script|tref|set|animate\w*|iframe|object|embed|link)[\s/>]/i;
const MERMAID_ATTRIBUTE_URLS: ReadonlySet<string> = new Set([...ATTRIBUTE_URL_NAMES, "filter", "marker-start", "marker-mid", "marker-end"]);
const MERMAID_SHADOW_MAX = 20;

const MERMAID_SIZE_WORDS = new Set(["auto", "none", "inherit", "initial", "unset", "fit-content", "max-content", "min-content", "normal"]);
const MERMAID_GEOMETRY_MAX = 5000;
const MERMAID_FONT_MAX = 64;

/** 0 for a geometry value that is small, 1 for a small `em` or `ex` (it grows with the font), 2 for a value that can make a shape large. */
function geometryClass(value: string): 0 | 1 | 2 {
  const text = value.trim().toLowerCase();
  if (MERMAID_SIZE_WORDS.has(text)) return 0;
  const found = /^\+?(\d+(?:\.\d+)?|\.\d+)(px|%|em|ex)?$/.exec(text);
  if (!found) return 2;
  const number = Number(found[1]);
  const unit = found[2] ?? "";
  if (unit === "em" || unit === "ex") return number <= 4 ? 1 : 2;
  return number <= (unit === "%" ? 100 : MERMAID_GEOMETRY_MAX) ? 0 : 2;
}

const isDeniedMermaid = (name: string): boolean => (isDenied(name) && name !== "marker" && name !== "filter") || (name.startsWith("fe") && name !== "fedropshadow");

// Opacity is frequent in real drawings, so it gets a low weight: 256 layers with opacity. The dashes have their own bound (`SVG_MAX_DASHES`).
const COST = { filter: 1, opacity: 2, blend: 32, nested: 16, textLength: 32, textPath: 32, rotate: 8, clip: 2 } as const;

const isOpaque = (value: string): boolean => (value.endsWith("%") ? Number.parseFloat(value) >= 100 : Number(value) >= 1);

function layerCost(declarations: readonly Declaration[]): number {
  let cost = 0;
  for (const { name, value } of declarations) {
    const text = value.trim().toLowerCase();
    if (name === "opacity") cost += isOpaque(text) ? 0 : COST.opacity;
    else if (name === "filter") cost += text === "none" ? 0 : COST.filter;
    else if (name === "mix-blend-mode") cost += text === "normal" ? 0 : COST.blend;
  }
  return cost;
}

/** True if the declarations make a layer: an opacity below 1, a blend mode, or an isolation. */
function makesLayer(declarations: readonly Declaration[]): boolean {
  return declarations.some(({ name, value }) => {
    const text = value.trim().toLowerCase();
    return (name === "opacity" && !isOpaque(text)) || (name === "filter" && text !== "none") || (name === "mix-blend-mode" && text !== "normal") || (name === "isolation" && text !== "auto");
  });
}

/** The elements that the sheets make into layers: by class, by tag, by id, or all of them when a selector is more complex. */
interface SheetLayers {
  all: boolean;
  classes: Set<string>;
  tags: Set<string>;
  ids: Set<string>;
}

function collectLayers(rules: readonly Rule[], into: SheetLayers): void {
  for (const rule of rules) {
    if (!makesLayer(rule.declarations)) continue;
    for (const part of rule.selector.split(",")) {
      const selector = part.trim();
      if (/^\.[\w-]+$/.test(selector)) into.classes.add(selector.slice(1));
      else if (/^#[\w-]+$/.test(selector)) into.ids.add(selector.slice(1));
      else if (/^[A-Za-z][\w-]*$/.test(selector)) into.tags.add(selector.toLowerCase());
      else into.all = true;
    }
  }
}

function isSheetLayer(element: Element, name: string, layers: SheetLayers): boolean {
  if (layers.all || layers.tags.has(name) || (layers.ids.size > 0 && layers.ids.has(element.getAttribute("id") ?? ""))) return true;
  if (layers.classes.size === 0) return false;
  return (element.getAttribute("class") ?? "").split(/\s+/).some((word) => layers.classes.has(word));
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const XHTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const NUMBER = /[-+]?\d*\.?\d+(?:e[-+]?\d+)?/gi;
// A number with no unit or with a unit of at least one user unit.
const DASH_LENGTH = /^((?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?)(?:px|pt|pc|mm|cm|in)?$/i;

/** The dashes that a stroke makes for each user unit of outline. Null is a solid line. Undefined means that the value comes from the parent, or that the check cannot read it. */
type Dash = number | null | undefined;

/** A dash array of n values (doubled for an odd count) with the sum S makes n/2 dashes in S units, so n / (2 * S) for each unit. */
function dashDensity(value: string): Dash {
  const text = value.trim().toLowerCase();
  if (text === "none" || text === "initial") return null;
  const parts = text.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) return undefined;
  let sum = 0;
  let unknownUnit = false;
  for (const part of parts) {
    // A negative value, a keyword, or a text that is no length makes the array invalid: the browser ignores it and the element inherits.
    if (part.startsWith("-")) return undefined;
    const found = DASH_LENGTH.exec(part);
    if (found) sum += Number(found[1]);
    else if (Number.isFinite(Number.parseFloat(part))) unknownUnit = true;
    else return undefined;
  }
  if (unknownUnit) return Number.POSITIVE_INFINITY;
  return sum > 0 ? parts.length / (2 * sum) : null;
}

/** The worst case of the dash values that one selector key or one element can get. */
interface DashEntry {
  density: number | null;
  inherits: boolean;
}

const newEntry = (): DashEntry => ({ density: null, inherits: false });

function noteDash(entry: DashEntry, value: Dash): void {
  if (value === undefined) entry.inherits = true;
  else if (value !== null && (entry.density === null || value > entry.density)) entry.density = value;
}

/** The values of the sheets for one property, by class, by id, and by tag. A complex selector holds for each element, so the check is then stricter. */
interface SheetIndex<T> {
  all: T | undefined;
  classes: Map<string, T>;
  ids: Map<string, T>;
  tags: Map<string, T>;
}

const newIndex = <T>(): SheetIndex<T> => ({ all: undefined, classes: new Map(), ids: new Map(), tags: new Map() });

/** Puts the entry of each rule under each selector of the rule. A rule gives one entry, so the work is the count of selectors plus the count of declarations. */
function indexRules<T>(rules: readonly Rule[], into: SheetIndex<T>, entryOf: (declarations: readonly Declaration[]) => T | null, merge: (old: T | undefined, add: T) => T): void {
  for (const rule of rules) {
    const entry = entryOf(rule.declarations);
    if (entry === null) continue;
    for (const part of rule.selector.split(",")) {
      const selector = part.trim();
      if (/^\.[\w-]+$/.test(selector)) into.classes.set(selector.slice(1), merge(into.classes.get(selector.slice(1)), entry));
      else if (/^#[\w-]+$/.test(selector)) into.ids.set(selector.slice(1), merge(into.ids.get(selector.slice(1)), entry));
      else if (/^[A-Za-z][\w-]*$/.test(selector)) into.tags.set(selector.toLowerCase(), merge(into.tags.get(selector.toLowerCase()), entry));
      else into.all = merge(into.all, entry);
    }
  }
}

/** Calls `use` with the entry of each sheet rule that can apply to the element. */
function sheetEntries<T>(index: SheetIndex<T>, name: string, element: Element, use: (entry: T) => void): void {
  if (index.all !== undefined) use(index.all);
  const tag = index.tags.get(name);
  if (tag !== undefined) use(tag);
  const id = index.ids.get(element.getAttribute("id") ?? "");
  if (id !== undefined) use(id);
  if (index.classes.size > 0) {
    for (const word of (element.getAttribute("class") ?? "").split(/\s+/)) {
      const entry = index.classes.get(word);
      if (entry !== undefined) use(entry);
    }
  }
}

function mergeDash(old: DashEntry | undefined, add: DashEntry): DashEntry {
  const entry = old ?? newEntry();
  if (add.inherits) entry.inherits = true;
  if (add.density !== null) noteDash(entry, add.density);
  return entry;
}

function dashEntryOf(declarations: readonly Declaration[]): DashEntry | null {
  let entry: DashEntry | null = null;
  for (const { name, value } of declarations) if (name === "stroke-dasharray") noteDash((entry ??= newEntry()), dashDensity(value));
  return entry;
}

/** The worst font sizes that one declaration can give: the largest absolute size, and the largest factor of the size of the parent. */
interface FontEntry {
  abs: number;
  rel: number;
}

const INHERITED_FONT: FontEntry = { abs: 0, rel: 1 };
const DEFAULT_FONT = 16;
const FONT_KEYWORDS = new Map([["xx-small", 9], ["x-small", 10], ["small", 13], ["medium", 16], ["large", 18], ["x-large", 24], ["xx-large", 32], ["xxx-large", 48]]);
const FONT_LENGTH = /^\+?((?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?)([a-z%]*)$/;
const UNIT_SCALE = new Map([["in", 96], ["cm", 96 / 2.54], ["mm", 96 / 25.4], ["pt", 4 / 3], ["pc", 16]]);

/** The font size of one value. An invalid value gives the size of the parent. A unit that the check cannot read gives an infinite size. */
function fontOf(text: string): FontEntry {
  const keyword = FONT_KEYWORDS.get(text);
  if (keyword !== undefined) return { abs: keyword, rel: 0 };
  if (text === "initial") return { abs: DEFAULT_FONT, rel: 0 };
  if (text === "larger") return { abs: 0, rel: 1.2 };
  const found = FONT_LENGTH.exec(text);
  if (!found) return INHERITED_FONT;
  const number = Number(found[1]);
  const unit = found[2]!;
  if (unit === "" || unit === "px") return { abs: number, rel: 0 };
  const scale = UNIT_SCALE.get(unit);
  if (scale !== undefined) return { abs: number * scale, rel: 0 };
  if (unit === "em" || unit === "ex") return { abs: 0, rel: number };
  if (unit === "%") return { abs: 0, rel: number / 100 };
  return { abs: Number.POSITIVE_INFINITY, rel: 0 };
}

function mergeFont(old: FontEntry | undefined, add: FontEntry): FontEntry {
  return old === undefined ? { ...add } : { abs: Math.max(old.abs, add.abs), rel: Math.max(old.rel, add.rel) };
}

/** The worst font size of a declaration of `font-size` or `font`. The `font` shorthand holds its size as a length with a unit or as a keyword, with an optional line height after a slash. */
function fontEntryOfDeclaration(name: string, value: string): FontEntry | null {
  const text = value.trim().toLowerCase();
  if (name === "font-size") return fontOf(text);
  if (name !== "font") return null;
  let entry: FontEntry | undefined;
  for (const word of text.split(/[\s/]+/)) if (FONT_KEYWORDS.has(word) || word === "larger" || /^\+?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?[a-z%]+$/.test(word)) entry = mergeFont(entry, fontOf(word));
  return entry ?? INHERITED_FONT;
}

function fontEntryOf(declarations: readonly Declaration[]): FontEntry | null {
  let entry: FontEntry | undefined;
  for (const { name, value } of declarations) {
    const found = fontEntryOfDeclaration(name, value);
    if (found !== null) entry = mergeFont(entry, found);
  }
  return entry ?? null;
}

/** The base of a length: a percentage counts against the largest viewport of the file, and `em` and `ex` against the worst font size of the element. */
interface Metrics {
  font: number;
  base: number;
}

/** The signed value of an attribute in user units. A unit that the check cannot read gives an infinite value. */
const signed = (element: Element, name: string, metrics: Metrics): number => {
  const text = (element.getAttribute(name) ?? "").trim();
  const number = Number.parseFloat(text);
  if (!Number.isFinite(number)) return 0;
  let from = text.length;
  while (from > 0 && /[a-z%]/i.test(text[from - 1]!)) from--;
  const unit = text.slice(from).toLowerCase();
  if (unit === "" || unit === "px") return number;
  const scale = UNIT_SCALE.get(unit);
  if (scale !== undefined) return number * scale;
  if (unit === "%") return (number * metrics.base) / 100;
  if (unit === "em" || unit === "ex") return number * metrics.font;
  return number * Number.POSITIVE_INFINITY;
};
const size = (element: Element, name: string, metrics: Metrics): number => Math.abs(signed(element, name, metrics));

const PATH_ARGUMENTS: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };
const PATH_NUMBER = /[-+]?\d*\.?\d+(?:e[-+]?\d+)?/iy;

interface PathCursor {
  data: string;
  at: number;
}

interface PathPen {
  x: number;
  y: number;
  startX: number;
  startY: number;
  controlX: number;
  controlY: number;
  length: number;
  previous: string;
}

const skipSeparators = (cursor: PathCursor): void => {
  while (isSpace(cursor.data.charCodeAt(cursor.at)) || cursor.data.charCodeAt(cursor.at) === 44) cursor.at++;
};

function readPathValue(cursor: PathCursor, flag: boolean): number {
  const { data } = cursor;
  if (flag) {
    skipSeparators(cursor);
    const code = data.charCodeAt(cursor.at);
    if (code !== 48 && code !== 49) return Number.NaN;
    cursor.at++;
    return code - 48;
  }
  // The separator is read by hand: a regular expression with two repeats of `\s` is quadratic for a long run of spaces.
  while (isSpace(data.charCodeAt(cursor.at))) cursor.at++;
  if (data.charCodeAt(cursor.at) === 44) cursor.at++;
  while (isSpace(data.charCodeAt(cursor.at))) cursor.at++;
  PATH_NUMBER.lastIndex = cursor.at;
  const found = PATH_NUMBER.exec(data);
  if (!found) return Number.NaN;
  cursor.at = PATH_NUMBER.lastIndex;
  return Number(found[0]);
}

function readPathValues(cursor: PathCursor, lower: string): number[] {
  const values: number[] = [];
  for (let k = 0; k < PATH_ARGUMENTS[lower]!; k++) values.push(readPathValue(cursor, lower === "a" && (k === 3 || k === 4)));
  return values;
}

function lineEnd(lower: string, values: number[], baseX: number, baseY: number, pen: PathPen): [number, number] {
  let endX = pen.x;
  let endY = pen.y;
  if (lower !== "v") endX = baseX + values[0]!;
  if (lower === "v") endY = baseY + values[0]!;
  else if (lower !== "h") endY = baseY + values[1]!;
  if (lower !== "m") pen.length += Math.hypot(endX - pen.x, endY - pen.y);
  return [endX, endY];
}

function arcEnd(values: number[], baseX: number, baseY: number, pen: PathPen): [number, number] {
  const endX = baseX + values[5]!;
  const endY = baseY + values[6]!;
  const chord = Math.hypot(endX - pen.x, endY - pen.y);
  const most = Math.max(Math.abs(values[0]!), Math.abs(values[1]!));
  const least = Math.min(Math.abs(values[0]!), Math.abs(values[1]!));
  // A radius that is too small grows until the arc fits. The growth is at most the chord divided by the smallest radius.
  pen.length += least === 0 ? chord : Math.max(chord, 2 * Math.PI * most * Math.max(1, chord / least));
  return [endX, endY];
}

function curveEnd(lower: string, values: number[], baseX: number, baseY: number, pen: PathPen): [number, number] {
  const { x, y } = pen;
  const points: [number, number][] = [[x, y]];
  const smooth = lower === "s" ? "cs" : lower === "t" ? "qt" : "";
  if (smooth !== "") points.push(smooth.includes(pen.previous) ? [2 * x - pen.controlX, 2 * y - pen.controlY] : [x, y]);
  if (lower !== "t") for (let k = 0; k < values.length; k += 2) points.push([baseX + values[k]!, baseY + values[k + 1]!]);
  else points.push([baseX + values[0]!, baseY + values[1]!]);
  for (let k = 1; k < points.length; k++) pen.length += Math.hypot(points[k]![0] - points[k - 1]![0], points[k]![1] - points[k - 1]![1]);
  [pen.controlX, pen.controlY] = points[points.length - 2]!;
  return points[points.length - 1]!;
}

function segmentEnd(lower: string, values: number[], command: string, pen: PathPen): [number, number] {
  const baseX = command === lower ? pen.x : 0;
  const baseY = command === lower ? pen.y : 0;
  if (lower === "h" || lower === "v" || lower === "m" || lower === "l") return lineEnd(lower, values, baseX, baseY, pen);
  if (lower === "a") return arcEnd(values, baseX, baseY, pen);
  return curveEnd(lower, values, baseX, baseY, pen);
}

/** An upper bound of the length of path data: the control polygon of each curve, and a full ellipse for an arc. The reader stops at data that it cannot follow, as a browser does. */
function pathLength(data: string): number {
  const cursor: PathCursor = { data, at: 0 };
  const pen: PathPen = { x: 0, y: 0, startX: 0, startY: 0, controlX: 0, controlY: 0, length: 0, previous: "" };
  let command = "";
  for (;;) {
    skipSeparators(cursor);
    if (cursor.at >= data.length) return pen.length;
    const letter = data[cursor.at]!;
    if (/[A-Za-z]/.test(letter)) {
      if (!(letter.toLowerCase() in PATH_ARGUMENTS)) return pen.length;
      command = letter;
      cursor.at++;
      if (letter === "z" || letter === "Z") {
        pen.length += Math.hypot(pen.startX - pen.x, pen.startY - pen.y);
        [pen.x, pen.y] = [pen.startX, pen.startY];
        pen.previous = "z";
        continue;
      }
    } else if (command === "" || command === "z" || command === "Z") return pen.length;
    const lower = command.toLowerCase();
    const values = readPathValues(cursor, lower);
    if (values.some(Number.isNaN)) return pen.length;
    const [endX, endY] = segmentEnd(lower, values, command, pen);
    pen.previous = lower;
    if (lower === "m") {
      [pen.startX, pen.startY] = [endX, endY];
      command = command === "m" ? "l" : "L";
    }
    [pen.x, pen.y] = [endX, endY];
  }
}

/** The characters that an element holds in its own text nodes: each character of the text is counted once, at the element that holds it. */
function ownText(element: Element): number {
  let length = 0;
  for (const child of element.childNodes) if (child.nodeType === TEXT_NODE || child.nodeType === CDATA_NODE) length += child.nodeValue?.length ?? 0;
  return length;
}

/** An upper bound of the outline length of a shape in user units. A value that the check cannot read gives an infinite length. */
function outlineLength(element: Element, name: string, metrics: Metrics): number {
  const length = outlineOf(element, name, metrics);
  return Number.isNaN(length) ? Number.POSITIVE_INFINITY : length;
}

function outlineOf(element: Element, name: string, metrics: Metrics): number {
  if (name === "rect") return 2 * (size(element, "width", metrics) + size(element, "height", metrics));
  if (name === "circle") return 2 * Math.PI * size(element, "r", metrics);
  if (name === "ellipse") return 2 * Math.PI * Math.max(size(element, "rx", metrics), size(element, "ry", metrics));
  if (name === "line") return Math.hypot(signed(element, "x2", metrics) - signed(element, "x1", metrics), signed(element, "y2", metrics) - signed(element, "y1", metrics));
  if (name === "polyline" || name === "polygon") {
    const numbers = (element.getAttribute("points") ?? "").match(NUMBER)?.map(Number) ?? [];
    let length = 0;
    for (let i = 3; i < numbers.length; i += 2) length += Math.hypot(numbers[i - 1]! - numbers[i - 3]!, numbers[i]! - numbers[i - 2]!);
    return length;
  }
  if (name === "path") return pathLength(element.getAttribute("d") ?? "");
  if (name === "text" || name === "tspan" || name === "textpath") {
    const characters = ownText(element);
    // `textLength` stretches the glyphs, so the outline is at least twice that length.
    return characters === 0 ? 0 : Math.max(characters * 6 * metrics.font, 2 * size(element, "textLength", metrics));
  }
  return 0;
}

// The text stage runs before any XML parse: an entity bomb expands in the parser. Each scan is linear: a scan to the end from many starts is quadratic for a text of 10 MiB.

const TAG_START = /<(\/?)[A-Za-z_]/g;

/** The depth of the tags in a text. A tag ends at the next `>`, so a text that has no more `>` has no more tags. */
function textDepth(text: string): number {
  let depth = 0;
  let max = 0;
  TAG_START.lastIndex = 0;
  for (let start = TAG_START.exec(text); start !== null; start = TAG_START.exec(text)) {
    const end = text.indexOf(">", start.index + 1);
    if (end < 0) break;
    if (start[1]) depth--;
    else if (text.charCodeAt(end - 1) !== 47) max = Math.max(max, ++depth);
    TAG_START.lastIndex = end + 1;
  }
  return max;
}

/** True if the text declares an entity: `<!ENTITY`, or a `<!DOCTYPE` that opens an internal subset (`[`) before its first `>`. */
function declaresEntity(text: string): boolean {
  const lower = text.toLowerCase();
  if (lower.includes("<!entity")) return true;
  let bracket = lower.indexOf("[");
  for (let at = lower.indexOf("<!doctype"); at >= 0; ) {
    const end = lower.indexOf(">", at);
    while (bracket >= 0 && bracket < at) bracket = lower.indexOf("[", bracket + 1);
    if (bracket >= 0 && (end < 0 || bracket < end)) return true;
    if (end < 0) return false;
    at = lower.indexOf("<!doctype", end);
  }
  return false;
}

/** True if the text holds a processing instruction other than the XML declaration at its start. A stylesheet instruction loads a sheet that the check does not read. */
function hasInstruction(text: string): boolean {
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let at = text.indexOf("<?"); at >= 0; at = text.indexOf("<?", at + 2)) {
    const declaration = at === start && text.startsWith("<?xml", at) && /[ \t\r\n]/.test(text[at + 5] ?? "");
    if (!declaration) return true;
  }
  return false;
}

/** The first refusal of the text stage, which runs before any parse. */
export function textRefusal(text: string): SvgRefusal | null {
  if (declaresEntity(text)) return { reason: "entity" };
  if (hasInstruction(text)) return { reason: "instruction" };
  const tag = DENIED_TAG_MERMAID.exec(text);
  if (tag) return { reason: "element", name: tag[1]! };
  // The parser takes time for each element and for each level, so a text with far too many of them does not reach it.
  const opening = /<[A-Za-z_]/g;
  let count = 0;
  while (opening.test(text)) if (++count > SVG_MAX_ELEMENTS * 4) return { reason: "elements" };
  if (textDepth(text) > SVG_MAX_DEPTH) return { reason: "depth" };
  return null;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const CDATA_NODE = 4;
const PROCESSING_INSTRUCTION_NODE = 7;

const cssRefusal = (refusal: CssRefusal): SvgRefusal => refusal;

interface TreeState {
  sheets: SheetLayers;
  sheetDashes: SheetIndex<DashEntry>;
  sheetFonts: SheetIndex<FontEntry>;
  sheetCosts: SheetIndex<number>;
  looks: { looks: Set<string> };
  layerRules: Rule[];
  reached: ReturnType<typeof reachOf>;
  emGeometry: boolean;
  vectorEffect: boolean;
  maxFont: number;
  elements: number;
  cost: number;
  characters: number;
  pathData: number;
  dashes: number;
  dashed: boolean;
  base: number;
}

interface Frame {
  element: Element;
  depth: number;
  clip: boolean;
  layers: number;
  density: number | null;
  font: number;
}

/** What the attributes and the sheet rules say about one element. */
interface ElementScan {
  layer: boolean;
  ownFont: FontEntry | undefined;
  own: DashEntry;
  declared: boolean;
}

function geometryRefusal(declarations: readonly Declaration[], state: TreeState): SvgRefusal | null {
  for (const { name, value } of declarations) {
    if (!GEOMETRY.has(name)) continue;
    const kind = geometryClass(value);
    if (kind === 2) return { reason: "value", name };
    if (kind === 1) state.emGeometry = true;
  }
  return null;
}

/** The direct text of a `style` element, or null when it has a child element. */
function styleText(style: Element): string | null {
  let css = "";
  for (const child of style.childNodes) {
    if (child.nodeType === ELEMENT_NODE) return null;
    if (child.nodeType === TEXT_NODE || child.nodeType === CDATA_NODE) css += child.nodeValue ?? "";
  }
  return css;
}

function ingestRules(rules: readonly Rule[], state: TreeState): SvgRefusal | null {
  for (const rule of rules) {
    const refused = geometryRefusal(rule.declarations, state);
    if (refused) return refused;
  }
  collectLayers(rules, state.sheets);
  indexRules(rules, state.sheetDashes, dashEntryOf, mergeDash);
  indexRules(rules, state.sheetFonts, fontEntryOf, mergeFont);
  // A Mermaid sheet has many rules, and each one names only some elements: the cost of a rule counts at the elements that it can reach.
  indexRules(rules, state.sheetCosts, (declarations) => layerCost(declarations) || null, (old, add) => (old ?? 0) + add);
  for (const rule of rules) if (layerCost(rule.declarations) > 0) state.layerRules.push(rule);
  for (const rule of rules) {
    for (const { name, value } of rule.declarations) {
      if (name === "vector-effect" && value.trim().toLowerCase() !== "none") state.vectorEffect = true;
    }
  }
  return null;
}

function readStyleElements(doc: Document, state: TreeState): SvgRefusal | null {
  // The browser reads the direct text of a `style` element of the SVG or XHTML namespace, with any prefix. `textContent` also reads the text of a child element.
  for (const style of doc.getElementsByTagNameNS("*", "style")) {
    if (style.namespaceURI !== SVG_NAMESPACE && style.namespaceURI !== XHTML_NAMESPACE) return { reason: "element", name: style.localName };
    const css = styleText(style);
    if (css === null) return { reason: "css" };
    const rules = readSheet(css, state.looks);
    if (!Array.isArray(rules)) return cssRefusal(rules);
    const refused = ingestRules(rules, state);
    if (refused) return refused;
  }
  return null;
}

function newTreeState(doc: Document): TreeState {
  return {
    sheets: { all: false, classes: new Set(), tags: new Set(), ids: new Set() },
    sheetDashes: newIndex<DashEntry>(),
    sheetFonts: newIndex<FontEntry>(),
    sheetCosts: newIndex<number>(),
    looks: { looks: new Set(Array.from(doc.querySelectorAll("[data-look]"), (element) => element.getAttribute("data-look") ?? "")) },
    layerRules: [],
    reached: null,
    emGeometry: false,
    vectorEffect: false,
    maxFont: 0,
    elements: 0,
    cost: 0,
    characters: 0,
    pathData: 0,
    dashes: 0,
    dashed: false,
    base: 0,
  };
}

function elementRefusal(element: Element, name: string): SvgRefusal | null {
  if (isDeniedMermaid(name)) return { reason: "element", name: element.localName };
  if (name === "filter" && Array.from(element.children).some((child) => child.localName.toLowerCase() !== "fedropshadow")) return { reason: "element", name: element.localName };
  if (name === "fedropshadow") {
    const blur = (element.getAttribute("stdDeviation") ?? "").match(/[\d.]+/g) ?? [];
    if (blur.some((part) => Number(part) > MERMAID_SHADOW_MAX) || Math.max(Math.abs(Number.parseFloat(element.getAttribute("dx") ?? "")) || 0, Math.abs(Number.parseFloat(element.getAttribute("dy") ?? "")) || 0) > MERMAID_SHADOW_MAX * 5) return { reason: "value", name: "stdDeviation" };
  }
  return null;
}

function noteOwnDash(scan: ElementScan, value: Dash): void {
  scan.declared = true;
  noteDash(scan.own, value);
}

const LAYER_ATTRIBUTES: ReadonlySet<string> = new Set(["clip-path", "filter", "opacity", "mix-blend-mode", "isolation"]);

function applyLayerAttribute(key: string, value: string, inClip: boolean, state: TreeState, scan: ElementScan): SvgRefusal | null {
  switch (key) {
    case "clip-path":
      if (inClip) return { reason: "clip" };
      state.cost += COST.clip;
      break;
    case "filter":
      if (value.trim().toLowerCase() !== "none") {
        state.cost += COST.filter;
        scan.layer = true;
      }
      break;
    case "opacity":
      if (!isOpaque(value.trim())) {
        state.cost += COST.opacity;
        scan.layer = true;
      }
      break;
    case "mix-blend-mode":
      if (value.trim().toLowerCase() !== "normal") {
        state.cost += COST.blend;
        scan.layer = true;
      }
      break;
    default:
      if (value.trim().toLowerCase() !== "auto") scan.layer = true;
  }
  return null;
}

function applyStyleAttribute(value: string, state: TreeState, scan: ElementScan): SvgRefusal | null {
  const declarations = readDeclarations(value);
  if (!Array.isArray(declarations)) return cssRefusal(declarations);
  const refusedGeometry = geometryRefusal(declarations, state);
  if (refusedGeometry) return refusedGeometry;
  state.cost += layerCost(declarations);
  if (makesLayer(declarations)) scan.layer = true;
  for (const declaration of declarations) {
    const fontSize = fontEntryOfDeclaration(declaration.name, declaration.value);
    if (fontSize !== null) scan.ownFont = mergeFont(scan.ownFont, fontSize);
    if (declaration.name === "stroke-dasharray") noteOwnDash(scan, dashDensity(declaration.value));
    else if (declaration.name === "vector-effect" && declaration.value.trim().toLowerCase() !== "none") state.vectorEffect = true;
  }
  return null;
}

function applyAttribute(key: string, value: string, name: string, inClip: boolean, state: TreeState, scan: ElementScan): SvgRefusal | null {
  if (LAYER_ATTRIBUTES.has(key)) return applyLayerAttribute(key, value, inClip, state, scan);
  switch (key) {
    case "font-size":
    case "font":
      scan.ownFont = mergeFont(scan.ownFont, fontEntryOfDeclaration(key, value)!);
      break;
    case "stroke-dasharray":
      noteOwnDash(scan, dashDensity(value));
      break;
    case "vector-effect":
      if (value.trim().toLowerCase() !== "none") state.vectorEffect = true;
      break;
    case "textlength":
    case "lengthadjust":
      state.cost += COST.textLength;
      break;
    case "rotate":
      if (name === "text" || name === "tspan") state.cost += COST.rotate;
      break;
    case "style":
      return applyStyleAttribute(value, state, scan);
  }
  return null;
}

function scanAttributes(element: Element, name: string, inClip: boolean, state: TreeState, scan: ElementScan): SvgRefusal | null {
  for (const attribute of element.attributes) {
    const key = attribute.localName.toLowerCase();
    const value = attribute.value;
    if (key.startsWith("on") || key === "pathlength") return { reason: "attribute", name: attribute.localName };
    if (key === "mask") return { reason: "style" };
    if (key === "filter" && !filterValueOk(value)) return { reason: "value", name: key };
    if ((key === "d" || key === "points") && (state.pathData += value.length) > SVG_MAX_PATH_DATA) return { reason: "cost" };
    const refused = key === "style" ? null : valueRefusal(key, value, MERMAID_ATTRIBUTE_URLS);
    if (refused) return cssRefusal(refused);
    const applied = applyAttribute(key, value, name, inClip, state, scan);
    if (applied) return applied;
  }
  return null;
}

function addElementCosts(state: TreeState, element: Element, name: string, depth: number): void {
  if (name === "svg" && depth > 1) state.cost += COST.nested;
  if (name === "textpath") state.cost += COST.textPath;
  if (name === "text") state.characters += element.textContent?.length ?? 0;
}

function newElementScan(state: TreeState, element: Element, name: string): ElementScan {
  const scan: ElementScan = { layer: isSheetLayer(element, name, state.sheets) || (state.reached?.layers.has(element) ?? false), ownFont: undefined, own: newEntry(), declared: false };
  sheetEntries(state.sheetCosts, name, element, (add) => void (state.cost += add));
  state.cost += state.reached?.costs.get(element) ?? 0;
  // The check takes the worst case of the dash values that can apply to the element: an attribute, a `style` attribute, and each sheet rule, with or without `!important`.
  sheetEntries(state.sheetDashes, name, element, (entry) => {
    scan.declared = true;
    mergeDash(scan.own, entry);
  });
  sheetEntries(state.sheetFonts, name, element, (entry) => {
    scan.ownFont = mergeFont(scan.ownFont, entry);
  });
  return scan;
}

function elementDensity(inherited: number | null, scan: ElementScan): number | null {
  if (!scan.declared) return inherited;
  let density = scan.own.density;
  if (scan.own.inherits && inherited !== null && (density === null || inherited > density)) density = inherited;
  return density;
}

function visitElement(frame: Frame, state: TreeState, stack: Frame[]): SvgRefusal | null {
  const { element, depth, clip, layers, density: inherited, font: inheritedFont } = frame;
  if (++state.elements > SVG_MAX_ELEMENTS) return { reason: "elements" };
  if (depth > SVG_MAX_DEPTH) return { reason: "depth" };
  const name = element.localName.toLowerCase();
  const denied = elementRefusal(element, name);
  if (denied) return denied;
  const inClip = clip || name === "clippath";
  addElementCosts(state, element, name, depth);
  const scan = newElementScan(state, element, name);
  const refusedAttribute = scanAttributes(element, name, inClip, state, scan);
  if (refusedAttribute) return refusedAttribute;
  const density = elementDensity(inherited, scan);
  // The worst font size of the declarations that can apply, as for the dash value.
  const font = scan.ownFont === undefined ? inheritedFont : Math.max(scan.ownFont.abs, scan.ownFont.rel > 0 ? scan.ownFont.rel * inheritedFont : 0);
  state.maxFont = Math.max(state.maxFont, font);
  if (density !== null) {
    state.dashed = true;
    const outline = outlineLength(element, name, { font, base: state.base });
    if (outline > 0 && (state.dashes += outline * density) > SVG_MAX_DASHES) return { reason: "dashes" };
  }
  const nested = layers + (scan.layer ? 1 : 0);
  if (nested > SVG_MAX_LAYERS) return { reason: "layers" };
  for (const child of element.childNodes) {
    if (child.nodeType === PROCESSING_INSTRUCTION_NODE) return { reason: "instruction" };
    if (child.nodeType === ELEMENT_NODE) stack.push({ element: child as Element, depth: depth + 1, clip: inClip, layers: nested, density, font });
  }
  return null;
}

function finalRefusal(state: TreeState): SvgRefusal | null {
  if (state.characters > SVG_MAX_TEXT) return { reason: "text" };
  // A geometry value in `em` grows with the font, so a large font and such a value together can make a shape large.
  if (state.emGeometry && state.maxFont > MERMAID_FONT_MAX) return { reason: "value", name: "font-size" };
  // With `vector-effect` the dash is in screen units, so the count of dashes above is not an upper bound.
  if (state.vectorEffect && state.dashed) return { reason: "value", name: "vector-effect" };
  if (state.cost > SVG_MAX_COST) return { reason: "cost" };
  return null;
}

/** The first refusal of the tree stage: the text goes to the parser of the browser, and the check reads the tree. */
export function treeRefusal(text: string): SvgRefusal | null {
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || doc.getElementsByTagName("parsererror").length > 0 || root.localName.toLowerCase() !== "svg") return { reason: "parse" };
  for (const node of doc.childNodes) if (node.nodeType === PROCESSING_INSTRUCTION_NODE) return { reason: "instruction" };

  const state = newTreeState(doc);
  const refusedSheet = readStyleElements(doc, state);
  if (refusedSheet) return refusedSheet;

  // The rules of a Mermaid sheet name classes of nested groups: the document says which elements a rule with a layer reaches.
  state.reached = reachOf(doc, state.layerRules);
  if (state.reached) {
    state.sheetCosts = newIndex<number>();
    state.sheets.all = false;
    state.sheets.classes.clear();
    state.sheets.tags.clear();
    state.sheets.ids.clear();
  }
  state.base = viewportBase(doc);
  const stack: Frame[] = [{ element: root, depth: 1, clip: false, layers: 0, density: null, font: DEFAULT_FONT }];
  while (stack.length > 0) {
    const refused = visitElement(stack.pop()!, state, stack);
    if (refused) return refused;
  }
  return finalRefusal(state);
}

/** The largest viewport of the file: the view box or the absolute size of each `svg` element. A percentage counts against it. */
function viewportBase(doc: Document): number {
  let base = 0;
  for (const element of doc.getElementsByTagNameNS("*", "svg")) {
    for (const value of (element.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/)) base = Math.max(base, Math.abs(Number.parseFloat(value)) || 0);
    // A percentage counts against the largest viewport so far, and `em` is infinite: a nested `svg` can be as large as its attributes say.
    for (const name of ["width", "height"]) base = Math.max(base, Math.abs(signed(element, name, { font: Number.POSITIVE_INFINITY, base: base > 0 ? base : SVG_DEFAULT_SIDE })) || 0);
  }
  return base > 0 ? base : SVG_DEFAULT_SIDE;
}

const MAX_LAYER_RULES = 200;

/** The elements that the rules with a layer reach, and the cost at each. It gives null when a selector throws or the rules are many: the caller then uses the keys of the selectors. */
function reachOf(doc: Document, rules: readonly Rule[]): { layers: Set<Element>; costs: Map<Element, number> } | null {
  if (rules.length > MAX_LAYER_RULES || rules.some((rule) => rule.written === undefined)) return null;
  const layers = new Set<Element>();
  const costs = new Map<Element, number>();
  try {
    for (const rule of rules) {
      const cost = layerCost(rule.declarations);
      const layer = makesLayer(rule.declarations);
      for (const element of doc.querySelectorAll(rule.written!)) {
        costs.set(element, (costs.get(element) ?? 0) + cost);
        if (layer) layers.add(element);
      }
    }
  } catch {
    return null;
  }
  return { layers, costs };
}

/**
 * The reason for which the page does not convert the SVG of its own Mermaid draw (after `cleanSvg`) to a PNG, or null. It permits the markers, the drop shadow filters,
 * and the style sheet of Mermaid, and keeps the checks of cost: the elements, the depth, the layers, the dashes, the text, and the path data.
 */
export function mermaidSvgRefusal(text: string): SvgRefusal | null {
  return textRefusal(text) ?? treeRefusal(text);
}

function attribute(tag: string, name: string): string | null {
  const found = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return found ? (found[1] ?? found[2] ?? null) : null;
}

const isSpace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);
const isDigit = (code: number): boolean => code >= 48 && code <= 57;

/** A positive number with an optional `px`, read in one pass. A regular expression with nested repeats is quadratic for a long run of digits. */
function positive(value: string | null): number | null {
  if (value === null) return null;
  let at = 0;
  while (isSpace(value.charCodeAt(at))) at++;
  const start = at;
  while (isDigit(value.charCodeAt(at))) at++;
  if (value.charCodeAt(at) === 46) {
    at++;
    while (isDigit(value.charCodeAt(at))) at++;
  }
  if (at === start || (at === start + 1 && value.charCodeAt(start) === 46)) return null;
  if ((value.charCodeAt(at) | 32) === 101) {
    let exponent = at + 1;
    if (value.charCodeAt(exponent) === 43 || value.charCodeAt(exponent) === 45) exponent++;
    if (isDigit(value.charCodeAt(exponent))) {
      while (isDigit(value.charCodeAt(exponent))) exponent++;
      at = exponent;
    }
  }
  const number = Number(value.slice(start, at));
  let rest = value.slice(at).trim().toLowerCase();
  if (rest.startsWith("px")) rest = rest.slice(2).trim();
  return rest === "" && Number.isFinite(number) && number > 0 ? number : null;
}

/** The size of the root element: `width` and `height` in pixels, else the `viewBox`, else the default. */
export function svgIntrinsicSize(text: string): { width: number; height: number } {
  const tag = /<(?:[\w.-]+:)?svg[\s>][^>]*/i.exec(text)?.[0] ?? "";
  const width = positive(attribute(tag, "width"));
  const height = positive(attribute(tag, "height"));
  const box = (attribute(tag, "viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const ratio = box.length === 4 && box[2]! > 0 && box[3]! > 0 ? box[2]! / box[3]! : null;
  if (width !== null && height !== null) return { width, height };
  if (width !== null) return { width, height: ratio === null ? width : width / ratio };
  if (height !== null) return { width: ratio === null ? height : height * ratio, height };
  if (ratio !== null) return { width: box[2]!, height: box[3]! };
  return { width: SVG_DEFAULT_SIDE, height: SVG_DEFAULT_SIDE };
}

/** The size of the canvas: twice the intrinsic size, with the longest side from 256 to 4096 pixels. */
export function svgOutputSize(text: string): { width: number; height: number } {
  const { width, height } = svgIntrinsicSize(text);
  const longest = Math.max(width, height);
  const scale = Math.min(SVG_MAX_SIDE, Math.max(SVG_MIN_SIDE, longest * 2)) / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export class SvgConvertError extends Error {}

/**
 * Turns SVG text into a PNG. The image is not in the document and has a `data:` address, so it has no origin and its script cannot
 * run against the page. The caller must run `mermaidSvgRefusal` first: a limit of time cannot stop a decode that blocks the main thread.
 */
export async function convertSvgToPng(text: string, timeoutMs = SVG_TIME_LIMIT_MS): Promise<Blob> {
  const { width, height } = svgOutputSize(text);
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      img.decode(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SvgConvertError("The SVG decode took too long.")), timeoutMs);
      }),
    ]);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new SvgConvertError("The page has no canvas.");
    context.drawImage(img, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new SvgConvertError("The canvas gave no PNG.");
    return blob;
  } catch (error) {
    throw error instanceof SvgConvertError ? error : new SvgConvertError(String(error));
  } finally {
    clearTimeout(timer);
    img.src = "";
  }
}
