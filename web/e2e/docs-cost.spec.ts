import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { LIMITS } from "../src/profiles/docs/limits";
import { docsHostBytes, documentText } from "./docsHelpers";
import { FAST, editorLocator, machineFactor, openFile, tune, uniqueName, waitEditable } from "./helpers";

// A document inside the limits must open in the order of time of the worst accepted Markdown file (17 000 paragraphs), and the
// page must stay usable. The bounds are generous: they catch a cost of minutes. Each time bound is multiplied by `machineFactor`,
// so a slow machine gets more time and a fast machine keeps the exact bound.

const t = (text: string, styles?: object) => (styles ? { type: "text", text, styles } : { type: "text", text });
const many = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const start = () => ({ type: "paragraph", content: [t("start")] });

const formulas = (count: number, source: (i: number) => string) => many(count, (i) => ({ type: "math", content: source(i) }));
const cell = (i: number) => ({ type: "tableCell", content: [t(String(i % 10))], props: { backgroundColor: ["red", "blue", "green"][i % 3], textColor: "yellow" } });
const dense = (lines: number) => "graph TD\n" + many(lines - 1, (i) => `  N${i % 40} --> N${(i * 7 + 13) % 40}`).join("\n");
const longFormula = (chars: number) => `\\frac{a}{b}+`.repeat(Math.floor(chars / 12));

// A macro bomb: 508 characters that KaTeX expanded in 1.9 s to 345 KB of markup. The page must not draw it.
const bomb = (xs: number, uses: number) => `\\def\\x{${"x".repeat(xs)}}${"\\x".repeat(uses)}`;
const INLINE_BOMB = bomb(250, 125);
const BLOCK_BOMB = bomb(100, 970);
const BOMB_BLOCKS = Math.min(LIMITS.maxMathBlocks, Math.floor((LIMITS.maxBytes * 0.9) / (BLOCK_BOMB.length * 1.5 + 80)));

// A phantom formula: 197 characters, zero width, 98 500 characters of markup. 250 of them gave 25 MB of markup and 652 000 DOM nodes.
const PHANTOM = `\\vphantom{\\begin{matrix}${"&".repeat(160)}\\end{matrix}}`;

interface Case {
  label: string;
  blocks: () => unknown[];
  /** The bound of the DOM nodes of the page when the drawing ends. */
  maxNodes?: number;
  /** The bound of the time to an editor that shows the document, in ms. */
  readyMs: number;
}

