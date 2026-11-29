// Formulas inside the limits that repeat one expanding construct of KaTeX as often as the limit lets them. The Node test and the browser test share them.
import { LIMITS } from "../../src/profiles/docs/limits";

export interface Construct {
  name: string;
  /** The source for one inline formula (`block` false) or for one math block (`block` true). It is as long as the limit allows. */
  make: (limit: number) => string;
}

// Repeats the piece until the next piece would pass the limit.
const fill = (piece: string, limit: number, head = "", tail = ""): string => head + piece.repeat(Math.max(1, Math.floor((limit - head.length - tail.length) / piece.length))) + tail;
// Nests the piece `depth` times but stays inside the limit and inside the group depth limit.
const nest = (open: string, close: string, core: string, limit: number): string => {
  const depth = Math.max(1, Math.min(LIMITS.maxFormulaDepth - 2, Math.floor((limit - core.length) / (open.length + close.length))));
  return open.repeat(depth) + core + close.repeat(depth);
};

export const CONSTRUCTS: Construct[] = [
  { name: "underbrace chain", make: (n) => fill("\\underbrace{x}_{y}", n) },
  { name: "underbrace nested", make: (n) => nest("\\underbrace{", "}_{y}", "x", n) },
  { name: "overbrace chain", make: (n) => fill("\\overbrace{x}^{y}", n) },
  { name: "array many cells", make: (n) => fill("a&", n, "\\begin{array}{c}", "\\end{array}") },
  { name: "array many rows", make: (n) => fill("a\\\\", n, "\\begin{array}{c}", "\\end{array}") },
  { name: "matrix chain", make: (n) => fill("\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}", n) },
  { name: "matrix nested", make: (n) => nest("\\begin{pmatrix}1&", "\\end{pmatrix}", "x", n) },
  { name: "cases", make: (n) => fill("a&b\\\\", n, "\\begin{cases}", "\\end{cases}") },
  { name: "frac chain", make: (n) => fill("\\frac{a}{b}", n) },
  { name: "frac nested", make: (n) => nest("\\frac{1}{", "}", "x", n) },
  { name: "dfrac binom chain", make: (n) => fill("\\dfrac{a}{b}\\binom{n}{k}", n) },
  { name: "sqrt chain", make: (n) => fill("\\sqrt{x}", n) },
  { name: "sqrt nested", make: (n) => nest("\\sqrt{", "}", "x", n) },
  { name: "sqrt with index", make: (n) => fill("\\sqrt[3]{x}", n) },
  { name: "text long", make: (n) => fill("a b ", n, "\\text{", "}") },
  { name: "text chain", make: (n) => fill("\\text{ab}", n) },
  { name: "line breaks", make: (n) => fill("a\\\\", n, "\\begin{gathered}", "\\end{gathered}") },
  { name: "sized delimiters", make: (n) => fill("\\bigg(\\Bigg)", n) },
  { name: "left right nested", make: (n) => nest("\\left(", "\\right)", "x", n) },
  { name: "left right chain", make: (n) => fill("\\left(x\\right)", n) },
  { name: "rule big", make: (n) => fill("\\rule{100em}{100em}", n) },
  { name: "kern big", make: (n) => fill("\\kern{100em}", n) },
  { name: "hspace big", make: (n) => fill("\\hspace{1000em}", n) },
  { name: "mkern and raisebox", make: (n) => fill("\\mkern100mu\\raisebox{100em}{x}", n) },
  { name: "color", make: (n) => fill("\\color{red}x", n) },
  { name: "textcolor colorbox", make: (n) => fill("\\textcolor{red}{x}\\colorbox{red}{y}\\fcolorbox{red}{blue}{z}", n) },
  { name: "htmlStyle and friends", make: (n) => fill("\\htmlStyle{color:red}{x}\\htmlClass{c}{y}\\htmlId{i}{z}\\htmlData{k=v}{w}", n) },
  { name: "href url includegraphics", make: (n) => fill("\\href{https://x.test}{x}\\url{https://x.test}\\includegraphics{a.png}", n) },
  { name: "unicode", make: (n) => fill("\\unicode{x1F600}", n) },
  { name: "char", make: (n) => fill('\\char"41', n) },
  { name: "operatorname", make: (n) => fill("\\operatorname{abc}", n) },
  { name: "mathchoice chain", make: (n) => fill("\\mathchoice{a}{b}{c}{d}", n) },
  { name: "mathchoice nested", make: (n) => nest("\\mathchoice{a}{b}{c}{", "}", "x", n) },
  { name: "phantom", make: (n) => fill("\\phantom{x}\\hphantom{y}\\vphantom{z}", n) },
  { name: "accents nested", make: (n) => nest("\\hat{", "}", "x", n) },
  { name: "wide accents chain", make: (n) => fill("\\widehat{xyz}\\overrightarrow{xy}\\widetilde{x}", n) },
  { name: "extensible arrows", make: (n) => fill("\\xrightarrow[b]{a}", n) },
  { name: "cancel boxed", make: (n) => fill("\\cancel{x}\\boxed{y}\\bcancel{z}", n) },
  { name: "sum with limits", make: (n) => fill("\\sum_{i}^{n}", n) },
  { name: "scripts nested", make: (n) => nest("x^{", "}_{y}", "x", n) },
  { name: "substack", make: (n) => fill("a\\\\", n, "\\substack{", "}") },
  { name: "stretchy over under", make: (n) => fill("\\overleftrightarrow{ab}\\underleftarrow{ab}", n) },
  { name: "built-in macros", make: (n) => fill("\\implies\\iff\\dots\\coloncolonapprox\\bmod\\pmod{n}", n) },
  { name: "TeX LaTeX KaTeX logos", make: (n) => fill("\\TeX\\LaTeX\\KaTeX", n) },
  { name: "greek and symbols", make: (n) => fill("\\alpha\\beta\\int\\oint\\infty", n) },
  { name: "tag", make: (n) => fill("\\tag{1}", n) },
  { name: "smash lap", make: (n) => fill("\\smash{x}\\llap{y}\\rlap{z}\\clap{w}", n) },
  { name: "font commands", make: (n) => fill("\\mathbb{R}\\mathcal{A}\\mathfrak{g}\\mathbf{x}\\boldsymbol{y}", n) },
  { name: "sizing", make: (n) => fill("\\Huge x\\tiny y", n) },
  { name: "styling", make: (n) => fill("\\displaystyle\\scriptscriptstyle x", n) },
  { name: "verb", make: (n) => fill("\\verb|ab|", n) },
  { name: "enclose", make: (n) => fill("\\fbox{x}\\sout{y}\\angl{z}", n) },
  { name: "hline dashed array", make: (n) => fill("a&b\\\\\\hline ", n, "\\begin{array}{|c|c|}", "\\end{array}") },
  { name: "unmatched deep braces", make: (n) => "{".repeat(Math.min(n, LIMITS.maxFormulaDepth)) },
  { name: "plain letters", make: (n) => "x".repeat(n) },
];
