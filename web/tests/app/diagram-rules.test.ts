// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { ALLOWED_PROPERTIES, readDeclarations, readSheet } from "../../src/app/diagramCss";
import { SVG_MAX_LAYERS, SVG_MAX_PATH_DATA, mermaidSvgRefusal, textRefusal, treeRefusal } from "../../src/app/diagramPng";

const LENIENT = { looks: new Set<string>() };
const sheetOf = (text: string) => readSheet(text, LENIENT);

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const svg = (body = '<rect width="1" height="1"/>', attributes = 'width="20" height="10"') => `<svg ${NS} ${attributes}>${body}</svg>`;
const rect = (attributes: string) => svg(`<rect width="1" height="1" ${attributes}/>`);
const NESTED_OPACITY = (count: number) => svg('<g opacity="0.99"><rect width="9" height="9"/>'.repeat(count) + "</g>".repeat(count));

describe("a processing instruction", () => {
  const SHEET = '<?xml-stylesheet type="text/css" href="data:text/css,rect{filter:blur(80px)}"?>';

  it("is refused in the text stage, before any parse", () => {
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    try {
      expect(mermaidSvgRefusal(`${SHEET}${svg()}`)).toEqual({ reason: "instruction" });
      expect(mermaidSvgRefusal(`<?xml version="1.0"?>${SHEET}${svg()}`)).toEqual({ reason: "instruction" });
      expect(mermaidSvgRefusal(`${svg()}<?pi data?>`)).toEqual({ reason: "instruction" });
      expect(mermaidSvgRefusal(`<?XML version="1.0"?>${svg()}`)).toEqual({ reason: "instruction" });
      expect(mermaidSvgRefusal(`<?xml-stylesheet href="a"?>${svg()}`)).toEqual({ reason: "instruction" });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("is refused in the tree stage, at the document and inside an element", () => {
    expect(treeRefusal(`${SHEET}${svg()}`)).toEqual({ reason: "instruction" });
    expect(treeRefusal(`${svg()}<?pi data?>`)).toEqual({ reason: "instruction" });
    expect(treeRefusal(svg("<g><?pi data?></g>"))).toEqual({ reason: "instruction" });
    expect(treeRefusal(svg())).toBeNull();
  });

  it("accepts the XML declaration at the start, also after a byte order mark", () => {
    expect(mermaidSvgRefusal(`<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n${svg()}`)).toBeNull();
    expect(mermaidSvgRefusal(`\ufeff<?xml version="1.0"?>${svg()}`)).toBeNull();
    expect(textRefusal(`<?xml\nversion="1.0"?>${svg()}`)).toBeNull();
  });
});

describe("the style properties", () => {
  it("accepts the properties of a drawing, with the values that real exports write", () => {
    expect(mermaidSvgRefusal(rect('style="fill:#123456;fill-opacity:.5;stroke:rgb(1,2,3);stroke-width:2px;stroke-linecap:round;stroke-dasharray:1,2"'))).toBeNull();
    expect(mermaidSvgRefusal(svg('<text style="font-style:normal;font-variant:normal;font-weight:bold;font-stretch:normal;font-size:10.58px;line-height:1.25;font-family:\'Open Sans\',sans-serif;-inkscape-font-specification:\'Open Sans, Bold\';font-variant-ligatures:normal;font-feature-settings:normal;text-align:start;letter-spacing:0px;word-spacing:0px;writing-mode:lr-tb;text-anchor:start;fill:#000;stroke:none">a</text>'))).toBeNull();
    expect(mermaidSvgRefusal(svg("<g/>", 'width="1" height="1" style="enable-background:new 0 0 512 512;" xml:space="preserve"'))).toBeNull();
    expect(mermaidSvgRefusal(rect('style="fill:url(#g);stroke:url(\'#g\') red"'))).toBeNull();
    expect(mermaidSvgRefusal(rect('style="fill:red !important"'))).toBeNull();
    expect(mermaidSvgRefusal(rect('style="transform:rotate(30deg);transform-origin:center;mix-blend-mode:normal;isolation:auto;paint-order:stroke;vector-effect:non-scaling-stroke"'))).toBeNull();
    expect(mermaidSvgRefusal(svg("<style>.cls-1,.cls-2{fill:#1d1d1b}.cls-2{stroke:#000}rect{display:none}</style>"))).toBeNull();
    expect(mermaidSvgRefusal(svg("<style>svg g .a>rect{fill:red}</style>"))).toBeNull();
  });

  it.each(["text-shadow", "-webkit-box-shadow", "--x", "will-change", "content", "background-image", "animation", "transition", "backdrop-filter", "TEXT-SHADOW", "fill-box", "font-variation", "x-inkscape-font"])(
    "skips the property %s that the reader does not know, in a style attribute and in a sheet",
    (name) => {
      expect(mermaidSvgRefusal(rect(`style="${name}:1"`))).toBeNull();
      expect(mermaidSvgRefusal(svg(`<style>rect{${name}:1}</style>`))).toBeNull();
    },
  );

  it.each(["d", "mask", "mask-image", "clip-path", "offset-path"])("refuses the property %s in a sheet and in a style attribute, and gives its name", (name) => {
    expect(sheetOf(`rect{${name}:url(#a)}`)).toEqual({ reason: "property", name });
    expect(readDeclarations(`${name}:url(#a)`)).toEqual({ reason: "property", name });
    expect(mermaidSvgRefusal(rect(`style="${name}:url(#a)"`))).toEqual({ reason: "property", name });
  });

  it("refuses a filter value that is not none, a local address, or a small shadow, and gives its name", () => {
    expect(mermaidSvgRefusal(rect('style="filter:1"'))).toEqual({ reason: "value", name: "filter" });
    expect(mermaidSvgRefusal(svg("<style>rect{filter:1}</style>"))).toEqual({ reason: "value", name: "filter" });
  });

  it("ignores a property that the browser ignores", () => {
    expect(mermaidSvgRefusal(rect('style="-inkscape-stroke:none;-sodipodi-insensitive:true;fill:red"'))).toBeNull();
    expect(mermaidSvgRefusal(rect('style="-inkscape-pattern:url(https://a.example/p);-sodipodi-pattern:url(https://a.example/p)"'))).toBeNull();
  });

  it("holds the allow list, and nothing with a filter, a mask, a marker, or a shadow", () => {
    const names = [...ALLOWED_PROPERTIES];
    for (const name of ["fill", "stroke-dasharray", "opacity", "mix-blend-mode", "transform-box", "font-family"]) expect(names).toContain(name);
    // A marker property is `none` or a local `url(#id)`.
    expect(names.filter((name) => /filter$|mask|marker|shadow|clip-path|url/.test(name.replace("color-interpolation-filters", "")))).toEqual(["marker", "marker-start", "marker-mid", "marker-end"]);
  });

  it("accepts the properties that never paint and that real exports write", () => {
    const style = "pointer-events:none;cursor:pointer;solid-color:#000000;solid-opacity:1;font-variation-settings:normal;color-rendering:auto;marker:none;marker-start:none;marker-mid:none;marker-end:none;background:#ffffff;background-color:rgb(255,255,255)";
    expect(mermaidSvgRefusal(rect(`style="${style}"`))).toBeNull();
    expect(mermaidSvgRefusal(svg(`<style>rect{${style}}</style>`))).toBeNull();
  });

  it.each([
    ["marker-start", "arrow"],
    ["background", "url(a.png)"],
    ["background", "#fff url(#a)"],
    ["background", "red no-repeat"],
    ["background-color", "var(--x)"],
    ["background-color", "calc(1)"],
  ])("refuses %s with the value %s", (name, value) => {
    expect(mermaidSvgRefusal(rect(`style="${name}:${value}"`))).toEqual({ reason: "value", name });
  });

  it("accepts a marker with a url, which Mermaid writes", () => {
    expect(mermaidSvgRefusal(rect('style="marker-end:url(#m)"'))).toBeNull();
    expect(mermaidSvgRefusal(svg("<style>rect{marker:url(#m)}</style>"))).toBeNull();
  });

  it("refuses a marker with an address that is not local", () => {
    for (const value of ["url(https://x/#m)", "url(data:image/svg+xml,x)", "url(x.svg#m)"]) {
      expect(mermaidSvgRefusal(rect(`style="marker-end:${value}"`))).toEqual({ reason: "value", name: "marker-end" });
      expect(mermaidSvgRefusal(rect(`marker-end="${value}"`))).toEqual({ reason: "value", name: "marker-end" });
      expect(mermaidSvgRefusal(svg(`<style>rect{marker:${value}}</style>`))).toEqual({ reason: "value", name: "marker" });
    }
  });

  it("refuses a value with var, calc, attr, env, or image, in a style and in an attribute", () => {
    for (const value of ["var(--a)", "calc(1px + 2px)", "attr(data-a)", "env(safe-area-inset-top)", "image(red)", "-webkit-calc(1px)", "CALC(1px)", "rgb(var(--a))"]) {
      expect(mermaidSvgRefusal(rect(`style="stroke-width:${value}"`))).toEqual({ reason: "value", name: "stroke-width" });
      expect(mermaidSvgRefusal(rect(`stroke-width="${value}"`))).toEqual({ reason: "value", name: "stroke-width" });
    }
    expect(mermaidSvgRefusal(svg("<style>rect{stroke-width:calc(1px*2)}</style>"))).toEqual({ reason: "value", name: "stroke-width" });
  });

  it("accepts a local address for fill and stroke, and refuses any other address", () => {
    expect(mermaidSvgRefusal(rect('style="fill:url(#a)"'))).toBeNull();
    expect(mermaidSvgRefusal(rect('style="fill:url( &quot;#a&quot; )"'))).toBeNull();
    expect(mermaidSvgRefusal(rect('style="fill:url(data:image/svg+xml,x)"'))).toEqual({ reason: "value", name: "fill" });
    expect(mermaidSvgRefusal(rect('style="fill:url(https://x.example/a.svg#a)"'))).toEqual({ reason: "value", name: "fill" });
    expect(mermaidSvgRefusal(rect('style="fill:URL(//x.example/a.svg#a)"'))).toEqual({ reason: "value", name: "fill" });
    expect(mermaidSvgRefusal(rect('style="color:url(#a)"'))).toEqual({ reason: "value", name: "color" });
    expect(mermaidSvgRefusal(rect('style="fill:url(#a) url(x.png)"'))).toEqual({ reason: "value", name: "fill" });
    expect(mermaidSvgRefusal(rect('fill="url(#a)" stroke="url(#b)"'))).toBeNull();
    expect(mermaidSvgRefusal(rect('fill="url(x.svg#a)"'))).toEqual({ reason: "value", name: "fill" });
    expect(mermaidSvgRefusal(rect('stop-color="url(#a)"'))).toEqual({ reason: "value", name: "stop-color" });
    expect(mermaidSvgRefusal(svg('<g clip-path="url(#c)"><rect width="1" height="1"/></g>'))).toBeNull();
    expect(mermaidSvgRefusal(svg('<g clip-path="url(http://x.example/a.svg#c)"/>'))).toEqual({ reason: "value", name: "clip-path" });
  });

  it("refuses a CSS escape, an at-rule, a nested rule, and a selector with a pseudo class", () => {
    for (const css of ["rect{fill:\\72ed}", "@import 'a.css';rect{fill:red}", "@media print{rect{fill:red}}", "@font-face{font-family:x}", "a{b{fill:red}}", "}rect{fill:red}", "rect{fill:'red}"]) {
      const result = mermaidSvgRefusal(svg(`<style>${css}</style>`));
      expect(result, css).not.toBeNull();
    }
    expect(mermaidSvgRefusal(svg("<style>rect{fill:\\72ed}</style>"))).toEqual({ reason: "css" });
    expect(mermaidSvgRefusal(svg("<style>@media print{rect{fill:red}}</style>"))).toEqual({ reason: "css" });
    expect(mermaidSvgRefusal(svg("<style>a{b{fill:red}}</style>"))).toEqual({ reason: "css" });
    expect(mermaidSvgRefusal(rect('style="fill:red;\\66 ilter:none"'))).toEqual({ reason: "css" });
  });

  it("does not let a comment in a string or in an address hide a rule from the reader", () => {
    const hidden = ['a{font-family:"/*"}rect{filter:blur(9px)}c{font-family:"*/"}', "a{fill:url(x/*)}rect{filter:blur(9px)}c{fill:url(*/y)}", "a{fill:url('x/*')}rect{filter:blur(9px)}c{fill:url('*/')}"];
    for (const css of hidden) expect(mermaidSvgRefusal(svg(`<style>${css}</style>`)), css).not.toBeNull();
    expect(sheetOf(hidden[0]!)).toEqual({ reason: "value", name: "filter" });
  });

  it("reads a comment between the parts of a declaration like a space", () => {
    expect(readDeclarations("fill/**/:/**/red")).toEqual([{ name: "fill", value: "red" }]);
    expect(readDeclarations("fi/**/ll:red")).toEqual([]);
    expect(readDeclarations("fill:red /* an unterminated comment")).toEqual([{ name: "fill", value: "red" }]);
  });

  it("refuses `!` that is not `!important`, and a string that is not closed", () => {
    expect(mermaidSvgRefusal(rect('style="fill:red!ie"'))).toEqual({ reason: "value", name: "fill" });
    expect(mermaidSvgRefusal(rect('style="font-family:\'a"'))).toEqual({ reason: "css" });
  });

  it("refuses the attribute pathLength, with any case", () => {
    expect(mermaidSvgRefusal(svg('<circle r="1" pathLength="1" stroke-dasharray="0.000001"/>'))).toEqual({ reason: "attribute", name: "pathLength" });
    expect(mermaidSvgRefusal(svg('<circle r="1" pathlength="1"/>'))).toEqual({ reason: "attribute", name: "pathlength" });
  });
});

describe("the nested layers", () => {
  const layers = (depth: number, attributes: string) => svg(`<g ${attributes}>`.repeat(depth) + '<rect width="1" height="1"/>' + "</g>".repeat(depth));

  it("accepts as many nested layers as the limit and refuses one more, for each kind of layer", () => {
    expect(SVG_MAX_LAYERS).toBe(4);
    for (const attributes of ['opacity="0.5"', 'style="opacity:.5"', 'style="mix-blend-mode:multiply"', 'mix-blend-mode="multiply"', 'style="isolation:isolate"', 'isolation="isolate"', 'opacity="50%"']) {
      expect(mermaidSvgRefusal(layers(SVG_MAX_LAYERS, attributes)), attributes).toBeNull();
      expect(mermaidSvgRefusal(layers(SVG_MAX_LAYERS + 1, attributes)), attributes).toEqual({ reason: "layers" });
    }
  });

  it("counts the layers through the ancestors, with other groups between them", () => {
    const text = svg('<g opacity=".5"><g><g style="isolation:isolate"><g><g opacity=".5"><g><g style="mix-blend-mode:screen"><g><g opacity=".5"><rect width="1" height="1"/></g></g></g></g></g></g></g></g></g>');
    expect(mermaidSvgRefusal(text)).toEqual({ reason: "layers" });
  });

  it("does not count siblings, an element with an opacity of 1, or a blend mode of normal", () => {
    expect(mermaidSvgRefusal(svg('<g opacity=".5"><rect width="1" height="1"/></g>'.repeat(20)))).toBeNull();
    expect(mermaidSvgRefusal(layers(50, 'opacity="1"'))).toBeNull();
    expect(mermaidSvgRefusal(layers(50, 'style="mix-blend-mode:normal;isolation:auto;opacity:1"'))).toBeNull();
    expect(mermaidSvgRefusal(layers(50, 'fill-opacity=".5"'))).toBeNull();
  });

  it("refuses the 254 nested groups", () => {
    expect(mermaidSvgRefusal(NESTED_OPACITY(254))).toEqual({ reason: "layers" });
  });

  it("counts a layer that a style element makes by class, by tag, by id, or by a complex selector", () => {
    const withSheet = (css: string, attributes: string) => svg(`<style>${css}</style>` + `<g ${attributes}>`.repeat(SVG_MAX_LAYERS + 1) + "</g>".repeat(SVG_MAX_LAYERS + 1));
    expect(mermaidSvgRefusal(withSheet(".a{opacity:.5}", 'class="b a"'))).toEqual({ reason: "layers" });
    expect(mermaidSvgRefusal(withSheet("g{opacity:.5}", ""))).toEqual({ reason: "layers" });
    expect(mermaidSvgRefusal(withSheet("g.a{opacity:.5}", 'class="a"'))).toEqual({ reason: "layers" });
    expect(mermaidSvgRefusal(withSheet(".a{opacity:.5}", 'class="b"'))).toBeNull();
    expect(mermaidSvgRefusal(withSheet(".a{fill:red}", 'class="a"'))).toBeNull();
    expect(mermaidSvgRefusal(svg('<style>#x{opacity:.5}</style><g id="x">' + "<g>".repeat(10) + "</g>".repeat(11)))).toBeNull();
    expect(mermaidSvgRefusal(svg("<style>.a{opacity:.5}</style>" + '<g class="a">'.repeat(SVG_MAX_LAYERS) + "</g>".repeat(SVG_MAX_LAYERS)))).toBeNull();
  });

  it("keeps the cost budget", () => {
    expect(mermaidSvgRefusal(svg('<g opacity=".5"><rect width="1" height="1"/></g>'.repeat(257)))).toEqual({ reason: "cost" });
  });
});

describe("the path data", () => {
  it("accepts the limit of characters in all paths and refuses one more", () => {
    const path = (length: number) => `<path d="M0 0${"L1 1".repeat(Math.floor((length - 4) / 4))}"/>`;
    expect(mermaidSvgRefusal(svg(path(SVG_MAX_PATH_DATA - 8)))).toBeNull();
    expect(mermaidSvgRefusal(svg(path(SVG_MAX_PATH_DATA + 8)))).toEqual({ reason: "cost" });
    expect(mermaidSvgRefusal(svg(path(60_000) + path(60_000)))).toEqual({ reason: "cost" });
    expect(mermaidSvgRefusal(svg(`<polygon points="${"1,1 ".repeat(30_000)}"/>`))).toEqual({ reason: "cost" });
  });
});