const accepted: Case[] = [
  {
    label: "inline formulas at the document limit",
    blocks: () => [start(), ...many(LIMITS.maxFormulas / LIMITS.maxFormulasInBlock, () => ({ type: "paragraph", content: formulas(LIMITS.maxFormulasInBlock, (i) => `x_{${i}}^2`) }))],
    readyMs: 60_000,
  },
  {
    label: "inline formulas of the largest size",
    blocks: () => [start(), ...many(LIMITS.maxFormulas / LIMITS.maxFormulasInBlock, () => ({ type: "paragraph", content: formulas(LIMITS.maxFormulasInBlock, () => longFormula(LIMITS.maxFormulaChars)) }))],
    readyMs: 60_000,
  },
  {
    label: "math blocks at the document limit",
    blocks: () => [start(), ...many(LIMITS.maxMathBlocks, (i) => ({ type: "mathBlock", content: [t(`\\sum_{k=${i}}^{n} k^2`)] }))],
    readyMs: 60_000,
  },
  {
    label: "math blocks of the largest size",
    blocks: () => [start(), ...many(400, () => ({ type: "mathBlock", content: [t(longFormula(LIMITS.maxMathBlockChars))] }))],
    readyMs: 60_000,
  },
  {
    label: "diagrams at the document limit, of the largest size",
    blocks: () => [start(), ...many(LIMITS.maxDiagrams, () => ({ type: "diagram", content: [t(dense(LIMITS.maxDiagramLines))] }))],
    readyMs: 60_000,
  },
  {
    label: "20 macro bombs in one paragraph",
    blocks: () => [start(), { type: "paragraph", content: formulas(20, () => INLINE_BOMB) }],
    readyMs: 20_000,
  },
  {
    label: "a macro bomb in a math block",
    blocks: () => [start(), { type: "mathBlock", content: [t(BLOCK_BOMB)] }],
    readyMs: 20_000,
  },
  {
    label: "macro bombs at the document limit (inline)",
    blocks: () => [start(), ...many(LIMITS.maxFormulas / LIMITS.maxFormulasInBlock, () => ({ type: "paragraph", content: formulas(LIMITS.maxFormulasInBlock, () => INLINE_BOMB) }))],
    // The cost is the 2500 formula nodes of the editor, not KaTeX: the case "inline formulas of the largest size" takes as long.
    readyMs: 60_000,
  },
  {
    label: "macro bombs in as many math blocks as the limits accept",
    blocks: () => [start(), ...many(BOMB_BLOCKS, () => ({ type: "mathBlock", content: [t(BLOCK_BOMB)] }))],
    readyMs: 30_000,
  },
  {
    label: "250 vphantom formulas in one paragraph",
    blocks: () => [start(), { type: "paragraph", content: formulas(LIMITS.maxFormulasInBlock, () => PHANTOM) }],
    readyMs: 30_000,
    maxNodes: 150_000,
  },
  {
    label: "vphantom formulas at the document limit",
    blocks: () => [start(), ...many(LIMITS.maxFormulas / LIMITS.maxFormulasInBlock, () => ({ type: "paragraph", content: formulas(LIMITS.maxFormulasInBlock, () => PHANTOM) }))],
    readyMs: 60_000,
    maxNodes: 200_000,
  },
  {
    label: "callouts at the block limit",
    blocks: () => [start(), ...many(LIMITS.maxBlocks - 1, (i) => ({ type: "callout", props: { backgroundColor: "yellow" }, content: [t(`c${i}`)] }))],
    readyMs: 90_000,
  },
  {
    label: "the largest table with coloured cells",
    blocks: () => [start(), { type: "table", content: { type: "tableContent", rows: many(100, (r) => ({ cells: many(100, (c) => cell(r * 100 + c)) })) } }],
    readyMs: 60_000,
  },
  {
    label: "paragraphs at the block limit (the reference)",
    blocks: () => many(LIMITS.maxBlocks, (i) => ({ type: "paragraph", props: { backgroundColor: "yellow" }, content: [t(i === 0 ? "start" : `c${i}`)] })),
    readyMs: 90_000,
  },
];

// The budget of the markup of all drawn formulas (`formula-service.ts`).
const BUDGET_CHARS = 1_500_000;

interface Facts {
  nodes: number;
  /** Formulas that show KaTeX markup. */
  drawn: number;
  markupChars: number;
  notices: number;
}

const readFacts = (page: Page): Promise<Facts> =>
  page.evaluate(() => {
    const drawn = [...document.querySelectorAll(".bn-editor .katex")];
    return {
      nodes: document.querySelectorAll("*").length,
      drawn: drawn.length,
      markupChars: drawn.reduce((sum, el) => sum + el.parentElement!.innerHTML.length, 0),
      notices: document.querySelectorAll(".bn-guard-notice").length,
    };
  });

/** Waits until the facts of the page stay equal for 1.5 s, and gives them. The worker draws formulas one by one. */
async function settledFacts(page: Page, factor: number): Promise<Facts> {
  let last = await readFacts(page);
  let since = Date.now();
  const limit = Date.now() + 60_000 * factor;
  while (Date.now() < limit) {
    await page.waitForTimeout(250);
    const now = await readFacts(page);
    if (now.drawn !== last.drawn || now.notices !== last.notices || now.nodes !== last.nodes) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since > 1_500) break;
  }
  return last;
}

async function installStallProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __stall: number };
    let last = performance.now();
    w.__stall = 0;
    const loop = () => {
      const now = performance.now();
      w.__stall = Math.max(w.__stall, now - last);
      last = now;
      setTimeout(loop, 50);
    };
    setTimeout(loop, 50);
  });
}

