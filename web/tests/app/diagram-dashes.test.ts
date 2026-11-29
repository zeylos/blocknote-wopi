// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mermaidSvgRefusal } from "../../src/app/diagramPng";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const svg = (body: string, attrs = 'viewBox="0 0 100 100"') => `<svg ${NS} ${attrs}>${body}</svg>`;
const circle = (attrs: string, r: string | number = 1000) => `<circle r="${r}" stroke="#000" fill="none" ${attrs}/>`;
const DASHES = { reason: "dashes" };
const many = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));

describe("a dash value that the check cannot read counts as the worst case", () => {
  const group = (child: string, count = 40) => svg(`<g stroke-dasharray="0.006">${child.repeat(count)}</g>`);
  it.each([
    ["inherit", circle('stroke-dasharray="inherit"')],
    ["inherit in a style attribute", circle('style="stroke-dasharray:inherit"')],
    ["unset", circle('stroke-dasharray="unset"')],
    ["an invalid text", circle('stroke-dasharray="foo"')],
    ["a negative value", circle('stroke-dasharray="-1"')],
    ["an empty value", circle('stroke-dasharray=""')],
  ])("refuses %s on a shape inside a dashed group", (_label, child) => {
    expect(mermaidSvgRefusal(group(child))).toEqual(DASHES);
  });

  it("refuses inherit in a sheet", () => {
    expect(mermaidSvgRefusal(svg(`<style>circle{stroke-dasharray:inherit}</style><g stroke-dasharray="0.006">${circle("").repeat(40)}</g>`))).toEqual(DASHES);
  });

  it("still lets a shape cancel the dash of its group with none", () => {
    expect(mermaidSvgRefusal(group(circle('stroke-dasharray="none"')))).toBeNull();
    expect(mermaidSvgRefusal(group(circle('style="stroke-dasharray:none"')))).toBeNull();
  });

  it("refuses a sheet rule with !important over a style attribute", () => {
    const text = svg(`<style>.d{stroke-dasharray:0.006 !important}</style>${circle('class="d" style="stroke-dasharray:none"').repeat(40)}`);
    expect(mermaidSvgRefusal(text)).toEqual(DASHES);
  });

  it("refuses a sheet rule over an attribute with none", () => {
    expect(mermaidSvgRefusal(svg(`<style>.d{stroke-dasharray:0.006}</style>${circle('class="d" stroke-dasharray="none"').repeat(40)}`))).toEqual(DASHES);
  });
});

describe("a long dash array counts each of its dashes", () => {
  const values = "0.006 ".repeat(1000);
  it("refuses 1000 small values in a sheet", () => {
    expect(mermaidSvgRefusal(svg(`<style>circle{stroke-dasharray:${values}}</style>${circle("").repeat(30)}`))).toEqual(DASHES);
  });
  it("refuses 1000 small values on one shape", () => {
    expect(mermaidSvgRefusal(svg(circle(`stroke-dasharray="${values}"`)))).toEqual(DASHES);
  });
  it("counts zeros in the array", () => {
    expect(mermaidSvgRefusal(svg(circle(`stroke-dasharray="${"0 ".repeat(2000)}1"`, 100)))).toEqual(DASHES);
  });
});

describe("a dash on a text span counts the text of the span", () => {
  const words = "word ".repeat(400);
  it("refuses a tspan", () => {
    expect(mermaidSvgRefusal(svg(`<text x="0" y="50"><tspan stroke="#000" stroke-dasharray="0.006">${words}</tspan></text>`))).toEqual(DASHES);
  });
  it("refuses a textPath", () => {
    expect(mermaidSvgRefusal(svg(`<path id="p" d="M0 0H90"/><text><textPath stroke="#000" stroke-dasharray="0.006">${words}</textPath></text>`))).toEqual(DASHES);
  });
  it("counts a character one time when the text and its tspan are both dashed", () => {
    const text = svg(`<text stroke-dasharray="5 2"><tspan>${"x".repeat(2000)}</tspan></text>`);
    expect(mermaidSvgRefusal(text)).toBeNull();
  });
});

