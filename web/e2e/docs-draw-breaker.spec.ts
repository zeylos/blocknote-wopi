import { spawn, type ChildProcess } from "node:child_process";
import { loadavg } from "node:os";
import type { BrowserContext, Page } from "@playwright/test";
import { ALLOW_PREFIX, BUDGET_MS, CHANNEL, MARK_PREFIX, STALL_MS, TRIP_PREFIX, type DrawBreaker, type DrawTuning } from "../src/profiles/docs/drawMarks";
import { expect, test } from "./fixtures";
import { docsHostBytes, documentText } from "./docsHelpers";
import { editorLocator, machineFactor, newPage, newTunedPage, openFile, tune, uniqueName, waitEditable } from "./helpers";

const t = (text: string) => ({ type: "text", text });
const diagram = (source: string) => ({ type: "diagram", content: [t(source)] });
const plain = (i: number) => `graph TD\n  A${i}[Plain ${i}] --> B${i}[Next ${i}]`;
const spinning = (i: number) => `graph TD\n  A${i}[SPIN ${i}] --> B${i}[Next ${i}]`;
const NOTICE = "The diagrams of this document are slow, and a draw can freeze the page. The page does not draw them by itself. A draw that you ask for can freeze the page again.";
const NO_STORE_NOTICE = "This browser cannot store a safety mark, and a draw can freeze the page. The page does not draw diagrams by itself.";
const DRAWN = '.bn-block-content[data-content-type="diagram"] .bn-preview-container svg';
const AGAIN = "Draw the diagrams of this document again";

// The threshold of the stall is 600 ms, and a draw with SPIN in the source holds the thread for 1500 ms.
const TUNING: DrawTuning = { stallMs: 600, spinMarker: "SPIN", spinMs: 1500 };

async function setUp(target: Page | BrowserContext, tuning: DrawTuning = TUNING): Promise<void> {
  await target.addInitScript((value) => {
    const calm = sessionStorage.getItem("test-no-spin") === "1";
    (window as unknown as { __BN_DRAW_TUNING: unknown }).__BN_DRAW_TUNING = calm ? { ...value, spinMs: 0 } : value;
    // The longest gap between two ticks of a timer: a stall of the main thread.
    const w = window as unknown as { __stall: number; __stallReset: () => void };
    let last = performance.now();
    w.__stall = 0;
    w.__stallReset = () => {
      w.__stall = 0;
      last = performance.now();
    };
    const loop = () => {
      const now = performance.now();
      w.__stall = Math.max(w.__stall, now - last);
      last = now;
      setTimeout(loop, 50);
    };
    setTimeout(loop, 50);
  }, tuning);
}
const stall = (page: Page) => page.evaluate(() => Math.round((window as unknown as { __stall: number }).__stall));
const stallReset = (page: Page) => page.evaluate(() => (window as unknown as { __stallReset: () => void }).__stallReset());
const trips = (page: Page) => page.evaluate((prefix) => Object.keys(localStorage).filter((key) => key.startsWith(prefix)), TRIP_PREFIX);
const allows = (page: Page) => page.evaluate((prefix) => Object.keys(localStorage).filter((key) => key.startsWith(prefix)), ALLOW_PREFIX);
const breakerStats = (page: Page) => page.evaluate(() => (window as unknown as { __bnDrawBreaker: DrawBreaker }).__bnDrawBreaker.stats);
const marks = (page: Page) => page.evaluate((prefix) => Object.keys(localStorage).filter((key) => key.startsWith(prefix)), MARK_PREFIX);
const silent = (page: Page) =>
  page.evaluate(
    (name) =>
      new Promise<boolean>((resolve) => {
        const channel = new BroadcastChannel(name);
        let answered = false;
        channel.onmessage = (event) => {
          if ((event.data as { type?: string } | null)?.type === "pong") answered = true;
        };
        channel.postMessage({ type: "ping" });
        setTimeout(() => {
          channel.close();
          resolve(!answered);
        }, 400);
      }),
    CHANNEL,
  );
const notices = (page: Page) => editorLocator(page).locator(".bn-guard-notice");

async function putDocs(server: { putFile(name: string, bytes: Uint8Array): Promise<unknown> }, name: string, sources: string[]): Promise<void> {
  await server.putFile(name, docsHostBytes(documentText(sources.map(diagram))));
}