for (const { label, blocks, readyMs, maxNodes } of accepted) {
  test(`cost: ${label}`, async ({ page, server }) => {
    test.slow();
    const factor = await machineFactor(page);
    test.setTimeout((readyMs * 3 + 120_000) * factor);
    // The worst documents hold the thread for longer than the short pong time of `FAST`: the socket closes and the editor stops being editable.
    await tune(page, { ...FAST, pongTimeoutMs: 300_000 });
    await installStallProbe(page);
    const name = uniqueName("docs-cost", "docs");
    await server.putFile(name, docsHostBytes(documentText(blocks())));
    const began = Date.now();
    await page.goto(server.launchUrl("alice", name));
    await expect(editorLocator(page).or(page.getByTestId("refused"))).toBeVisible({ timeout: readyMs * factor });
    await expect(editorLocator(page)).toHaveAttribute("contenteditable", "true", { timeout: readyMs * factor });
    const ready = Date.now() - began;
    // A key press shows in the document.
    const first = editorLocator(page).locator(".bn-block-content").first();
    await first.click();
    const typed = Date.now();
    await page.keyboard.type("Z");
    await expect(first).toContainText("Z", { timeout: 15_000 * factor });
    const keyMs = Date.now() - typed;
    const stall = await page.evaluate(() => Math.round((window as unknown as { __stall: number }).__stall));
    // The worker answers after the editor shows: wait until the drawing is quiet, then count.
    const facts = await settledFacts(page, factor);
    const again = Date.now();
    await page.keyboard.type("Y");
    await expect(first).toContainText("ZY", { timeout: 15_000 * factor });
    const keyAfterMs = Date.now() - again;
    console.log(`COST ${label}: ready=${ready} ms, key=${keyMs} ms, key after the drawing=${keyAfterMs} ms, longest stall=${stall} ms, nodes=${facts.nodes}, drawn=${facts.drawn}, markup=${facts.markupChars}`);
    expect(ready, `time to an editor for "${label}"`).toBeLessThan(readyMs * factor);
    expect(keyMs, "time from a key press to the text").toBeLessThan((maxNodes ? 2_000 : 5_000) * factor);
    await expect(page.getByTestId("crashed")).toHaveCount(0);
    if (maxNodes) {
      expect(facts.nodes, "DOM nodes of the page").toBeLessThan(maxNodes);
      expect(facts.markupChars, "markup of the drawn formulas").toBeLessThanOrEqual(BUDGET_CHARS);
    }
  });
}

// Hostile formulas. KaTeX runs in a worker, so the editor stays usable while they draw.
const SUBARRAY = "\\begin{subarray}\\\\\\end{subarray}";
const MANY_CELLS = `\\begin{array}{c}${"a&".repeat(1_000)}\\end{array}`;

async function openDocs(page: Page, server: Parameters<typeof openFile>[1], blocks: unknown[], tuning?: object): Promise<void> {
  await tune(page);
  if (tuning) await page.addInitScript((raw) => ((window as unknown as { __BN_FORMULA_TUNING: unknown }).__BN_FORMULA_TUNING = raw), tuning);
  const name = uniqueName("docs-formula", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks)));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
}

test("select all and copy with the subarray formula in the document does not stop the editor", async ({ page, server }) => {
  await openDocs(page, server, [
    { type: "paragraph", content: [t("before "), { type: "math", content: SUBARRAY }, t(" after")] },
    { type: "mathBlock", content: [t(SUBARRAY)] },
    { type: "paragraph", content: [{ type: "math", content: "x^2" }] },
  ]);
  await expect(page.locator(".bn-editor .katex")).toHaveCount(1);
  await expect(page.locator(".bn-editor .bn-preview-placeholder-error")).toHaveCount(2);
  await page.evaluate(() => {
    const w = window as unknown as { __copied: Record<string, string> };
    w.__copied = {};
    document.addEventListener("copy", (event) => {
      for (const type of event.clipboardData?.types ?? []) w.__copied[type] = event.clipboardData!.getData(type);
    });
  });
  await editorLocator(page).getByText("before").click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+c");
  const copied = await page.evaluate(() => (window as unknown as { __copied: Record<string, string> }).__copied);
  expect(copied["text/html"]).toContain("begin{subarray}");
  await expect(page.getByTestId("crashed")).toHaveCount(0);
  await expect(editorLocator(page)).toHaveAttribute("contenteditable", "true");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("Q");
  await expect(editorLocator(page)).toContainText("Q");
});