describe("an absolute unit counts in user units", () => {
  it.each(["500in", "500cm", "500pc"])("refuses a circle of radius %s", (r) => {
    expect(mermaidSvgRefusal(svg(circle('stroke-dasharray="0.5"', r)))).toEqual(DASHES);
  });
});

describe("the dashes of a real file", () => {
  const edge = (i: number) => `<path fill="none" stroke="black" stroke-dasharray="5,2" d="M2400,-${2100 - i}C2400,-${2080 - i} 2405,-${2060 - i} 2405,-${2040 - i}"/>`;
  const line = (points: number, dash: string) =>
    svg(`<path fill="none" stroke="#1f77b4" ${dash} d="M 0 500${many(points, (i) => ` L ${(i * 1000) / points} ${500 + 20 * Math.sin(i)}`).join("")}"/>`, 'viewBox="0 0 1000 1000"');

  it("accepts 20 Graphviz edges with absolute coordinates in a graph of 3000 pt", () => {
    expect(mermaidSvgRefusal(svg(many(20, edge).join(""), 'viewBox="0 0 3000 3000"'))).toBeNull();
  });
  it("accepts a dashed path of 400 absolute points", () => {
    expect(mermaidSvgRefusal(line(400, 'stroke-dasharray="4 2"'))).toBeNull();
  });
  it("accepts a dotted matplotlib line of 1000 points", () => {
    expect(mermaidSvgRefusal(line(1000, 'style="stroke-dasharray: 3.7,1.6"'))).toBeNull();
  });
  it("accepts a dotted grid", () => {
    expect(mermaidSvgRefusal(svg(many(100, (i) => `<line x1="0" x2="2000" y1="${i * 20}" y2="${i * 20}" stroke="#ccc" stroke-dasharray="1,5"/>`).join(""), 'viewBox="0 0 2000 2000"'))).toBeNull();
  });
  it("accepts an Inkscape path with a millimetre dash and relative commands", () => {
    expect(mermaidSvgRefusal(svg('<path style="fill:none;stroke:#000;stroke-dasharray:0.5mm,0.5mm" d="m 50,50 h 60 v 40 h -60 z"/>'))).toBeNull();
  });
});

describe("the length of path data", () => {
  const path = (d: string, dash = "0.01") => svg(`<path stroke="#000" stroke-dasharray="${dash}" d="${d}"/>`);
  it("follows each command", () => {
    // 100 units at 50 dashes for each unit make 5000 dashes: below the bound.
    expect(mermaidSvgRefusal(path("M0 0 L100 0", "0.01"))).toBeNull();
    expect(mermaidSvgRefusal(path("M0 0 L10000 0", "0.01"))).toEqual(DASHES);
    expect(mermaidSvgRefusal(path("M0 0 h10000", "0.01"))).toEqual(DASHES);
    expect(mermaidSvgRefusal(path("M0 0 V10000", "0.01"))).toEqual(DASHES);
    expect(mermaidSvgRefusal(path("M0 0 C0 0 10000 0 10000 0", "0.01"))).toEqual(DASHES);
    expect(mermaidSvgRefusal(path("M0 0 Q5000 0 10000 0", "0.01"))).toEqual(DASHES);
    expect(mermaidSvgRefusal(path("M0 0 S5000 0 10000 0", "0.01"))).toEqual(DASHES);
    expect(mermaidSvgRefusal(path("M0 0 A5000 5000 0 0 1 10000 0", "0.01"))).toEqual(DASHES);
    expect(mermaidSvgRefusal(path("M0 0 L5000 0 T10000 0", "0.01"))).toEqual(DASHES);
  });
  it("reads a number with a sign and no separator", () => {
    expect(mermaidSvgRefusal(path("M5000-5000L-5000 5000", "0.01"))).toEqual(DASHES);
    expect(mermaidSvgRefusal(path("m0 0 5000 0 5000 0", "0.01"))).toEqual(DASHES);
  });
  it("reads the flags of an arc with no separator", () => {
    expect(mermaidSvgRefusal(path("M0 0a5000 5000 0 0110000 0", "0.01"))).toEqual(DASHES);
  });
  it("counts the closing segment", () => {
    expect(mermaidSvgRefusal(path("M0 0 L5000 0 L5000 5000 Z", "0.01"))).toEqual(DASHES);
  });
  it("counts an arc with a radius that is too small", () => {
    expect(mermaidSvgRefusal(path("M0 0 A0.001 1 0 0 1 10000 0", "0.01"))).toEqual(DASHES);
  });
  it("stops at data that it cannot read", () => {
    expect(mermaidSvgRefusal(path("M0 0 L10 0 L x 10000", "0.01"))).toBeNull();
  });
});

