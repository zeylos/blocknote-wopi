import type { MathComponent } from "docx";
import {
  MathAccent,
  MathBar,
  MathBox,
  MathBrace,
  MathBrackets,
  MathCases,
  MathEquationArray,
  MathFraction,
  MathLargeOperator,
  MathLimitLower,
  MathLimitUpper,
  MathMatrix,
  MathPhantom,
  MathRadical,
  MathRun,
  MathSubScript,
  MathSubSuperScript,
  MathSuperScript,
  type MathAccentName,
  type MathBoxSide,
  type MathBoxStrike,
  type MathLargeOperatorName,
  type MathMatrixBrackets,
  type MathRunOptions,
} from "docx/math";

/** The OMML objects of one formula, and the TeX source that KaTeX keeps in the `annotation` element (or "" when there is none). */
export interface MathConversion {
  nodes: MathComponent[];
  tex: string;
  /** True when the text of the formula held a character that XML 1.0 forbids, and the conversion removed it. */
  stripped: boolean;
}

/** The first element of the MathML cannot be mapped to OMML. The whole formula falls back to its TeX source. */
export class Unmappable extends Error {
  constructor(readonly element: string) {
    super(`The MathML element "${element}" has no OMML form`);
  }
}

const MAX_DEPTH = 120;
const MAX_NODES = 200_000;

interface El {
  name: string;
  attrs: Record<string, string>;
  children: (El | string)[];
}

export const XML_ILLEGAL_SOURCE = "[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\ufffe\\uffff]|[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]";
const XML_ILLEGAL = new RegExp(XML_ILLEGAL_SOURCE, "g");
let stripped = false;