test("formulas with many built-in macros draw with no error", async ({ page, server }) => {
  await openDocs(page, server, [
    { type: "paragraph", content: [{ type: "math", content: "\\int f\\,dx".repeat(17) }, { type: "math", content: "a \\ne b, ".repeat(11) }] },
    { type: "mathBlock", content: [t("\\implies ".repeat(30) + "\\limsup ".repeat(20))] },
  ]);
  await expect(page.locator(".bn-editor .katex")).toHaveCount(3);
  await expect(page.locator(".bn-editor .bn-preview-placeholder-error")).toHaveCount(0);
  await expect(page.locator(".bn-editor .bn-guard-notice")).toHaveCount(0);
});

test("a formula that needs more than the time limit shows the notice, the worker restarts, and the page stays responsive", async ({ page, server }) => {
  let workers = 0;
  page.on("worker", (worker) => {
    if (worker.url().includes("katex.worker")) workers++;
  });
  await openDocs(
    page,
    server,
    [
      { type: "paragraph", content: [{ type: "math", content: "1" }] },
      { type: "mathBlock", content: [t(MANY_CELLS)] },
      { type: "paragraph", content: [t("after "), { type: "math", content: "x^2" }] },
    ],
    { timeoutMs: 12 },
  );
  await expect(page.locator(".bn-editor .bn-guard-notice")).toHaveText("This formula takes too long to draw. The page shows it as text.");
  await expect(page.locator(".bn-editor .katex")).toHaveCount(2);
  const typed = Date.now();
  await editorLocator(page).getByText("after").click();
  await page.keyboard.type("Z");
  await expect(editorLocator(page)).toContainText("Z");
  expect(Date.now() - typed).toBeLessThan(2_000);
  // The worker that held the slow formula is gone. A formula that the user types now draws with a new worker.
  await page.keyboard.type(" $q^2$");
  await expect(page.locator(".bn-editor .katex")).toHaveCount(3);
  await expect.poll(() => workers).toBe(2);
  await expect(page.getByTestId("crashed")).toHaveCount(0);
});

test("scroll through 2500 formulas: the formulas near the visible part draw, the budget holds, and the far ones give their markup back", async ({ page, server }) => {
  test.slow();
  test.setTimeout(240_000);
  const paragraph = (p: number) => ({
    type: "paragraph",
    content: Array.from({ length: 25 }, (_, j) => [t(`word${j} `), { type: "math", content: `\\sum_{k=${p}}^{${j}} \\frac{x_{${j}}}{y^{${p}}}` }]).flat(),
  });
  await installStallProbe(page);
  await openDocs(page, server, many(100, paragraph));
  // The editor scrolls inside its own container: the visible part is the box of that container.
  const visibleLazy = () =>
    page.evaluate(() => {
      let box: Element = document.documentElement;
      for (let el = document.querySelector(".bn-editor")!.parentElement; el; el = el.parentElement) if (/auto|scroll/.test(getComputedStyle(el).overflowY)) { box = el; break; }
      const area = box === document.documentElement ? { top: 0, bottom: innerHeight } : box.getBoundingClientRect();
      return [...document.querySelectorAll(".bn-editor .bn-guard-lazy")].filter((el) => { const r = el.getBoundingClientRect(); return r.bottom > area.top && r.top < area.bottom; }).length;
    });
  const scrollTo = (fraction: number) =>
    page.evaluate((f) => {
      let box: Element = document.scrollingElement!;
      for (let el = document.querySelector(".bn-editor")!.parentElement; el; el = el.parentElement) if (/auto|scroll/.test(getComputedStyle(el).overflowY)) { box = el; break; }
      box.scrollTop = Math.round((box.scrollHeight - box.clientHeight) * f);
    }, fraction);
  await expect.poll(visibleLazy, { timeout: 30_000, message: "the formulas in view at the top draw" }).toBe(0);
  const top = await page.evaluate(() => document.querySelectorAll(".bn-editor .katex").length);
  expect(top).toBeGreaterThan(10);
  const samples: Facts[] = [];
  for (let step = 1; step <= 12; step++) {
    await scrollTo(step / 12);
    await page.waitForTimeout(250);
    samples.push(await readFacts(page));
  }
  await expect.poll(visibleLazy, { timeout: 30_000, message: "the formulas in view at the bottom draw after the scroll stops" }).toBe(0);
  const end = await readFacts(page);
  const worst = Math.max(...samples.map((facts) => facts.markupChars), end.markupChars);
  console.log(`SCROLL 2500 formulas: drawn at the top=${top}, drawn at the end=${end.drawn}, most markup during the scroll=${worst}, nodes=${end.nodes}`);
  expect(worst).toBeLessThanOrEqual(BUDGET_CHARS);
  expect(end.drawn).toBeLessThan(2_500);
  const topAgain = await page.evaluate(() => [...document.querySelectorAll(".bn-editor .bn-inline-content")].slice(0, 3).reduce((sum, el) => sum + el.querySelectorAll(".katex").length, 0));
  expect(topAgain, "the first paragraphs gave their markup back").toBe(0);
  await expect(page.getByTestId("crashed")).toHaveCount(0);
  await scrollTo(0);
  await expect.poll(visibleLazy, { timeout: 30_000, message: "the formulas in view draw again at the top" }).toBe(0);
});