describe("the time of the check", () => {
  it("is linear in the count of elements for 10 000 dash selectors", () => {
    const rule = `${many(1000, () => ".a").join(",")}{stroke-dasharray:50}`;
    const text = svg(`<style>${rule.repeat(10)}</style>${'<rect width="1" height="1"/>'.repeat(4000)}`);
    const start = performance.now();
    expect(mermaidSvgRefusal(text)).toBeNull();
    expect(performance.now() - start).toBeLessThan(2_000);
  });
  it("refuses more than 10 000 elements before any scan of the sheet", () => {
    const rule = `${many(1000, () => ".a").join(",")}{stroke-dasharray:50}`;
    const text = svg(`<style>${rule.repeat(10)}</style>${'<rect width="1" height="1"/>'.repeat(10_001)}`);
    expect(mermaidSvgRefusal(text)).toEqual({ reason: "elements" });
  });
});

describe("a long run of separators or of declarations costs a linear time", () => {
  it("reads a path with 88 KB of spaces after a number in less than 2 s", () => {
    for (const filler of [" ", " , "]) {
      const text = `<svg ${NS}><path stroke="#000" stroke-dasharray="1" d="M0 0 L1${filler.repeat(Math.floor(90_000 / filler.length))}Z"/></svg>`;
      const start = performance.now();
      expect(mermaidSvgRefusal(text)).toBeNull();
      expect(performance.now() - start, JSON.stringify(filler)).toBeLessThan(2_000);
    }
  });
  it("reads one rule with 3300 selectors and 6600 declarations in less than 2 s", () => {
    const selectors = many(3300, (i) => `.a${i.toString(36)}`).join(",");
    const text = `<svg ${NS}><style>${selectors}{${"stroke-dasharray:1;".repeat(6600)}}</style><rect width="1" height="1"/></svg>`;
    expect(text.length).toBeGreaterThan(130_000);
    const start = performance.now();
    expect(mermaidSvgRefusal(text)).toBeNull();
    expect(performance.now() - start).toBeLessThan(2_000);
  });
  it("keeps the worst dash of all declarations of a rule for each selector", () => {
    expect(mermaidSvgRefusal(svg(`<style>.d{stroke-dasharray:50;stroke-dasharray:0.006}</style>${circle('class="d"').repeat(40)}`))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg(`<style>.a,.b,.d{stroke-dasharray:0.006}</style>${circle('class="d"').repeat(40)}`))).toEqual(DASHES);
  });
});

