// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { brokenInSaved, tallyBlocks } from "../../src/app/pasteLimits";
import { LIMITS } from "../../src/profiles/docs/limits";
import { measure } from "../../src/profiles/docs/measure";
import { bytesOf, documentText, featureFiles, parsed, profile, refusal } from "./support/profile";

const t = (text: string, styles?: object) => (styles ? { type: "text", text, styles } : { type: "text", text });
const para = (...content: unknown[]) => ({ type: "paragraph", content });
const many = (n: number, make: (i: number) => object): object[] => Array.from({ length: n }, (_, i) => make(i));
const cell = (content: object[] = [t("c")]) => ({ type: "tableCell", content });
const tableOf = (rows: number, columns: number) => ({ type: "table", content: { type: "tableContent", rows: many(rows, () => ({ cells: many(columns, () => cell()) })) } });

const saved = { ...LIMITS };
afterEach(() => Object.assign(LIMITS, saved));

describe("the count limits refuse with too-complex and name the limit", () => {
  it("blocks: one above the limit is refused, the limit is accepted", () => {
    LIMITS.maxBlocks = 5;
    expect(refusal(documentText(many(5, () => ({ type: "divider" }))))).toBeNull();
    expect(refusal(documentText(many(6, () => ({ type: "divider" }))))).toMatchObject({ code: "too-complex", message: expect.stringMatching(/^The document has more than \d+ blocks\.$/) });
  });

  it("blocks: counts the children", () => {
    LIMITS.maxBlocks = 3;
    expect(refusal(documentText([{ type: "paragraph", children: [{ type: "paragraph" }, { type: "paragraph" }] }]))).toBeNull();
    expect(refusal(documentText([{ type: "paragraph", children: [{ type: "paragraph" }, { type: "paragraph", children: [{ type: "paragraph" }] }] }]))?.code).toBe("too-complex");
  });

  it("elements: blocks, styles, line breaks, links, formulas, rows, and cells", () => {
    LIMITS.maxNodes = 10;
    expect(refusal(documentText([para(t("a", { bold: true, italic: true })), para({ type: "math", content: "x" })]))).toBeNull();
    expect(measure(parsed(documentText([tableOf(2, 2)])).blocks as never).nodes).toBe(1 + 2 + 4);
    expect(refusal(documentText([tableOf(2, 4)]))).toMatchObject({ code: "too-complex", message: expect.stringMatching(/^The document has more than \d+ elements/) });
    expect(refusal(documentText(many(11, () => ({ type: "divider" }))))?.code).toBe("too-complex");
  });

  it("inline elements in one block, and in one cell", () => {
    LIMITS.maxInlineNodes = 3;
    expect(refusal(documentText([para(t("a", { bold: true }), t("b", { italic: true }), t("c", { code: true }))]))).toBeNull();
    const error = refusal(documentText([para(t("a", { bold: true }), t("b", { italic: true }), t("c", { code: true }), t("d", { strike: true }))]));
    expect(error).toMatchObject({ code: "too-complex", message: expect.stringMatching(/^A paragraph, a heading, or a table cell has more than \d+ inline elements\.$/) });
    expect(refusal(documentText([{ type: "table", content: { type: "tableContent", rows: [{ cells: [cell([t("a\nb\nc\nd\ne")])] }] } }]))?.code).toBe("too-complex");
  });

  it("cells of a table: rows times the widest row", () => {
    LIMITS.maxTableCells = 6;
    expect(refusal(documentText([tableOf(2, 3)]))).toBeNull();
    expect(refusal(documentText([tableOf(2, 4)]))).toMatchObject({ code: "too-complex", message: expect.stringMatching(/^A table has 8 cells\. The limit is \d+ cells\.$/) });
  });

  it("nesting: too-deep above the limit", () => {
    LIMITS.maxNesting = 2;
    const nest = (depth: number): object => (depth === 0 ? { type: "paragraph" } : { type: "paragraph", children: [nest(depth - 1)] });
    expect(refusal(documentText([nest(2)]))).toBeNull();
    expect(refusal(documentText([nest(3)]))?.code).toBe("too-deep");
  });
});

