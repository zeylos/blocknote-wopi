import { describe, expect, it } from "vitest";
import katex from "katex";
import { mathmlToOmml, Unmappable } from "../../src/export/omml";
import { all, block, fakeResources, runExport } from "./docxSupport";
import { validateDocx } from "./docxValidate";

async function omml(tex: string) {
  const out = await runExport([block("mathBlock", tex)], fakeResources());
  expect(validateDocx(out.files)).toEqual([]);
  const math = all(out.document, "m:oMath")[0];
  return { math: math ?? null, losses: out.losses, document: out.document };
}

const tags = (el: Element | null, tag: string) => (el ? all(el, tag) : []);
const mt = (el: Element | null) => tags(el, "m:t").map((t) => t.textContent);

describe("MathML to OMML, the named formulas", () => {
  it("maps x^2 to a superscript", async () => {
    const { math } = await omml("x^2");
    const sup = tags(math, "m:sSup")[0]!;
    expect(mt(all(sup, "m:e")[0]!)).toEqual(["x"]);
    expect(mt(all(sup, "m:sup")[0]!)).toEqual(["2"]);
  });

  it("maps a_i^j to a sub-superscript", async () => {
    const { math } = await omml("a_i^j");
    const el = tags(math, "m:sSubSup")[0]!;
    expect(mt(all(el, "m:e")[0]!)).toEqual(["a"]);
    expect(mt(all(el, "m:sub")[0]!)).toEqual(["i"]);
    expect(mt(all(el, "m:sup")[0]!)).toEqual(["j"]);
  });

  it("maps \\frac{a}{b} to a fraction", async () => {
    const { math } = await omml("\\frac{a}{b}");
    const f = tags(math, "m:f")[0]!;
    expect(mt(all(f, "m:num")[0]!)).toEqual(["a"]);
    expect(mt(all(f, "m:den")[0]!)).toEqual(["b"]);
    expect(mt(math)).toEqual(["a", "b"]);
  });

  it("maps square and cube roots to a radical", async () => {
    const square = await omml("\\sqrt{x}");
    const rad = tags(square.math, "m:rad")[0]!;
    expect(mt(all(rad, "m:e")[0]!)).toEqual(["x"]);
    expect(all(rad, "m:degHide")[0]?.getAttribute("m:val")).toBe("1");
    const cube = await omml("\\sqrt[3]{x}");
    expect(mt(all(tags(cube.math, "m:rad")[0]!, "m:deg")[0]!)).toEqual(["3"]);
  });

  it("maps a sum with limits to an n-ary operator", async () => {
    const { math } = await omml("\\sum_{i=1}^{n} i");
    const nary = tags(math, "m:nary")[0]!;
    expect(all(nary, "m:chr")[0]?.getAttribute("m:val")).toBe("∑");
    expect(mt(all(nary, "m:sub")[0]!).join("")).toBe("i=1");
    expect(mt(all(nary, "m:sup")[0]!)).toEqual(["n"]);
    expect(mt(all(nary, "m:e")[0]!)).toEqual(["i"]);
  });

  it("maps an integral and takes dx into its body", async () => {
    const { math } = await omml("\\int_0^1 x\\,dx");
    const nary = tags(math, "m:nary")[0]!;
    expect(all(nary, "m:chr")[0]?.getAttribute("m:val")).toBe("∫");
    expect(mt(all(nary, "m:e")[0]!).join("").replace(/\s/g, "")).toBe("xdx");
  });

  it("maps \\left( … \\right) to a delimiter", async () => {
    const { math } = await omml("\\left( \\frac{a}{b} \\right)");
    const d = tags(math, "m:d")[0]!;
    expect(all(d, "m:begChr")[0]?.getAttribute("m:val")).toBe("(");
    expect(all(d, "m:endChr")[0]?.getAttribute("m:val")).toBe(")");
    expect(tags(d, "m:f").length).toBe(1);
  });

  it("maps \\alpha+\\beta to runs", async () => {
    const { math } = await omml("\\alpha+\\beta");
    expect(mt(math)).toEqual(["α", "+", "β"]);
  });

  it("maps \\mathbf{x} to a bold run", async () => {
    const { math } = await omml("\\mathbf{x}");
    const run = tags(math, "m:r")[0]!;
    expect(all(run, "m:sty")[0]?.getAttribute("m:val")).toBe("b");
  });

  it("maps a pmatrix to a matrix with round brackets", async () => {
    const { math } = await omml("\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}");
    expect(tags(math, "m:m").length).toBe(1);
    expect(tags(math, "m:mr").length).toBe(2);
    expect(all(math!, "m:count")[0]?.getAttribute("m:val")).toBe("2");
    expect(mt(math)).toEqual(["a", "b", "c", "d"]);
    expect(all(math!, "m:begChr")[0]?.getAttribute("m:val")).toBe("(");
  });

  it("maps \\overline{x} to a bar and \\hat{x} to an accent", async () => {
    const bar = await omml("\\overline{x}");
    expect(tags(bar.math, "m:bar").length).toBe(1);
    const hat = await omml("\\hat{x}");
    const acc = tags(hat.math, "m:acc")[0]!;
    expect(all(acc, "m:chr")[0]?.getAttribute("m:val")).toBe("\u0302");
    expect(mt(all(acc, "m:e")[0]!)).toEqual(["x"]);
  });

  it("maps \\lim_{x \\to 0} to a lower limit", async () => {
    const { math } = await omml("\\lim_{x \\to 0}");
    const lim = tags(math, "m:limLow")[0]!;
    expect(mt(all(lim, "m:e")[0]!).join("")).toBe("lim");
    expect(mt(all(lim, "m:lim")[0]!).join("")).toBe("x→0");
  });

  it("maps \\text{if } x > 0 with a normal text run", async () => {
    const { math } = await omml("\\text{if } x > 0");
    expect(all(math!, "m:nor").length).toBe(1);
    expect(mt(math).join("")).toBe("if x>0");
  });

  it("maps cases to a brace delimiter with a matrix of rows", async () => {
    const { math, losses } = await omml("\\begin{cases} a & x>0 \\\\ b & \\text{else} \\end{cases}");
    expect(losses).toEqual([]);
    expect(tags(math, "m:m").length).toBe(1);
    expect(all(math!, "m:begChr")[0]?.getAttribute("m:val")).toBe("{");
    expect(all(math!, "m:endChr")[0]?.getAttribute("m:val")).toBe("");
    expect(tags(math, "m:mr").length).toBe(2);
    expect(all(math!, "m:mcJc")[0]?.getAttribute("m:val")).toBe("left");
    expect(mt(math)).toEqual(["a", "x", ">", "0", "b", "else"]);
  });

  it("writes a display formula as m:oMathPara", async () => {
    const { document } = await omml("a+b");
    expect(all(document, "m:oMathPara").length).toBe(1);
  });
});