describe("a coordinate with a sign counts as its distance", () => {
  const line = (x1: number, y1: number, x2: number, y2: number) => svg(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#000" stroke-dasharray="1"/>`);
  it.each([
    ["x from a negative to a positive value", line(-1_000_000, 0, 1_000_000, 0)],
    ["x from a positive to a negative value", line(1_000_000, 0, -1_000_000, 0)],
    ["y from a negative to a positive value", line(0, -500_000, 0, 500_000)],
    ["two negative values", line(-3_000_000, 0, -1_000_000, 0)],
  ])("refuses a dashed line with %s", (_label, text) => {
    expect(mermaidSvgRefusal(text)).toEqual(DASHES);
  });
  it("accepts a short dashed line with negative coordinates", () => {
    expect(mermaidSvgRefusal(line(-50, -50, 50, 50))).toBeNull();
  });
});

describe("a font size from any source counts as the worst case", () => {
  const text = (attributes: string, wrap = (inner: string) => inner, characters = 1000) => svg(wrap(`<text x="0" y="0" ${attributes} stroke="#000" stroke-dasharray="1">${"w".repeat(characters)}</text>`));
  it.each([
    ["the attribute", text('font-size="1000"')],
    ["a style attribute", text('style="font-size:1000px"')],
    ["a style attribute with 100000px", text('style="font-size:100000px"')],
    ["a parent group", text("", (inner) => `<g font-size="1000">${inner}</g>`)],
    ["a style of a parent group", text("", (inner) => `<g style="font-size:1000px">${inner}</g>`)],
    ["a sheet rule by tag", svg(`<style>text{font-size:1000px}</style>${text("")}`)],
    ["a sheet rule by class", svg(`<style>.big{font-size:1000px}</style>${text('class="big"')}`)],
    ["a sheet rule by id", svg(`<style>#big{font-size:1000px}</style>${text('id="big"')}`)],
    ["a sheet rule with a complex selector", svg(`<style>svg text{font-size:1000px}</style>${text("")}`)],
    ["the font shorthand", text('style="font:italic bold 1000px/1 serif"')],
    ["a relative size on a group with a large size", text("", (inner) => `<g font-size="500"><g font-size="400%">${inner}</g></g>`)],
    ["a size in em", text('font-size="1000em"')],
    ["a size that the check cannot read", text('font-size="100vmax"')],
  ])("refuses a dashed text with a font size from %s", (_label, source) => {
    expect(mermaidSvgRefusal(source)).toEqual(DASHES);
  });
  it("accepts a dashed text with the usual sizes", () => {
    expect(mermaidSvgRefusal(text('font-size="16"', (inner) => inner, 100))).toBeNull();
    expect(mermaidSvgRefusal(text('style="font:12px/1.2 sans-serif"', (inner) => inner, 100))).toBeNull();
    expect(mermaidSvgRefusal(text("", (inner) => `<g font-size="1.2em">${inner}</g>`, 100))).toBeNull();
    expect(mermaidSvgRefusal(svg(`<style>text{font-size:14pt}</style>${text("", (inner) => inner, 100)}`))).toBeNull();
  });
  it("does not count the font size of a text with no characters", () => {
    expect(mermaidSvgRefusal(svg(`<text font-size="100vmax" stroke="#000" stroke-dasharray="1"/>`))).toBeNull();
  });
});

describe("a relative unit counts as the worst case", () => {
  const big = 'viewBox="0 0 1000000 1000000"';
  it("counts a percentage against the view box", () => {
    expect(mermaidSvgRefusal(svg('<rect width="100%" height="100%" stroke="#000" fill="none" stroke-dasharray="1"/>', big))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg('<circle r="50%" stroke="#000" fill="none" stroke-dasharray="1"/>', big))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg('<line x1="0" y1="0" x2="100%" y2="0" stroke="#000" stroke-dasharray="1"/>', big))).toEqual(DASHES);
  });
  it("counts a percentage against the size of the root without a view box", () => {
    expect(mermaidSvgRefusal(`<svg ${NS} width="1000000" height="1000000"><rect width="100%" height="100%" stroke="#000" fill="none" stroke-dasharray="1"/></svg>`)).toEqual(DASHES);
  });
  it("counts em and ex against the font size", () => {
    expect(mermaidSvgRefusal(svg('<circle r="2000em" style="font-size:1000px" stroke="#000" fill="none" stroke-dasharray="1"/>'))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg('<circle r="1000ex" style="font-size:1000px" stroke="#000" fill="none" stroke-dasharray="1"/>'))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg('<g font-size="1000"><circle r="2000em" stroke="#000" fill="none" stroke-dasharray="1"/></g>'))).toEqual(DASHES);
  });
  it("refuses a unit that the check cannot read", () => {
    expect(mermaidSvgRefusal(svg('<ellipse rx="100vmax" ry="1" stroke="#000" fill="none" stroke-dasharray="0.01"/>'))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg('<circle r="5rem" stroke="#000" fill="none" stroke-dasharray="0.01"/>'))).toEqual(DASHES);
  });
  it("accepts a dashed border with a width of 100% and a dashed grid", () => {
    expect(mermaidSvgRefusal(svg('<rect x="1" y="1" width="100%" height="100%" fill="none" stroke="#999" stroke-dasharray="4 2"/>', 'viewBox="0 0 800 600"'))).toBeNull();
    expect(mermaidSvgRefusal(svg('<rect width="100%" height="100%" fill="none" stroke="#999" stroke-dasharray="4 2"/>', 'viewBox="0 0 50000 50000"'))).toBeNull();
    expect(mermaidSvgRefusal(svg(many(100, (i) => `<line x1="0" x2="100%" y1="${i * 6}" y2="${i * 6}" stroke="#ccc" stroke-dasharray="2,2"/>`).join(""), 'viewBox="0 0 1000 600"'))).toBeNull();
    expect(mermaidSvgRefusal(svg('<circle r="5em" stroke="#000" fill="none" stroke-dasharray="3"/>'))).toBeNull();
  });
});