describe("the limits of formulas and diagrams", () => {
  const math = (content: string) => ({ type: "math", content });
  const mathBlock = (text: string) => ({ type: "mathBlock", content: [t(text)] });
  const diagram = (text: string) => ({ type: "diagram", content: [t(text)] });

  it("one inline formula: the length limit is accepted, one character above is refused", () => {
    expect(refusal(documentText([para(math("x".repeat(saved.maxFormulaChars)))]))).toBeNull();
    expect(refusal(documentText([para(math("x".repeat(saved.maxFormulaChars + 1)))]))).toMatchObject({ code: "too-complex", message: `A formula has more than ${saved.maxFormulaChars} characters.` });
  });

  it("one math block: the length limit is accepted, one character above is refused", () => {
    expect(refusal(documentText([mathBlock("x".repeat(saved.maxMathBlockChars))]))).toBeNull();
    expect(refusal(documentText([mathBlock("x".repeat(saved.maxMathBlockChars + 1))]))).toMatchObject({ code: "too-complex", message: `A math block has more than ${saved.maxMathBlockChars} characters.` });
  });

  it("the nesting of groups: the limit is accepted, one level above is refused, in an inline formula, a math block, and a table cell", () => {
    const nest = (depth: number) => "{".repeat(depth) + "x" + "}".repeat(depth);
    const wrap = { inline: (s: string) => para(math(s)), block: (s: string) => mathBlock(s), cell: (s: string) => ({ type: "table", content: { type: "tableContent", rows: [{ cells: [cell([math(s)])] }] } }) };
    for (const [name, make] of Object.entries(wrap)) {
      expect(refusal(documentText([make(nest(saved.maxFormulaDepth))])), name).toBeNull();
      expect(refusal(documentText([make(nest(saved.maxFormulaDepth + 1))])), name).toMatchObject({ code: "too-complex", message: `A formula nests groups deeper than ${saved.maxFormulaDepth} levels.` });
    }
    expect(refusal(documentText([para(math("{".repeat(8000) + "}".repeat(8000)))]))?.code).toBe("too-complex");
  });

  it("inline formulas in one block, in one table cell, and in the document", () => {
    LIMITS.maxFormulasInBlock = 3;
    LIMITS.maxFormulas = 7;
    const formulas = (count: number) => many(count, () => math("x"));
    expect(refusal(documentText([para(...formulas(3))]))).toBeNull();
    expect(refusal(documentText([para(...formulas(4))]))?.message).toMatch(/inline formulas/);
    expect(refusal(documentText([{ type: "table", content: { type: "tableContent", rows: [{ cells: [cell(formulas(4))] }] } }]))?.code).toBe("too-complex");
    expect(refusal(documentText([para(...formulas(3)), para(...formulas(3)), para(...formulas(1))]))).toBeNull();
    expect(refusal(documentText([para(...formulas(3)), para(...formulas(3)), para(...formulas(2))]))).toMatchObject({ code: "too-complex", message: expect.stringMatching(/^The document has more than \d+ inline formulas\.$/) });
  });

  it("math blocks and diagrams in the document", () => {
    LIMITS.maxMathBlocks = 2;
    LIMITS.maxDiagrams = 2;
    const three = (make: () => object) => documentText(many(3, make));
    expect(refusal(documentText(many(2, () => mathBlock("x"))))).toBeNull();
    expect(refusal(three(() => mathBlock("x")))?.message).toMatch(/math blocks/);
    expect(refusal(documentText(many(2, () => diagram("graph TD\nA-->B"))))).toBeNull();
    expect(refusal(three(() => diagram("graph TD\nA-->B")))?.message).toMatch(/diagrams/);
  });

  it("one diagram: the limits of lines and of characters", () => {
    expect(refusal(documentText([diagram("graph TD\n" + "A-->B\n".repeat(saved.maxDiagramLines - 2))]))).toBeNull();
    expect(refusal(documentText([diagram("graph TD\n" + "A-->B\n".repeat(saved.maxDiagramLines))]))).toMatchObject({ code: "too-complex" });
    expect(refusal(documentText([diagram("A".repeat(saved.maxDiagramChars))]))).toBeNull();
    expect(refusal(documentText([diagram("A".repeat(saved.maxDiagramChars + 1))]))?.code).toBe("too-complex");
  });

  it("a formula that defines a macro is not a limit of the file: the file opens, the estimate is clean, and the text stays", () => {
    const bomb = `\\def\\x{${"x".repeat(250)}}${"\\x".repeat(125)}`;
    const blocks = [para(math(bomb)), mathBlock("\\gdef\\a{b}\\a")];
    expect(refusal(documentText(blocks))).toBeNull();
    const reopened = parsed(documentText(blocks));
    expect(JSON.stringify(reopened)).toContain("\\\\def\\\\x{");
  });

  it("the save keeps a formula above the limit, so the save gate refuses the bytes and the user keeps the text", () => {
    const blocks = [para(math("x".repeat(saved.maxFormulaChars + 1))), mathBlock("y".repeat(saved.maxMathBlockChars + 1))];
    const bytes = profile.serialise(blocks as never, {});
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain("x".repeat(saved.maxFormulaChars + 1));
    expect(text).toContain("y".repeat(saved.maxMathBlockChars + 1));
    expect(profile.parse(bytes)).toMatchObject({ ok: false, error: { code: "too-complex" } });
  });
});