test("a slow diagram freezes the page one time, then the document draws no diagram by itself", async ({ browser, server }) => {
  test.setTimeout(120_000);
  // The spin of 1500 ms is longer than the pong time limit of the fast tuning: the socket would close, and the editor would mount again.
  const { context, page } = await newTunedPage(browser, { pongTimeoutMs: 10_000 });
  await setUp(context);
  const name = uniqueName("docs-breaker", "docs");
  await putDocs(server, name, [spinning(1), spinning(2), spinning(3), spinning(4)]);
  await openFile(page, server, "alice", name);
  await waitEditable(page);

  // Four slow diagrams: the first one that the page draws holds the thread for 1500 ms and makes a trip when it ends.
  await expect.poll(() => trips(page), { timeout: 30_000 }).toHaveLength(1);
  expect(await stall(page)).toBeGreaterThanOrEqual(1400);
  await expect(notices(page)).toHaveCount(3, { timeout: 30_000 });
  await expect(notices(page).first()).toHaveText(NOTICE);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(1);
  // The page does not freeze again.
  await stallReset(page);
  await page.waitForTimeout(1500);
  expect(await stall(page)).toBeLessThan(500);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(1);
  expect(await marks(page)).toEqual([]);

  // A new load of the file draws no diagram by itself.
  await page.reload();
  await waitEditable(page);
  await expect(notices(page)).toHaveCount(4, { timeout: 30_000 });
  await stallReset(page);
  await page.waitForTimeout(1000);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(0);
  await expect(editorLocator(page).locator(".bn-guard-source").first()).toContainText("SPIN");
  expect(await stall(page)).toBeLessThan(500);

  // The button draws one diagram, and the trip stays.
  await editorLocator(page).getByTestId("diagram-draw").first().click();
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(1, { timeout: 30_000 });
  await expect(notices(page)).toHaveCount(3);
  expect(await trips(page)).toHaveLength(1);
  await expect.poll(() => marks(page)).toEqual([]);

  // The second control removes the trip and draws the others. The spin stops after a reload, so no new trip comes.
  await page.evaluate(() => sessionStorage.setItem("test-no-spin", "1"));
  await page.reload();
  await waitEditable(page);
  await expect(notices(page)).toHaveCount(4, { timeout: 30_000 });
  await expect(editorLocator(page).getByTestId("diagram-draw-all").first()).toHaveText(AGAIN);
  await editorLocator(page).getByTestId("diagram-draw-all").first().click();
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(4, { timeout: 30_000 });
  await expect(notices(page)).toHaveCount(0);
  expect(await trips(page)).toEqual([]);
  await page.reload();
  await waitEditable(page);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(4, { timeout: 30_000 });
  await context.close();
});

test("a real diagram that the text rules accept and that stalls makes a trip with a tuned threshold", async ({ browser, server }) => {
  test.setTimeout(120_000);
  const { context, page } = await newPage(browser);
  // 399 nodes in a flowchart is the largest size that the bounds allow.
  const nodes = (prefix: string) => Array.from({ length: 399 }, (_, i) => `${prefix}${i}`).join(";");
  await setUp(context, { stallMs: 150 });
  const name = uniqueName("docs-breaker-real", "docs");
  await putDocs(server, name, [`flowchart TD\n  ${nodes("n")}`, `flowchart TD\n  ${nodes("m")}`]);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect.poll(() => trips(page), { timeout: 60_000 }).toHaveLength(1);
  await expect(notices(page)).toHaveCount(1, { timeout: 30_000 });
  await expect(notices(page).first()).toHaveText(NOTICE);
  await context.close();
});

