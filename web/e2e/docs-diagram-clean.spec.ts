import { expect, test } from "./fixtures";
import { docsHostBytes, documentText } from "./docsHelpers";
import { editorLocator, openFile, tune, uniqueName, waitEditable } from "./helpers";

const t = (text: string) => ({ type: "text", text });
const DIAGRAM = '.bn-block-content[data-content-type="diagram"]';

const SOURCES = [
  "graph TD\n  A[Start] --> B{Choice}\n  B -->|yes| C[Done]\n  B -->|no| D((Stop))",
  "sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi",
  "classDiagram\n  Animal <|-- Duck\n  Animal : +int age",
  "stateDiagram-v2\n  [*] --> Still\n  Still --> Moving",
  "erDiagram\n  CUSTOMER ||--o{ ORDER : places",
  "gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section A\n  Task one :a1, 2024-01-01, 10d",
  'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85',
  "journey\n  title Day\n  section Work\n    Code: 5: Me",
  "timeline\n  title History\n  2002 : Facebook",
  "gitGraph\n  commit\n  branch dev\n  commit",
  "mindmap\n  root((Root))\n    A\n    B",
  "quadrantChart\n  title Reach\n  x-axis Low --> High\n  y-axis Low --> High\n  A: [0.3, 0.6]",
];

test.describe("the clean SVG of a diagram", () => {
  test("each diagram type draws, keeps its text, and holds no foreignObject, script, or outside address", async ({ page, server }, info) => {
    await tune(page);
    const name = uniqueName("docs-clean", "docs");
    await server.putFile(name, docsHostBytes(documentText(SOURCES.map((source) => ({ type: "diagram", content: [t(source)] })))));
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    const diagrams = editorLocator(page).locator(`${DIAGRAM} .bn-preview-container svg`);
    for (let i = 0; i < SOURCES.length; i++) {
      await editorLocator(page).locator(DIAGRAM).nth(i).scrollIntoViewIfNeeded();
      await expect(diagrams.nth(i)).toBeVisible({ timeout: 30_000 });
    }
    const facts = await diagrams.evaluateAll((all) =>
      all.map((svg) => ({
        elements: svg.querySelectorAll("*").length,
        text: (svg.textContent ?? "").replace(/\s+/g, " ").length,
        bad: svg.querySelectorAll("foreignObject, script, image, animate, set, iframe, object, embed").length,
        links: Array.from(svg.querySelectorAll("*")).filter((el) => Array.from(el.attributes).some((a) => /^(xlink:)?href$/.test(a.name) && !a.value.startsWith("#"))).length,
        box: svg.getBoundingClientRect().height,
      })),
    );
    await info.attach("clean-svg-facts.json", { body: JSON.stringify(facts, null, 1), contentType: "application/json" });
    for (const [index, fact] of facts.entries()) {
      expect(fact.bad, `type ${index}`).toBe(0);
      expect(fact.links, `type ${index}`).toBe(0);
      expect(fact.elements, `type ${index}`).toBeGreaterThan(3);
      expect(fact.text, `type ${index}`).toBeGreaterThan(0);
      expect(fact.box, `type ${index}`).toBeGreaterThan(20);
    }
    for (const index of [0, 7]) await diagrams.nth(index).screenshot({ path: info.outputPath(`diagram-${index}.png`) });
  });

  test("a hostile themeCSS and classDef do not change the style of an element outside the diagram", async ({ page, server }) => {
    await tune(page);
    const name = uniqueName("docs-style", "docs");
    const themeCss = "body{display:none !important} .bn-editor{display:none !important} p{color:rgb(255, 0, 0) !important} #bn-guard-probe{display:none !important}";
    const sources = [
      `%%{init: {"themeCSS": "${themeCss}", "themeVariables": {"fontFamily": "x;} body{display:none}"}}}%%\ngraph TD\n  A --> B`,
      `%%{init: {"themeCSS": "} body{display:none} .x{"}}%%\ngraph TD\n  A --> B`,
      "graph TD\n  A:::evil --> B\n  classDef evil fill:#f00,stroke:#00f;position:fixed;inset:0;z-index:99999",
      `%%{init: {"themeCSS": "@import url(http://127.0.0.1:1/x.css); #bn-diagram-0{position:fixed;inset:0;z-index:99999} svg{position:fixed;inset:0}"}}%%\ngraph TD\n  A --> B`,
    ];
    await server.putFile(
      name,
      docsHostBytes(documentText([{ type: "paragraph", content: [t("outside text")] }, ...sources.map((source) => ({ type: "diagram", content: [t(source)] })), { type: "paragraph", content: [t("last outside text")] }])),
    );
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    const probe = () =>
      page.evaluate(() => {
        const read = (el: Element | null) => {
          if (!el) return null;
          const style = getComputedStyle(el);
          return { display: style.display, color: style.color, position: style.position, visibility: style.visibility, zIndex: style.zIndex };
        };
        const paragraphs = Array.from(document.querySelectorAll('.bn-block-content[data-content-type="paragraph"]'));
        return { body: read(document.body), editor: read(document.querySelector(".bn-editor")), first: read(paragraphs[0] ?? null), last: read(paragraphs[paragraphs.length - 1] ?? null) };
      });
    const before = await probe();
    const diagrams = editorLocator(page).locator(`${DIAGRAM} .bn-preview-container svg`);
    await expect(diagrams.first()).toBeVisible({ timeout: 30_000 });
    for (let i = 0; i < sources.length; i++) await editorLocator(page).locator(DIAGRAM).nth(i).scrollIntoViewIfNeeded();
    await page.waitForTimeout(3000);
    expect(await probe()).toEqual(before);
    const placed = await diagrams.evaluateAll((all) => all.map((svg) => getComputedStyle(svg).position));
    expect(placed.filter((position) => position === "fixed" || position === "absolute")).toEqual([]);
    const rules = await page.evaluate(() => {
      const outside: string[] = [];
      for (const style of Array.from(document.querySelectorAll("style"))) {
        const inDiagram = style.closest("svg") !== null;
        if (!inDiagram) continue;
        const id = style.closest("svg")?.id ?? "";
        for (const rule of Array.from((style as HTMLStyleElement).sheet?.cssRules ?? [])) {
          if (rule instanceof CSSStyleRule && !rule.selectorText.split(",").every((selector) => selector.trim().startsWith(`#${id}`))) outside.push(rule.cssText.slice(0, 80));
        }
      }
      return outside;
    });
    expect(rules).toEqual([]);
  });
});
