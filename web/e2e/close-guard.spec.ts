import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { caretAtEnd, controlSockets, hostText, openFile, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";

const SMALL = "# Doc\n\nAlpha line\n\nBeta line\n";

// `page.close({ runBeforeUnload: true })` gives the dialog `beforeunload` in Chromium and in Firefox, when the page had a key press
// before (a user action). Both browsers gave the same dialog list in these tests. These tests use the timers of production: no `tune`,
// except the test of the lost connection, which needs the short heartbeat.

/** Counts the `beforeunload` handlers of the page, so that a test can see when the page has one. */
async function countHandlers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __guards: number };
    w.__guards = 0;
    const known = new Set<EventListenerOrEventListenerObject>();
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    window.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: unknown) => {
      if (type === "beforeunload" && !known.has(fn)) {
        known.add(fn);
        w.__guards++;
      }
      add(type, fn, options as never);
    }) as typeof window.addEventListener;
    window.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: unknown) => {
      if (type === "beforeunload" && known.delete(fn)) w.__guards--;
      remove(type, fn, options as never);
    }) as typeof window.removeEventListener;
  });
}

const guards = (page: Page) => page.evaluate(() => (window as unknown as { __guards: number }).__guards);

function collectDialogs(page: Page): string[] {
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.dismiss();
  });
  return dialogs;
}

test("a close 0 ms after a key asks for a confirmation, and the handler goes away after the save", async ({ page, server }) => {
  await countHandlers(page);
  const name = uniqueName("guard");
  await server.putFile(name, SMALL);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  expect(await guards(page)).toBe(0);
  await caretAtEnd(page, "Beta line");
  await page.keyboard.type("x");
  expect(await guards(page)).toBe(1);
  const dialogs = collectDialogs(page);
  void page.close({ runBeforeUnload: true }).catch(() => undefined);
  await expect.poll(() => dialogs).toEqual(["beforeunload"]);
  await page.waitForTimeout(300);
  expect(page.isClosed()).toBe(false);
  // The user stays. The push stores the edit, the handler goes away, and the next close has no dialog.
  await expect.poll(() => guards(page), { timeout: 10_000 }).toBe(0);
  const closed = page.waitForEvent("close", { timeout: 5000 });
  void page.close({ runBeforeUnload: true });
  await closed;
  expect(dialogs).toEqual(["beforeunload"]);
  await expect.poll(() => hostText(server, name), { timeout: 20_000 }).toContain("Beta linex");
});

test("a close after the last key and the save shows no dialog", async ({ page, server }) => {
  await countHandlers(page);
  const name = uniqueName("guard");
  await server.putFile(name, SMALL);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "Beta line");
  await page.keyboard.type("x");
  await waitServerHolds(page);
  await expect.poll(() => guards(page), { timeout: 10_000 }).toBe(0);
  const dialogs = collectDialogs(page);
  const closed = page.waitForEvent("close", { timeout: 5000 });
  void page.close({ runBeforeUnload: true });
  await closed;
  expect(dialogs).toEqual([]);
});

test("a page that lost its connection with no local edit has no handler and shows no dialog", async ({ page, server }) => {
  await tune(page);
  await countHandlers(page);
  const net = await controlSockets(page);
  const name = uniqueName("guard");
  await server.putFile(name, SMALL);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "Beta line");
  net.goOffline();
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  expect(await guards(page)).toBe(0);
  const dialogs = collectDialogs(page);
  const closed = page.waitForEvent("close", { timeout: 5000 });
  void page.close({ runBeforeUnload: true });
  await closed;
  expect(dialogs).toEqual([]);
});

test("a reader has no handler", async ({ page, server }) => {
  await countHandlers(page);
  const name = uniqueName("guard");
  await server.putFile(name, SMALL);
  await openFile(page, server, "bob", name);
  await page.locator(".bn-editor").click();
  await page.keyboard.type("x");
  expect(await guards(page)).toBe(0);
});
