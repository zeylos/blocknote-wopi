// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mermaidSvgRefusal, svgIntrinsicSize, svgOutputSize } from "../../src/app/diagramPng";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const SHEET = `#mmd-1{font-family:sans-serif;font-size:16px;fill:#333;}#mmd-1 .node rect{fill:#ececff;stroke:#9370db;stroke-width:1px;}#mmd-1 .edgePath .path{stroke:#333;stroke-width:2px;}#mmd-1 .marker{fill:#333;stroke:#333;}#mmd-1 .node:hover rect{cursor:pointer;margin:0;}#mmd-1 .edgeLabel{background-color:#e8e8e8;text-align:center;}`;
const flowchart = (extra = "", sheet = SHEET) =>
  `<svg ${NS} id="mmd-1" width="100%" viewBox="0 0 200 120" style="max-width:200px"><style>${sheet}</style><g><marker id="mmd-1_pointEnd" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z"/></marker>` +
  `<defs><filter id="mmd-1-drop-shadow" height="130%" width="130%"><feDropShadow dx="4" dy="4" stdDeviation="0" flood-opacity="0.06"/></filter></defs>` +
  `<g class="node"><rect width="80" height="30" x="10" y="10" filter="url(#mmd-1-drop-shadow)"/><text x="20" y="30">Start</text></g>` +
  `<path class="path" d="M50 40 L50 90" marker-end="url(#mmd-1_pointEnd)" stroke-dasharray="3"/>${extra}</g></svg>`;

describe("the check of our own Mermaid SVG", () => {
  it("permits markers, a drop shadow filter, and the style sheet of Mermaid", () => {
    expect(mermaidSvgRefusal(flowchart())).toBeNull();
  });
  it("keeps the other denied elements", () => {
    for (const bad of ['<use href="#a"/>', '<pattern id="p"/>', '<mask id="m"/>', '<image href="x"/>', '<script>1</script>', "<animate/>", '<foreignObject width="1" height="1"/>'])
      expect(mermaidSvgRefusal(flowchart(bad))).not.toBeNull();
  });
  it("refuses a filter with a primitive other than the drop shadow, and a shadow with a large blur", () => {
    expect(mermaidSvgRefusal(flowchart('<filter id="b"><feGaussianBlur stdDeviation="1"/></filter>'))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart('<filter id="b"><feDropShadow dx="1" dy="1" stdDeviation="500"/></filter>'))).not.toBeNull();
  });
  it("refuses a filter value that is not none, a local address, or a small shadow", () => {
    expect(mermaidSvgRefusal(flowchart('<rect width="1" height="1" filter="blur(1000px)"/>'))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart('<rect width="1" height="1" filter="url(https://a.example/f.svg#x)"/>'))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .node rect{filter:blur(1000px)}"))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .node rect{filter:drop-shadow(0 0 1000px #000)}"))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .node rect{filter:drop-shadow(3px 5px 2px rgb(0 0 0 / 0.4))}"))).toBeNull();
  });
  it("reads a small geometry property of a sheet, and a name that Mermaid writes with no colon", () => {
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .node rect{rx:5px;height:1em;width:100%}"))).toBeNull();
    expect(mermaidSvgRefusal(flowchart('<g style="undefined;;;normal"/>'))).toBeNull();
  });
  it("refuses a sheet rule that sets a large size, a mask, or an address that is not local", () => {
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .node rect{width:1000000px}"))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .node rect{height:100em}"))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart('<text font-size="100">a</text>', "#mmd-1 .node rect{height:1em}"))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .node rect{mask:url(#m)}"))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .node rect{fill:url(https://a.example/x)}"))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .node rect{background:url(https://a.example/x)}"))).not.toBeNull();
  });
  it("keeps the cost checks: dashes, sizes of the text, many elements, and entities", () => {
    expect(mermaidSvgRefusal(flowchart('<circle r="100000" fill="none" stroke="#000" stroke-dasharray="0.01"/>'))).toEqual({ reason: "dashes" });
    expect(mermaidSvgRefusal(flowchart("", "#mmd-1 .path{stroke-dasharray:0.01}#mmd-1 .node rect{width:1000000px}"))).not.toBeNull();
    expect(mermaidSvgRefusal(flowchart('<rect width="1" height="1"/>'.repeat(10_001)))).toEqual({ reason: "elements" });
    expect(mermaidSvgRefusal(`<!DOCTYPE svg [<!ENTITY a "b">]>${flowchart()}`)).toEqual({ reason: "entity" });
    expect(mermaidSvgRefusal(flowchart(`<path d="M0 0 L100000 0" stroke="#000" fill="none" style="stroke-dasharray:0.01"/>`))).toEqual({ reason: "dashes" });
  });
  it("counts the dash of a sheet rule at the elements that it reaches", () => {
    const line = '<path class="long" d="M0 0 L100000 0" fill="none"/>';
    expect(mermaidSvgRefusal(flowchart(line, "#mmd-1 .long{stroke:#000;stroke-dasharray:0.01}"))).toEqual({ reason: "dashes" });
    expect(mermaidSvgRefusal(flowchart(line, "#mmd-1 .other{stroke:#000;stroke-dasharray:0.01}"))).toBeNull();
  });
  it("bounds the cost of the layers of a sheet by the elements that the rules reach", () => {
    const fadeOne = flowchart("", "#mmd-1 .node{opacity:0.5}");
    expect(mermaidSvgRefusal(fadeOne)).toBeNull();
    const many = flowchart('<g class="node"><rect width="1" height="1"/></g>'.repeat(300), "#mmd-1 .node{opacity:0.5}");
    expect(mermaidSvgRefusal(many)).toEqual({ reason: "cost" });
    const other = flowchart('<g class="node"><rect width="1" height="1"/></g>'.repeat(300), "#mmd-1 .edgeLabel rect{opacity:0.5}");
    expect(mermaidSvgRefusal(other)).toBeNull();
  });
  it("counts a long selector list by its keys, because the document is not asked for it", () => {
    const selector = Array.from({ length: 100 }, (_, i) => `#mmd-1 .node${i} rect`).join(",");
    const rects = '<g class="node0"><rect width="1" height="1"/></g>'.repeat(300);
    expect(mermaidSvgRefusal(flowchart(rects, `${selector}{opacity:0.5}`))).toEqual({ reason: "cost" });
  });
  it("leaves out a rule for a look that no element has", () => {
    const sheet = '#mmd-1 [data-look="neo"].node rect{filter:drop-shadow(1px 2px 2px #ccc)}';
    expect(mermaidSvgRefusal(flowchart('<g class="node"><rect width="1" height="1"/></g>'.repeat(600), sheet))).toBeNull();
  });
});

