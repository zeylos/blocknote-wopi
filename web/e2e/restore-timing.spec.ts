import { expect, test, FAST_SAVE } from "./fixtures";
import { caretAtEnd, decode, newPage, tune, uniqueName, waitEditable } from "./helpers";
import { startFakeHost, startServer } from "../tests/helpers/server";

// Set BN_RESTORE_WINDOW_MS=15000 to measure with the default window of the product.
const WINDOW_MS = Number(process.env["BN_RESTORE_WINDOW_MS"] ?? 4000);
const DOC = "# Doc\n\nAlpha line\n\nBeta line\n";

test("the time to a ready page: a normal open, a first open in the restore window, and the restore of a crash", async ({ browser }, info) => {
  test.setTimeout(WINDOW_MS + 90_000);
  const host = await startFakeHost();
  const server = await startServer({ webdist: true, save: FAST_SAVE, host });
  try {
    const name = uniqueName("timing");
    await host.putFile(name, DOC);
    const timed = async (user: "alice" | "carol", file: string) => {
      // The product backoff stays: a page that lost the server waits 250 ms, then 500 ms, and so on, up to 10 s.
      const { page, context } = await newPage(browser, false);
      await tune(context, { pushIntervalMs: 250, pingIntervalMs: 500, pongTimeoutMs: 1000 });
      const start = Date.now();
      await page.goto(server.launchUrl(user, file));
      await expect(page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving|read-only)$/, { timeout: WINDOW_MS + 20_000 });
      await expect(page.locator(".bn-editor")).toBeVisible();
      return { page, context, ms: Date.now() - start };
    };

    const normal = await timed("alice", name);
    await waitEditable(normal.page);
    await normal.context.close();

    await server.kill();
    await server.start({ restoreWindowMs: WINDOW_MS });
    const startedAt = Date.now();
    const inWindow = await timed("alice", name);
    const sinceStart = Date.now() - startedAt;
    await waitEditable(inWindow.page);

    const other = await timed("carol", name);
    await caretAtEnd(inWindow.page, "Alpha line");
    await inWindow.page.keyboard.type(" AAA");
    await caretAtEnd(other.page, "Beta line");
    await other.page.keyboard.type(" BBB");
    await host.failNext("PutFile", 503, 1000, name);
    await inWindow.page.keyboard.type(" more");
    await expect.poll(async () => (await other.page.locator(".bn-editor").innerText()).includes("more")).toBe(true);
    await inWindow.page.waitForTimeout(300);
    await server.kill();
    await expect(inWindow.page.getByTestId("connection")).toHaveAttribute("data-state", "offline");
    await host.failNext("PutFile", 0, 0, name);
    await server.start({ restoreWindowMs: WINDOW_MS });
    const restartedAt = Date.now();
    const labels: string[] = [];
    const watch = setInterval(() => {
      void inWindow.page
        .getByTestId("connection")
        .getAttribute("data-state")
        .then((s) => {
          if (s && labels.at(-1) !== s) labels.push(s);
        })
        .catch(() => undefined);
    }, 50);
    await expect(inWindow.page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/, { timeout: WINDOW_MS + 20_000 });
    await waitEditable(inWindow.page);
    const restoreMs = Date.now() - restartedAt;
    clearInterval(watch);
    await expect(inWindow.page.getByTestId("notice-discarded")).toHaveCount(0);
    await expect.poll(async () => decode(await host.getFile(name))).toContain("more");

    const report = { normalOpenMs: normal.ms, firstOpenInWindowMs: inWindow.ms, windowMs: WINDOW_MS, openedAfterStartMs: sinceStart, restoreMs, labels };
    info.annotations.push({ type: "timing", description: JSON.stringify(report) });
    console.log(`TIMING ${info.project.name} ${JSON.stringify(report)}`);
    expect(inWindow.ms).toBeGreaterThan(normal.ms);
    await inWindow.context.close();
    await other.context.close();
  } finally {
    await server.stop();
    await host.stop();
  }
});
