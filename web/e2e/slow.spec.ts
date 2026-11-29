import { expect, test } from "./fixtures";
import { editorLocator, newPage, newTunedPage, openFile, status, uniqueName, waitReady, watchForeign } from "./helpers";
import { fakeFileId } from "../tests/helpers/server";

// The parser needs about a minute for this file. It has 52 000 lines of 5 bytes,
// the most that fits in 256 KiB.
const SLOW = "a: b\n".repeat(52_000);

test("a file that is too slow to convert opens as read-only text on each slow page, the page stays responsive, and the host file never changes", async ({ browser, server }) => {
  expect(SLOW.length).toBeLessThanOrEqual(256 * 1024);
  const name = uniqueName("slow");
  await server.putFile(name, SLOW);
  const before = await server.fakeState(name);

  const a = await newTunedPage(browser, { parseTimeoutMs: 500 });
  const workers: string[] = [];
  a.page.on("worker", (worker) => workers.push(worker.url()));
  await a.page.addInitScript(() => {
    const ticks = { count: 0, last: performance.now(), maxGap: 0 };
    (window as unknown as { __ticks: typeof ticks }).__ticks = ticks;
    setInterval(() => {
      const now = performance.now();
      ticks.maxGap = Math.max(ticks.maxGap, now - ticks.last);
      ticks.last = now;
      ticks.count++;
    }, 25);
  });
  await openFile(a.page, server, "alice", name);
  await expect(a.page.getByTestId("refused")).toBeVisible();
  await expect(a.page.getByTestId("refused-message")).toContainText("needs too much time to convert");
  await expect(a.page.getByTestId("refused-message")).toContainText("read-only text");
  await expect(a.page.getByTestId("refused-text")).toContainText("a: b");
  await expect(editorLocator(a.page)).toHaveCount(0);
  await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
  expect(workers.length).toBeGreaterThan(0);

  // The main thread keeps running while the worker parses: a click and the timer both run.
  await a.page.getByTestId("connection").click();
  const ticks = await a.page.evaluate(() => (window as unknown as { __ticks: { count: number; maxGap: number } }).__ticks);
  expect(ticks.count).toBeGreaterThan(10);
  expect(ticks.maxGap).toBeLessThan(2000);

  // A refusal of the page is not shared: the second page has the same short limit, so it also finds the file too slow.
  const c = await newTunedPage(browser, { parseTimeoutMs: 500 });
  await openFile(c.page, server, "carol", name);
  await expect(c.page.getByTestId("refused-message")).toContainText("needs too much time to convert");
  await expect(c.page.getByTestId("refused-text")).toContainText("a: b");

  await a.page.waitForTimeout(1500);
  for (const { page } of [a, c]) {
    const st = await status(page);
    expect(st.localUpdates).toBe(0);
    expect(st.unsaved).toBe(false);
  }
  const info = await server.relayInfo(fakeFileId(name));
  expect(info?.edited ?? false).toBe(false);
  await Promise.all([a.context.close(), c.context.close()]);
  const after = await server.fakeState(name);
  expect(after.putCount).toBe(0);
  expect(after.hash).toBe(before.hash);
});

test("a normal file opens in the editor through the worker, with no policy violation", async ({ browser, server }) => {
  const name = uniqueName("worker");
  await server.putFile(name, "# Title\n\nSome *text* here.\n");
  const a = await newPage(browser);
  const workers: string[] = [];
  a.page.on("worker", (worker) => workers.push(worker.url()));
  const messages: string[] = [];
  a.page.on("console", (message) => messages.push(message.text()));
  const watch = await watchForeign(a.page);
  await openFile(a.page, server, "alice", name);
  await expect(editorLocator(a.page)).toContainText("Some text here.");
  await expect(editorLocator(a.page)).toHaveAttribute("contenteditable", "true");
  expect(workers).toHaveLength(1);
  expect(workers[0]).toMatch(/\/assets\/parse\.worker-[^/]*\.js$/);
  expect(await watch.list()).toEqual([]);
  expect(messages.filter((text) => /content security policy|refused to (create|load|connect)/i.test(text))).toEqual([]);
  await a.page.waitForTimeout(500);
  await a.context.close();
});

test("a second user joins a room that the first user opened with the worker", async ({ browser, server }) => {
  const name = uniqueName("worker2");
  await server.putFile(name, "# Title\n\nShared text.\n");
  const a = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  const b = await newPage(browser);
  const workers: string[] = [];
  b.page.on("worker", (worker) => workers.push(worker.url()));
  await openFile(b.page, server, "bob", name);
  await waitReady(b.page);
  await expect(editorLocator(b.page)).toContainText("Shared text.");
  expect(workers).toHaveLength(0);
  await Promise.all([a.context.close(), b.context.close()]);
});