// Each row: a TeX source, and whether the mapper builds OMML (true) or the formula falls back to its source (false).
const MORE: Array<[string, boolean]> = [
  ["a+b=c", true],
  ["x_1", true],
  ["x_{i,j}", true],
  ["e^{i\\pi}+1=0", true],
  ["\\frac{1}{1+\\frac{1}{x}}", true],
  ["\\sqrt{a^2+b^2}", true],
  ["\\sum_{k=0}^{\\infty} \\frac{x^k}{k!}", true],
  ["\\prod_{i=1}^{n} a_i", true],
  ["\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx", true],
  ["\\oint_C f\\,dz", true],
  ["\\iint_D f\\,dA", true],
  ["\\bigcup_{i} A_i", true],
  ["\\mathbb{R}^n", true],
  ["\\mathcal{L}(f)", true],
  ["\\mathrm{d}x", true],
  ["\\mathfrak{g}", true],
  ["\\mathsf{A}", true],
  ["\\mathtt{code}", true],
  ["\\sin^2\\theta+\\cos^2\\theta=1", true],
  ["\\log_2 n", true],
  ["\\max_{x} f(x)", true],
  ["\\lim_{n\\to\\infty} a_n", true],
  ["\\binom{n}{k}", true],
  ["\\left[ \\frac{a}{b} \\right]", true],
  ["\\left\\{ x \\right\\}", true],
  ["\\left\\langle x, y \\right\\rangle", true],
  ["\\left| x \\right|", true],
  ["\\left\\| v \\right\\|", true],
  ["\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}", true],
  ["\\begin{vmatrix} a & b \\\\ c & d \\end{vmatrix}", true],
  ["\\begin{matrix} 1 & 2 \\\\ 3 & 4 \\end{matrix}", true],
  ["\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}", true],
  ["\\vec{v}", true],
  ["\\bar{x}", true],
  ["\\tilde{x}", true],
  ["\\dot{x}", true],
  ["\\ddot{x}", true],
  ["\\underline{x}", true],
  ["\\overbrace{a+b}^{n}", true],
  ["\\underbrace{a+b}_{n}", true],
  ["\\boxed{x}", true],
  ["\\cancel{x}", true],
  ["\\phantom{x}y", true],
  ["a \\quad b", true],
  ["a \\, b", true],
  ["\\forall x \\in A", true],
  ["A \\subseteq B \\cup C", true],
  ["\\nabla \\cdot \\mathbf{E}", true],
  ["\\partial_t u", true],
  ["\\overrightarrow{AB}", true],
  ["\\xrightarrow{f}", true],
  ["\\stackrel{a}{=}", true],
  ["\\underset{x}{\\min}", true],
  ["x \\mod n", true],
  ["{}^{14}C", true],
  ["\\sum_{i}\\sum_{j} a_{ij}", true],
  ["\\textbf{bold} text", true],
  ["\\color{red} x", true],
  ["\\tag{1} x", false],
  ["{}", false],
  ["\\href{https://example.org}{x}", true],
  ["\\begin{array}{cc} a & b \\\\ c & d \\end{array}", true],
];