describe("the byte budget of the links and the colours", () => {
  it("counts the address once for each text run in a link", () => {
    const link = (runs: number, href: string) => ({ type: "link", href, content: many(runs, (i) => t("a", i % 2 ? { bold: true } : undefined)) });
    const bytes = (href: string, runs: number) => measure(parsed(documentText([para(link(runs, href))])).blocks as never).inlineBytes;
    expect(bytes("12345", 1)).toBe(5);
    expect(bytes("12345", 4)).toBe(20);
    expect(bytes("é€", 2)).toBe(2 * 5);
  });

  it("counts the colour values and nothing for plain text", () => {
    expect(measure(parsed(documentText([para(t("a", { textColor: "red", backgroundColor: "green" })), para(t("plain"))])).blocks as never).inlineBytes).toBe(8);
  });

  it("refuses a link that copies a long address above the budget, and accepts the budget", () => {
    LIMITS.maxInlineBytes = 100;
    const link = (runs: number) => documentText([para({ type: "link", href: "h".repeat(10), content: many(runs, (i) => t("a", i % 2 ? { bold: true } : undefined)) })]);
    expect(refusal(link(10))).toBeNull();
    expect(refusal(link(11))).toMatchObject({ code: "too-complex", message: `The links and inline elements of the document repeat more than ${saved.maxInlineBytes} bytes of data.` });
  });

  it("refuses the small file that would make a seed of tens of megabytes", () => {
    const text = documentText([para({ type: "link", href: "h".repeat(4096), content: many(3_999, (i) => t("a", i % 2 ? { bold: true } : undefined)) })]);
    expect(bytesOf(text).length).toBeLessThan(200_000);
    expect(refusal(text)?.code).toBe("too-complex");
  });
});

