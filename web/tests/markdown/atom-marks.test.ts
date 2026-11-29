// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { openCollab, select, textPos, tick, typeText, viewOf } from "./support/editor";
import type { OpenedEditor } from "./support/editor";
import { open, roundtrip, save, viaYjs } from "./support/pipeline";

type Editor = OpenedEditor["editor"];
type Styler = { addStyles(styles: object): void; removeStyles(styles: object): void; createLink(url: string): void };

// Select from the first to the last inline node of the first paragraph, then apply the change.
async function edited(markdown: string, change: (editor: Styler) => void, span?: [string, string]): Promise<{ saved: string; marked: string[] }> {
  const opened = await openCollab(markdown);
  const editor: Editor = opened.editor;
  const view = viewOf(editor);
  let from = -1;
  let to = 0;
  view.state.doc.descendants((node, pos) => {
    if (!node.isInline) return;
    if (span && (node.isText ? node.text : node.type.name) === span[0] && from < 0) from = pos;
    if (!span && from < 0) from = pos;
    if (!span || (node.isText ? node.text : node.type.name) === span[1]) to = pos + node.nodeSize;
  });
  select(editor, from, to);
  change(editor as unknown as Styler);
  await tick(10);
  const marked: string[] = [];
  view.state.doc.descendants((node) => {
    if (node.type.name === "inlineImage") marked.push(node.marks.map((m) => m.type.name).join(","));
  });
  return { saved: opened.save(), marked };
}

describe("a mark applied over text and an inline atom", () => {
  it("puts the mark on the atom in ProseMirror", async () => {
    const result = await edited("a ![x](u) b\n", (e) => e.addStyles({ bold: true }));
    expect(result.marked).toEqual(["bold"]);
  });
  it("keeps one bold span over the atom at save", async () => {
    const result = await edited("a ![x](u) b\n", (e) => e.addStyles({ bold: true }));
    expect(result.saved).toBe("**a ![x](u) b**\n");
  });
  it("keeps one italic span over the atom at save", async () => {
    const result = await edited("a ![x](u) b\n", (e) => e.addStyles({ italic: true }));
    expect(result.saved).toBe("*a ![x](u) b*\n");
  });
  it("keeps one link over the atom at save", async () => {
    const result = await edited("a ![x](u) b\n", (e) => e.createLink("http://l"));
    expect(result.saved).toBe("[a ![x](u) b](http://l)\n");
  });
  it("keeps one span over two atoms in a row", async () => {
    const result = await edited("a ![x](u)![y](v) b\n", (e) => e.addStyles({ bold: true }));
    expect(result.saved).toBe("**a ![x](u)![y](v) b**\n");
  });
  it("keeps one span over an inline HTML atom", async () => {
    const result = await edited("a <kbd>K</kbd> b\n", (e) => e.addStyles({ bold: true }));
    expect(result.saved).toBe("**a <kbd>K</kbd> b**\n");
  });
  it("gives the atom no mark when it is at the end of the selection", async () => {
    const result = await edited("a ![x](u) b\n", (e) => e.addStyles({ bold: true }), ["a ", "inlineImage"]);
    expect(result.saved).toBe("**a** ![x](u) b\n");
  });
  it("reopens to the same string", async () => {
    const result = await edited("a ![x](u) b\n", (e) => e.addStyles({ bold: true }));
    expect(roundtrip(result.saved)).toBe(result.saved);
  });
  // Known limit: Yjs keeps no mark of an atom, so the save cannot tell this state from the source "a **![x](u)** b".
  it("leaves the bold prop of the atom when the user removes bold", async () => {
    const result = await edited("**a ![x](u) b**\n", (e) => e.removeStyles({ bold: true }));
    expect(result.saved).toBe("a **![x](u)** b\n");
  });
});

