// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import mermaid from "mermaid";
import { beforeAll, describe, expect, it } from "vitest";
import { cleanSvg, scopeCss } from "../../src/profiles/docs/diagram";
import { profile } from "./support/profile";

const NS = "http://www.w3.org/2000/svg";
const FEATURES = join(import.meta.dirname, "..", "corpus", "docs-features");

function featureSources(): string[] {
  const out: string[] = [];
  const walk = (blocks: { type?: string; content?: { text?: string }[]; children?: unknown[] }[]) => {
    for (const block of blocks) {
      if (block.type === "diagram") out.push(block.content?.[0]?.text ?? "");
      walk((block.children ?? []) as never);
    }
  };
  for (const name of ["18-diagrams.json", "27-all-in-one.json"]) walk(JSON.parse(readFileSync(join(FEATURES, name), "utf8")).blocks);
  return out;
}

const TYPES: Record<string, string> = {
  flowchart: "graph TD\n  A[Start] --> B{Choice}\n  B -->|yes| C[Done]\n  B -->|no| D((Stop))\n  style A fill:#f9f,stroke:#333\n  classDef big fill:#bbf;\n  class C big",
  sequence: "sequenceDiagram\n  participant A as Alice\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi\n  Note over Alice,Bob: a note\n  loop every day\n  A->>Bob: ping\n  end",
  class: "classDiagram\n  Animal <|-- Duck\n  Animal : +int age\n  Animal : +isMammal()\n  class Duck{ +swim() }",
  state: "stateDiagram-v2\n  [*] --> Still\n  Still --> Moving\n  Moving --> Crash\n  Crash --> [*]",
  er: "erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  ORDER ||--|{ LINE : has\n  CUSTOMER { string name }",
  gantt: "gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section A\n  Task one :a1, 2024-01-01, 10d\n  Task two :after a1, 5d",
  pie: 'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85',
  journey: "journey\n  title Day\n  section Work\n    Code: 5: Me\n    Test: 3: Me, You",
  timeline: "timeline\n  title History\n  2002 : Facebook\n  2004 : Google",
  gitGraph: "gitGraph\n  commit\n  branch dev\n  commit\n  checkout main\n  merge dev",
  quadrant: "quadrantChart\n  title Reach\n  x-axis Low --> High\n  y-axis Low --> High\n  A: [0.3, 0.6]",
  xychart: 'xychart-beta\n  title "Sales"\n  x-axis [jan, feb, mar]\n  bar [5, 6, 7]\n  line [5, 6, 7]',
  mindmap: "mindmap\n  root((Root))\n    A\n    B",
  requirement: "requirementDiagram\n  requirement r1 {\n  id: 1\n  text: t\n  risk: high\n  verifymethod: test\n  }",
  sankey: "sankey-beta\n\nA,B,10\nA,C,5",
  block: "block-beta\n  columns 2\n  a b\n  c d",
};

const COUNTED = new Map<string, { before: number; after: number; skipped: boolean }>();

const tagCounts = (svg: string): Map<string, number> => {
  const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
  const counts = new Map<string, number>();
  for (const element of Array.from(root.querySelectorAll("*"))) counts.set(element.localName, (counts.get(element.localName) ?? 0) + 1);
  counts.set("svg", 1);
  return counts;
};
const textOf = (svg: string): string => {
  const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
  for (const style of Array.from(root.querySelectorAll("style"))) style.remove();
  return (root.textContent ?? "").replace(/\s+/g, " ").trim();
};

beforeAll(() => {
  void profile.schema;
  const proto = (globalThis as unknown as { SVGElement: { prototype: Record<string, unknown> } }).SVGElement.prototype;
  proto.getComputedTextLength = () => 40;
  proto.getBBox = () => ({ x: 0, y: 0, width: 80, height: 20 });
  (globalThis as unknown as { document: Document }).document.createElementNS(NS, "svg");
});

describe("cleanSvg keeps the drawing of each Mermaid diagram type", () => {
  const sources = [...Object.entries(TYPES), ...featureSources().map((source, index) => [`feature ${index}`, source] as const)];
  it.each(sources)("%s", async (name, source) => {
    let svg: string;
    try {
      svg = (await mermaid.render(`bn-t-${name.replace(/\W/g, "")}`, source)).svg;
    } catch {
      COUNTED.set(name, { before: 0, after: 0, skipped: true });
      return;
    }
    const clean = cleanSvg(svg);
    expect(clean).not.toBe("");
    const before = tagCounts(svg);
    const after = tagCounts(clean);
    const total = (counts: Map<string, number>) => [...counts.values()].reduce((a, b) => a + b, 0);
    COUNTED.set(name, { before: total(before), after: total(after), skipped: false });
    console.log(`[count] ${name}: ${total(before)} -> ${total(after)}`, Object.fromEntries([...before].filter(([tag, n]) => after.get(tag) !== n).map(([tag, n]) => [tag, `${n}->${after.get(tag) ?? 0}`])));
    const boxes = before.get("foreignObject") ?? 0;
    for (const [tag, n] of before) {
      if (boxes > 0 && (tag === "foreignObject" || tag === "div")) expect(after.get(tag) ?? 0, `${name}: ${tag}`).toBe(0);
      else if (boxes > 0 && tag === "text") expect(after.get(tag) ?? 0, `${name}: ${tag}`).toBe(n + boxes);
      else expect(after.get(tag) ?? 0, `${name}: ${tag}`).toBe(n);
    }
    expect(textOf(clean)).toBe(textOf(svg));
  });

  it("drew most of the types in this environment", () => {
    const drawn = [...COUNTED.values()].filter((entry) => !entry.skipped).length;
    expect(drawn).toBeGreaterThanOrEqual(8);
  });
});