function strip(text: string): string {
  XML_ILLEGAL.lastIndex = 0;
  if (!XML_ILLEGAL.test(text)) return text;
  stripped = true;
  return text.replace(XML_ILLEGAL, "");
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(text: string): string {
  return strip(decodeEntities(text));
}

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

const localName = (name: string): string => name.slice(name.indexOf(":") + 1);

interface ReadState {
  text: string;
  i: number;
  stack: El[];
  nodes: number;
}

function readTextNode(st: ReadState): void {
  const next = st.text.indexOf("<", st.i);
  const end = next < 0 ? st.text.length : next;
  const top = st.stack[st.stack.length - 1];
  if (top) top.children.push(decode(st.text.slice(st.i, end)));
  st.i = end;
}

function skipComment(st: ReadState): void {
  const end = st.text.indexOf("-->", st.i + 4);
  if (end < 0) throw new Unmappable("comment");
  st.i = end + 3;
}

function readCdata(st: ReadState): void {
  const end = st.text.indexOf("]]>", st.i);
  if (end < 0) throw new Unmappable("cdata");
  st.stack[st.stack.length - 1]?.children.push(strip(st.text.slice(st.i + 9, end)));
  st.i = end + 3;
}

function readClosingTag(st: ReadState): El | undefined {
  const end = st.text.indexOf(">", st.i);
  if (end < 0) throw new Unmappable("tag");
  const closed = st.stack.pop();
  if (!closed || closed.name !== localName(st.text.slice(st.i + 2, end).trim())) throw new Unmappable("tag");
  st.i = end + 1;
  return st.stack.length === 0 ? closed : undefined;
}

function readOpeningTag(st: ReadState): El | undefined {
  const tag = /^<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/.exec(st.text.slice(st.i, st.i + 4096));
  if (!tag) throw new Unmappable("tag");
  const el: El = { name: localName(tag[1]!), attrs: {}, children: [] };
  for (const attr of tag[2]!.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) el.attrs[localName(attr[1]!)] = decode(attr[2] ?? attr[3] ?? "");
  if (++st.nodes > MAX_NODES || st.stack.length >= MAX_DEPTH) throw new Unmappable("size");
  st.stack[st.stack.length - 1]?.children.push(el);
  st.i += tag[0].length;
  if (tag[3] !== "/") {
    st.stack.push(el);
    return undefined;
  }
  return st.stack.length === 0 ? el : undefined;
}

// A reader for the markup that KaTeX writes: elements, attributes, text, comments. It stops at the end of the first `math` element,
// so the HTML part of a KaTeX result after it does not matter.
function readMath(text: string): El {
  const start = text.search(/<(\w+:)?math[\s>/]/);
  if (start < 0) throw new Unmappable("math");
  const st: ReadState = { text, i: start, stack: [], nodes: 0 };
  while (st.i < text.length) {
    let done: El | undefined;
    if (text[st.i] !== "<") readTextNode(st);
    else if (text.startsWith("<!--", st.i)) skipComment(st);
    else if (text.startsWith("<![CDATA[", st.i)) readCdata(st);
    else if (text[st.i + 1] === "/") done = readClosingTag(st);
    else done = readOpeningTag(st);
    if (done) return done;
  }
  throw new Unmappable("end");
}

const isEl = (node: El | string): node is El => typeof node !== "string";
const elements = (el: El): El[] => el.children.filter(isEl);
const textOf = (el: El): string => el.children.map((child) => (isEl(child) ? textOf(child) : child)).join("");

const INVISIBLE = /[⁡-⁤]/g;

const NARY: Record<string, MathLargeOperatorName> = {
  "∑": "sum",
  "∏": "product",
  "∐": "coproduct",
  "⋃": "union",
  "⋂": "intersection",
  "⨆": "squareUnion",
  "⨄": "multisetUnion",
  "⋁": "logicalOr",
  "⋀": "logicalAnd",
  "⨁": "directSum",
  "⨂": "tensorProduct",
  "⨀": "circledDot",
  "∫": "integral",
  "∬": "doubleIntegral",
  "∭": "tripleIntegral",
  "⨌": "quadrupleIntegral",
  "∮": "contourIntegral",
  "∯": "surfaceIntegral",
  "∰": "volumeIntegral",
};

const LIMIT_NAMES = new Set(["lim", "limsup", "liminf", "max", "min", "sup", "inf", "det", "gcd", "Pr", "argmax", "argmin"]);

const ACCENTS: Record<string, MathAccentName> = {
  "^": "hat",
  "ˆ": "hat",
  "̂": "hat",
  "ˇ": "check",
  "̌": "check",
  "~": "tilde",
  "˜": "tilde",
  "∼": "tilde",
  "̃": "tilde",
  "´": "acute",
  "ˊ": "acute",
  "́": "acute",
  "`": "grave",
  "ˋ": "grave",
  "̀": "grave",
  "˙": "dot",
  "̇": "dot",
  "¨": "doubleDot",
  "̈": "doubleDot",
  "⃛": "tripleDot",
  "˘": "breve",
  "̆": "breve",
  "¯": "bar",
  "ˉ": "bar",
  "̄": "bar",
  "˚": "ring",
  "̊": "ring",
  "→": "rightArrow",
  "⃗": "rightArrow",
  "←": "leftArrow",
  "⃖": "leftArrow",
  "↔": "leftRightArrow",
  "⃡": "leftRightArrow",
  "↼": "leftHarpoon",
  "⇀": "rightHarpoon",
};

const LINES = new Set(["‾", "―"]);
const BRACES: Record<string, "curly" | "square" | "round"> = { "⏞": "curly", "⏟": "curly", "⎴": "square", "⎵": "square", "⏜": "round", "⏝": "round" };

const FENCES: Record<string, MathMatrixBrackets> = {
  "(": "round",
  "[": "square",
  "{": "curly",
  "⟨": "angled",
  "|": "verticalBars",
  "∣": "verticalBars",
  "‖": "doubleVerticalBars",
  "∥": "doubleVerticalBars",
};
const CLOSE_OF: Record<string, string> = { "(": ")", "[": "]", "{": "}", "⟨": "⟩", "|": "|", "∣": "∣", "‖": "‖", "∥": "∥" };

const RELATIONS = new Set([..."=≠<>≤≥≈≡∼≃≅∝∈∉⊂⊃⊆⊇→←↔⇒⇐⇔↦,;:+-−±∓⩽⩾≪≫≺≻⊢⊨"]);

const SPACE_BY_WIDTH: Array<[number, string]> = [
  [0.9, " "],
  [0.45, " "],
  [0.3, " "],
  [0.2, " "],
  [0.12, " "],
];

const VARIANTS: Record<string, Pick<MathRunOptions, "style" | "script">> = {
  normal: { style: "plain" },
  bold: { style: "bold" },
  italic: { style: "italic" },
  "bold-italic": { style: "boldItalic" },
  "double-struck": { script: "doubleStruck" },
  script: { script: "script" },
  "bold-script": { script: "script", style: "bold" },
  fraktur: { script: "fraktur" },
  "bold-fraktur": { script: "fraktur", style: "bold" },
  "sans-serif": { script: "sansSerif" },
  "bold-sans-serif": { script: "sansSerif", style: "bold" },
  "sans-serif-italic": { script: "sansSerif", style: "italic" },
  "sans-serif-bold-italic": { script: "sansSerif", style: "boldItalic" },
  monospace: { script: "monospace" },
};

// The cast is the one place where a builder class of `docx/math` stands in for the `MathComponent` union of the library.
const component = (value: unknown): MathComponent => value as MathComponent;

function need(el: El, count: number): El[] {
  const kids = elements(el);
  if (kids.length !== count) throw new Unmappable(el.name);
  return kids;
}

function token(el: El): MathComponent[] {
  const raw = textOf(el).replace(INVISIBLE, "");
  if (el.name === "mtext") {
    const text = raw.replace(/\u00a0/g, " ");
    return text ? [new MathRun({ text, normalText: true })] : [];
  }
  const text = raw.trim();
  if (!text) return [];
  const variant = VARIANTS[el.attrs["mathvariant"] ?? ""];
  if (variant) return [new MathRun({ text, ...variant })];
  if (el.name === "mi" && [...text].length > 1) return [new MathRun({ text, style: "plain" })];
  return [new MathRun(text)];
}

function space(el: El): MathComponent[] {
  const width = parseFloat(el.attrs["width"] ?? "0");
  if (!Number.isFinite(width)) return [];
  const found = SPACE_BY_WIDTH.find(([min]) => width >= min);
  return found ? [new MathRun({ text: found[1], normalText: true })] : [];
}

const seqOf = (el: El): MathComponent[] => sequence(elements(el));
const one = (el: El): MathComponent[] => sequence([el]);

interface Nary {
  operator: MathLargeOperatorName;
  sub?: El;
  sup?: El;
  limits: "aboveBelow" | "side";
}

const SCRIPT_COUNT: Record<string, number> = { msub: 2, msup: 2, msubsup: 3, munder: 2, mover: 2, munderover: 3 };

function naryOf(el: El): Nary | undefined {
  const sign = (node: El | undefined): MathLargeOperatorName | undefined => (node && node.name === "mo" ? NARY[textOf(node).trim()] : undefined);
  if (el.name === "mo") {
    const operator = sign(el);
    return operator ? { operator, limits: "side" } : undefined;
  }
  const count = SCRIPT_COUNT[el.name];
  if (!count) return undefined;
  const kids = elements(el);
  const operator = sign(kids[0]);
  if (!operator || kids.length !== count) return undefined;
  const limits = el.name.startsWith("munder") || el.name === "mover" ? "aboveBelow" : "side";
  if (el.name === "msub" || el.name === "munder") return { operator, sub: kids[1], limits };
  if (el.name === "msup" || el.name === "mover") return { operator, sup: kids[1], limits };
  return { operator, sub: kids[1], sup: kids[2], limits };
}

const stopsBody = (el: El): boolean => el.name === "mo" && RELATIONS.has(textOf(el).trim());

function sequence(items: El[]): MathComponent[] {
  const out: MathComponent[] = [];
  for (let i = 0; i < items.length; i++) {
    const el = items[i]!;
    const op = naryOf(el);
    if (!op) {
      out.push(...convert(el));
      continue;
    }
    let end = i + 1;
    while (end < items.length && !stopsBody(items[end]!)) end++;
    out.push(
      component(
        new MathLargeOperator({
          operator: op.operator,
          children: sequence(items.slice(i + 1, end)),
          ...(op.sub ? { subScript: one(op.sub) } : {}),
          ...(op.sup ? { superScript: one(op.sup) } : {}),
          limits: op.limits,
        }),
      ),
    );
    i = end - 1;
  }
  return out;
}

const isFence = (el: El | undefined): el is El => el !== undefined && el.name === "mo" && el.attrs["fence"] === "true";

function fencedTable(table: El, open: string, close: string): MathComponent[] | undefined {
  if (open === "{" && close === "") {
    const rows = tableRows(table);
    if (rows.every((row) => row.length >= 1 && row.length <= 2)) {
      return [component(new MathCases({ cases: rows.map((row) => ({ value: row[0]!, ...(row[1] ? { condition: row[1] } : {}) })) }))];
    }
  }
  if (FENCES[open] && (close === CLOSE_OF[open] || (close === "" && open === ""))) {
    return [component(new MathMatrix({ rows: tableRows(table), brackets: FENCES[open] }))];
  }
  return undefined;
}

function fenced(el: El): MathComponent[] | undefined {
  const kids = elements(el);
  if (kids.length < 1) return undefined;
  const first = kids[0];
  const last = kids[kids.length - 1];
  const hasOpen = isFence(first);
  const hasClose = isFence(last) && (kids.length > 1 || !hasOpen);
  if (!hasOpen && !hasClose) return undefined;
  const open = hasOpen ? textOf(first!).trim() : "";
  const close = hasClose ? textOf(last!).trim() : "";
  const inner = kids.slice(hasOpen ? 1 : 0, hasClose ? kids.length - 1 : kids.length);
  const table = inner.length === 1 && inner[0]!.name === "mtable" ? inner[0]! : undefined;
  const special = table ? fencedTable(table, open, close) : undefined;
  return special ?? [component(new MathBrackets({ open, close, children: sequence(inner), grow: true }))];
}

function tableRows(table: El): MathComponent[][][] {
  const rows = elements(table);
  if (rows.length === 0) throw new Unmappable(table.name);
  return rows.map((row) => {
    if (row.name !== "mtr") throw new Unmappable(row.name);
    const cells = elements(row);
    if (cells.length === 0) throw new Unmappable(row.name);
    return cells.map((cell) => {
      if (cell.name !== "mtd") throw new Unmappable(cell.name);
      return seqOf(cell);
    });
  });
}

function tableOf(el: El): MathComponent[] {
  const rows = tableRows(el);
  const align = el.attrs["columnalign"] ?? "";
  if (/^right\s+left/.test(align)) {
    return [component(new MathEquationArray({ rows: rows.map((row) => ({ parts: row })) }))];
  }
  return [component(new MathMatrix({ rows, brackets: "none" }))];
}

function frame(el: El): MathComponent[] {
  const notes = (el.attrs["notation"] ?? "box").split(/\s+/).filter(Boolean);
  const borders: MathBoxSide[] = [];
  const strikes: MathBoxStrike[] = [];
  for (const note of notes) {
    if (note === "box" || note === "roundedbox") borders.push("top", "bottom", "left", "right");
    else if (note === "top" || note === "bottom" || note === "left" || note === "right") borders.push(note);
    else if (note === "updiagonalstrike") strikes.push("diagonalUp");
    else if (note === "downdiagonalstrike") strikes.push("diagonalDown");
    else if (note === "horizontalstrike") strikes.push("horizontal");
    else if (note === "verticalstrike") strikes.push("vertical");
    else throw new Unmappable(`menclose ${note}`);
  }
  return [component(new MathBox({ children: seqOf(el), borders: [...new Set(borders)], strikes }))];
}

function limitBase(el: El): boolean {
  return LIMIT_NAMES.has(textOf(el).replace(INVISIBLE, "").trim());
}

function under(el: El): MathComponent[] {
  const [base, below] = need(el, 2);
  const mark = below!.name === "mo" ? textOf(below!).trim() : "";
  if (el.attrs["accentunder"] === "true" && LINES.has(mark)) return [component(new MathBar({ position: "below", children: one(base!) }))];
  if (BRACES[mark]) return [component(new MathBrace({ position: "below", brace: BRACES[mark], children: one(base!) }))];
  if (base!.name === "munder") {
    const inner = elements(base!);
    const innerMark = inner[1] && inner[1].name === "mo" ? textOf(inner[1]).trim() : "";
    if (inner.length === 2 && BRACES[innerMark]) {
      return [component(new MathBrace({ position: "below", brace: BRACES[innerMark], children: one(inner[0]!), label: one(below!) }))];
    }
  }
  return [component(new MathLimitLower({ children: one(base!), limit: one(below!) }))];
}

function over(el: El): MathComponent[] {
  const [base, above] = need(el, 2);
  const mark = above!.name === "mo" ? textOf(above!).trim() : "";
  if (el.attrs["accent"] === "true" && LINES.has(mark)) return [component(new MathBar({ position: "above", children: one(base!) }))];
  if (el.attrs["accent"] === "true" && ACCENTS[mark]) return [component(new MathAccent({ accent: ACCENTS[mark], children: one(base!) }))];
  if (BRACES[mark]) return [component(new MathBrace({ position: "above", brace: BRACES[mark], children: one(base!) }))];
  if (base!.name === "mover") {
    const inner = elements(base!);
    const innerMark = inner[1] && inner[1].name === "mo" ? textOf(inner[1]).trim() : "";
    if (inner.length === 2 && BRACES[innerMark]) {
      return [component(new MathBrace({ position: "above", brace: BRACES[innerMark], children: one(inner[0]!), label: one(above!) }))];
    }
  }
  return [component(new MathLimitUpper({ children: one(base!), limit: one(above!) }))];
}

function scriptOf(el: El): MathComponent[] {
  switch (el.name) {
    case "mfrac": {
      const [numerator, denominator] = need(el, 2);
      const thickness = el.attrs["linethickness"];
      const noBar = thickness !== undefined && /^0+(\.0+)?[a-z%]*$/i.test(thickness.trim());
      return [component(new MathFraction({ numerator: one(numerator!), denominator: one(denominator!), ...(noBar ? { type: "noBar" as const } : {}) }))];
    }
    case "msqrt":
      return [component(new MathRadical({ children: seqOf(el) }))];
    case "mroot": {
      const [base, degree] = need(el, 2);
      return [component(new MathRadical({ children: one(base!), degree: one(degree!) }))];
    }
    case "msup": {
      const [base, sup] = need(el, 2);
      return [component(new MathSuperScript({ children: one(base!), superScript: one(sup!) }))];
    }
    case "msub": {
      const [base, sub] = need(el, 2);
      if (limitBase(base!)) return [component(new MathLimitLower({ children: one(base!), limit: one(sub!) }))];
      return [component(new MathSubScript({ children: one(base!), subScript: one(sub!) }))];
    }
    case "msubsup": {
      const [base, sub, sup] = need(el, 3);
      return [component(new MathSubSuperScript({ children: one(base!), subScript: one(sub!), superScript: one(sup!) }))];
    }
    case "munder":
      return under(el);
    case "mover":
      return over(el);
    case "munderover": {
      const [base, below, above] = need(el, 3);
      const lower = component(new MathLimitLower({ children: one(base!), limit: one(below!) }));
      return [component(new MathLimitUpper({ children: [lower], limit: one(above!) }))];
    }
    default:
      throw new Unmappable(el.name);
  }
}

function convert(el: El): MathComponent[] {
  switch (el.name) {
    case "mi":
    case "mn":
    case "mo":
    case "mtext":
      return token(el);
    case "mspace":
      return space(el);
    case "mrow":
      return fenced(el) ?? seqOf(el);
    case "mstyle":
    case "mpadded":
    case "semantics":
    case "math":
      return seqOf(el);
    case "annotation":
    case "annotation-xml":
      return [];
    case "mtable":
      return tableOf(el);
    case "menclose":
      return frame(el);
    case "mphantom":
      return [component(new MathPhantom({ children: seqOf(el), visible: false }))];
    default:
      return scriptOf(el);
  }
}

/** Reads the presentation MathML of one formula and builds the OMML objects. It throws `Unmappable` for a construct that it cannot map. */
export function mathmlToOmml(mathml: string): MathConversion {
  stripped = false;
  const root = readMath(mathml);
  if (root.name !== "math") throw new Unmappable(root.name);
  const notes = elements(root).flatMap((child) => (child.name === "semantics" ? elements(child) : []));
  const annotation = notes.find((child) => child.name === "annotation" && /tex/i.test(child.attrs["encoding"] ?? ""));
  const nodes = seqOf(root);
  return { nodes, tex: annotation ? textOf(annotation) : "", stripped };
}