describe("the count of the profile equals the save estimate of the page", () => {
  const holdsInline = (type: string): boolean => (profile.schema.blockSchema as Record<string, { content?: string }>)[type]?.content === "inline";
  const features = profile.features;

  it("gives the same blocks, elements, inline count, depth, and cells for each feature document", () => {
    for (const { name, bytes } of featureFiles()) {
      const { blocks } = parsed(bytes);
      const mine = measure(blocks as never);
      const tally = tallyBlocks(blocks as never, features, { saved: { holdsInline, literalLinks: features.autolinks ?? features.links } });
      expect({ name, blocks: mine.blocks, nodes: mine.nodes, inline: mine.maxInline, depth: mine.depth, cells: mine.maxTableCells }).toEqual({
        name,
        blocks: tally.blocks,
        nodes: tally.nodes,
        inline: tally.maxInline,
        depth: tally.depth,
        cells: tally.maxTableCells,
      });
    }
  });

  it("gives the same counts of formulas, math blocks, and diagrams as the parse", () => {
    const blocks = parsed(
      documentText([
        para({ type: "math", content: "a" }, t("x"), { type: "math", content: "b" }),
        { type: "mathBlock", content: [t("c")] },
        { type: "diagram", content: [t("graph TD\nA-->B")] },
        { type: "table", content: { type: "tableContent", rows: [{ cells: [cell([{ type: "math", content: "z" }])] }] } },
      ]),
    ).blocks;
    const mine = measure(blocks as never);
    const tally = tallyBlocks(blocks as never, features, { saved: { holdsInline, literalLinks: false } });
    expect({ formulas: mine.formulas, inBlock: mine.maxFormulasInBlock, mathBlocks: mine.mathBlocks, diagrams: mine.diagrams }).toEqual({ formulas: 3, inBlock: 2, mathBlocks: 1, diagrams: 1 });
    expect({ formulas: tally.formulas, inBlock: tally.maxFormulasInBlock, mathBlocks: tally.mathBlocks, diagrams: tally.diagrams }).toEqual({ formulas: 3, inBlock: 2, mathBlocks: 1, diagrams: 1 });
  });

  it("names the broken limit for blocks that the estimate reads, with the same values as the parse", () => {
    const broken = (blocks: object[]) => brokenInSaved(blocks as never, features, profile.limits, holdsInline, false);
    const many2 = (n: number, make: () => object) => many(n, make);
    expect(broken([para({ type: "math", content: "x".repeat(profile.limits.maxFormulaChars! + 1) })])).toBe("formula length");
    expect(broken([{ type: "mathBlock", content: [t("x".repeat(profile.limits.maxMathBlockChars! + 1))] }])).toBe("math block length");
    expect(broken([para({ type: "math", content: "{".repeat(profile.limits.maxFormulaDepth! + 1) })])).toBe("formula depth");
    expect(broken([para({ type: "math", content: "\\def\\a{b}\\a" })])).toBeNull();
    expect(broken([{ type: "diagram", content: [t("x".repeat(profile.limits.maxDiagramChars! + 1))] }])).toBe("diagram length");
    expect(broken([{ type: "diagram", content: [t("a\n".repeat(profile.limits.maxDiagramLines!))] }])).toBe("diagram lines");
    expect(broken([para(...many2(profile.limits.maxFormulasInBlock! + 1, () => ({ type: "math", content: "x" })))])).toBe("formulas in one block");
    expect(broken(many2(profile.limits.maxFormulas! / profile.limits.maxFormulasInBlock! + 1, () => para(...many(profile.limits.maxFormulasInBlock!, () => ({ type: "math", content: "x" })))))).toBe("formulas");
    expect(broken(many2(profile.limits.maxMathBlocks! + 1, () => ({ type: "mathBlock", content: [t("x")] })))).toBe("math blocks");
    expect(broken(many2(profile.limits.maxDiagrams! + 1, () => ({ type: "diagram", content: [t("a")] })))).toBe("diagrams");
  });

  it("says nothing is broken for each feature document", () => {
    for (const { name, bytes } of featureFiles()) expect(brokenInSaved(parsed(bytes).blocks as never, features, profile.limits, holdsInline, false), name).toBeNull();
  });

  it("counts a text with an address as plain text, because the docs profile makes no link from it", () => {
    const blocks = parsed(documentText([para(t("see www.example.org and https://example.org and a@b.co"))])).blocks;
    expect(measure(blocks as never).maxInline).toBe(0);
    expect(tallyBlocks(blocks as never, features, { saved: { holdsInline, literalLinks: false } }).maxInline).toBe(0);
  });
});