const over: { label: string; blocks: () => unknown[] }[] = [
  { label: "one formula above the length limit", blocks: () => [{ type: "paragraph", content: formulas(1, () => "x".repeat(LIMITS.maxFormulaChars + 1)) }] },
  { label: "one formula above the depth limit", blocks: () => [{ type: "paragraph", content: formulas(1, () => "{".repeat(LIMITS.maxFormulaDepth + 1) + "x" + "}".repeat(LIMITS.maxFormulaDepth + 1)) }] },
  { label: "8000 nested groups (a parser crash)", blocks: () => [{ type: "paragraph", content: formulas(1, () => "{".repeat(8000) + "}".repeat(8000)) }] },
  { label: "one math block above the length limit", blocks: () => [{ type: "mathBlock", content: [t("x".repeat(LIMITS.maxMathBlockChars + 1))] }] },
  { label: "formulas in one block above the limit", blocks: () => [{ type: "paragraph", content: formulas(LIMITS.maxFormulasInBlock + 1, () => "x") }] },
  { label: "formulas in the document above the limit", blocks: () => many(LIMITS.maxFormulas / LIMITS.maxFormulasInBlock + 1, () => ({ type: "paragraph", content: formulas(LIMITS.maxFormulasInBlock, () => "x") })) },
  { label: "math blocks above the limit", blocks: () => many(LIMITS.maxMathBlocks + 1, () => ({ type: "mathBlock", content: [t("x")] })) },
  { label: "one diagram above the length limit", blocks: () => [{ type: "diagram", content: [t("graph TD\n" + "A-->B\n".repeat(LIMITS.maxDiagramLines))] }] },
  { label: "diagrams above the limit", blocks: () => many(LIMITS.maxDiagrams + 1, () => ({ type: "diagram", content: [t("graph TD\nA-->B")] })) },
];

for (const { label, blocks } of over) {
  test(`refused above the limit: ${label}`, async ({ page, server }) => {
    await tune(page);
    const name = uniqueName("docs-over", "docs");
    await server.putFile(name, docsHostBytes(documentText(blocks())));
    await page.goto(server.launchUrl("alice", name));
    await expect(page.getByTestId("refused-message")).toContainText("too many elements");
    await expect(page.locator(".bn-editor")).toHaveCount(0);
  });
}

/** Opens the page and waits for the editor only: the connection state can stay "connecting" while a heavy page mounts. */
async function openLoaded(page: Page, server: Parameters<typeof openFile>[1], blocks: unknown[]): Promise<void> {
  await tune(page);
  await installStallProbe(page);
  const name = uniqueName("docs-paint", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks)));
  await page.goto(server.launchUrl("alice", name));
  await expect(editorLocator(page)).toBeVisible({ timeout: 120_000 });
}

const typeAtEnd = async (page: Page, anchor: string): Promise<void> => {
  await editorLocator(page).getByText(anchor).first().click();
  await page.keyboard.press("End");
  await page.keyboard.type("Q");
  await expect(editorLocator(page).getByText(`${anchor}Q`, { exact: false }).first()).toBeVisible({ timeout: 30_000 });
};