describe("cleanSvg as an allow list", () => {
  const ROOT = 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="d1"';

  it("drops foreignObject, script, animate, set, handlers, and external addresses", () => {
    const out = cleanSvg(
      `<svg ${ROOT}><foreignObject><div xmlns="http://www.w3.org/1999/xhtml" style="position:fixed;inset:0">x</div></foreignObject>` +
        `<a href="https://evil.example/"><animate attributeName="href" values="javascript:alert(1)"/><set attributeName="href" to="https://evil.example/"/><text onclick="x()">t</text></a>` +
        `<use href="https://evil.example/x.svg#a"/><use xlink:href="#a"/><image href="https://evil.example/a.png"/><script>alert(1)</script>` +
        `<rect fill="url(https://evil.example/p)" stroke="url(#p)" style="fill:url(//evil.example/a)"/><g id="a"/></svg>`,
    );
    expect(out).not.toMatch(/foreignObject|<div|animate|<set|onclick|evil\.example|<image|script|javascript:/i);
    expect(out).toContain("<text>t</text>");
    expect(out).toContain('xlink:href="#a"');
    expect(out).toContain('stroke="url(#p)"');
  });

  it("drops an image-set value in an attribute, in a style attribute, and in a rule", () => {
    const out = cleanSvg(
      `<svg ${ROOT}><rect fill="image-set('https://evil.example/a.png' 1x)" style="fill:-webkit-image-set(&quot;https://evil.example/b.png&quot; 1x)" stroke="IMAGE-SET (x)" id="r"/></svg>`,
    );
    expect(out).not.toMatch(/evil|image-set/i);
    const css = "#d1 .x{background:image-set(\"https://evil.example/p.png\" 1x)}#d1 .y{background:-webkit-image-set('https://evil.example/q.png' 1x)}#d1 .z{fill:red}";
    const scoped = scopeCss(css, "d1");
    expect(scoped).not.toMatch(/evil|image-set/i);
    expect(scoped).toContain("#d1 .z{fill:red}");
  });

  it("drops a keyframes rule that holds a refused value", () => {
    const evil = '@keyframes k{from{mask-image:image-set("https://evil.example/a.png" 1x)}to{fill:red}}';
    expect(scopeCss(evil, "d1")).toBe("");
    expect(scopeCss(`${evil}#d1 .z{fill:red}`, "d1")).toBe("#d1 .z{fill:red}");
    expect(scopeCss("@keyframes k{from{fill:red}to{fill:blue}}", "d1")).toBe("@keyframes k{from{fill:red}to{fill:blue}}");
  });

  it("drops a style attribute and a presentation attribute that hold a backslash", () => {
    const out = cleanSvg(`<svg ${ROOT}><rect style="mask-image:\\75rl(https://evil.example/a.png)" fill="\\75rl(https://evil.example/b.png)" stroke="red" id="r"/></svg>`);
    expect(out).not.toMatch(/evil|style=|fill=/);
    expect(out).toContain('stroke="red"');
  });

  it("gives an empty text for a text that is not one SVG", () => {
    expect(cleanSvg("<p>no</p>")).toBe("");
    expect(cleanSvg(`<svg ${ROOT}/><svg ${ROOT}/>`)).toBe("");
  });

  it("keeps the rules of the style element that start at the id and drops all other rules", () => {
    const css = "#d1{font-family:serif;position:fixed;inset:0;fill:red}#d1 .node rect{fill:#fff}body{display:none}#d1~p{color:red}#d1x{color:red}#d1 a:has(+ b){x:y}@import url(//evil.example/a.css);@media print{#d1 g{fill:red}}#d1 .x{background:url(//evil.example/p.png)}@keyframes dash{to{stroke-dashoffset:0}}";
    const out = scopeCss(css, "d1");
    expect(out).toContain("#d1{font-family:serif;fill:red}");
    expect(out).toContain("#d1 .node rect{fill:#fff}");
    expect(out).toContain("@keyframes dash");
    expect(out).not.toMatch(/body|~|d1x|has\(|evil|@import|@media|position|inset/);
  });

  it("removes a style element whose rules all fall outside the SVG", () => {
    expect(cleanSvg(`<svg ${ROOT}><style>body{display:none}</style><text>t</text></svg>`)).not.toContain("<style");
    expect(cleanSvg(`<svg ${ROOT}><style>#d1 text{fill:red}</style><text>t</text></svg>`)).toContain("#d1 text{fill:red}");
  });
});