// A close in the first 250 ms of a freeze is a normal close: it removes the mark by design.
for (const closeAfterMs of [500, 1500]) {
test(`a page that dies in the middle of a draw that never ends leaves a mark, and the next load draws none (closed ${closeAfterMs} ms into the freeze)`, async ({ browser, server }) => {
  test.setTimeout(120_000);
  const { context, page } = await newPage(browser);
  await setUp(context, { stallMs: 600, spinMarker: "SPIN", spinMs: 600_000 });
  const name = uniqueName(`docs-breaker-die-${closeAfterMs}`, "docs");
  await putDocs(server, name, [spinning(1), spinning(2), spinning(3)]);
  await page.goto(server.launchUrl("alice", name), { waitUntil: "commit" });
  const probe = await context.newPage();
  await probe.goto(`${server.url}/none`);
  // The mark is on disk before the draw freezes the page.
  await expect.poll(() => marks(probe), { timeout: 60_000 }).toHaveLength(1);
  expect(await trips(probe)).toEqual([]);
  // The first diagram that the page draws spins for ever. A page that has a mark and does not answer a ping is in the spin.
  await expect.poll(() => silent(probe), { timeout: 30_000 }).toBe(true);
  await probe.waitForTimeout(closeAfterMs);
  // Firefox runs `pagehide` when the tab closes, and the page then makes the trip itself. Chromium kills the page, and the mark stays.
  await page.close({ runBeforeUnload: false });

  // The next load of the file, in a new page, finds the dead mark.
  await setUp(context, { stallMs: 600 });
  const next = await context.newPage();
  await openFile(next, server, "alice", name);
  await waitEditable(next);
  await expect(notices(next)).toHaveCount(3, { timeout: 30_000 });
  await expect(editorLocator(next).locator(DRAWN)).toHaveCount(0);
  expect(await trips(next)).toHaveLength(1);
  expect(await marks(next)).toEqual([]);

  // Another file in the same browser draws as normal.
  const other = uniqueName("docs-breaker-other", "docs");
  await putDocs(server, other, [plain(5), plain(6)]);
  const third = await context.newPage();
  await openFile(third, server, "alice", other);
  await waitEditable(third);
  await expect(editorLocator(third).locator(DRAWN)).toHaveCount(2, { timeout: 30_000 });
  await expect(notices(third)).toHaveCount(0);
  await context.close();
});
}

test("a second tab that loads while the first tab draws draws as normal", async ({ browser, server }) => {
  test.setTimeout(120_000);
  const { context, page } = await newPage(browser);
  // The first tab spins 1 s: a stall below the threshold of 3 s.
  await setUp(context, { stallMs: 3000, spinMarker: "SPIN", spinMs: 1000 });
  const name = uniqueName("docs-breaker-tabs", "docs");
  await putDocs(server, name, [plain(1), spinning(2)]);
  await openFile(page, server, "alice", name);
  const second = await context.newPage();
  await openFile(second, server, "bob", name);
  await waitEditable(page);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(2, { timeout: 30_000 });
  await expect(editorLocator(second).locator(DRAWN)).toHaveCount(2, { timeout: 30_000 });
  await expect(notices(second)).toHaveCount(0);
  expect(await trips(second)).toEqual([]);
  await context.close();
});

test("a second user adds a slow diagram while the first page is open: the first page freezes one time and then holds", async ({ browser, server }) => {
  test.setTimeout(120_000);
  const first = await newPage(browser);
  await setUp(first.context);
  const second = await newPage(browser);
  const name = uniqueName("docs-breaker-live", "docs");
  await putDocs(server, name, [plain(1)]);
  await openFile(first.page, server, "alice", name);
  await openFile(second.page, server, "carol", name);
  await waitEditable(first.page);
  await waitEditable(second.page);
  await expect(editorLocator(first.page).locator(DRAWN)).toHaveCount(1, { timeout: 30_000 });
  await stallReset(first.page);

  const add = (source: string) =>
    second.page.evaluate((text) => {
      const editor = window.__blocknoteWopi!.editor!;
      const last = editor.document[editor.document.length - 1]!;
      editor.insertBlocks([{ type: "diagram", content: [{ type: "text", text, styles: {} }] } as never], last, "after");
    }, source);
  await add(spinning(2));
  await expect.poll(() => trips(first.page), { timeout: 30_000 }).toHaveLength(1);
  expect(await stall(first.page)).toBeGreaterThanOrEqual(1400);
  await expect(editorLocator(first.page).locator(DRAWN)).toHaveCount(2);

  await stallReset(first.page);
  await add(plain(3));
  await add(spinning(4));
  await expect(notices(first.page)).toHaveCount(2, { timeout: 30_000 });
  await first.page.waitForTimeout(1500);
  expect(await stall(first.page)).toBeLessThan(500);
  await expect(editorLocator(first.page).locator(DRAWN)).toHaveCount(2);
  await first.context.close();
  await second.context.close();
});

