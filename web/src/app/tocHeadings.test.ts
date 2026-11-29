import { describe, expect, it } from "vitest";
import { activeIndex, entryLabel, extractHeadings, inlineText, sameHeadings, shorten, type TocView } from "./tocHeadings";

const text = (value: string) => ({ type: "text", text: value, styles: {} });
const heading = (id: string, level: number, content: unknown[], children: unknown[] = []) => ({ id, type: "heading", props: { level }, content, children });
const paragraph = (id: string, children: unknown[] = []) => ({ id, type: "paragraph", props: {}, content: [text("p")], children });

describe("inlineText", () => {
  it("joins text and the text inside links", () => {
    expect(inlineText([text("See "), { type: "link", href: "https://x.test", content: [text("the "), text("page")] }, text(".")])).toBe("See the page.");
  });
  it("reads the content of a custom inline node and ignores unknown values", () => {
    expect(inlineText([{ type: "math", content: "x^2" }, null, 5, text("!")])).toBe("x^2!");
    expect(inlineText(undefined)).toBe("");
  });
});

describe("extractHeadings", () => {
  it("lists levels 1 to 3 in document order", () => {
    const list = extractHeadings([heading("a", 1, [text("One")]), paragraph("p"), heading("b", 2, [text("Two")]), heading("c", 3, [text("Three")])]);
    expect(list).toEqual([
      { id: "a", level: 1, text: "One" },
      { id: "b", level: 2, text: "Two" },
      { id: "c", level: 3, text: "Three" },
    ]);
  });
  it("walks child blocks in document order, also below a toggle heading", () => {
    const list = extractHeadings([
      paragraph("p1", [heading("a", 2, [text("A")], [heading("a1", 3, [text("A1")])]), heading("b", 1, [text("B")])]),
      heading("c", 1, [text("C")]),
    ]);
    expect(list.map((h) => h.id)).toEqual(["a", "a1", "b", "c"]);
  });
  it("takes the text of a link", () => {
    expect(extractHeadings([heading("a", 1, [text("Go to "), { type: "link", href: "x", content: [text("docs")] }])])[0]!.text).toBe("Go to docs");
  });
  it("skips a heading with empty text, and levels 4 and more", () => {
    expect(extractHeadings([heading("a", 1, []), heading("b", 2, [text("  ")]), heading("c", 4, [text("Four")]), heading("d", 6, [text("Six")]), heading("e", 3, [text("Three")])]).map((h) => h.id)).toEqual(["e"]);
  });
  it("keeps the order of 501 headings with a deep nesting", () => {
    let inner: unknown[] = [heading("last", 1, [text("last")])];
    for (let i = 0; i < 500; i++) inner = [heading(`h${i}`, 1, [text("x")], inner)];
    const list = extractHeadings(inner);
    expect(list).toHaveLength(501);
    expect(list[0]!.id).toBe("h499");
    expect(list.at(-1)!.id).toBe("last");
  });
});

describe("the length of a text", () => {
  it("stops the reading of a very long text and cuts the title at 500 characters", () => {
    const long = "x".repeat(100_000);
    expect(inlineText([text(long)], 10)).toBe("x".repeat(10));
    expect(inlineText([{ type: "link", href: "x", content: [text(long)] }, text("tail")], 10)).toBe("x".repeat(10));
    const [entry] = extractHeadings([heading("a", 1, [text(long)])]);
    expect(entry!.text).toBe(`${"x".repeat(500)}…`);
    expect(entryLabel(entry!.text)).toBe(`${"x".repeat(200)}…`);
  });
  it("keeps a short text and never splits a surrogate pair", () => {
    expect(shorten("abc", 3)).toBe("abc");
    expect(shorten("ab\u{1F600}cd", 3)).toBe("ab…");
    expect(shorten("ab\u{1F600}cd", 4)).toBe("ab\u{1F600}…");
  });
  it("lists 10000 headings fast", () => {
    const blocks = Array.from({ length: 10_000 }, (_, i) => heading(`h${i}`, 1 + (i % 3), [text(`Heading ${i}`)]));
    const start = performance.now();
    expect(extractHeadings(blocks)).toHaveLength(10_000);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("sameHeadings", () => {
  it("compares id, level and text", () => {
    const a = [{ id: "a", level: 1 as const, text: "A" }];
    expect(sameHeadings(a, [{ ...a[0]! }])).toBe(true);
    expect(sameHeadings(a, [{ ...a[0]!, text: "B" }])).toBe(false);
    expect(sameHeadings(a, [])).toBe(false);
  });
});

describe("activeIndex", () => {
  const view = (patch: Partial<TocView> = {}): TocView => ({ scrollTop: 1000, height: 800, line: 24, atEnd: false, ...patch });
  it("takes the last heading at or above the line", () => {
    expect(activeIndex([100, 700, 1024, 1500, 2400], view())).toBe(2);
    expect(activeIndex([100, 700, 1025], view())).toBe(1);
  });
  it("takes the first heading when none is above the line", () => {
    expect(activeIndex([1100, 1900], view())).toBe(0);
  });
  it("gives -1 for no heading", () => {
    expect(activeIndex([], view())).toBe(-1);
    expect(activeIndex([], view({ atEnd: true }))).toBe(-1);
  });
  it("takes the last heading whose top is in the view at the end of the scroller", () => {
    const tops = [100, 700, 1100, 1500, 1790, 1800, 2400];
    expect(activeIndex(tops, view({ atEnd: true }))).toBe(4);
    expect(activeIndex(tops, view({ atEnd: true, scrollTop: 1601 }))).toBe(6);
    expect(activeIndex([100, 200], view({ atEnd: true }))).toBe(1);
    expect(activeIndex([5000], view({ atEnd: true }))).toBe(0);
  });
  it("finds the heading among 100000 with a binary search", () => {
    const tops = Array.from({ length: 100_000 }, (_, i) => i * 50);
    expect(activeIndex(tops, view({ scrollTop: 2_500_000 }))).toBe(50_000);
    expect(activeIndex(tops, view({ scrollTop: 5_000_000, atEnd: true }))).toBe(99_999);
    expect(activeIndex(tops, view({ scrollTop: 0 }))).toBe(0);
  });
});
