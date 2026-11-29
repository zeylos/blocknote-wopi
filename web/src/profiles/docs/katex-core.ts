import katex from "katex";
import { COST_PER_EM2, MAX_MARKUP_CHARS, type FormulaReply, type FormulaRequest } from "./formula-protocol";

// Only the formula worker and the tests import this file. The page never calls KaTeX on its own thread.
const OPTIONS = {
  trust: false,
  strict: "ignore",
  // The default of KaTeX. The time limit of the worker is the real bound.
  maxExpand: 1000,
  // In em. KaTeX caps each size that the source gives (`\rule`, `\kern`, `\hspace`). The paint estimate of `paintOf` counts the rest.
  maxSize: 30,
  output: "htmlAndMathml",
  throwOnError: true,
} as const;

// The largest KaTeX size command (`\Huge`) makes the font 2.488 times larger, and an em length in the markup counts in this font.
const MAX_SIZE_FACTOR = 2.488;
// A coloured box is as wide as its content, which the markup does not give. The estimate assumes this width, in em, and adds each space or rule of more than 2 em.
const BOX_WIDTH_EM = 10;
const WIDE_EM = 2;
// The bar of `\genfrac` and `\above` is a `frac-line` span with a `border-bottom-width`. A bar of the normal thickness (0.04 em) costs nothing.
const THICK_BAR_EM = 0.2;
const STYLE = /\sstyle="([^"]*)"/g;
const EM_LENGTH = /(?:^|;)([a-z-]+):(-?[\d.]+)em/g;
const WIDTHS = new Set(["margin-left", "margin-right", "width", "border-right-width"]);

/** The paint of the filled areas that the source sizes, in em²: the `\rule` spans, the boxes of `\colorbox` and `\fcolorbox`, and a thick fraction bar. A thin line costs nothing. */
export function paintOf(markup: string): number {
  let paint = 0;
  let boxHeight = 0;
  let barThickness = 0;
  let width = BOX_WIDTH_EM;
  for (const [, style = ""] of markup.matchAll(STYLE)) {
    let height = 0;
    let ruleWidth = 0;
    let ruleHeight = 0;
    let bar = 0;
    for (const [, property = "", value = ""] of style.matchAll(EM_LENGTH)) {
      const length = Math.max(0, Number(value));
      if (property === "height") height = length;
      else if (property === "border-top-width") ruleHeight = length;
      else if (property === "border-bottom-width") bar = length;
      if (property === "border-right-width") ruleWidth = length;
      if (length > WIDE_EM && WIDTHS.has(property)) width += length;
    }
    if (style.includes("background-color:")) boxHeight += height;
    else paint += ruleWidth * ruleHeight * MAX_SIZE_FACTOR ** 2;
    if (bar > THICK_BAR_EM) barThickness += bar;
  }
  return paint + boxHeight * MAX_SIZE_FACTOR * width + barThickness * width * MAX_SIZE_FACTOR ** 2;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Draws one formula. It catches each kind of error, also a value that is not an `Error`, and it never throws. */
export function renderRequest(request: FormulaRequest): FormulaReply {
  const id = typeof request === "object" && request !== null && typeof request.id === "number" ? request.id : -1;
  try {
    if (typeof request.source !== "string") return { id, ok: false, reason: "invalid", message: "The source is not a text." };
    const markup = katex.renderToString(request.source, { ...OPTIONS, displayMode: request.displayMode === true });
    const cost = markup.length + Math.round(paintOf(markup) * COST_PER_EM2);
    return cost > MAX_MARKUP_CHARS ? { id, ok: false, reason: "large" } : { id, ok: true, markup, cost };
  } catch (error) {
    return { id, ok: false, reason: "invalid", message: messageOf(error) };
  }
}