test("20 normal diagrams under machine load make no trip", async ({ browser, server, browserName }) => {
  const hogs: ChildProcess[] = [];
  const { context, page } = await newPage(browser);
  try {
    const name = uniqueName("docs-breaker-load", "docs");
    await putDocs(server, name, Array.from({ length: 20 }, (_, i) => plain(i)));
    // Ten processes that use one core each push the load average of a 4 core machine above 6.
    for (let i = 0; i < 10; i++) hogs.push(spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const load = loadavg()[0]!.toFixed(1);
    // The breaker counts wall time, and a starved machine stalls longer for the same draw: its limits scale with the measured speed.
    const factor = await machineFactor(page);
    test.setTimeout(60_000 + 140_000 * factor);
    await setUp(context, { stallMs: STALL_MS * factor, budgetMs: BUDGET_MS * factor });
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    // A diagram far from the view is not drawn: the page scrolls past each one.
    for (let i = 0; i < 20; i++) {
      await editorLocator(page).locator('[data-content-type="diagram"]').nth(i).scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
    }
    await expect(editorLocator(page).locator(DRAWN)).toHaveCount(20, { timeout: 120_000 * factor });
    await expect.poll(() => page.evaluate(() => (window as unknown as { __bnDrawBreaker: DrawBreaker }).__bnDrawBreaker.stats.draws)).toBe(20);
    const worst = await page.evaluate(() => (window as unknown as { __bnDrawBreaker: DrawBreaker }).__bnDrawBreaker.stats.worst);
    console.log(`BREAKER ${browserName}: factor ${factor.toFixed(2)}, load ${load}, load after ${loadavg()[0]!.toFixed(1)}, largest stall of 20 normal diagrams ${Math.round(worst)} ms, sum ${Math.round(await page.evaluate(() => (window as unknown as { __bnDrawBreaker: DrawBreaker }).__bnDrawBreaker.stats.sum))} ms, page probe ${await stall(page)} ms`);
    expect(await trips(page)).toEqual([]);
    await expect(notices(page)).toHaveCount(0);
  } finally {
    for (const hog of hogs) hog.kill();
    await context.close();
  }
});

test("a page with no local storage draws no diagram by itself, and draws one diagram after a click", async ({ page, server }) => {
  await tune(page);
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });
  });
  const name = uniqueName("docs-breaker-off", "docs");
  await putDocs(server, name, [plain(1), plain(2)]);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect(notices(page)).toHaveCount(2, { timeout: 30_000 });
  await expect(notices(page).first()).toHaveText(NO_STORE_NOTICE);
  await page.waitForTimeout(1000);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(0);
  await expect(editorLocator(page).getByTestId("diagram-draw")).toHaveCount(2);
  await expect(editorLocator(page).getByTestId("diagram-draw-all")).toHaveCount(0);
  await editorLocator(page).getByTestId("diagram-draw").first().click();
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(1, { timeout: 30_000 });
  await expect(notices(page)).toHaveCount(1);
  await expect(page.getByTestId("crashed")).toHaveCount(0);
});

test("8 diagrams that each stall below the threshold trip the budget, and the next load does not freeze", async ({ browser, server }) => {
  test.setTimeout(150_000);
  const { context, page } = await newPage(browser);
  // Each draw stalls 400 ms (below 600 ms), and the budget is 1500 ms.
  await setUp(context, { stallMs: 600, budgetMs: 1500, spinMarker: "SPIN", spinMs: 400 });
  const name = uniqueName("docs-breaker-budget", "docs");
  await putDocs(server, name, Array.from({ length: 8 }, (_, i) => spinning(i)));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect.poll(() => trips(page), { timeout: 60_000 }).toHaveLength(1);
  await expect(notices(page).first()).toHaveText(NOTICE, { timeout: 30_000 });
  const stats = await breakerStats(page);
  expect(stats.worst).toBeLessThan(600);
  // The budget plus one draw: 5 draws at the most.
  expect(stats.draws).toBeGreaterThanOrEqual(3);
  expect(stats.draws).toBeLessThanOrEqual(5);
  const drawn = await editorLocator(page).locator(DRAWN).count();
  expect(drawn).toBe(stats.draws);
  await expect(notices(page)).toHaveCount(8 - drawn);

  await page.reload();
  await waitEditable(page);
  await expect(notices(page)).toHaveCount(8, { timeout: 30_000 });
  await stallReset(page);
  await page.waitForTimeout(1500);
  expect(await stall(page)).toBeLessThan(300);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(0);
  await context.close();
});