describe("an atom between runs in the saved blocks", () => {
  const text = (value: string, styles: object = {}) => ({ type: "text", text: value, styles });
  const image = (props: object = {}) => ({ type: "inlineImage", props: { url: "u", alt: "x", ...props } });
  const paragraph = (content: unknown[]) => [{ type: "paragraph", props: {}, content, children: [] }];
  const meta = open("x\n").meta;
  const saved = (content: unknown[]) => save(viaYjs(paragraph(content) as never), meta);
  const bold = { bold: true };

  it("joins the bold runs on both sides of a plain atom", () => {
    expect(saved([text("a ", bold), image(), text(" b", bold)])).toBe("**a ![x](u) b**\n");
  });
  it("keeps an atom out of a mark that only one side has", () => {
    expect(saved([text("a ", bold), image(), text(" b")])).toBe("**a** ![x](u) b\n");
  });
  it("keeps an atom out of a mark that the two sides do not share", () => {
    expect(saved([text("a ", bold), image(), text(" b", { italic: true })])).toBe("**a** ![x](u) *b*\n");
  });
  it("takes only the shared marks", () => {
    expect(saved([text("a ", { bold: true, italic: true }), image(), text(" b", bold)])).toBe("**_a_ ![x](u) b**\n");
  });
  it("keeps the own link of an atom", () => {
    expect(saved([text("a ", bold), image({ href: "v" }), text(" b", bold)])).toBe("**a [![x](u)](v) b**\n");
  });
  it("does not change a link around two atoms of other addresses", () => {
    const link = (href: string, value: string) => ({ type: "link", href, content: [text(value)] });
    expect(saved([link("p", "a "), image(), link("q", " b")])).toBe("[a ](p)![x](u)[ b](q)\n");
  });
  it("keeps a break between the atom and its neighbour inside the span", () => {
    expect(saved([text("a\n", bold), image(), text(" b", bold)])).toBe("**a\\\n![x](u) b**\n");
  });
  it("keeps the own link of an atom out of a reference that both sides share", () => {
    const reference = (value: string) => ({ type: "linkReference", props: { identifier: "r", label: "r", referenceType: "full" }, content: [text(value)] });
    expect(saved([reference("a"), image({ href: "q" }), reference("b")])).toBe("[a][r][![x](u)](q)[b][r]\n");
  });
  it("keeps the own reference of an atom out of a link that both sides share", () => {
    const link = (value: string) => ({ type: "link", href: "p", content: [text(value)] });
    expect(saved([link("a"), image({ refId: "r", refLabel: "r", refType: "full" }), link("b")])).toBe("[a](p)[![x](u)][r][b](p)\n");
  });
  it("gives no link to an empty link", () => {
    const link = (href: string, value: string) => ({ type: "link", href, content: [text(value)] });
    expect(saved([link("u", "a"), { type: "emptyLink", props: { url: "v" } }, link("u", "b")])).toBe("[a](u)[](v)[b](u)\n");
  });
  it("gives no link to an empty link reference", () => {
    const reference = (value: string) => ({ type: "linkReference", props: { identifier: "r", label: "r", referenceType: "full" }, content: [text(value)] });
    const empty = { type: "emptyLinkReference", props: { identifier: "r", label: "r", referenceType: "full" } };
    expect(saved([reference("a"), empty, reference("b")])).toBe("[a][r][][r][b][r]\n");
  });
  it("gives an empty link the bold that both sides share", () => {
    expect(saved([text("a ", bold), { type: "emptyLink", props: { url: "v" } }, text(" b", bold)])).toBe("**a [](v) b**\n");
  });
  it("copies the nesting order of the neighbour to an atom that takes a mark", () => {
    const outer = { bold: true, nest: "link>strong" };
    const linked = { type: "link", href: "l", content: [text("a", outer)] };
    expect(saved([linked, image({ href: "h" }), text("b", bold)])).toBe("[**a**](l)**[![x](u)](h)b**\n");
  });
});

describe("a source that the user does not edit", () => {
  const sources = [
    "a **![x](u)** b\n",
    "**a** ![x](u) **b**\n",
    "**a ![x](u) b**\n",
    "[![x](u)](v) and [a ![x](u) b](v)\n",
    "*a* ![x](u) **b**\n",
    "**![x](u)** b\n",
  ];
  it.each(sources)("%j keeps its bytes", (source) => {
    expect(roundtrip(source)).toBe(source);
  });
});

