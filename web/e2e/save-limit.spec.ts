import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { FAST, caretAtEnd, editorLocator, expectHostText, hostText, newPage, openFile, pasteItems, reserialise, saveAndLeave, status, tune, uniqueName, waitEditable, waitSaved } from "./helpers";

const LIMIT = 200;

test("a file above the size limit is not pushed, and the next push works when the file is small again", async ({ page, server }) => {
  await tune(page, { ...FAST, maxBytes: LIMIT });
  const name = uniqueName("limit");
  await server.putFile(name, "small\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "small");
  await page.keyboard.insertText("x".repeat(LIMIT * 2));
  await expect(page.getByTestId("notice-save-refused")).toBeVisible();
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
  expect((await status(page)).unsaved).toBe(true);
  await page.waitForTimeout(FAST.pushIntervalMs * 6);
  expect(await hostText(server, name)).toBe("small\n");

  await page.keyboard.press("Control+a");
  await page.keyboard.insertText("ok");
  await expect(page.getByTestId("notice-save-refused")).toHaveCount(0);
  await waitSaved(page);
  await expectHostText(server, name, "ok\n");
});

test("the push at page close does not send a file above the limit", async ({ page, server }) => {
  await tune(page, { ...FAST, maxBytes: LIMIT });
  const name = uniqueName("limit-close");
  await server.putFile(name, "small\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "small");
  await page.keyboard.insertText("y".repeat(LIMIT * 2));
  await expect(page.getByTestId("notice-save-refused")).toBeVisible();
  const before = await server.fakeState(name);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await page.waitForTimeout(800);
  await page.close();
  const after = await server.fakeState(name);
  expect(after.putCount).toBe(before.putCount);
  expect(await hostText(server, name)).toBe("small\n");
});

test("a file that grows above the limit at save shows no state before an edit, and shows it at the first edit", async ({ page, server }) => {
  const text = `${"1* ".repeat(50).trimEnd()}\n`;
  expect(text.length).toBeLessThan(180);
  expect(reserialise(text).length).toBeGreaterThan(180);
  await tune(page, { ...FAST, maxBytes: 180 });
  const name = uniqueName("limit-growth");
  await server.putFile(name, text);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await page.waitForTimeout(FAST.pushIntervalMs * 8);
  await expect(page.getByTestId("notice-save-refused")).toHaveCount(0);
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "saved");
  expect((await status(page)).localUpdates).toBe(0);

  await caretAtEnd(page, "1*");
  await page.keyboard.insertText(" x");
  await expect(page.getByTestId("notice-save-refused")).toBeVisible();
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
  expect(await hostText(server, name)).toBe(text);

  await page.keyboard.press("Control+a");
  await page.keyboard.insertText("ok");
  await expect(page.getByTestId("notice-save-refused")).toHaveCount(0);
  await waitSaved(page);
  await expectHostText(server, name, "ok\n");
});

test("a page that is not the syncer shows no state for a file that is too large and loses the notice when the document shrinks", async ({ browser, server }) => {
  const text = `${"1* ".repeat(50).trimEnd()}\n`;
  const name = uniqueName("limit-second");
  await server.putFile(name, text);
  const open = async () => {
    const context = await browser.newContext();
    await tune(context, { ...FAST, maxBytes: 180 });
    const page = await context.newPage();
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    return { context, page };
  };
  const first = await open();
  const second = await open();
  await caretAtEnd(second.page, "1*");
  await second.page.keyboard.insertText(" x");
  await expect(first.page.getByTestId("notice-save-refused")).toHaveCount(0);
  await expect.poll(async () => (await status(first.page)).syncer || (await status(second.page)).syncer).toBe(true);
  await second.page.keyboard.press("Control+a");
  await second.page.keyboard.insertText("ok");
  await expect(second.page.getByTestId("notice-save-refused")).toHaveCount(0);
  await expect(first.page.getByTestId("notice-save-refused")).toHaveCount(0);
  await expectHostText(server, name, "ok\n");
  await Promise.all([first.context.close(), second.context.close()]);
});

type Server = Parameters<typeof openFile>[1];

// The editor API stands for typing and for an edit of another user: no paste estimate runs before it.
const insertInline = (page: Page, content: unknown[]) => page.evaluate((items) => window.__blocknoteWopi!.editor!.insertInlineContent(items as never), content);
const boldRuns = (count: number) => Array.from({ length: count }, () => [{ type: "text", text: "a", styles: { bold: true } }, { type: "text", text: " ", styles: {} }]).flat();
const TABLE = "| aa | bb |\n|----|----|\n| cellzz | dd |\n";

async function expectReopensAsEditor(browser: Parameters<typeof newPage>[0], server: Server, name: string): Promise<void> {
  const { context, page } = await newPage(browser);
  await openFile(page, server, "alice", name);
  await expect(editorLocator(page)).toBeVisible();
  await expect(page.getByTestId("refused")).toHaveCount(0);
  await context.close();
}

test("a paragraph with too many formatted parts is not pushed, and the file saves after an undo", async ({ page, browser, server }) => {
  await tune(page, FAST);
  const name = uniqueName("limit-inline");
  await server.putFile(name, "first\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "first");
  await insertInline(page, boldRuns(2100));
  await expect.poll(() => hostText(server, name)).toContain("**a**");
  await waitSaved(page);
  const before = await hostText(server, name);
  await insertInline(page, boldRuns(2100));
  await expect(page.getByTestId("notice-save-refused")).toContainText("A paragraph holds too many formatted parts");
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
  await page.waitForTimeout(FAST.pushIntervalMs * 6);
  expect(await hostText(server, name)).toBe(before);

  await page.keyboard.press("Control+z");
  await page.keyboard.insertText("ok");
  await expect(page.getByTestId("notice-save-refused")).toHaveCount(0);
  await waitSaved(page);
  await expect.poll(() => hostText(server, name)).toContain("ok");
  await saveAndLeave(page);
  await expectReopensAsEditor(browser, server, name);
});

test("4100 line breaks in a table cell are not pushed, and the file saves after an undo", async ({ page, browser, server }) => {
  await tune(page, FAST);
  const name = uniqueName("limit-cell");
  await server.putFile(name, TABLE);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator("td, th", { hasText: "cellzz" }).click();
  await page.keyboard.press("End");
  await insertInline(page, [{ type: "text", text: "x\n".repeat(4100), styles: {} }]);
  await expect(page.getByTestId("notice-save-refused")).toContainText("A paragraph holds too many formatted parts");
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
  await page.waitForTimeout(FAST.pushIntervalMs * 6);
  expect(await hostText(server, name)).toBe(TABLE);

  await page.keyboard.press("Control+z");
  await page.keyboard.insertText("ok");
  await expect(page.getByTestId("notice-save-refused")).toHaveCount(0);
  await waitSaved(page);
  await expect.poll(() => hostText(server, name)).toContain("cellzzok");
  await saveAndLeave(page);
  await expectReopensAsEditor(browser, server, name);
});

test("a second paste that passes the limit only with the first is refused early, and the file saves", async ({ page, browser, server }) => {
  await tune(page, FAST);
  const name = uniqueName("limit-paste");
  await server.putFile(name, "first\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "first");
  const run = `${"*a* ".repeat(2000)}*a*`;
  await pasteItems(page, { "text/markdown": run });
  await waitSaved(page);
  await pasteItems(page, { "text/markdown": run, "text/plain": run });
  await expect(page.getByTestId("notice-paste-plain")).toBeVisible();
  await expect(page.getByTestId("notice-save-refused")).toHaveCount(0);
  await waitSaved(page);
  await saveAndLeave(page);
  await expectReopensAsEditor(browser, server, name);
});

test("4100 lines of plain text pasted in a table cell are refused early", async ({ page, server }) => {
  await tune(page, FAST);
  const name = uniqueName("limit-paste-cell");
  await server.putFile(name, TABLE);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator("td, th", { hasText: "cellzz" }).click();
  await page.keyboard.press("End");
  await pasteItems(page, { "text/plain": "x\n".repeat(4100) });
  await expect(page.getByTestId("notice-paste-refused")).toBeVisible();
  await expect(page.getByTestId("notice-save-refused")).toHaveCount(0);
  await expect(editorLocator(page)).toContainText("cellzz");
});
