// The reader of the CSS of the SVG that Mermaid draws, after `cleanSvg`. It takes the text of a `style` element or of a `style` attribute and gives the declarations, or a refusal.
// The reader keeps each property of a short list and skips each other property. It refuses a path or a mask property, a `filter` value that is not small, and a function that reads another value.
// It refuses an address that is not local, an escape, an at-rule, and a nested rule. It removes each `@keyframes` block before the read.

/** The properties that the reader keeps. Each one paints or places a shape or a text at a cost that the check bounds. */
export const ALLOWED_PROPERTIES: ReadonlySet<string> = new Set([
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit",
  "stroke-dasharray", "stroke-dashoffset", "opacity", "color", "stop-color", "stop-opacity", "clip-rule", "display", "visibility", "overflow",
  "font", "font-family", "font-size", "font-style", "font-weight", "font-variant", "font-stretch", "text-anchor", "text-decoration",
  "dominant-baseline", "alignment-baseline", "baseline-shift", "letter-spacing", "word-spacing", "writing-mode", "direction", "white-space",
  "line-height", "paint-order", "vector-effect", "shape-rendering", "text-rendering", "image-rendering", "color-interpolation",
  "mix-blend-mode", "isolation", "transform", "transform-origin", "transform-box",
  // Real exports write these often, and each is cheap: a text layout hint, or a property that only a filter reads (the check permits a filter that holds only `feDropShadow`).
  "font-variant-ligatures", "font-variant-caps", "font-variant-numeric", "font-variant-east-asian", "font-feature-settings", "font-kerning",
  "text-align", "text-indent", "text-transform", "unicode-bidi", "color-interpolation-filters", "enable-background",
  // These never paint in an image, and real exports write them: a hint for the pointer, SVG 1.2 solid colours, a variable font, and a hint for the colour space.
  "pointer-events", "cursor", "solid-color", "solid-opacity", "font-variation-settings", "color-rendering", "font-synthesis", "font-optical-sizing",
  // A marker property is `none` or a local `url(#id)`. A background that is a plain colour paints nothing in an SVG image.
  "marker", "marker-start", "marker-mid", "marker-end", "background", "background-color",
]);