// Two source spans of one kind with an atom between them are two spans, and the save must not join them.
describe("a source with two adjacent spans around an atom", () => {
  const definitions = "\n\n[r]: http://r\n\n[^1]: note\n";
  const spans: [string, (inner: string) => string][] = [
    ["bold", (t) => `**${t}**`],
    ["italic", (t) => `*${t}*`],
    ["strike", (t) => `~~${t}~~`],
    ["link", (t) => `[${t}](u)`],
    ["reference", (t) => `[${t}][r]`],
  ];
  const atoms: [string, string][] = [
    ["an image", "![x](v)"],
    ["a line break tag", "<br>"],
    ["a comment", "<!-- c -->"],
    ["an inline tag", "<kbd>"],
    ["an empty link", "[](v)"],
    ["an empty reference", "[][r]"],
    ["a footnote reference", "[^1]"],
    ["an image reference", "![x][r]"],
  ];
  const places: [string, (line: string) => string][] = [
    ["a paragraph", (line) => line],
    ["a heading", (line) => `# ${line}`],
    ["a table cell", (line) => `| h |\n| - |\n| ${line} |`],
  ];
  const generated = spans.flatMap(([span, wrap]) =>
    atoms.flatMap(([atomName, atom]) => places.map(([place, put]): [string, string] => [`${span} around ${atomName} in ${place}`, put(`${wrap("a")}${atom}${wrap("b")}`) + definitions])),
  );
  const named = [
    "[a](u)[](v)[b](u)",
    "**a**![x](u)**b**",
    "[a](u)![x](v)[b](u)",
    "**a**<br>**b**",
    "[a](u)<br>[b](u)",
    "**a**<!-- c -->**b**",
    "[a](u)[^1][b](u)",
    "<http://a.b>![x](v)<http://a.b>",
    "**a**![x](u)*b **c** d*",
    "**a**![x](u)**b** and [c](u)![y](v)[d](u)",
  ].map((source): [string, string] => [source, source + definitions]);

  it.each([...named, ...generated])("%s keeps its bytes", (_name, source) => {
    expect(roundtrip(source)).toBe(source);
  });
  it.each([...named, ...generated])("%s writes the same bytes at the second save", (_name, source) => {
    const once = roundtrip(source);
    expect(roundtrip(once)).toBe(once);
  });

  it("gives the second span another wrapper identifier than the first", () => {
    const block = open("**a**![x](u)**b**\n").blocks[0] as unknown as { content: { styles?: { nest?: string } }[] };
    expect(block.content.map((run) => run.styles?.nest ?? null)).toEqual([null, null, "strong~2"]);
  });

  it("gives no generation to a span after an atom when the text before the atom has no span of that kind", () => {
    const nests = (source: string) => (open(source).blocks[0] as unknown as { content: { styles?: { nest?: string } }[] }).content.map((run) => run.styles?.nest ?? null);
    expect(nests("a![x](u)**b**\n")).toEqual([null, null, null]);
    expect(nests("[a](u)![x](v)**b**\n")).toEqual([null, null, null]);
    expect(nests("*a*![x](u)**b**\n")).toEqual([null, null, null]);
  });

  const edited: [string, string][] = [
    ["**a**![x](u)**b** t", "**a**![x](u)**b** t!"],
    ["[a](u)![x](v)[b](u) t", "[a](u)![x](v)[b](u) t!"],
    ["[a](u)[](v)[b](u) t", "[a](u)[](v)[b](u) t!"],
    ["**a**<br>**b** t", "**a**<br>**b** t!"],
    ["**a**<!-- c -->**b** t", "**a**<!-- c -->**b** t!"],
  ];
  it.each(edited)("%j keeps the spans after an edit of the text beside them", async (source, expected) => {
    const opened = await openCollab(source + "\n");
    select(opened.editor, textPos(opened.editor, " t", 2));
    typeText(opened.editor, "!");
    await tick(5);
    expect(opened.save()).toBe(expected + "\n");
  }, 30_000);
});