describe("the last gaps of the dash counts", () => {
  const text = (attrs: string, characters = 1000) => `<text stroke="#000" stroke-dasharray="1" ${attrs}>${"a".repeat(characters)}</text>`;
  const nest = (count: number, open: string, inner: string) => open.repeat(count) + inner + "</g>".repeat(count);
  it("reads larger in the font shorthand as a factor of the parent", () => {
    expect(mermaidSvgRefusal(svg(nest(40, '<g style="font:larger serif">', text(""))))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg(nest(2, '<g style="font:larger serif">', text("", 10))))).toBeNull();
  });
  it("counts a nested svg in percent or em as large", () => {
    const rect = '<rect width="100%" height="100%" stroke="#000" fill="none" stroke-dasharray="1"/>';
    expect(mermaidSvgRefusal(svg(`<svg width="1000000%" height="100%">${rect}</svg>`))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg(`<svg width="1000em" height="10" style="font-size:1000">${rect}</svg>`))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg(`<svg width="50%" height="50%">${rect}</svg>`))).toBeNull();
  });
  it("counts at least twice the text length for a text with textLength", () => {
    expect(mermaidSvgRefusal(svg(text('textLength="1000000" lengthAdjust="spacingAndGlyphs"', 10)))).toEqual(DASHES);
    expect(mermaidSvgRefusal(svg(text('textLength="100" lengthAdjust="spacingAndGlyphs"', 10)))).toBeNull();
  });
});

describe("the length readers are linear", () => {
  const long = (inner: (run: string) => string) => svg(inner("1".repeat(63_000)));
  it.each([
    ["width", (run: string) => `<svg width="${"a".repeat(63_000)}1" height="10"><rect width="${run}x1" height="5"/></svg>`],
    ["font-size", (run: string) => `<text font-size="${run}x1" stroke-dasharray="1">a</text>`],
    ["font-size in style", (run: string) => `<text style="font-size:${run}x1" stroke-dasharray="1">a</text>`],
    ["font shorthand", (run: string) => `<text style="font:${run}x1 serif" stroke-dasharray="1">a</text>`],
    ["stroke-dasharray", (run: string) => `<rect width="5" height="5" stroke-dasharray="${run}x1"/>`],
  ])("reads a long %s attribute in less than 200 ms", (_label, inner) => {
    const started = performance.now();
    mermaidSvgRefusal(long(inner));
    expect(performance.now() - started).toBeLessThan(200);
  });
});