const stallOf = (page: Page) => page.evaluate(() => Math.round((window as unknown as { __stall: number }).__stall));
const stallReset = (page: Page) => page.evaluate(() => ((window as unknown as { __stall: number }).__stall = 0));

/** The longest gap between two animation frames, for `ms`. */
const frameGap = (page: Page, ms: number): Promise<number> =>
  page.evaluate(
    (duration) =>
      new Promise<number>((resolve) => {
        let last = performance.now();
        let worst = 0;
        const end = last + duration;
        const step = () => {
          const now = performance.now();
          worst = Math.max(worst, now - last);
          last = now;
          if (now < end) requestAnimationFrame(step);
          else resolve(Math.round(worst));
        };
        requestAnimationFrame(step);
      }),
    ms,
  );

// Mermaid has its own KaTeX call for `$$…$$` in a label. The page gives it a stub that throws, so the label ends as a diagram error.
// YAML escapes give `$$` and the braces to Mermaid after the text guard.
const yamlEscaped = (tex: string) => `$$${tex}$$`.replace(/\\/g, "\\\\").replace(/\$/g, "\\x24").replace(/\{/g, "\\x7b").replace(/\}/g, "\\x7d");
const MERMAID_BOMB = `sequenceDiagram\n${many(5, (i) => `  participant N${i}@{ "alias": "${yamlEscaped(bomb(250, 125))}" }`).join("\n")}\n  N0->>N1: hi`;

const diagramCases: { label: string; source: string; drawn: boolean | "either" }[] = [
  { label: "a macro bomb in a sequence alias through YAML escapes", source: MERMAID_BOMB, drawn: false },
  { label: "a formula in a flowchart label through YAML escapes", source: `flowchart LR\n  A@{ label: "${yamlEscaped("\\frac{a}{b}")}" }`, drawn: "either" },
  { label: "a formula written in the open", source: "sequenceDiagram\n  Alice->>Bob: $$x^2$$", drawn: false },
  { label: "one double dollar sign in ordinary text", source: "flowchart LR\n  A[costs US$$5] --> B[done]", drawn: true },
];

for (const { label, source, drawn } of diagramCases) {
  test(`mermaid KaTeX stays off the main thread: ${label}`, async ({ page, server, browserName }) => {
    test.setTimeout(120_000);
    const requests: string[] = [];
    const errors: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    page.on("pageerror", (error) => errors.push(error.message));
    await openLoaded(page, server, [{ type: "paragraph", content: [t("before")] }, { type: "diagram", content: [t(source)] }, { type: "paragraph", content: [t("after")] }]);
    await stallReset(page);
    const diagram = page.locator('.bn-editor [data-content-type="diagram"]');
    // A YAML escape in node data is refused by the guard (a notice), and a formula in the open is an error of Mermaid.
    if (drawn === "either") await expect(diagram.locator("[role=img], .bn-preview-placeholder-error, .bn-guard-notice").first()).toBeVisible({ timeout: 30_000 });
    else if (drawn) await expect(diagram.locator("[role=img]")).toBeVisible({ timeout: 30_000 });
    else await expect(diagram.locator(".bn-preview-placeholder-error, .bn-guard-notice").first()).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(1_000);
    const stall = await stallOf(page);
    console.log(`${browserName} [${label}] stall=${stall} ms, errors=${errors.length}`);
    expect(requests.filter((url) => /\/katex-[^/]+\.js/.test(url)), "a KaTeX chunk was requested").toEqual([]);
    expect(stall, "longest stall of the main thread").toBeLessThan(1_000);
    expect(errors, "uncaught errors of the page").toEqual([]);
    await expect(page.getByTestId("crashed")).toHaveCount(0);
    await typeAtEnd(page, "after");
  });
}

// Small in characters, large in paint. Each formula stacks 18 squares of 30 em in \Huge at one place (about 1450 px each).
const PAINT = `\\Huge${"\\rule{30em}{30em}\\kern-30em".repeat(18)}`;
// Each formula stays under the bound of one formula. Only the budget stops the draw of the 1000 of them.
const ONE_RULE = "\\smash{\\rlap{\\rule{17em}{17em}}}";
const notices = (page: Page) => page.locator(".bn-editor .bn-guard-notice").allTextContents();