test("8 real mindmaps below the threshold of a draw trip the budget, and the next load does not freeze", async ({ browser, server }) => {
  test.setTimeout(240_000);
  const { context, page } = await newPage(browser);
  await page.setViewportSize({ width: 1280, height: 4000 });
  await setUp(context, { budgetMs: 2500 });
  const mindmap = (k: number) => ["mindmap", `  root((Plan ${k}))`, ...Array.from({ length: 96 }, (_, i) => `    item ${k} ${i} with six words here`)].join("\n");
  const name = uniqueName("docs-breaker-mindmaps", "docs");
  await putDocs(server, name, Array.from({ length: 8 }, (_, k) => mindmap(k)));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect.poll(() => trips(page), { timeout: 120_000 }).toHaveLength(1);
  const stats = await breakerStats(page);
  console.log(`BREAKER ${test.info().project.name}: ${stats.draws} of 8 mindmaps drawn, worst stall ${Math.round(stats.worst)} ms, sum ${Math.round(stats.sum)} ms`);
  expect(stats.draws).toBeLessThan(8);
  await expect.poll(() => marks(page)).toEqual([]);

  await page.reload();
  await waitEditable(page);
  await expect(notices(page)).toHaveCount(8, { timeout: 30_000 });
  await stallReset(page);
  await page.waitForTimeout(1500);
  expect(await stall(page)).toBeLessThan(500);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(0);
  await context.close();
});

test("a code chunk that loads slowly makes no trip, and the diagram draws", async ({ browser, server }) => {
  test.setTimeout(120_000);
  const { context, page } = await newPage(browser);
  await setUp(context, {});
  let delayed = 0;
  await context.route(/\/assets\/dagre-[^/]*\.js$/, async (route) => {
    delayed++;
    await new Promise((resolve) => setTimeout(resolve, 4000));
    await route.continue();
  });
  const name = uniqueName("docs-breaker-chunk", "docs");
  await putDocs(server, name, [plain(1), plain(2)]);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(2, { timeout: 60_000 });
  expect(delayed).toBeGreaterThan(0);
  expect((await breakerStats(page)).worst).toBeLessThan(600);
  expect(await trips(page)).toEqual([]);
  await expect(notices(page)).toHaveCount(0);
  await page.reload();
  await waitEditable(page);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(2, { timeout: 60_000 });
  await context.close();
});

test("after the user draws the diagrams again, a slow draw no longer trips the document", async ({ browser, server }) => {
  test.setTimeout(150_000);
  const { context, page } = await newPage(browser);
  await setUp(context);
  const name = uniqueName("docs-breaker-allow", "docs");
  await putDocs(server, name, [spinning(1), spinning(2), spinning(3)]);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect.poll(() => trips(page), { timeout: 30_000 }).toHaveLength(1);
  await expect(notices(page)).toHaveCount(2, { timeout: 30_000 });

  // The spin goes on: each draw stalls 1500 ms, above the threshold of 600 ms.
  await editorLocator(page).getByTestId("diagram-draw-all").first().click();
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(3, { timeout: 60_000 });
  await expect.poll(() => breakerStats(page).then((stats) => stats.draws), { timeout: 30_000 }).toBeGreaterThanOrEqual(3);
  expect(await trips(page)).toEqual([]);
  expect(await allows(page)).toHaveLength(1);
  await expect(notices(page)).toHaveCount(0);

  // A new load draws the slow diagrams, freezes the page, and makes no trip.
  await page.reload();
  await waitEditable(page);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(3, { timeout: 60_000 });
  await expect.poll(() => breakerStats(page).then((stats) => stats.draws), { timeout: 30_000 }).toBe(3);
  expect(await trips(page)).toEqual([]);
  await context.close();
});

test("a dead mark trips a document that the user allowed, and removes the choice", async ({ browser, server }) => {
  test.setTimeout(120_000);
  const { context, page } = await newPage(browser);
  await setUp(context, { stallMs: 600 });
  const name = uniqueName("docs-breaker-allow-dead", "docs");
  await putDocs(server, name, [plain(1)]);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect(editorLocator(page).locator(DRAWN)).toHaveCount(1, { timeout: 30_000 });
  const fileId = await page.evaluate(() => JSON.parse(document.getElementById("mw-config")!.textContent!).fileId as string);
  await page.evaluate(
    ([allow, mark, file]) => {
      localStorage.setItem(allow! + file!, String(Date.now()));
      localStorage.setItem(mark! + "dead-tab", JSON.stringify([{ hash: "h", file, tab: "dead-tab", at: Date.now() - 100_000 }]));
    },
    [ALLOW_PREFIX, MARK_PREFIX, fileId],
  );
  await page.reload();
  await waitEditable(page);
  await expect(notices(page)).toHaveCount(1, { timeout: 30_000 });
  expect(await trips(page)).toHaveLength(1);
  expect(await allows(page)).toEqual([]);
  await context.close();
});