describe("MathML to OMML, a table of more formulas", () => {
  for (const [tex, expected] of MORE) {
    it(`handles ${tex}`, async () => {
      const resources = fakeResources();
      const mathml = await resources.mathml(tex, false);
      let mapped = false;
      if (mathml) {
        try {
          mapped = mathmlToOmml(mathml).nodes.length > 0;
        } catch (error) {
          expect(error).toBeInstanceOf(Unmappable);
        }
      }
      const out = await runExport([block("paragraph", [{ type: "math", content: tex }])], resources);
      expect(validateDocx(out.files)).toEqual([]);
      // The formula is in the file as OMML, or as its source with a loss.
      expect(all(out.document, "m:oMath").length).toBe(expected ? 1 : 0);
      expect(out.losses.includes("formula-source")).toBe(!expected);
      if (expected !== mapped) throw new Error(`${tex}: expected ${expected ? "OMML" : "fallback"}`);
    });
  }

  it("falls back for an element that has no OMML form", async () => {
    const odd = '<math><semantics><mrow><merror><mtext>bad</mtext></merror></mrow><annotation encoding="application/x-tex">\\bad</annotation></semantics></math>';
    expect(() => mathmlToOmml(odd)).toThrow(Unmappable);
    const resources = { ...fakeResources(), mathml: async () => odd };
    const out = await runExport([block("mathBlock", "\\bad")], resources);
    expect(out.losses).toEqual(["formula-source"]);
    expect(all(out.document, "m:oMath").length).toBe(0);
  });

  it("falls back for broken markup and for markup that nests too deep", () => {
    expect(() => mathmlToOmml("<math><mrow></math>")).toThrow(Unmappable);
    expect(() => mathmlToOmml("not xml")).toThrow(Unmappable);
    expect(() => mathmlToOmml(`<math>${"<mrow>".repeat(300)}${"</mrow>".repeat(300)}</math>`)).toThrow(Unmappable);
  });

  it("reads the TeX annotation and ignores the HTML part of a KaTeX result", () => {
    const html = katex.renderToString("x^2", { output: "htmlAndMathml" });
    const result = mathmlToOmml(html);
    expect(result.tex).toBe("x^2");
    expect(result.nodes.length).toBe(1);
  });
});

describe("MathML to OMML, a formula never stops the export", () => {
  it.each(["\\begin{pmatrix}\\end{pmatrix}", "\\begin{cases}\\end{cases}", "\\begin{array}{c}\\end{array}", "\\begin{bmatrix}\\end{bmatrix}"])("falls back to the TeX source for %s", async (tex) => {
    const out = await runExport([block("mathBlock", tex)], fakeResources());
    expect(validateDocx(out.files)).toEqual([]);
    expect(out.losses).toContain("formula-source");
    expect(all(out.document, "m:oMath").length).toBe(0);
  });

  it("removes U+FFFE and U+FFFF from the text of a formula and reports the loss", async () => {
    const out = await runExport([block("paragraph", [{ type: "math", content: "\\text{a\uFFFEb\uFFFFc}" }])], fakeResources());
    expect(validateDocx(out.files)).toEqual([]);
    expect(out.losses).toContain("text-control");
    expect(mt(all(out.document, "m:oMath")[0]!).join("")).toBe("abc");
  });
});
