import { describe, expect, it, vi } from "vitest";
import { MAX_MARKUP_CHARS } from "../../src/profiles/docs/formula-protocol";
import { renderRequest } from "../../src/profiles/docs/katex-core";
import { formulaFault } from "../../src/profiles/docs/guards";
import { LIMITS } from "../../src/profiles/docs/limits";
import { CONSTRUCTS } from "../helpers/formulaConstructs";

// A formula inside the limits must cost little: this is the work that the guard leaves to KaTeX.
const SLOW_MS = 1_000;

// The function that the worker runs, as a plain function.
function renderFormula(source: string, inline: boolean): { html: string; error?: string; large?: boolean } {
  const reply = renderRequest({ id: 1, source, displayMode: !inline });
  if (reply.ok) return { html: reply.markup };
  return reply.reason === "large" ? { html: "", large: true } : { html: "", error: reply.message ?? "" };
}

describe("the cost of one formula inside the limits", () => {
  for (const block of [false, true]) {
    for (const construct of CONSTRUCTS) {
      it(`${construct.name}, ${block ? "block" : "inline"}`, () => {
        const source = construct.make(block ? LIMITS.maxMathBlockChars : LIMITS.maxFormulaChars);
        expect(source.length).toBeLessThanOrEqual(block ? LIMITS.maxMathBlockChars : LIMITS.maxFormulaChars);
        if (formulaFault(source, block) !== null) return;
        const started = performance.now();
        const drawn = renderFormula(source, !block);
        const ms = performance.now() - started;
        expect(drawn.html.length).toBeLessThanOrEqual(MAX_MARKUP_CHARS);
        expect(ms).toBeLessThan(SLOW_MS);
      });
    }
  }
});

// KaTeX keeps the TeX source in an `annotation` element, as text.
const withoutSource = (html: string): string => html.replace(/<annotation[\s\S]*?<\/annotation>/g, "");

describe("the options of KaTeX", () => {
  const BOMB = `\\def\\x{${"x".repeat(250)}}${"\\x".repeat(125)}`;

  it("does not draw the macro bomb: the guard refuses it before the worker, and the worker gives a large render or an error, never a throw", () => {
    expect(formulaFault(BOMB, false)).toBe("macro");
    expect(() => renderFormula(BOMB, true)).not.toThrow();
    // One more expansion than the KaTeX limit of 1000: the worker must refuse the source and not draw it.
    expect(renderRequest({ id: 1, source: `\\def\\x{x}${"\\x".repeat(1001)}`, displayMode: true }).ok).toBe(false);
  }, 20_000);

  it("caps each size of the source", () => {
    const widths = [...withoutSource(renderFormula("\\rule{9999em}{1em}\\kern{9999em}x", true).html).matchAll(/width:([\d.]+)em/g)].map((match) => Number(match[1]));
    expect(widths.length).toBeGreaterThan(0);
    expect(Math.max(...widths)).toBeLessThanOrEqual(30);
  });

  it("does not trust the source: no link, no class, no style, no image from the source", () => {
    const html = withoutSource(renderFormula("\\href{javascript:alert(1)}{a}\\htmlClass{evil}{b}\\htmlStyle{position:fixed}{c}\\includegraphics{x.png}", true).html);
    expect(html).not.toMatch(/<a[ >]|class="evil"|position:fixed|<img|href=/);
  });

  it("writes no console warning for a source that KaTeX finds strange", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    renderFormula("é\\begin{array}{c}" + "a&".repeat(100) + "\\end{array}\\text{é}", false);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("shows the source of a formula whose markup is above the cap", () => {
    const drawn = renderFormula("\\sum_{i}^{n}".repeat(300), false);
    expect(drawn.html.length <= MAX_MARKUP_CHARS).toBe(true);
    if (!drawn.large) expect(drawn.html.length).toBeGreaterThan(0);
    const huge = renderFormula("\\begin{array}{c}" + "a&".repeat(1_000) + "\\end{array}", false);
    expect(huge.large).toBe(true);
    expect(huge.html).toBe("");
  });
});