const NONE_ONLY: ReadonlySet<string> = new Set(["marker", "marker-start", "marker-mid", "marker-end"]);
const COLOUR_ONLY: ReadonlySet<string> = new Set(["background", "background-color"]);
const COLOUR = /^(?:#[0-9a-f]{3,8}|[a-z]+|(?:rgb|hsl)a?\([\d\s.,%/a-z-]*\))$/i;

export type CssRefusal = { reason: "css" } | { reason: "property" | "value"; name: string };

export interface Declaration {
  name: string;
  value: string;
}

export interface Rule {
  selector: string;
  declarations: Declaration[];
  /** The reader keeps the selector as written: the caller can ask the document which elements it reaches. */
  written?: string;
}

const MAX_RULES = 5_000;
const MAX_SELECTOR = 20_000;
/** The longest selector that the document may match: a long list of compounds can make the match slow. */
const MAX_WRITTEN = 1_000;
/** The most `;` parts that one read accepts. A style of 10 MiB with a million parts is not a drawing. */
const MAX_PARTS = 100_000;
const STRUCTURE = /[;{}()/]/g;
const HAS_STRUCTURE = /[;{}()/]/;
const FUNCTION = /(?:var|calc|attr|env|image)\(/;
const LOCAL_URL = /url\(\s*(["']?)#[\w:.-]+\1\s*\)/y;
const IGNORED_PREFIXES = ["-inkscape-", "-sodipodi-"];

const isNewline = (code: number): boolean => code === 10 || code === 13 || code === 12;
const isSpace = (code: number): boolean => code === 32 || code === 9 || isNewline(code);

function stringEnd(css: string, start: number): number {
  const quote = css.charCodeAt(start);
  let end = start + 1;
  while (end < css.length && css.charCodeAt(end) !== quote) {
    const code = css.charCodeAt(end);
    if (isNewline(code) || code === 92) return -1;
    end++;
  }
  return end < css.length ? end + 1 : -1;
}

const startsUrl = (css: string, at: number): boolean =>
  (css.charCodeAt(at) | 32) === 117 && (css.charCodeAt(at + 1) | 32) === 114 && (css.charCodeAt(at + 2) | 32) === 108 && css.charCodeAt(at + 3) === 40;

/** The index of the `)` that closes the `url(` at `at`, or -1 for an unclosed or malformed address. */
function urlEnd(css: string, at: number): number {
  let inner = at + 4;
  while (inner < css.length && isSpace(css.charCodeAt(inner))) inner++;
  const quote = css.charCodeAt(inner);
  if (quote !== 34 && quote !== 39) return css.indexOf(")", inner);
  let end = stringEnd(css, inner);
  if (end < 0) return -1;
  while (end < css.length && isSpace(css.charCodeAt(end))) end++;
  return css.charCodeAt(end) === 41 ? end : -1;
}

/** The CSS text with each comment replaced by a space, and with the structure characters of each string and each `url()` hidden. A backslash or an at-rule gives null. */
function tokens(css: string): string | null {
  const out: string[] = [];
  const length = css.length;
  let from = 0;
  let at = 0;
  const flush = (to: number): void => {
    if (to > from) out.push(css.slice(from, to));
  };
  while (at < length) {
    const code = css.charCodeAt(at);
    if (code === 92 || code === 64) return null;
    if (code === 47 && css.charCodeAt(at + 1) === 42) {
      flush(at);
      if (out[out.length - 1] !== " ") out.push(" ");
      const end = css.indexOf("*/", at + 2);
      at = end < 0 ? length : end + 2;
      from = at;
    } else if (code === 34 || code === 39) {
      const end = stringEnd(css, at);
      if (end < 0) return null;
      const piece = css.slice(at, end);
      if (HAS_STRUCTURE.test(piece)) {
        flush(at);
        out.push(piece.replace(STRUCTURE, "_"));
        from = end;
      }
      at = end;
    } else if (startsUrl(css, at)) {
      const end = urlEnd(css, at);
      if (end < 0) return null;
      const piece = css.slice(at + 4, end);
      if (HAS_STRUCTURE.test(piece)) {
        flush(at);
        out.push("url(", piece.replace(STRUCTURE, "_"), ")");
        from = end + 1;
      }
      at = end + 1;
    } else {
      at++;
    }
  }
  flush(length);
  return out.join("");
}

/** The properties that a sheet of our own Mermaid SVG cannot have: a path or a mask. Each other property that the reader does not know is skipped. The caller reads the geometry properties. */
const SHEET_DENIED: ReadonlySet<string> = new Set(["d", "mask", "mask-image", "clip-path", "offset-path"]);
/** The CSS properties that give a shape its size and place. A browser lets them override the attributes. */
export const GEOMETRY: ReadonlySet<string> = new Set(["r", "rx", "ry", "cx", "cy", "x", "y", "width", "height"]);
const SHEET_URL_NAMES: ReadonlySet<string> = new Set(["fill", "stroke", "filter", "marker", "marker-start", "marker-mid", "marker-end"]);
const FILTER_UNIT = /\d(?:em|rem|ex|ch|vh|vw|vmin|vmax|cm|mm|in|pt|pc|q)\b/i;
const FILTER_LENGTH = /(\d+(?:\.\d+)?|\.\d+)px/gi;
const FILTER_VALUE = /^(?:none|url\(\s*["']?#[\w:.-]+["']?\s*\)|(?:(?:drop-shadow|brightness)\((?:[^()]|\([^()]*\))*\)\s*)+)$/i;
const FILTER_MAX_LENGTH = 20;

/** True if a `filter` value is `none`, a local `url()`, or a list of `drop-shadow()` and `brightness()` with small lengths. A blur of a large radius costs seconds. */
export function filterValueOk(value: string): boolean {
  const text = value.trim();
  if (!FILTER_VALUE.test(text) || FILTER_UNIT.test(text)) return false;
  for (const found of text.matchAll(FILTER_LENGTH)) if (Number(found[1]) > FILTER_MAX_LENGTH) return false;
  return true;
}

function sheetValueRefusal(name: string, value: string): CssRefusal | null {
  const refused = value.includes("!") ? { reason: "value" as const, name } : valueRefusal(name, value, SHEET_URL_NAMES);
  if (refused) return refused;
  return name === "filter" && !filterValueOk(value) ? { reason: "value", name } : null;
}

function kindRefusal(name: string, value: string): CssRefusal | null {
  if (NONE_ONLY.has(name) && value.toLowerCase() !== "none" && !/^url\(/i.test(value)) return { reason: "value", name };
  if (COLOUR_ONLY.has(name) && !COLOUR.test(value)) return { reason: "value", name };
  return null;
}

function declarationsOf(body: string, budget: { parts: number }): Declaration[] | CssRefusal {
  const found: Declaration[] = [];
  let start = 0;
  while (start <= body.length) {
    if (--budget.parts < 0) return { reason: "css" };
    let end = body.indexOf(";", start);
    if (end < 0) end = body.length;
    const text = body.slice(start, end).trim();
    start = end + 1;
    if (text === "") continue;
    const colon = text.indexOf(":");
    // A browser ignores a part with no colon, and Mermaid writes some (`undefined`).
    if (colon < 1) continue;
    const name = text.slice(0, colon).trim().toLowerCase();
    if (IGNORED_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const known = ALLOWED_PROPERTIES.has(name);
    if (!known && SHEET_DENIED.has(name)) return { reason: "property", name };
    let value = text.slice(colon + 1).trim();
    const important = /!\s*important$/i.exec(value);
    if (important) value = value.slice(0, important.index).trim();
    const refused = sheetValueRefusal(name, value);
    if (refused) return refused;
    if (!known && name !== "filter" && !GEOMETRY.has(name)) continue;
    const kind = kindRefusal(name, value);
    if (kind) return kind;
    found.push({ name, value });
  }
  return found;
}

/** The names that can hold a `url()` in an attribute. The address must be a local fragment. */
export const ATTRIBUTE_URL_NAMES: ReadonlySet<string> = new Set(["fill", "stroke", "clip-path"]);

/** The reason to refuse a value: a function that reads another value, or an address that is not a local fragment of a name that can paint with it. */
export function valueRefusal(name: string, value: string, urlNames: ReadonlySet<string>): CssRefusal | null {
  const lower = value.toLowerCase();
  if (FUNCTION.test(lower)) return { reason: "value", name };
  for (let at = lower.indexOf("url("); at >= 0; at = lower.indexOf("url(", at + 4)) {
    LOCAL_URL.lastIndex = at;
    if (!urlNames.has(name) || !LOCAL_URL.test(lower)) return { reason: "value", name };
  }
  return null;
}

/** The declarations of a `style` attribute, or the refusal. */
export function readDeclarations(text: string): Declaration[] | CssRefusal {
  const clean = tokens(text);
  if (clean === null || clean.includes("{") || clean.includes("}")) return { reason: "css" };
  return declarationsOf(clean, { parts: MAX_PARTS });
}

const KEYFRAMES = /@(?:-webkit-)?keyframes\s+[\w-]+\s*\{/iy;

/** The sheet with each `@keyframes` block removed: `cleanSvg` keeps only the blocks that hold no address, and a still image shows no animation. */
function withoutKeyframes(css: string): string {
  const parts: string[] = [];
  let from = 0;
  for (let at = css.indexOf("@"); at >= 0; at = css.indexOf("@", at + 1)) {
    KEYFRAMES.lastIndex = at;
    if (!KEYFRAMES.test(css)) continue;
    let depth = 1;
    let end = KEYFRAMES.lastIndex;
    for (; end < css.length && depth > 0; end++) depth += css.charCodeAt(end) === 123 ? 1 : css.charCodeAt(end) === 125 ? -1 : 0;
    parts.push(css.slice(from, at));
    from = end;
    at = end - 1;
  }
  parts.push(css.slice(from));
  return parts.join(" ");
}

/** The rules of a `style` element, or the refusal. A rule inside a rule is a refusal. */
export function readSheet(text: string, lenient: Lenient): Rule[] | CssRefusal {
  const clean = tokens(withoutKeyframes(text));
  if (clean === null) return { reason: "css" };
  const rules: Rule[] = [];
  const budget = { parts: MAX_PARTS };
  let from = 0;
  let open = -1;
  for (let at = 0; at < clean.length; at++) {
    const code = clean.charCodeAt(at);
    if (code === 123) {
      if (open >= 0) return { reason: "css" };
      open = at;
    } else if (code === 125) {
      if (open < 0) return { reason: "css" };
      const rule = ruleOf(clean.slice(from, open), clean.slice(open + 1, at), budget, lenient);
      if ("reason" in rule) return rule;
      if (rules.push(rule) > MAX_RULES) return { reason: "css" };
      from = at + 1;
      open = -1;
    }
  }
  if (open >= 0) {
    const rule = ruleOf(clean.slice(from, open), clean.slice(open + 1), budget, lenient);
    if ("reason" in rule) return rule;
    rules.push(rule);
  }
  return rules;
}

const LOOK_TEST = /\[data-look\s*=\s*["']?([\w-]+)["']?\]/g;

/**
 * One simple key for each selector: the class, else the id, else the tag of its last compound. A rule with this key reaches at least each element that the full selector reaches.
 * A part that tests `data-look` for a value that no element has can reach nothing, so it goes out.
 */
function lastKey(selector: string, looks: ReadonlySet<string>): string {
  const keys: string[] = [];
  for (const part of selector.split(",")) {
    if ([...part.matchAll(LOOK_TEST)].some((test) => !looks.has(test[1]!))) continue;
    const compound = (part.trim().split(/[\s>+~]+/).pop() ?? "").replace(/\[[^\]]*\]/g, "").replace(/:[\w-]+(?:\([^)]*\))?/g, "");
    const found = /^([\w-]*)((?:[.#][\w-]+)*)$/.exec(compound);
    const simple = found ? /([.#])([\w-]+)/.exec(found[2]!) : null;
    keys.push(!found ? "*" : simple ? simple[1]! + simple[2]! : found[1] || "*");
  }
  return [...new Set(keys)].join(",");
}

/** What a read of our own Mermaid SVG does in addition: the `data-look` values that the SVG has. */
export interface Lenient {
  looks: ReadonlySet<string>;
}

function ruleOf(selector: string, body: string, budget: { parts: number }, lenient: Lenient): Rule | CssRefusal {
  const text = selector.trim().length > MAX_SELECTOR ? "*" : lastKey(selector.trim(), lenient.looks);
  const declarations = declarationsOf(body, budget);
  if (!Array.isArray(declarations)) return declarations;
  return text === "" ? { selector: "", declarations: [] } : { selector: text, declarations, ...(selector.length <= MAX_WRITTEN && { written: selector.trim() }) };
}