const svg = (body = '<rect width="1" height="1"/>', attributes = 'width="20" height="10"') => `<svg ${NS} ${attributes}>${body}</svg>`;

describe("the size of the PNG of a diagram", () => {
  it("reads width and height, then the viewBox, then 1024", () => {
    expect(svgIntrinsicSize(svg("", 'width="30px" height="15"'))).toEqual({ width: 30, height: 15 });
    expect(svgIntrinsicSize(svg("", 'viewBox="0 0 200 100"'))).toEqual({ width: 200, height: 100 });
    expect(svgIntrinsicSize(svg("", 'width="50" viewBox="0 0 200 100"'))).toEqual({ width: 50, height: 25 });
    expect(svgIntrinsicSize(svg("", ""))).toEqual({ width: 1024, height: 1024 });
    expect(svgIntrinsicSize(svg("", 'width="100%" height="50%"'))).toEqual({ width: 1024, height: 1024 });
  });

  it("doubles the size, and keeps the longest side from 256 to 4096 pixels", () => {
    expect(svgOutputSize(svg("", 'width="400" height="200"'))).toEqual({ width: 800, height: 400 });
    expect(svgOutputSize(svg("", 'width="20" height="10"'))).toEqual({ width: 256, height: 128 });
    expect(svgOutputSize(svg("", 'width="100000" height="50000"'))).toEqual({ width: 4096, height: 2048 });
    expect(svgOutputSize(svg("", 'width="1" height="100000"'))).toEqual({ width: 1, height: 4096 });
    expect(svgOutputSize(svg("", ""))).toEqual({ width: 2048, height: 2048 });
  });
});
