import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

import { LIMITS } from "../src/profiles/docs/limits";
import { CONSTRUCTS } from "../tests/helpers/formulaConstructs";
import { docsHostBytes, documentText } from "./docsHelpers";
import { editorLocator, openFile, tune, uniqueName } from "./helpers";

// Each expanding construct of KaTeX, as long as the limits allow, in one inline formula and one math block. The page must draw each in
// a time that a user does not notice. The bound is generous: it catches a return of the cost of a macro bomb (seconds), not a slow machine.
const STALL_MS = 1_500;

const stallProbe = (page: Page) =>
  page.addInitScript(() => {
      const w = window as unknown as { __stall: number };
      let last = performance.now();
      w.__stall = 0;
      const loop = () => {
        const now = performance.now();
        w.__stall = Math.max(w.__stall, now - last);
        last = now;
        setTimeout(loop, 20);
      };
      setTimeout(loop, 20);
  });

/** Opens a document with these two blocks and gives the longest stall of the main thread, the number of elements, and the markup size. */
async function measure(page: Page, server: Parameters<typeof openFile>[1], blocks: unknown[]) {
  await tune(page);
  await stallProbe(page);
  const name = uniqueName("docs-formula", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks)));
  await page.goto(server.launchUrl("alice", name));
  await expect(editorLocator(page)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
  // Each formula is drawn, or shows the source with a notice, or shows the error. A formula far from the visible part (below a tall
  // one) stays a placeholder until it is near, so the poll scrolls the first placeholder into view until none stays.
  await expect
    .poll(() => page.evaluate(() => {
      const lazy = document.querySelectorAll(".bn-guard-lazy");
      lazy[0]?.scrollIntoView({ block: "center" });
      return lazy.length;
    }), { timeout: 30_000 })
    .toBe(0);
  return page.evaluate(() => ({
    stall: Math.round((window as unknown as { __stall: number }).__stall),
    nodes: document.querySelectorAll(".bn-editor *").length,
    chars: document.querySelector(".bn-editor")!.innerHTML.length,
  }));
}

// The stall of the load of the page with trivial formulas. Each worker measures it one time.
let baseline: number | undefined;

for (const construct of CONSTRUCTS) {
  test(`the cost of one formula: ${construct.name}`, async ({ page, server, browser, browserName }) => {
    if (baseline === undefined) {
      const context = await browser.newContext();
      baseline = (await measure(await context.newPage(), server, [{ type: "paragraph", content: [{ type: "math", content: "x" }] }, { type: "mathBlock", content: [{ type: "text", text: "x" }] }])).stall;
      await context.close();
    }
    const facts = await measure(
      page,
      server,
      [
        { type: "paragraph", content: [{ type: "math", content: construct.make(LIMITS.maxFormulaChars) }] },
        { type: "mathBlock", content: [{ type: "text", text: construct.make(LIMITS.maxMathBlockChars) }] },
      ],
    );
    console.log(`FORMULA [${browserName}] ${construct.name}: stall=${facts.stall} ms (page load ${baseline} ms), nodes=${facts.nodes}, html=${facts.chars}`);
    expect(facts.stall - baseline, `the longest stall for "${construct.name}" above the load of the page`).toBeLessThan(STALL_MS);
    // Two formulas of at most 100 000 characters of markup each: the editor stays far below this bound.
    expect(facts.nodes).toBeLessThan(40_000);
  });
}
