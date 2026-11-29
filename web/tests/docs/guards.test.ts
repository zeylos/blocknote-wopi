import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { definesMacro, diagramFault, formulaDepth, formulaFault, formulaLimit, lineCount } from "../../src/profiles/docs/guards";
import { LIMITS } from "../../src/profiles/docs/limits";

describe("the depth of a formula", () => {
  it("counts braces, \\left, and \\begin, and ignores an escaped brace", () => {
    expect(formulaDepth("x^2")).toBe(0);
    expect(formulaDepth("\\frac{a}{b}")).toBe(1);
    expect(formulaDepth("x^{y^{z}}")).toBe(2);
    expect(formulaDepth("\\left( \\left[ x \\right] \\right)")).toBe(2);
    expect(formulaDepth("\\begin{matrix} \\begin{matrix} a \\end{matrix} \\end{matrix}")).toBe(3);
    expect(formulaDepth("\\{ \\{ \\{ x \\} \\}")).toBe(0);
    expect(formulaDepth("\\\\{a}")).toBe(1);
    expect(formulaDepth("{".repeat(8000) + "}".repeat(8000))).toBe(8000);
    expect(formulaDepth("\\sqrt{".repeat(100) + "x" + "}".repeat(100))).toBe(100);
    expect(formulaDepth("}}}{a}")).toBe(1);
  });

  it("takes a long source in linear time", () => {
    const began = performance.now();
    formulaDepth("{\\left(".repeat(1_000_000));
    expect(performance.now() - began).toBeLessThan(2000);
  });
});

describe("the fault of a formula", () => {
  it("accepts the limit and refuses one above, for an inline formula and a math block", () => {
    expect(formulaFault("x".repeat(LIMITS.maxFormulaChars), false)).toBeNull();
    expect(formulaFault("x".repeat(LIMITS.maxFormulaChars + 1), false)).toBe("long");
    expect(formulaFault("x".repeat(LIMITS.maxMathBlockChars), true)).toBeNull();
    expect(formulaFault("x".repeat(LIMITS.maxMathBlockChars + 1), true)).toBe("long");
    expect(formulaFault("x".repeat(LIMITS.maxFormulaChars + 1), true)).toBeNull();
  });

  it("accepts the depth limit and refuses one above", () => {
    const nest = (depth: number) => "{".repeat(depth) + "x" + "}".repeat(depth);
    expect(formulaFault(nest(LIMITS.maxFormulaDepth), false)).toBeNull();
    expect(formulaFault(nest(LIMITS.maxFormulaDepth + 1), false)).toBe("deep");
    expect(formulaFault(nest(8000), true)).toBe("long");
  });
});

describe("the fault of a diagram", () => {
  it("counts lines and characters", () => {
    expect(lineCount("a")).toBe(1);
    expect(lineCount("a\nb\n")).toBe(3);
    expect(diagramFault("graph TD\n" + "A-->B\n".repeat(LIMITS.maxDiagramLines - 2))).toBeNull();
    expect(diagramFault("graph TD\n" + "A-->B\n".repeat(LIMITS.maxDiagramLines))).toBe("long");
    expect(diagramFault("A".repeat(LIMITS.maxDiagramChars + 1))).toBe("long");
  });

  it("names a file request: the image shape, url(), and @import", () => {
    expect(diagramFault('%%{init: {"themeCSS": ".node rect { fill: url(https://x.example/a.png) }"}}%%\ngraph TD\nA-->B')).toBe("image");
    expect(diagramFault("graph TD\nA-->B\nclassDef evil fill:URL (x.png)")).toBe("image");
    expect(diagramFault('%%{init: {"themeCSS": "@import x.css;"}}%%\ngraph TD\nA-->B')).toBe("image");
    expect(diagramFault('flowchart LR\n  A@{ img: "https://x.example/a.png" } --> B')).toBe("image");
    expect(diagramFault('%%{init: {"themeCSS": ".node rect { fill: image-set(\\"https://x.example/a.png\\" 1x) }"}}%%\ngraph TD\nA-->B')).toBe("image");
    expect(diagramFault("graph TD\nA-->B\nclassDef evil background:-WEBKIT-IMAGE-SET (x.png 1x)")).toBe("image");
    expect(diagramFault("graph TD\n  A[an image] --> B")).toBeNull();
    expect(diagramFault("sequenceDiagram\n  Alice->>Bob: $$x^2$$")).toBeNull();
    expect(diagramFault("graph TD\n  A[costs $5 or $6] --> B")).toBeNull();
  });
});

describe("definesMacro", () => {
  const REFUSED = ["def", "gdef", "edef", "xdef", "let", "futurelet", "global", "long", "newcommand", "renewcommand", "providecommand", "expandafter", "noexpand", "message", "errmessage", "show"];

  it.each(REFUSED)("refuses \\%s", (word) => {
    expect(definesMacro(`x \\${word}\\a{b} y`)).toBe(true);
    expect(definesMacro(`\\${word}`)).toBe(true);
    expect(formulaFault(`\\${word}\\a{b}`, false)).toBe("macro");
  });

  it("refuses the starred form, a name with @, and a command after a space or a brace", () => {
    expect(definesMacro("\\newcommand*{\\a}{b}")).toBe(true);
    expect(definesMacro("\\@ifnextchar a b c")).toBe(true);
    expect(definesMacro("{\\def\\a{b}}")).toBe(true);
    expect(definesMacro("\\frac{a}{b}\\\\\\global\\def\\a{}")).toBe(true);
  });

  it("accepts a normal formula, an escaped backslash, and a word that only starts like a command", () => {
    expect(definesMacro("\\frac{a}{b}+\\sqrt{x}")).toBe(false);
    expect(definesMacro("a\\\\def")).toBe(false);
    expect(definesMacro("\\default \\letter \\globe \\longrightarrow \\Let")).toBe(false);
    expect(definesMacro("\\")).toBe(false);
    expect(definesMacro("")).toBe(false);
  });

  it("is a view limit, not a limit of the file", () => {
    expect(formulaLimit("\\def\\a{b}", false)).toBeNull();
    expect(formulaFault("\\def\\a{b}", false)).toBe("macro");
    expect(formulaFault("x".repeat(LIMITS.maxFormulaChars + 1), false)).toBe("long");
  });

  it("stays linear on a hostile source", () => {
    const started = performance.now();
    definesMacro("\\".repeat(1_000_000));
    definesMacro("\\a".repeat(500_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("covers each command that the KaTeX definition functions name", () => {
    const source = readFileSync(new URL("../../node_modules/katex/src/functions/def.ts", import.meta.url), "utf8");
    const names = [...source.matchAll(/names:\s*\[([^\]]*)\]/g)].flatMap((match) => [...match[1]!.matchAll(/"\\\\([a-z]+)"/g)].map((word) => word[1]!));
    expect(names).toEqual(expect.arrayContaining(["global", "long", "def", "gdef", "edef", "xdef", "let", "futurelet"]));
    for (const name of names) expect(definesMacro(`\\${name}`), name).toBe(true);
  });
});