/** Waits until the number of notices stays equal for 3 s, so the measure that follows does not count the mount of the nodes. */
async function settledNotices(page: Page): Promise<void> {
  let last = -1;
  let since = Date.now();
  const limit = Date.now() + 90_000;
  while (Date.now() < limit) {
    const now = (await notices(page)).length;
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since > 3_000) return;
    await page.waitForTimeout(500);
  }
}

test("1000 formulas of stacked 30 em rules show the source, and the page stays responsive", async ({ page, server, browserName }) => {
  test.setTimeout(240_000);
  await openLoaded(page, server, [
    { type: "paragraph", content: [t("top line")] },
    ...many(4, () => ({ type: "paragraph", content: formulas(250, () => PAINT) })),
    { type: "paragraph", content: [t("bottom line")] },
  ]);
  await expect.poll(async () => (await notices(page)).length, { timeout: 120_000 }).toBeGreaterThan(3);
  await settledNotices(page);
  await stallReset(page);
  const gap = await frameGap(page, 3_000);
  const stall = await stallOf(page);
  const drawn = await page.locator(".bn-editor .katex").count();
  console.log(`paint ${browserName}: drawn=${drawn}, frame gap=${gap} ms, stall=${stall} ms`);
  expect(drawn, "formulas drawn").toBe(0);
  expect([...new Set(await notices(page))]).toEqual(["This formula is too large to show"]);
  expect(gap, "longest gap between two frames").toBeLessThan(2_000);
  await typeAtEnd(page, "top line");
});

test("1000 formulas with one 17 em rule each: the budget stops the draw, and the page stays responsive", async ({ page, server, browserName }) => {
  test.setTimeout(240_000);
  await openLoaded(page, server, [
    { type: "paragraph", content: [t("top line")] },
    ...many(4, () => ({ type: "paragraph", content: formulas(250, () => ONE_RULE) })),
    { type: "paragraph", content: [t("bottom line")] },
  ]);
  await expect.poll(async () => (await notices(page)).length, { timeout: 120_000 }).toBeGreaterThan(3);
  await settledNotices(page);
  await stallReset(page);
  const gap = await frameGap(page, 3_000);
  const stall = await stallOf(page);
  const drawn = await page.locator(".bn-editor .katex").count();
  console.log(`budget ${browserName}: drawn=${drawn}, frame gap=${gap} ms, stall=${stall} ms`);
  expect(drawn, "formulas drawn").toBeGreaterThanOrEqual(5);
  expect(drawn, "formulas drawn").toBeLessThanOrEqual(30);
  expect([...new Set(await notices(page))]).toEqual(["The page shows too many formulas. This one is shown as text."]);
  expect(gap, "longest gap between two frames").toBeLessThan(2_000);
  await typeAtEnd(page, "top line");
});

test("ordinary rules and colour boxes still draw", async ({ page, server }) => {
  test.setTimeout(120_000);
  await openLoaded(page, server, [
    { type: "paragraph", content: [t("rule "), ...formulas(1, () => "\\rule{10em}{0.4pt}"), t(" box "), ...formulas(1, () => "\\colorbox{yellow}{x}")] },
    { type: "paragraph", content: formulas(100, () => "\\colorbox{yellow}{x}+\\colorbox{lime}{x}") },
  ]);
  await expect(page.locator(".bn-editor .katex")).toHaveCount(102, { timeout: 60_000 });
  await expect(page.locator(".bn-editor .bn-guard-notice")).toHaveCount(0);
});

// A YAML alias bomb in the front matter of a diagram. Mermaid walked 10^8 items on the main thread (19 to 50 s for 434 characters).
// The page refuses the front matter before Mermaid reads it, so no diagram chunk loads and the page does not stall.
const bombLines = (levels: number): string[] => [
  "l0: &l0 [1,1,1,1,1,1,1,1,1,1]",
  ...many(levels - 1, (i) => `l${i + 1}: &l${i + 1} [${Array(10).fill(`*l${i}`).join(",")}]`),
];
const ALIAS_BOMB = `---\n${bombLines(8).join("\n")}\nconfig:\n  flowchart: *l7\n---\nflowchart LR\n  A-->B\n`;
const NODE_BOMB = (head: string) => `${head}@{ ${bombLines(7).join(", ")}, label: *l6 }`;
const bigSwimlane = "swimlane-beta\n" + many(60, (i) => `  a${i % 20} --> a${(i * 3 + 1) % 20}`).join("\n");
const nestedBlocks = "block-beta\n" + many(24, (i) => `block:g${i}`).join("\n") + "\n  a b c\n" + many(24, () => "end").join("\n");
const fanOut = `flowchart LR\n  ${many(22, (i) => `A${i}`).join(" & ")} --> ${many(22, (i) => `B${i}`).join(" & ")}`;
const HEAVY = /This diagram has more .* than the page draws/;

const refusedDiagrams: { label: string; source: string; notice: RegExp }[] = [
  { label: "the alias bomb of 434 characters", source: ALIAS_BOMB, notice: /configuration block/ },
  { label: "the alias bomb with Windows line ends", source: ALIAS_BOMB.replace(/\n/g, "\r\n"), notice: /configuration block/ },
  { label: "an alias bomb in the node data of a kanban item", source: `kanban\n  col\n    ${NODE_BOMB("t1[Task]")}`, notice: /node data/ },
  { label: "an alias bomb in the node data of a flowchart node", source: `flowchart LR\n  ${NODE_BOMB("A")}\n  A-->B`, notice: /node data/ },
  { label: "an alias bomb in the node data of a sequence participant", source: `sequenceDiagram\n  participant ${NODE_BOMB("A")}\n  A->>A: hi`, notice: /node data/ },
  { label: "a swimlane diagram of 793 characters", source: bigSwimlane, notice: /does not draw this type/ },
  { label: "24 nested blocks", source: nestedBlocks, notice: HEAVY },
  { label: "a flowchart of 22 nodes with 22 nodes", source: fanOut, notice: HEAVY },
  { label: "a packet of 10 million bits", source: 'packet-beta\n  0-9999999: "big"', notice: HEAVY },
  { label: "a Venn diagram of 98 sets", source: "venn-beta\n" + many(98, (i) => `  set S${i}:10`).join("\n"), notice: HEAVY },
];

for (const { label, source, notice } of refusedDiagrams) {
  test(`the page does not draw a costly diagram, and does not stall: ${label}`, async ({ page, server, browserName }) => {
    test.setTimeout(120_000);
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    await openLoaded(page, server, [{ type: "paragraph", content: [t("before")] }, { type: "diagram", content: [t(source)] }, { type: "paragraph", content: [t("after")] }]);
    await stallReset(page);
    await expect(page.locator('.bn-editor [data-content-type="diagram"] .bn-guard-notice')).toHaveText(notice, { timeout: 30_000 });
    await page.waitForTimeout(1_500);
    const stall = await stallOf(page);
    console.log(`${browserName} [${label}] stall=${stall} ms`);
    expect(stall, "longest stall of the main thread").toBeLessThan(1_000);
    expect(requests.filter((url) => /\/(flowDiagram|kanban-definition|sequenceDiagram|blockDiagram|swimlanesDiagram|vennDiagram|packet)-[^/]+\.js/.test(url)), "a diagram chunk was requested").toEqual([]);
    await expect(page.locator('.bn-editor [data-content-type="diagram"] [role=img]')).toHaveCount(0);
    await typeAtEnd(page, "after");
  });
}

test("a diagram with a plain front matter and one with node data are drawn", async ({ page, server }) => {
  test.setTimeout(120_000);
  const titled = "---\ntitle: My diagram\nconfig:\n  theme: dark\n  flowchart:\n    curve: basis\n---\nflowchart LR\n  A-->B";
  const quoted = '---\ntitle: "Plan: phase 1"\n---\nflowchart LR\n  A@{ shape: rect, label: "A node" } --> B';
  await openLoaded(page, server, [{ type: "diagram", content: [t(titled)] }, { type: "diagram", content: [t(quoted)] }, { type: "paragraph", content: [t("after")] }]);
  await expect(page.locator('.bn-editor [data-content-type="diagram"] [role=img]')).toHaveCount(2, { timeout: 60_000 });
  await expect(page.locator(".bn-editor .bn-guard-notice")).toHaveCount(0);
});
